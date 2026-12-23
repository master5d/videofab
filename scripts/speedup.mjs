// speedup.mjs — станция «темп»
//
// usage:
//   node scripts/speedup.mjs <video> --factor 1.25               -> <video>.x1.25.<ext>
//   node scripts/speedup.mjs <video> --target 88 [--fixed 2]     factor считается из длительности
//   node scripts/speedup.mjs <video> --target 88 --dry-run       только расчёт
//   node scripts/speedup.mjs <video> --ramp 1-3:0.5 --freeze 2:1  -> <video>.ramp.<ext>
// Правило автора: минимум скорости совпадает с пиком действия. Точку выбирает монтажёр.
import { spawnSync } from "node:child_process";
import { silentAudioInput } from "./lib/media.mjs";
import { existsSync, renameSync, rmSync } from "node:fs";
import { basename, parse, join, resolve } from "node:path";
import { num, die, UsageError, SoftError } from "./lib/args.mjs";
import { parseStation } from "./lib/contract.mjs";
import {
  speedGraph, planTiming, timingGraph, factorForTarget, MAX_SPEECH_FACTOR,
  speechCeilingMessage, streamDurationFindings,
} from "./lib/speed-graph.mjs";
import { EXIT } from "./lib/exit-codes.mjs";
import { measureFile, verifyFacts, durationTolerance, measuredRecord, draftPath, FPS_TOLERANCE } from "./lib/measure.mjs";
import { loadAudioConfig, AUDIO_CONFIG_PATH } from "./lib/loudnorm.mjs";
import { assertSidecar, writeSidecar, buildDerivedSidecar, inheritSynthetic, syntheticAdvisory, sidecarPath } from "./lib/sidecar.mjs";

const CONTRACT = {
  station: "speedup",
  title: "темп «как в Reels» (после jumpcut): видео setpts, звук atempo; цель недостижима — rc 4 и «сколько секунд речи резать»",
  usage: "usage: node scripts/speedup.mjs <video> (--factor 1.25 | --target <sec> [--fixed <sec>] | --ramp <от-до:множитель,…> [--freeze <t:N>] | --freeze <t:N>) [--max 1.5] [--dry-run]",
  kind: "oneshot",
  inputs: [
    { name: "video", kind: "file", required: true, description: "запись после jumpcut; sidecar входа <video>.json, если он есть, отдаёт synthetic выходу" },
    { name: "VF_AUDIO_CONFIG", kind: "env", required: false, description: "другой файл с допуском громкости вместо config/audio.json (объявляется в stderr)" },
  ],
  outputs: [
    { name: "ролик", kind: "file", path: "<video>.x<factor>.<ext>", description: "Для --ramp или --freeze: <video>.ramp.<ext>. До сверки замера файл имеет суффикс .part перед расширением." },
    { name: "sidecar", kind: "file", path: "<video>.x<factor>.json", description: "Для --ramp или --freeze: <video>.ramp.json. Synthetic, источник и замер выхода (длительность, размер, fps, кодеки, LUFS, true peak) с verified." },
  ],
  flags: [
    { name: "factor", type: "number", description: "множитель темпа; выше потолка --max — отказ кодом 2" },
    { name: "target", type: "number", description: "целевая длительность, с: множитель считается из длительности" },
    { name: "fixed", type: "number", default: 0, description: "секунды, не подлежащие ускорению (карточка в хвосте)" },
    { name: "ramp", type: "string", description: "отрезки от-до:множитель через запятую во времени исходника, вне отрезков скорость 1. Минимум скорости совпадает с пиком действия." },
    { name: "freeze", type: "string", description: "t:N вставляет стоп-кадр в точке t исходника на N секунд с тишиной (0 < N ≤ 10)" },
    { name: "max", type: "number", default: MAX_SPEECH_FACTOR, description: "потолок скорости речи" },
    { name: "dry-run", type: "boolean", description: "только расчёт: без рендера и без записи файлов" },
  ],
  exit_codes: [0, 1, 2, 4],
  timeout_s: null,
  dry_run: "plan",
  dry_run_example: { args: ["{media}", "--factor", "1.25", "--dry-run"], expect: "×1\\.25" },
};
const USAGE = CONTRACT.usage;

let flags, positionals, factor, maxF, target, fixed, dry, edit;
try {
  ({ flags, positionals } = parseStation(CONTRACT));
  if (!positionals[0]) throw new UsageError("нужен путь к видео");
  edit = flags.ramp !== undefined || flags.freeze !== undefined;
  if (edit && [flags.factor, flags.target, flags.fixed].some((value) => value !== undefined)) {
    throw new UsageError("--ramp и --freeze несовместимы с --factor, --target и --fixed");
  }
  if (!edit && flags.factor === undefined && flags.target === undefined) throw new UsageError("нужен --factor, --target, --ramp или --freeze");
  maxF = num(flags, "max", MAX_SPEECH_FACTOR);
  target = num(flags, "target", null);
  fixed = num(flags, "fixed", 0);
  factor = num(flags, "factor", null);
  dry = Boolean(flags["dry-run"]);
} catch (e) { die(e, USAGE); }

const src = positionals[0];
if (!existsSync(src)) die(new SoftError(`нет файла: ${src}`), USAGE);

const probe = (a) => spawnSync("ffprobe", a, { encoding: "utf8" });
const dur = Number(probe(["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", src]).stdout?.trim());
if (!Number.isFinite(dur) || dur <= 0) die(new SoftError("не удалось прочитать длительность"), USAGE);

let timing;
if (edit) {
  try { timing = planTiming(dur, flags.ramp, flags.freeze, maxF); }
  catch (e) {
    if (e.code === "SPEECH_CEILING") die(new SoftError(e.message, { exitCode: EXIT.USAGE }), USAGE);
    die(new UsageError(e.message), USAGE);
  }
} else if (factor === null) {
  const r = factorForTarget({ srcSec: dur, targetSec: target, fixedSec: fixed, maxFactor: maxF });
  if (r.status === "over") {
    die(new SoftError(`не влезает: ${dur.toFixed(1)} с → окно ${r.room.toFixed(1)} с даже при ×${maxF}; резать текст ещё на ~${r.need.toFixed(1)} с исходной речи (решение владельца, rc ${EXIT.HUMAN})`,
      { exitCode: EXIT.HUMAN }), USAGE);
  }
  factor = r.factor;
} else if (factor > maxF) {
  // ошибка вызова (код 2), но без usage-простыни: usage не помогает, нужно поднять --max осознанно
  die(new SoftError(speechCeilingMessage(factor, maxF), { exitCode: EXIT.USAGE }), USAGE);
}

const outSec = timing?.duration ?? dur / factor;
const { dir, name, ext } = parse(src);
const suffix = timing ? "ramp" : `x${factor.toFixed(2)}`;
const outPath = join(dir, `${name}.${suffix}${ext || ".mp4"}`);
if (resolve(outPath) === resolve(src)) die(new SoftError("отказ: путь выхода совпал с исходником"), USAGE);

if (timing) {
  console.log(`${src}: ${dur} с → ${Number(outSec.toFixed(6))} с`);
  for (const piece of timing.pieces) {
    const label = piece.at === undefined ? `${piece.start}–${piece.end} с ×${piece.factor}` : `стоп-кадр в ${piece.at} с`;
    console.log(`  ${label} → ${Number(piece.duration.toFixed(6))} с`);
  }
} else {
  console.log(`${src}: ${dur.toFixed(1)} с → ×${factor.toFixed(2)} → ${outSec.toFixed(1)} с${target !== null ? ` (цель ${target} с, фикс ${fixed} с)` : ""}`);
}
if (dry) process.exit(0);

// допуск громкости — config/audio.json; sidecar входа (synthetic) и факты входа (кадр, fps, громкость) — ДО рендера:
// битый sidecar не должен стоить рендера. Цель выхода — вход, а не −14: темп громкость не меняет.
let AUDIO, origin, inFacts;
try {
  AUDIO = loadAudioConfig(process.env.VF_AUDIO_CONFIG || AUDIO_CONFIG_PATH);
  origin = inheritSynthetic(src);
  inFacts = measureFile(src, { target: AUDIO });
  if (inFacts.video_codec == null || !(inFacts.fps > 0)) throw new SoftError(`во входе ${src} нет видеопотока — ускорять нечего`);
} catch (e) { die(e instanceof SoftError ? e : new SoftError(e.message), USAGE); }
if (process.env.VF_AUDIO_CONFIG) console.error(`громкость: допуск ${AUDIO.tolerance} LU из ${AUDIO.path} (VF_AUDIO_CONFIG, не config/audio.json)`);
// synthetic без объявления входа — допущение (false), а не знание: говорим вслух, иначе публикация его не увидит
if (syntheticAdvisory(origin)) console.error(syntheticAdvisory(origin));

// рендер — в черновик: под именем <video>.x<factor>.<ext> лежит только то, что прошло замер
const part = draftPath(outPath);
const silent = inFacts.audio_codec == null;
const audio = { audioInput: silent ? "1:a" : "0:a", silent };
const graph = timing ? timingGraph(timing, { fps: inFacts.fps, ...audio }) : speedGraph(factor, audio);
const r = spawnSync("ffmpeg", ["-y", "-i", src, ...(silent ? silentAudioInput(outSec) : []),
  "-filter_complex", graph, "-map", "[v]", "-map", "[a]",
  "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", part],
  { encoding: "utf8", maxBuffer: 64 << 20 });
// код ffmpeg в таблицу кодов выхода не входит: наружу — 1 («провал»), статус ffmpeg — в тексте
if (r.status !== 0) { rmSync(part, { force: true }); die(new SoftError(`ffmpeg rc ${r.status ?? "сигнал"}:\n${(r.stderr ?? r.error?.message ?? "").split(/\r?\n/).slice(-25).join("\n")}`), USAGE); }

// замер черновика (ffprobe + громкость, lib/measure.mjs) против ожидаемого; прежний выход прошлого прогона не трогается
const stale = existsSync(outPath) ? ` (прежний ${basename(outPath)} и его sidecar — от прошлого прогона, этим прогоном не подтверждены)` : "";
let facts;
try { facts = measureFile(part, { target: AUDIO }); }
catch (e) { die(new SoftError(`замер готового ролика не удался (${e.message}) — черновик ${part}${stale}`), USAGE); }
const wantSec = timing ? outSec : Math.round(outSec * 1000) / 1000;
const expected = {
  duration_s: { target: wantSec, tolerance: timing ? 1 / inFacts.fps : durationTolerance(wantSec, { fps: inFacts.fps }) },
  width: inFacts.width, height: inFacts.height, fps: { target: Number(inFacts.fps.toFixed(3)), tolerance: FPS_TOLERANCE },
  video_codec: "h264", audio_codec: "aac",
  // Растяжение разных участков и вставка тишины меняют интегральную громкость программы.
  ...(!timing && Number.isFinite(inFacts.lufs) ? { lufs: { target: inFacts.lufs, tolerance: AUDIO.tolerance } } : {}),
};
const bad = verifyFacts(facts, expected);
if (timing) {
  try {
    const result = probe(["-v", "error", "-show_entries", "stream=codec_type,duration", "-of", "json", part]);
    if (result.status !== 0) throw new Error(result.error?.message ?? result.stderr.trim());
    const { streams } = JSON.parse(result.stdout);
    bad.push(...streamDurationFindings(streams, wantSec, inFacts.fps).map((text) => ({ text })));
  } catch (e) {
    bad.push({ text: `замер длительностей потоков не удался (${e.message})` });
  }
}
if (bad.length) die(new SoftError(`расхождение с ожидаемым — ${bad.map((b) => b.text).join("; ")} — черновик ${part}${stale}`), USAGE);

// sidecar проверяется по схеме ДО переименования: негодный не должен оставить под именем готового ролик без описания
const sideFile = sidecarPath(outPath);
let sidecar;
try { sidecar = assertSidecar(buildDerivedSidecar({ source: src, ...origin, measured: measuredRecord(facts, expected) }), { what: `sidecar ${basename(sideFile)}` }); }
catch (e) { die(e, USAGE); }
try { renameSync(part, outPath); }
catch (e) { die(new SoftError(`черновик ${part} не стал ${basename(outPath)} (${e.message})${stale}`), USAGE); }
writeSidecar(sideFile, sidecar);
console.log(`sidecar ${basename(sideFile)}`);
console.log(`→ ${outPath}`);
