// jumpcut.mjs — станция «джамп-каты»: вырезает мёртвый эфир (паузы/тишину) из видео.
// Работает ПРЯМО ИЗ АУДИО через ffmpeg silencedetect — транскрипт НЕ нужен. Здесь — только тишина, это основной прирост качества (убирает провисания).
//
// Порог тишины АВТО-КАЛИБРУЕТСЯ под громкость файла (тихая запись ≠ громкая): noise =
// min(-35dB, max_volume - 12dB). Пауза короче --min не трогается; на срезах остаётся --pad
// секунд «воздуха», чтобы монтаж не звучал рублено.
//
// usage:
//   node scripts/jumpcut.mjs <video>                     -> <video>.tight.<ext> + отчёт .jumpcut.json
//   node scripts/jumpcut.mjs <video> --dry-run           только расчёт (сколько вырежется): отчёт в stdout, без рендера и без записи файлов
//   node scripts/jumpcut.mjs <video> --min 0.6 --pad 0.15 --noise -45   ручные пороги
//
// Замер выхода: ролик рендерится в черновик <video>.tight.part.<ext>, ffprobe и общий замер громкости
// (lib/measure.mjs) сверяются с ожидаемым — длительность по отчёту (с учётом шва), размер, fps и звук входа, h264/aac,
// громкость входа ± tolerance_lu из config/audio.json (станция громкость не меняет; цель −14 — у cut) — и только потом
// черновик становится <video>.tight.<ext>, а рядом ложится sidecar <video>.tight.json (lib/sidecar.mjs, measured, verified).
// Расхождение — rc 1 с именем поля, черновик остаётся для разбора. synthetic выхода — из sidecar входа (lib/sidecar.mjs).
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { num, str, die, UsageError, SoftError } from "./lib/args.mjs";
import { parseStation } from "./lib/contract.mjs";
import { buildGraph, seamSeconds, SEAMS, NONE_FADE_S } from "./lib/jumpcut-graph.mjs";
import { silentAudioInput, tightPath, siblingPath } from "./lib/media.mjs";
import { measureFile, probeMedia, verifyFacts, durationTolerance, measuredRecord, draftPath, FPS_TOLERANCE } from "./lib/measure.mjs";
import { loadAudioConfig, AUDIO_CONFIG_PATH } from "./lib/loudnorm.mjs";
import { assertSidecar, readSidecar, writeSidecar, buildDerivedSidecar, inheritSynthetic, syntheticAdvisory, sidecarPath } from "./lib/sidecar.mjs";
import { clipIdOf, planClipVersion, withClipVersionStage, writeClipVersion } from "./lib/clip-versions.mjs";

const CONTRACT = {
  station: "jumpcut",
  title: "джамп-каты: вырезает мёртвый эфир (паузы) по silencedetect, транскрипт не нужен",
  usage: "usage: node scripts/jumpcut.mjs <video> [--from S --to E] [--new-version] [--dry-run] [--min 0.6] [--pad 0.15] [--noise -45] [--seam none|xfade|morph]",
  kind: "oneshot",
  inputs: [
    { name: "video", kind: "file", required: true, description: "запись с речью; sidecar входа <video>.json, если он есть, отдаёт synthetic выходу" },
    { name: "VF_AUDIO_CONFIG", kind: "env", required: false, description: "другой файл с допуском громкости вместо config/audio.json (объявляется в stderr)" },
  ],
  outputs: [
    { name: "ролик", kind: "file", path: "<video>.tight.<ext>", description: "<video>.tight.<ext> или clip-NN-vK.mp4 при --new-version; до сверки замера лежит черновиком .part" },
    { name: "sidecar", kind: "file", path: "<video>.tight.json", description: "synthetic и замер выхода с verified; при --new-version — sidecar основы с replaces и tightened" },
    { name: "отчёт", kind: "file", path: "<video>.jumpcut.json", description: "сколько вырезано, порог, шов; при --new-version имя новой версии, при --dry-run отчёт идёт в stdout" },
  ],
  flags: [
    { name: "from", type: "number", description: "начало поиска пауз в секундах входного клипа, вместе с --to" },
    { name: "to", type: "number", description: "конец поиска пауз в секундах входного клипа, вместе с --from" },
    { name: "new-version", type: "boolean", description: "записать новую версию клипа вместо .tight" },
    { name: "dry-run", type: "boolean", description: "только расчёт: отчёт в stdout, без рендера и без записи файлов" },
    { name: "min", type: "number", default: 0.6, description: "минимальная длина паузы для выреза, с" },
    { name: "pad", type: "number", default: 0.15, description: "«воздух» на каждом срезе, с" },
    { name: "noise", type: "number", description: "порог тишины, дБ; по умолчанию калибруется под громкость файла" },
    { name: "seam", type: "enum", default: "none", values: SEAMS, description: "шов между сегментами" },
  ],
  exit_codes: [0, 1, 2],
  timeout_s: null,
  dry_run: "plan",
  dry_run_example: { args: ["{media}", "--dry-run"], expect: "\\[dry-run\\] рендер не выполнен" },
};
const USAGE = CONTRACT.usage;

let flags, positionals;
try { ({ flags, positionals } = parseStation(CONTRACT)); }
catch (e) { die(e, USAGE); }

const src = positionals[0];
if (!src) die(new UsageError("нужен путь к видео"), USAGE);
if (!existsSync(src)) die(new SoftError(`нет файла: ${src}`), USAGE);
const MIN = num(flags, "min", 0.6);   // мин. длина паузы для выреза, сек
const PAD = num(flags, "pad", 0.15);  // «воздух» на каждом срезе, сек
const NOISE_OVERRIDE = flags.noise !== undefined ? num(flags, "noise") : null;
const DRY = Boolean(flags["dry-run"]);
// шов между сегментами: none = встык (дефолт, пока владелец не выбрал глазом)
const SEAM = str(flags, "seam", "none");
if (!SEAMS.includes(SEAM)) die(new UsageError(`--seam: ${SEAMS.join("|")}`), USAGE);

// имя выхода строится вставкой суффикса, а не подменой известных расширений: раньше для
// .m4v/.avi/.mts регексп не срабатывал и ffmpeg -y переписывал ИСХОДНИК
let from, to, version, base;
try {
  from = num(flags, "from");
  to = num(flags, "to");
  if ((from !== undefined || to !== undefined) && !(from >= 0 && from < to)) {
    throw new UsageError("--from и --to: нужна пара возрастающих границ отрезка");
  }
  if (flags["new-version"]) {
    const file = basename(src);
    const clipId = clipIdOf(file);
    if (!clipId) throw new UsageError("--new-version: нужен файл clip-NN.mp4 или clip-NN-vK.mp4");
    version = planClipVersion(dirname(src), clipId, { expectedFile: file });
    base = readSidecar(sidecarPath(src));
  }
} catch (e) {
  die(e.code === "ENOENT" ? new UsageError(`нет sidecar версии-основы: ${e.path}`) : e, USAGE);
}
const outPath = version ? join(version.dir, `${version.name}.mp4`) : tightPath(src);
if (resolve(outPath) === resolve(src)) {
  die(new SoftError(`отказ: путь выхода совпал с исходником (${src}) — это перезаписало бы сырьё`), USAGE);
}

const ff = (a) => spawnSync("ffmpeg", a, { encoding: "utf8", maxBuffer: 64 << 20 });
const probe = (a) => spawnSync("ffprobe", a, { encoding: "utf8" });

// длительность = МИНИМУМ по потокам: если аудиодорожка короче видео (частый дефект контейнера),
// режем по общей части — иначе на выходе видео-хвост без звука и потоки разной длины.
const streamDurs = probe(["-v", "error", "-show_entries", "stream=duration", "-of", "csv=p=0", src])
  .stdout.split(/\r?\n/).map(Number).filter((n) => Number.isFinite(n) && n > 0);
const fmtDur = Number(probe(["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", src]).stdout.trim());
const dur = streamDurs.length ? Math.min(...streamDurs) : fmtDur;
if (!Number.isFinite(dur) || dur <= 0) die(new SoftError("не удалось прочитать длительность"), USAGE);
const scoped = from !== undefined;
if (to > dur) die(new UsageError("--to: граница за концом входного клипа"), USAGE);
from ??= 0;
to ??= dur;
// fps нужен morph-шву (число вставляемых кадров → секунды) и отчёту
const fpsRaw = probe(["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=r_frame_rate", "-of", "csv=p=0", src]).stdout.trim();
const [fpsN, fpsD] = fpsRaw.split("/").map(Number);
const fps = fpsN && fpsD ? fpsN / fpsD : 25;

// Немой вход сохраняем целиком: искусственная тишина нужна для выхода, пауз по ней не ищем.
let silent;
try { silent = probeMedia(src).audio_codec == null; }
catch (e) { die(new SoftError(e.message), USAGE); }

// громкость -> калибровка порога
const input = scoped ? ["-ss", String(from), "-i", src] : ["-i", src];
// atrim ограничивает вход детектора. Его метки после -ss отсчитываются от начала окна.
const spanFilter = scoped ? `atrim=duration=${to - from},` : "";
function detect(filter) {
  const r = ff([...input, "-af", spanFilter + filter, "-f", "null", "-"]);
  if (r.error || r.signal || r.status !== 0) {
    const why = r.error?.message ?? r.signal ?? `код ${r.status}`;
    die(new SoftError(`ffmpeg ${filter}: ${why}\n${(r.stderr || "").trim().split(/\r?\n/).slice(-5).join("\n")}`), USAGE);
  }
  return r.stderr;
}
const vd = silent ? "" : detect("volumedetect");
const maxVol = silent ? null : Number((vd.match(/max_volume:\s*(-?[\d.]+)/) || [])[1] ?? -3);
const noise = NOISE_OVERRIDE ?? (silent ? null : Math.min(-35, maxVol - 12));

// детект тишины
const sd = silent ? "" : detect(`silencedetect=noise=${noise}dB:d=${MIN}`);
const silences = [];
let curStart = null;
for (const line of sd.split(/\r?\n/)) {
  const s = line.match(/silence_start:\s*(-?[\d.]+)/);
  const e = line.match(/silence_end:\s*([\d.]+)/);
  if (s) curStart = Math.max(0, Number(s[1]));
  if (e && curStart !== null) { silences.push([curStart, Number(e[1])]); curStart = null; }
}
if (curStart !== null) silences.push([curStart, to - from]); // тишина до конца окна

// вырезаемые области = тишина, ужатая на --pad с обоих концов (оставляем воздух)
const seamGuard = SEAM === "none" ? NONE_FADE_S : seamSeconds({ seam: SEAM, fps });
const cuts = silences
  .map(([s, e]) => scoped
    ? [Math.max(from + seamGuard, from + s + PAD), Math.min(to - seamGuard, from + e - PAD)]
    : [s + PAD, e - PAD])
  .filter(([s, e]) => e - s > 0.1);

// keep-окна = дополнение вырезов
const keep = [];
let cursor = 0;
for (const [s, e] of cuts) { if (s > cursor) keep.push([cursor, s]); cursor = Math.max(cursor, e); }
if (cursor < dur) keep.push([cursor, dur]);

const removed = cuts.reduce((a, [s, e]) => a + (e - s), 0);
const kept = keep.reduce((a, [s, e]) => a + (e - s), 0);
const report = {
  source: src, output: outPath, duration: +dur.toFixed(2), max_volume_db: maxVol, noise_db: noise,
  ...(scoped ? { from, to } : {}),
  min_pause_s: MIN, pad_s: PAD,
  keep: keep.map(([start, end]) => [+start.toFixed(3), +end.toFixed(3)]),
  cuts: cuts.length, removed_s: +removed.toFixed(2), kept_s: +kept.toFixed(2),
  removed_pct: +((removed / dur) * 100).toFixed(1),
  seam: SEAM, seams_count: Math.max(0, keep.length - 1), seam_s: +seamSeconds({ seam: SEAM, fps }).toFixed(3), fps,
};
console.log(`тишина: ${silences.length} пауз · вырезаю ${cuts.length} (${report.removed_s}s, ${report.removed_pct}%) · останется ${report.kept_s}s`);

// защита: подозрительно много под нож — это обычно неверный порог, не отдаём молча
if (report.removed_pct > 60) console.warn(`⚠ вырезается ${report.removed_pct}% — вероятно тихий файл/жёсткий порог; проверь --noise (сейчас ${noise}dB)`);
if (!cuts.length) { console.log("вырезать нечего (пауз длиннее --min нет)"); }

// --dry-run — план без записи: отчёт печатается в stdout, файла .jumpcut.json нет (контракт станции, dry_run: plan)
if (DRY) { console.log(JSON.stringify(report, null, 2)); console.log("[dry-run] рендер не выполнен, отчёт не записан"); process.exit(0); }
if (!version) writeFileSync(siblingPath(src, ".jumpcut.json"), JSON.stringify(report, null, 2));
if (!cuts.length && !silent) process.exit(0);

// посегментный trim/atrim + concat: A/V сцеплены В КАЖДОМ сегменте, дрейф не копится
// (select/aselect пакуют потоки врозь → покадровое округление накапливается в рассинхрон).
// граф — lib/jumpcut-graph.mjs (чистая функция под тестом)
// допуск громкости — config/audio.json; sidecar входа (synthetic) и факты входа (кадр, fps, громкость) — ДО рендера:
// битый sidecar не должен стоить рендера. Цель выхода — вход, а не −14: станция громкость не меняет.
let AUDIO, origin, inFacts;
try {
  AUDIO = loadAudioConfig(process.env.VF_AUDIO_CONFIG || AUDIO_CONFIG_PATH);
  origin = inheritSynthetic(src);
  inFacts = measureFile(src, { target: AUDIO });
  if (inFacts.video_codec == null || !(inFacts.fps > 0)) throw new SoftError(`во входе ${src} нет видеопотока — резать нечего`);
} catch (e) { die(e instanceof SoftError ? e : new SoftError(e.message), USAGE); }
if (process.env.VF_AUDIO_CONFIG) console.error(`громкость: допуск ${AUDIO.tolerance} LU из ${AUDIO.path} (VF_AUDIO_CONFIG, не config/audio.json)`);
// synthetic без объявления входа — допущение (false), а не знание: говорим вслух, иначе публикация его не увидит
if (syntheticAdvisory(origin)) console.error(syntheticAdvisory(origin));

function render(workDir) {
  let graph = buildGraph(keep, { seam: SEAM, fps, audioInput: silent ? "1:a" : "0:a" });
  // В режиме отрезка фейды нужны только у внутренних стыков, а края файла остаются как во входе.
  if (scoped && SEAM === "none") {
    graph = graph.replace(/,afade=t=in:[^,;]+(?=,afade=t=out:[^;]+\[a0\];)/, "")
      .replace(new RegExp(`,afade=t=out:[^;]+(?=\\[a${keep.length - 1}\\];)`), "");
  }
  const graphFile = version ? join(workDir, `${version.name}.jumpcut.filter`) : siblingPath(src, ".jumpcut.filter");
  writeFileSync(graphFile, graph);
  // Граф — файлом, не аргументом: на длинной записи он длиннее предела командной строки Windows.
  // `-/filter_complex <файл>` — форма ffmpeg ≥ 7; прежняя -filter_complex_script в 8+ снята
  // Рендер — в черновик: под именем <video>.tight.<ext> лежит только то, что прошло замер.
  const part = version ? join(workDir, basename(draftPath(outPath))) : draftPath(outPath);
  const r = ff([
    "-i", src, ...(silent ? silentAudioInput(dur) : []), "-/filter_complex", graphFile,
    "-map", "[v]", "-map", "[a]",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-c:a", "aac", "-y", part,
  ]);
  rmSync(graphFile, { force: true });
  if (r.status !== 0) { rmSync(part, { force: true }); throw new SoftError(`ffmpeg fail:\n${(r.stderr || "").slice(-600)}`); }

  // замер черновика (ffprobe + громкость, lib/measure.mjs) против ожидаемого; прежний выход прошлого прогона не трогается
  const stale = existsSync(outPath) ? ` (прежний ${basename(outPath)} и его sidecar — от прошлого прогона, этим прогоном не подтверждены)` : "";
  let facts;
  try { facts = measureFile(part, { target: AUDIO }); }
  catch (e) { throw new SoftError(`замер готового ролика не удался (${e.message}) — черновик ${part}${stale}`); }
  const seamDelta = SEAM === "morph" ? report.seams_count * report.seam_s : SEAM === "xfade" ? -report.seams_count * report.seam_s : 0;
  const wantSec = Math.round((kept + seamDelta) * 1000) / 1000;
  const expected = {
    duration_s: { target: wantSec, tolerance: durationTolerance(wantSec, { fps: inFacts.fps, frames: keep.length + 2 }) },
    width: inFacts.width, height: inFacts.height, fps: { target: Number(inFacts.fps.toFixed(3)), tolerance: FPS_TOLERANCE },
    video_codec: "h264", audio_codec: "aac",
    ...(Number.isFinite(inFacts.lufs) ? { lufs: { target: inFacts.lufs, tolerance: AUDIO.tolerance } } : {}),
  };
  const bad = verifyFacts(facts, expected);
  if (bad.length) throw new SoftError(`расхождение с ожидаемым — ${bad.map((b) => b.text).join("; ")} — черновик ${part}${stale}`);

  // sidecar проверяется по схеме ДО переименования: негодный не должен оставить под именем готового ролик без описания
  const sideFile = sidecarPath(outPath);
  const measured = measuredRecord(facts, expected);
  if (version) {
    const sidecar = { ...base, measured, tightened: { from, to, removed_s: report.removed_s } };
    writeFileSync(join(workDir, `${version.name}.jumpcut.json`), JSON.stringify(report, null, 2));
    writeClipVersion(version, { part, sidecar, stage: workDir, assets: [".jumpcut.json"] });
  } else {
    const sidecar = assertSidecar(buildDerivedSidecar({ source: src, ...origin, measured }), { what: `sidecar ${basename(sideFile)}` });
    try { renameSync(part, outPath); }
    catch (e) { throw new SoftError(`черновик ${part} не стал ${basename(outPath)} (${e.message})${stale}`); }
    writeSidecar(sideFile, sidecar);
  }
  console.log(`OK ${outPath} (${dur.toFixed(1)}s -> ${facts.duration_s.toFixed(1)}s) + отчёт .jumpcut.json + sidecar ${basename(sideFile)}`);
}

try {
  if (version) withClipVersionStage(version, render);
  else render();
} catch (e) { die(e, USAGE); }
