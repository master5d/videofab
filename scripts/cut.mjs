// cut.mjs — станция 3 клип-станка: segments.json + исходник -> клипы 9:16 с вшитыми субтитрами
// usage: node scripts/cut.mjs <out/<name>/segments.json> <source-video>
//        [--min-score 55] [--no-subs] [--subs-band] [--hook-place] [--layout auto|crop|fit|split|none] [--split-auto] [--no-crop] [--no-hook] [--hook-dur 2.5] [--hook-behind]
//        [--follow] [--no-cta] [--cta-dur 3] [--source-unit <метка>] [--dry-run]
// --layout — раскладка в 9:16 (lib/clip-layout.mjs): auto (дефолт) берёт отметки кадров из curate --video —
//   нет лица + текст на экране → fit (кадр целиком на размытом фоне); лицо с позицией (speaker_x) → окно 9:16
//   за спикером, а если он ходит шире окна — fit; без отметок — центральный кроп.
//   --no-crop = --layout none (прежний флаг, кадр как есть).
// ffmpeg обязан быть в PATH.
//
// Громкость: цель config/audio.json (−14 LUFS, TP −1, LRA 11), два прохода loudnorm —
//   замер отрезка lib/measure.mjs → второй проход с measured_* и linear=true (lib/loudnorm.mjs) → повторный
//   замер готового клипа той же функцией. Расхождение дальше tolerance_lu — FAIL, rc 1, клип остаётся
//   черновиком clip-NN.part.mp4 без sidecar (прежний clip-NN.mp4 прошлого прогона не трогается — строка FAIL
//   об этом говорит). Режим второго прохода (linear / dynamic) — из отчёта самого ffmpeg, тем же разбором
//   lib/measure.mjs; он в sidecar (loudness.mode), а уход в dynamic — строка в stderr с причиной. Нет дорожки
//   или тишина — рендер без нормализации, строка «НЕТ ЗВУКА» / «ТИШИНА» в stderr и loudness.skipped в sidecar.
//   VF_AUDIO_CONFIG — другой файл цели (стенд tests/cut-e2e.test.mjs), подмена объявляется в stderr.
//
// Замер готового клипа: после рендера ffprobe и тот же замер громкости (lib/measure.mjs) по черновику
//   сверяются с ожидаемым станции — длительность end−start, размер (1080×1920, при --layout none — исходника), fps исходника,
//   h264, aac (звук в исходнике есть) и, если нормализовали, LUFS цели ± tolerance_lu. Расхождение — FAIL с именем поля,
//   rc 1, клип остаётся черновиком без sidecar; сошлось — замер лежит в sidecar (measured, verified: true) рядом с loudness.
//   True peak пишется в sidecar, а выше TP цели + tolerance_lu — предупреждение «ПИК» в stderr: в вердикт он не входит,
//   потому что станция его не обещает.
//
// Ритм повторов кадров: запись 25 к/с, растянутая до 29,97 повтором каждого шестого кадра («5+1»),
//   идёт рывками в 5 Гц — заметно там, где в кадре движение. --decimate auto (дефолт) перед рендером мерит исходник (четыре окна
//   по 6 с: повторы через равные интервалы в шесть кадров) и при «5+1» ставит в начало цепочки decimate=cycle=6: клипы выходят
//   25000/1001 ≈ 24,975 к/с без повторов, и замер готового клипа ждёт тот же fps. off — как прежде (fps исходника); on —
//   выбрасывать без замера. Замер не удался — строка CADENCE в stderr, клипы режутся как прежде.
//
// Выход на час: станция печатает строку «выход: клипов не ниже --min-score N: …· M в час» — сколько клипов
//   выше порога даёт час исходника (lib/yield.mjs; длина исходника — ffprobe). Печатается и при отказе «все клипы ниже порога».
//
// --dry-run (plan): клипы после отсева по score и аргументы ffmpeg каждого — в stdout; ни рендера, ни файлов (ни clips/, ни
//   .srt, ни .ass, ни sidecar). Первый проход громкости — замер отрезка ffmpeg-ом — в плане не гонится: в -af стоит
//   пометка, а настоящий фильтр строится на рендере. Исходник читается ffprobe: нет файла — rc 1, как при рендере.
//
// Замечания владельца: verdicts.json рядом с segments.json несёт замечания {t, text} к клипам; перед
//   каждым рендерящимся клипом (и в --dry-run, под его заголовком) станция печатает строку «замечание clip-NN [начало–конец с] t=… с:
//   текст» на каждое (lib/verdicts.mjs). Это задача АГЕНТУ, который перегенерирует клип: станок замечания не исполняет — ни титры,
//   ни аргументы ffmpeg от них не меняются. Файл не прочитался — «WARN замечания не прочитаны» в stderr, клипы режутся.
//
// Контракты по схеме: segments.json на входе проверяется ДО рендера — не JSON или не по
// схеме segments → rc 2, ни ffmpeg, ни каталога clips/. Sidecar клипа собирает и пишет lib/sidecar.mjs (одна дверь, схема
// sidecar, вид clip): негодный sidecar проверяется до того, как черновик станет clip-NN.mp4, и роняет станцию кодом 2.
import { readFileSync, writeFileSync, mkdirSync, renameSync, existsSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { num, str, die, UsageError, SoftError } from "./lib/args.mjs";
import { parseStation } from "./lib/contract.mjs";
import { readJsonChecked } from "./lib/schema.mjs";
import { buildClipSidecar, assertSidecar, readSidecar, sidecarPath, writeSidecar } from "./lib/sidecar.mjs";
import { assertCutBase, planClipVersion, withClipVersionStage, writeClipVersion } from "./lib/clip-versions.mjs";
import { hookAss, ctaText, ctaWindow, ctaAss, CTA_DUR_S } from "./lib/titles.mjs";
import { isWeak, clipYield, yieldLine } from "./lib/yield.mjs";
import { silentAudioInput, srtTime } from "./lib/media.mjs";
import { chooseHookTop, DEFAULT_HOOK_TOP, outputHeadBoxes } from "./lib/hook-place.mjs";
import { DEFAULT_HOOK_WINDOW_S, frameTimes, hookWindow } from "./lib/frames.mjs";
import { LAYOUTS, SPLIT_SEAM_Y, layoutFilter, promoteFit, speakerFaces, speakerWalks, splitCondition, splitHeadBoxes, splitWindows, windowFrac } from "./lib/clip-layout.mjs";
import { faceCenterX, faceDetectorStatus, FaceDetectorError, FaceDetectorUnavailable, largestFace, trackFaces } from "./lib/face-local.mjs";
import { FOLLOW, multiFaceShare, planFollow, windowCenterAt } from "./lib/follow-path.mjs";
import { hookBehindGraph, renderSubjectMask, subjectMaskStatus } from "./lib/subject-mask.mjs";
import { measureLoudness, parseLoudnormReport, MeasureError, probeMedia, measureFile, verifyFacts, durationTolerance, measuredRecord, peakAdvisory, FPS_TOLERANCE } from "./lib/measure.mjs";
import { checkClip, checkSource, cutLayout, formatFinding, PRECHECK_BYPASS, probeCutAspect, probeCutSource, requireClean } from "./lib/precheck.mjs";
import { loadAudioConfig, secondPassFilter, linearBlocker, AUDIO_CONFIG_PATH } from "./lib/loudnorm.mjs";
import { noteReport } from "./lib/verdicts.mjs";
import { loadVocab, matchVocab, maskVocab } from "./lib/vocab.mjs";
import { readWords } from "./lib/words.mjs";
import { readRights } from "./lib/rights.mjs";
import { labelsFor, readClipMeta } from "./lib/clip-labels.mjs";
import { labelSpeakers, mouthActivity, normalizeBySpeaker, planSpeakerCuts } from "./lib/speaker-cut.mjs";
import { accentTimes, envelope, PUNCH_AMOUNT, zoomExpr } from "./lib/punch-in.mjs";
import { findWord } from "./lib/word-cue.mjs";
import { CADENCE, decimateFilter, decimatedFps, probeCadence } from "./lib/cadence.mjs";

const CONTRACT = {
  station: "cut",
  title: "станция 3 клип-станка: segments.json + исходник → клипы 9:16 с субтитрами, хук-титром и громкостью −14 LUFS",
  usage: "usage: node scripts/cut.mjs <segments.json> <source-video> [--only NN [--start S] [--end E] [--crop-x X] [--new-version]] [--min-score 55] [--no-subs] [--subs-band] [--hook-place] [--layout auto|crop|fit|split|none] [--split-auto] [--speaker-cut] [--follow] [--punch-in] [--punch-words <слово,слово,…>] [--decimate auto|off|on] [--no-crop] [--no-hook] [--hook-dur 2.5] [--hook-behind] [--no-cta] [--cta-dur 3] [--source-unit <метка>] [--vocab <словарь> [--mask-audio]] [--no-precheck] [--dry-run]",
  kind: "oneshot",
  inputs: [
    { name: "segments.json", kind: "file", required: true, description: "кандидаты от curate; рядом ищется transcript.json для субтитров; поле cta клипа — текст призыва из исходных данных" },
    { name: "words.json", kind: "file", required: false, description: "пословные метки рядом с segments.json для --mask-audio, --speaker-cut и --punch-words" },
    { name: "rights.json", kind: "file", required: false, description: "вид и источник прав на исходник, рядом с segments.json" },
    { name: "clip-meta.json", kind: "file", required: false, description: "файл подписи с видом призыва, рядом с segments.json" },
    { name: "source-video", kind: "file", required: true, description: "исходная запись" },
    { name: "verdicts.json", kind: "file", required: false, description: "рядом с segments.json: замечания владельца к клипам; станция печатает их строкой на замечание (агенту), не исполняет" },
    { name: "VF_AUDIO_CONFIG", kind: "env", required: false, description: "другой файл цели громкости вместо config/audio.json (объявляется в stderr)" },
  ],
  outputs: [
    { name: "клип", kind: "file", path: "<segments dir>/clips/clip-NN.mp4", description: "clip-NN.mp4 (NN — позиция в исходном segments.json) и sidecar; при --new-version имя clip-NN-vK" },
    { name: "титры", kind: "file", path: "<segments dir>/clips/", description: "clip-NN.srt, clip-NN-hook.ass и (только при поле cta у клипа) clip-NN-cta.ass; при --dry-run не пишутся" },
  ],
  flags: [
    { name: "only", type: "number", description: "номер клипа в исходном segments.json (с единицы)" },
    { name: "start", type: "number", description: "начало в секундах исходника, с --only" },
    { name: "end", type: "number", description: "конец в секундах исходника, с --only" },
    { name: "crop-x", type: "number", description: "центр окна 9:16, с --only и --layout crop" },
    { name: "new-version", type: "boolean", description: "записать следующую версию выбранного клипа рядом" },
    { name: "vocab", type: "string", description: "имя или путь словаря для маски в субтитрах" },
    { name: "mask-audio", type: "boolean", description: "со словарём глушить совпадения по отметкам words.json рядом с segments.json" },
    { name: "dry-run", type: "boolean", description: "план без рендера и без записи: клипы после отсева по --min-score и аргументы ffmpeg в stdout" },
    { name: "min-score", type: "number", default: 55, description: "anti-slop: клипы ниже порога не рендерятся; 0 — рендерить всё" },
    { name: "subs-band", type: "boolean", description: "убрать полосу исходника по отметкам curate --subs-band" },
    { name: "hook-place", type: "boolean", description: "выбрать высоту хука по отметкам curate --hook-place" },
    { name: "no-subs", type: "boolean", description: "без вшитых субтитров" },
    { name: "layout", type: "enum", default: "auto", values: LAYOUTS, description: "раскладка в 9:16" },
    { name: "split-auto", type: "boolean", description: "в auto заменить fit на split, если в половине проб вместе видны два лица" },
    { name: "speaker-cut", type: "boolean", description: "в раскладке crop менять окно на границах слов по активности и диаризации" },
    { name: "follow", type: "boolean", description: "камера за лицом: окно 9:16 по времени по локальному детектору; нужен --layout crop или auto" },
    { name: "punch-in", type: "boolean", description: "наезд на акцентах огибающей звука в crop или none" },
    { name: "punch-words", type: "string", description: "наезд на первых вхождениях слов через запятую вместо огибающей" },
    { name: "decimate", type: "enum", default: "auto", values: ["auto", "off", "on"], description: "выбрасывать повторы кадров ритма «5+1» (25 к/с на 29,97): auto — по замеру исходника, off — нет, on — всегда" },
    { name: "no-crop", type: "boolean", description: "то же, что --layout none: кадр как есть" },
    { name: "no-precheck", type: "boolean", description: "пропустить предполётную проверку композиции" },
    { name: "no-hook", type: "boolean", description: "без хук-титра" },
    { name: "hook-dur", type: "number", default: DEFAULT_HOOK_WINDOW_S, description: "длительность хук-титра, с" },
    { name: "hook-behind", type: "boolean", description: "хук-титр за субъектом: маска человека (scripts/subject-mask.py) кладёт его поверх хука; без маски — хук поверх кадра и предупреждение HOOK_BEHIND" },
    { name: "no-cta", type: "boolean", description: "без CTA-титра, даже если у клипа есть поле cta" },
    { name: "source-unit", type: "string", description: "метка урока для всех выбранных клипов, сильнее source_unit из segments.json" },
    { name: "cta-dur", type: "number", default: CTA_DUR_S, description: "сколько последних секунд клипа держится CTA-титр, с" },
  ],
  exit_codes: [0, 1, 2, 3],
  timeout_s: null,
  dry_run: "plan",
  dry_run_example: { args: ["{fixture}/segments.json", "{media}", "--dry-run"], expect: "\\[dry-run\\] рендер не выполнен" },
};
const USAGE = CONTRACT.usage;

let flags, positionals;
try {
  ({ flags, positionals } = parseStation(CONTRACT));
} catch (e) { die(e, USAGE); }

const [segFile, source] = positionals;
if (!segFile || !source) die(new UsageError("нужны segments.json и исходное видео"), USAGE);
let vocab, words, rights, wordsError;
const wordsPath = join(dirname(segFile), "words.json");
const punchWords = flags["punch-words"]?.split(",").map((word) => word.trim()).filter(Boolean);
const punchEnabled = flags["punch-in"] || punchWords !== undefined;
try {
  rights = readRights(join(dirname(segFile), "rights.json"));
  if (flags.vocab !== undefined) vocab = loadVocab(flags.vocab);
  if (vocab && flags["mask-audio"] && existsSync(wordsPath)) words = readWords(wordsPath);
} catch (e) { die(e, USAGE); }
if ((flags["speaker-cut"] || punchWords) && !words && existsSync(wordsPath)) {
  try { words = readWords(wordsPath); } catch (e) { wordsError = e.message; }
}
const SUBS = !flags["no-subs"];
const LAYOUT = flags["no-crop"] ? "none" : str(flags, "layout", "auto");
if (!LAYOUTS.includes(LAYOUT)) die(new UsageError(`--layout ${LAYOUT}: есть ${LAYOUTS.join(", ")}`), USAGE);
const cameraOverride = ["crop-x", "speaker-cut", "no-crop", "layout"].find((key) => flags[key] !== undefined && flags[key] !== false);
if (flags.follow && ((cameraOverride && cameraOverride !== "layout") || !["crop", "auto"].includes(LAYOUT))) {
  die(new UsageError(`--follow несовместим с --${cameraOverride}${cameraOverride === "layout" ? " " + LAYOUT : ""}`), USAGE);
}
const HOOK = !flags["no-hook"]; // вжигать хук-титр (удержание, паттерн OpusClip)
const HOOK_DUR = num(flags, "hook-dur", DEFAULT_HOOK_WINDOW_S);
const TRIM_BAND = SUBS && flags["subs-band"];
const PLACE_HOOK = HOOK && flags["hook-place"];
const HOOK_BEHIND = HOOK && Boolean(flags["hook-behind"]);
const MIN_SCORE = num(flags, "min-score", 55);
const DRY = Boolean(flags["dry-run"]);
let ONLY, START, END, CROP_X;
try {
  ONLY = num(flags, "only");
  START = num(flags, "start");
  END = num(flags, "end");
  CROP_X = num(flags, "crop-x");
} catch (e) { die(e, USAGE); }
const NEW_VERSION = Boolean(flags["new-version"]);
if (ONLY === undefined && (START !== undefined || END !== undefined || CROP_X !== undefined || NEW_VERSION)) {
  die(new UsageError("--start, --end, --crop-x и --new-version требуют --only"), USAGE);
}
const versionCropX = NEW_VERSION && CROP_X !== undefined && flags.layout === undefined && !flags["no-crop"];
if (CROP_X !== undefined && LAYOUT !== "crop" && !versionCropX) die(new UsageError("--crop-x требует --layout crop"), USAGE);
const CTA = !flags["no-cta"];
let CTA_DUR;
try {
  CTA_DUR = num(flags, "cta-dur", CTA_DUR_S);
  if (!(CTA_DUR > 0)) throw new UsageError(`--cta-dur ${CTA_DUR}: нужно положительное число секунд`);
} catch (e) { die(e, USAGE); }

let AUDIO;
try { AUDIO = loadAudioConfig(process.env.VF_AUDIO_CONFIG || AUDIO_CONFIG_PATH); }
catch (e) { die(new SoftError(e.message), USAGE); }
if (process.env.VF_AUDIO_CONFIG) {
  console.error(`громкость: цель ${AUDIO.I} LUFS ± ${AUDIO.tolerance} LU из ${AUDIO.path} (VF_AUDIO_CONFIG, не config/audio.json)`);
}

// титры ASS (хук и призыв вверху — призыв ниже хука, субтитры внизу; кириллица) — lib/titles.mjs

let all;
try { all = readJsonChecked(segFile, "segments").clips; } catch (e) { die(e, USAGE); }
const selected = ONLY === undefined ? null : all[ONLY - 1];
if (ONLY !== undefined && (!Number.isSafeInteger(ONLY) || !selected)) {
  die(new UsageError("--only: номер вне диапазона клипов segments.json"), USAGE);
}
if (selected && isWeak(selected, MIN_SCORE)) die(new UsageError("--only: клип ниже --min-score"), USAGE);
if (!all.length) { console.error("no clips in segments.json"); process.exit(1); }

// anti-slop: отсев ДО рендера, а не после; правило порога — lib/yield.mjs, одно со счётом выхода на час
const weak = all.filter((c) => isWeak(c, MIN_SCORE));
const clips = selected ? [selected] : all.filter((c) => !weak.includes(c));
const nameOf = (c) => `clip-${String(all.indexOf(c) + 1).padStart(2, "0")}`;
const clipLabels = new Map();
try {
  const meta = readClipMeta(dirname(segFile));
  for (const clip of clips) {
    clipLabels.set(clip, labelsFor({ id: nameOf(clip), clip, meta, sourceUnitFlag: flags["source-unit"] }));
  }
} catch (e) { die(e, USAGE); }
if (weak.length) {
  console.log(`anti-slop: ${weak.length} клип(ов) ниже порога ${MIN_SCORE} не рендерим (--min-score 0 = рендерить всё)`);
  for (const c of weak) console.log(`  skip score ${c.score} · ${String(c.title ?? "").slice(0, 50)}`);
}

// факты исходника — ожидания к готовому клипу: fps, размер при --layout none, есть ли звук. Не прочитался —
// резать нечего: проверять результат было бы не против чего. Длина записи нужна и строке «выход на час»: она печатается
// до отказа «все клипы ниже порога» — 0 в час и есть ответ пробы, что материала мало
let srcFacts = null, srcError = null;
const precheck = !flags["no-precheck"];
if (!precheck) console.error(PRECHECK_BYPASS);
try { srcFacts = (precheck ? probeCutSource : probeMedia)(resolve(source)); } catch (e) { srcError = e; }
console.log(yieldLine(clipYield({ clips: all, minScore: MIN_SCORE, sourceSeconds: srcFacts?.duration_s })));
if (!clips.length) { console.error(`все клипы ниже порога --min-score ${MIN_SCORE}`); process.exit(1); }
if (srcError) die(precheck ? srcError : new SoftError(`исходник ${source}: ${srcError.message}`), USAGE);
if (precheck) {
  try { requireClean(checkSource(srcFacts, source)); } catch (e) { die(e, USAGE); }
}
if (srcFacts.video_codec == null || !(srcFacts.fps > 0)) die(new SoftError(`в исходнике ${source} нет видеопотока — резать нечего`), USAGE);

// Ритм «5+1»: мерим исходник один раз на запуск, решение одно на все клипы (клипы одной записи не должны выйти с разным fps).
// Не смогли измерить — не молчим: «проверено, чисто» и «не проверено» различимы (строка CADENCE в stderr есть только во втором).
let decimate = false;
if (flags.decimate === "on") {
  decimate = true;
  console.log("ритм кадров: --decimate on — повторы выбрасываются без замера");
} else if (flags.decimate !== "off") {
  try {
    const found = probeCadence(resolve(source), srcFacts.duration_s);
    decimate = found.pulldown;
    if (decimate) {
      console.log(`ритм кадров: «5+1» (повторов в окнах ${found.dups}, через кратное шести число кадров — ${Math.round(found.aligned * 100)}%) — повторы выбрасываются (${decimateFilter(CADENCE.cycle)}), клипы выйдут ${decimatedFps(srcFacts.fps).toFixed(3)} к/с вместо ${srcFacts.fps.toFixed(3)}`);
    }
  } catch (e) { console.error(`CADENCE: ритм кадров не проверен (${e.message}) — повторы не выбрасываются`); }
}
const outFps = decimate ? decimatedFps(srcFacts.fps) : srcFacts.fps;

const outDir = join(dirname(segFile), "clips");
// Имя клипа = позиция в исходном segments.json, даже после отсева по score.
let version, base;
try {
  if (NEW_VERSION) {
    version = planClipVersion(outDir, nameOf(selected));
    base = readSidecar(sidecarPath(version.base.path));
    assertCutBase(base);
    for (const field of ["source", "start", "end", "layout"]) {
      if (!Object.hasOwn(base, field)) throw new UsageError(`нет поля ${field} в sidecar версии-основы`);
    }
  }
} catch (e) {
  die(e.code === "ENOENT" ? new UsageError(`нет sidecar версии-основы: ${e.path}`) : e, USAGE);
}
const layoutMode = base && flags.layout === undefined && !flags["no-crop"] ? base.layout : LAYOUT;
if (versionCropX && !(base?.follow && layoutMode === "crop")) die(new UsageError("--crop-x требует --layout crop"), USAGE);
const followEnabled = flags.follow ?? Boolean(base?.follow && !cameraOverride);

// транскрипт лежит рядом с segments.json — из него режем субтитры клипа
let tSegments = [];
try { tSegments = JSON.parse(readFileSync(join(dirname(segFile), "transcript.json"), "utf8")).segments; } catch {}

// Пропорции нужны для портретного auto и окна за спикером. ffprobe не ответил —
// громко и по-старому: позицию спикера не используем, кроп по центру (советующий слой, правило 9)
let aspect = null;
const needAspect = followEnabled || layoutMode === "auto" || layoutMode === "split" || (layoutMode === "none" && punchEnabled) ||
  (layoutMode === "crop" && (flags["speaker-cut"] || clips.some((c) => c.frames?.speaker_x?.length)));
if (needAspect) {
  try { aspect = probeCutAspect(source); }
  catch (e) { console.error(`ASPECT_UNKNOWN: ${e.message} — окно за спикером выключено, кроп по центру`); }
}

// замечания владельца к клипам, которые пойдут в рендер: читаются один раз, печатаются при своём клипе (printNotes ниже);
// не прочитались — громко и дальше, замечаний нет — молча
const noteRep = noteReport(join(dirname(segFile), "verdicts.json"), { only: new Set(clips.map(nameOf)), clips: all });
if (noteRep.error) console.error(`WARN замечания не прочитаны: ${noteRep.error} — клипы режутся без них`);
const printNotes = (name) => { for (const l of noteRep.byClip.get(name) ?? []) console.log(l); };

// рендер пишет stderr на уровне info (там отчёт loudnorm второго прохода) с меткой уровня; наружу,
// как при прежнем -loglevel error, идут только ошибки
const FFMPEG_ERR = /\[(error|fatal|panic)\] /;
const ffmpegErrors = (stderr) => String(stderr ?? "").split(/\r?\n/).filter((l) => FFMPEG_ERR.test(l));
// FAIL не удаляет и не переименовывает прежний клип: смотровая и select адресуют clip-NN.mp4 по имени
const stale = (name) => (existsSync(join(outDir, `${name}.mp4`))
  ? ` (прежний ${name}.mp4 и его sidecar — от прошлого прогона, этим прогоном не подтверждены)` : "");

// plan --dry-run: вместо второго прохода loudnorm — пометка (первый проход гонит ffmpeg по отрезку, в плане его нет)
const AF_PLAN = `<второй проход нормализации под ${AUDIO.I} LUFS по замеру отрезка — строится на рендере>,aresample=48000`;
const humanSeconds = (c) => `${c.start}-${c.end}s`;

// Запас на переносы Georgia 66 в области ASS шириной 940 px (поля по 70 px).
function estimateHookHeight(text) {
  return String(text).split(/\\N/).reduce((height, line) => height + 80 * Math.max(1, Math.ceil([...line].length / 18)), 0);
}

// Сохраняем титр в верхнем окне, даже если длинный текст переносится ниже шва.
function clipSplitTitle(ass, seamY) {
  return seamY == null ? ass : ass.replace(/^(Dialogue: [^\n]*?,,0,0,\d+,,)/m,
    (_, prefix) => `${prefix}{\\clip(0,0,1080,${seamY})}`);
}

function planVocabMask(clip, hasAudio) {
  if (!vocab) return {};
  const record = { name: vocab.name, subtitle_matches: 0, audio: "disabled", muted_intervals: 0, zero_length: 0 };
  if (!flags["mask-audio"]) return { record };
  if (!words?.length) {
    record.audio = "no_words";
    return { record };
  }
  const intervals = [];
  for (const word of words) {
    if (word.start >= clip.end) break;
    if (word.end < clip.start || !matchVocab(vocab, word.word).length) continue;
    if (word.zero_length) {
      record.zero_length++;
    } else if (word.end > clip.start && hasAudio) {
      const start = Math.max(0, word.start - clip.start);
      const end = Math.min(clip.end, word.end) - clip.start;
      const last = intervals.at(-1);
      if (last && start <= last.end) last.end = Math.max(last.end, end);
      else intervals.push({ start, end });
    }
  }
  record.muted_intervals = intervals.length;
  record.audio = intervals.length ? "silence" : hasAudio ? "no_matches" : "no_audio";
  if (!intervals.length) return { record };
  // aeval глушит по времени каждого отсчёта и сохраняет раскладку каналов.
  const mute = intervals.map(({ start, end }) => `gte(t,${start.toFixed(9)})*lt(t,${end.toFixed(9)})`).join("+");
  return { record, filter: `aeval='val(ch)*(1-(${mute}))':c=same` };
}

function subtitleText(text, record) {
  const trimmed = text.trim();
  if (!record) return trimmed;
  const matches = matchVocab(vocab, trimmed);
  record.subtitle_matches += matches.length;
  return maskVocab(vocab, trimmed, matches);
}

function maskedMeasurement(filter) {
  if (!filter) return undefined;
  return (command, args, options) => {
    const af = args.indexOf("-af") + 1;
    return spawnSync(command, args.with(af, `${filter},${args[af]}`), options);
  };
}

function renderAudio(filter, normalization) {
  // Громкость считается по замаскированному сигналу. После ресемплинга
  // повторяем маску, чтобы след от интерполяции не попал в интервал.
  return (normalization ? [filter, normalization, filter] : [filter]).filter(Boolean).join(",");
}

function planSpeakerEdit(clip, layout, geometry, wordsInClip) {
  const skip = (reason) => console.error(`SPEAKER_CUT: ${reason}`);
  if (layout !== "crop") return skip(`раскладка ${layout}, нужен crop`);
  const keptAspect = aspect == null ? undefined : aspect * geometry.height / geometry.keptHeight;
  const faces = speakerFaces(clip, keptAspect);
  if (!faces.length) return skip("нет двух лиц в одной пробе frames.faces");
  if (!words) return skip(wordsError ?? "нет words.json рядом с segments.json");
  if (!wordsInClip.length) return skip("нет ненулевых слов в границах клипа");
  if (faces.some((face) => face.crop_x == null)) return skip("размах позиции лица шире окна");
  if (DRY) return skip("замер движения и построение плана при рендере");
  let activity;
  try {
    activity = normalizeBySpeaker(mouthActivity(resolve(source), {
      start: clip.start, end: clip.end, faces,
    }));
  } catch (e) {
    return skip(`замер движения не удался: ${e.message}`);
  }
  if (activity.some(({ samples }) => !samples.length)) return skip("замер движения не дал кадров");
  return planSpeakerCuts({ activity: labelSpeakers(activity, wordsInClip), words: wordsInClip, duration: clip.end - clip.start });
}

function planFollowEdit(clip, name, layout, geometry) {
  const log = (message) => console.error(`FOLLOW: ${name} — ${message}`);
  const skip = (reason) => log(`${reason} — камера как без --follow`);
  if (layout !== "crop") return skip(`раскладка ${layout}; слежение только для crop (принудительно — --layout crop)`);
  if (aspect == null) return skip("пропорции исходника неизвестны");
  if (DRY) return log("трек лиц и окно строятся при рендере (--dry-run их не меряет)");
  const status = faceDetectorStatus();
  if (!status.ok) return skip(status.reason);
  let track;
  try {
    track = trackFaces(source, { start: clip.start, end: clip.end, fps: FOLLOW.fps });
  } catch (e) {
    if (!(e instanceof FaceDetectorError || e instanceof FaceDetectorUnavailable)) throw e;
    return skip(e.message.replace(/\s*[\r\n]+\s*/g, " "));
  }
  const positions = track.samples.map(({ t, faces }) => {
    const face = largestFace(faces);
    return { t: t - clip.start, face, cx: face && faceCenterX(face) };
  });
  const visible = positions.filter((p) => p.face);
  const keptAspect = aspect * geometry.height / geometry.keptHeight;
  const plan = planFollow(positions, { duration: clip.end - clip.start, half: windowFrac(keptAspect) / 2 });
  if (!plan) return skip(`лицо в ${visible.length} из ${positions.length} отсчётов`);
  const multi = multiFaceShare(track.samples);
  if (multi >= FOLLOW.multi_face_share) return skip(`несколько лиц в ${Math.round(multi * 100)} % отсчётов — за кого следить, не выбирается (для двух говорящих — --speaker-cut)`);

  const { knots, travel, found, samples, max_dev } = plan;
  const headBoxes = frameTimes(clip).flatMap((time) => {
    const t = time - clip.start;
    const nearest = visible.reduce((a, b) => Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a);
    if (Math.abs(nearest.t - t) > 1) return [];
    const { x1, y1, x2, y2 } = nearest.face;
    return outputHeadBoxes([[x1, y1, x2, y2]], { ...geometry, layout, cx: windowCenterAt(knots, t) });
  });
  const follow = { detector: track.detector, fps: FOLLOW.fps, found, samples, knots,
    dead_zone: FOLLOW.dead_zone, max_speed: FOLLOW.max_speed, travel, max_dev };
  log(`окно по лицу: узлов ${knots.length}, ход ${travel}, лицо в ${found} из ${samples} отсчётов`);
  return { follow, headBoxes };
}

function planPunchEdit(clip, layout, wordsInClip) {
  if (layout === "fit" || layout === "split") {
    console.error(`PUNCH: раскладка ${layout} — наезд не ставлю`);
    return [];
  }
  if (punchWords) {
    if (wordsError) console.error(`PUNCH: ${wordsError}`);
    const times = new Set();
    for (const query of punchWords) {
      try { times.add(findWord(wordsInClip, query, { nearest: false }).start); }
      catch { console.error(`PUNCH: слово не найдено: ${query}`); }
    }
    return [...times].sort((a, b) => a - b);
  }
  if (srcFacts.audio_codec == null) {
    console.error("PUNCH: нет звуковой дорожки для замера огибающей");
    return [];
  }
  if (DRY) {
    console.error("PUNCH: замер огибающей и план акцентов при рендере");
    return [];
  }
  try {
    return accentTimes(envelope(resolve(source), { start: clip.start, end: clip.end }), { duration: clip.end - clip.start });
  } catch (e) {
    console.error(`PUNCH: замер огибающей не удался: ${e.message}`);
    return [];
  }
}

let ok = 0;
function renderClip(original, workDir) {
  const clipId = nameOf(original);
  const name = version?.name ?? clipId;
  const c = selected ? {
    ...original,
    start: START ?? base?.start ?? original.start,
    end: END ?? base?.end ?? original.end,
  } : original;
  if ((version || START !== undefined || END !== undefined)
    && !(c.start >= 0 && c.start < c.end && c.end <= srcFacts.duration_s)) {
    throw new UsageError("--start и --end: нужен возрастающий отрезок в пределах исходника");
  }
  if (precheck) {
    const findings = checkClip(c, srcFacts.duration_s, `${segFile} · ${name}`);
    if (findings.length) {
      for (const finding of findings) console.error(formatFinding(finding));
      // Прежняя диагностика duration_s на основе доступного окна, без замера выходного файла.
      const target = c.end - c.start;
      const available = Math.max(0, Math.min(c.end, srcFacts.duration_s) - Math.max(c.start, 0));
      const duration_s = { target, tolerance: durationTolerance(target, { fps: srcFacts.fps }) };
      const mismatches = verifyFacts({ duration_s: available }, { duration_s });
      if (mismatches.length) console.error(`PRECHECK (расчёт доступной длительности): FAIL ${name}: расхождение с ожидаемым — ${mismatches[0].text}`);
      return;
    }
  }
  const srtName = `${name}.srt`;
  const parts = tSegments.filter((s) => s.end > c.start && s.start < c.end);
  const mask = planVocabMask(c, srcFacts.audio_codec != null);
  const hookName = `${name}-hook.ass`;
  const ctaName = `${name}-cta.ass`;
  const cta = CTA ? ctaText(c) : null;
  const { cta_type: exportedCtaType, source_unit: sourceUnit } = clipLabels.get(original);
  const ctaType = cta ? exportedCtaType : undefined;
  if (!cta && exportedCtaType !== undefined) {
    console.error(`CTA_TYPE: ${clipId} — призыва в ролике нет (нет поля cta или --no-cta), вид «${exportedCtaType}» не записан`);
  }
  let ctaWin = null;
  if (cta) {
    try { ctaWin = ctaWindow(c.end - c.start, CTA_DUR); }
    catch (e) { console.error(`FAIL ${name} (${e.message})`); return; }
    if (ctaWin.whole) console.error(`CTA: ${name} короче --cta-dur ${CTA_DUR} с — титр на весь клип`);
  }

  const marks = c.frames;
  const markedBand = marks?.source_subtitle_band;
  if (TRIM_BAND && (marks?.subtitle_band_error || markedBand === undefined)) {
    console.error(`SUBTITLE_BAND: ${name}: ${marks?.subtitle_band_error ?? "нет отметки curate --subs-band"} — полоса останется`);
  }
  const layoutArgs = {
    mode: layoutMode === "split" ? "none" : layoutMode, aspect, trimBand: TRIM_BAND, cropX: CROP_X,
    inheritedCrop: base?.layout === "crop" && flags.layout !== "auto" ? base.crop_x ?? null : undefined,
  };
  let { vf, band, geometry } = cutLayout(c, srcFacts, layoutArgs);
  let layout = layoutMode === "split" ? "split"
    : promoteFit(c, geometry.layout, layoutMode === "auto" && flags["split-auto"]);
  // auto уводит ходящего спикера в fit, потому что неподвижное окно его не удержит; с --follow окно двигается,
  // поэтому сначала строим слежение, а fit остаётся запасным путём (детектора нет, лица не найдены, лиц несколько)
  let tracking;
  let followTried = false;
  if (followEnabled && layoutMode === "auto" && aspect != null && layout === "fit"
      && speakerWalks(c, aspect * geometry.height / geometry.keptHeight)) {
    followTried = true;
    if (DRY) {
      console.error(`FOLLOW: ${name} — трек лиц и окно строятся при рендере; при --layout auto раскладка fit (размах speaker_x шире окна) сменится на crop, если слежение построится`);
    } else {
      const cropped = cutLayout(c, srcFacts, { ...layoutArgs, mode: "crop" });
      tracking = planFollowEdit(c, name, "crop", cropped.geometry);
      if (tracking) {
        ({ vf, band, geometry } = cropped);
        layout = "crop";
      }
    }
  }
  const { cx, width, keptHeight } = geometry;
  const splitRanges = layout === "split" ? [{ from: 0, to: c.end - c.start, seam_y: SPLIT_SEAM_Y }] : undefined;
  const seamY = splitRanges?.[0].seam_y;
  let windows;
  if (seamY != null) {
    if (layoutMode === "split") {
      const reason = splitCondition(c);
      if (reason) console.error(`SPLIT_COND: ${name}: ${reason}`);
    } else {
      vf.pop(); // в auto заменяем граф fit, сохраняя срез полосы перед раскладкой
    }
    windows = splitWindows(c, geometry, aspect);
    vf.push(layoutFilter(layout, { windows }));
  }
  const wordsInClip = (flags["speaker-cut"] || punchWords) && words ? words
    .filter(({ start, end }) => end > start && end > c.start && start < c.end)
    .map((word) => ({ ...word, start: Math.max(0, word.start - c.start), end: Math.min(c.end, word.end) - c.start })) : [];
  const speakerCuts = flags["speaker-cut"] ? planSpeakerEdit(c, layout, geometry, wordsInClip) : undefined;
  if (speakerCuts?.length) vf[vf.length - 1] = layoutFilter(layout, { cx, speakerCuts });
  if (base?.follow && !followEnabled) {
    console.error(`FOLLOW: ${name} — основа следила за лицом, эта версия — нет (запрошено иное: --${cameraOverride ?? "follow=false"})`);
  }
  if (followEnabled && !followTried) tracking = planFollowEdit(c, name, layout, geometry);
  if (tracking) vf[vf.length - 1] = layoutFilter("crop", { follow: tracking.follow.knots, srcHeight: keptHeight });
  const punches = punchEnabled ? planPunchEdit(c, layout, wordsInClip) : [];
  if (punches.length) {
    const [w, h] = layout === "crop" ? [1080, 1920] : [width, keptHeight];
    const zoom = zoomExpr(punches);
    const sar = layout === "none" && aspect != null ? aspect * geometry.height / width : 1;
    vf.push(`scale=w='max(iw,trunc(iw*(${zoom})/2)*2)':h='max(ih,trunc(ih*(${zoom})/2)*2)':eval=frame,` +
      `crop=${w}:${h}:exact=1,setsar=${sar}:max=10000`);
  }
  // Для размещения хука достаточно одного положения окна в середине его показа.
  const hookGeometry = tracking ? { ...geometry, cx: windowCenterAt(tracking.follow.knots, hookWindow(c, HOOK_DUR) / 2) } : geometry;
  const outputBoxes = (boxes) => windows ? splitHeadBoxes(boxes, windows, geometry) : outputHeadBoxes(boxes, hookGeometry);
  // повторы кадров выбрасываются до раскладки и титров: окно камеры и субтитры считают время, а не номер кадра
  if (decimate) vf.unshift(decimateFilter(CADENCE.cycle));
  // геометрия кадра без титров: по ней же строится маска субъекта (--hook-behind), кадр в кадр с рендером
  const geoLen = vf.length;
  // cwd=outDir + относительное имя — обход экранирования путей Windows в subtitles/ass
  if (SUBS && parts.length) {
    // SRT обычно получает PlayResY=288. Здесь задаём пиксели выхода и верх текста на шве.
    // В force_style libass использует внутреннее Alignment=6 (верх по центру).
    const style = seamY == null ? "FontSize=14,Outline=1,MarginV=40"
      : `PlayResX=1080,PlayResY=${seamY * 2},FontSize=93,Outline=7,Alignment=6,MarginV=${seamY},MarginL=70,MarginR=70`;
    vf.push(`subtitles=${srtName}:force_style='${style}'`);
  }
  if (HOOK && c.hook) vf.push(`ass=${hookName}`);
  if (cta) vf.push(`ass=${ctaName}`);
  const frame = layout === "none" ? { width, height: keptHeight } : { width: 1080, height: 1920 };
  // хук за субъектом: маска строится до рендера; не вышло — хук поверх кадра, как без флага (советующий шаг, не провал)
  const maskName = `${name}-mask.mkv`;
  let behind = null;
  if (HOOK_BEHIND && c.hook) {
    const status = subjectMaskStatus();
    if (!status.ok) console.error(`HOOK_BEHIND: ${name} — маска недоступна (${status.reason}); хук поверх кадра`);
    else behind = { status };
  }
  // рендер в черновик: под именем clip-NN.mp4 лежит только клип, прошедший повторный замер
  const part = `${name}.part.mp4`;
  const silent = srcFacts.audio_codec == null;
  const videoArgs = () => {
    if (!behind) {
      return [...(silent ? ["-map", "0:v:0", "-map", "1:a:0", "-shortest"] : []), ...(vf.length ? ["-vf", vf.join(",")] : [])];
    }
    const hookAt = vf.indexOf(`ass=${hookName}`);
    const graph = hookBehindGraph({ geo: vf.slice(0, geoLen), hook: vf[hookAt],
      after: vf.slice(geoLen).filter((_, i) => i !== hookAt - geoLen), maskInput: silent ? 2 : 1, window: hookWindow(c, HOOK_DUR) });
    return ["-i", maskName, "-filter_complex", graph, "-map", "[v]", "-map", silent ? "1:a:0" : "0:a:0", ...(silent ? ["-shortest"] : [])];
  };
  const renderArgs = (af) => [
    "-hide_banner", "-nostats", "-loglevel", "level+info", "-y",
    "-ss", String(c.start), "-to", String(c.end), "-i", resolve(source),
    ...(silent ? silentAudioInput(c.end - c.start) : []),
    ...videoArgs(),
    ...(af ? ["-af", af] : []),
    "-c:v", "libx264", "-preset", "fast", "-crf", "20", "-c:a", "aac", "-movflags", "+faststart",
    part,
  ];

  if (DRY) {
    const titles = [
      SUBS && parts.length ? `субтитры ${srtName} (${parts.length} реплик)` : null,
      HOOK && c.hook ? `хук ${hookName} 0–${HOOK_DUR} с${behind ? " за субъектом" : ""}` : null,
      cta ? `CTA ${ctaWin.start}–${ctaWin.end} с «${cta}» (${ctaName})` : null,
    ].filter(Boolean);
    console.log(`${name} [${humanSeconds(c)}] ${layout}${cx != null ? `@${cx}` : ""} · ${c.score != null ? `score ${c.score} · ` : ""}${c.title ?? ""}`);
    printNotes(clipId);
    console.log(`  титры: ${titles.length ? titles.join(" · ") : "нет"}`);
    if (ctaType !== undefined) console.log(`  cta_type: ${ctaType}`);
    if (sourceUnit !== undefined) console.log(`  source_unit: ${sourceUnit}`);
    console.log(`ffmpeg ${name}: ${JSON.stringify(renderArgs(srcFacts.audio_codec != null ? renderAudio(mask.filter, AF_PLAN) : null))}`);
    ok++;
    return;
  }

  mkdirSync(workDir, { recursive: true });
  printNotes(clipId);
  if (SUBS && parts.length) {
    const srt = parts
      .map((s, n) => `${n + 1}\n${srtTime(Math.max(0, s.start - c.start))} --> ${srtTime(Math.min(c.end, s.end) - c.start)}\n${subtitleText(s.text, mask.record)}\n`)
      .join("\n");
    writeFileSync(join(workDir, srtName), srt, "utf8");
  }
  // хук-титр ASS (первые HOOK_DUR секунд) и призыв ASS (последние CTA_DUR секунд клипа)
  if (HOOK && c.hook) {
    let ass = hookAss(c.hook, HOOK_DUR);
    if (PLACE_HOOK && marks?.hook_window_s === hookWindow(c, HOOK_DUR) && marks.hook_head_bbox?.length) {
      const faces = outputBoxes(marks.hook_head_bbox);
      const retainedBand = band == null && markedBand > 0.75 && markedBand < 1
        ? outputBoxes([[0, markedBand, 1, 1]])[0]?.[1] : null;
      const subtitleTop = Math.min(retainedBand ?? 1, seamY != null ? 0.5 : SUBS && parts.length ? 0.75 : 1);
      const top = chooseHookTop(faces, estimateHookHeight(c.hook), { subtitleTop });
      if (top !== DEFAULT_HOOK_TOP) {
        // Отступ события ASS переопределяет стиль Hook, не меняя его шрифт, цвет или текст.
        ass = ass.replace(/^(Dialogue: [^\n]*?,Hook,,0,0,)0,,/m, (_, prefix) => `${prefix}${top},,`);
      }
    }
    writeFileSync(join(workDir, hookName), clipSplitTitle(ass, seamY), "utf8");
  }
  // призыва в этом прогоне нет — файл прошлого прогона убирается: в clips/ не лежит титр, которого в роликах нет
  if (cta) writeFileSync(join(workDir, ctaName),
    clipSplitTitle(ctaAss(cta, { clipSeconds: c.end - c.start, ctaSeconds: CTA_DUR }), seamY), "utf8");
  else if (!version) rmSync(join(workDir, ctaName), { force: true });

  if (behind) {
    try {
      behind.mask = renderSubjectMask({ source: resolve(source), start: c.start, end: c.start + hookWindow(c, HOOK_DUR),
        vf: vf.slice(0, geoLen), size: [frame.width, frame.height], fps: outFps, out: join(workDir, maskName) });
      const m = behind.mask;
      console.error(`HOOK_BEHIND: ${name} — маска ${m.substituted ? "подложена (VF_SUBJECT_MASK_FILE)" : `${m.frames} кадров, субъект ${Math.round(m.coverage * 100)}% кадра`}`);
    } catch (e) {
      console.error(`HOOK_BEHIND: ${name} — маска не построена (${e.message}); хук поверх кадра`);
      rmSync(join(workDir, maskName), { force: true });
      behind = null;
    }
  }
  // громкость, проход 1: замер того же отрезка исходника (общая функция lib/measure.mjs)
  const loudness = { target_lufs: AUDIO.I };
  let af = null;
  let first = null;
  try {
    const m = measureLoudness(resolve(source), { start: c.start, end: c.end, target: AUDIO, run: maskedMeasurement(mask.filter) });
    if (Number.isFinite(m.i)) {
      af = `${secondPassFilter(m, AUDIO)},aresample=48000`; // loudnorm считает на 192 кГц — назад к 48
      first = m;
      loudness.source_lufs = m.i;
    } else {
      loudness.skipped = "silence";
      console.error(`ТИШИНА: ${name} — громкость отрезка ниже порога замера, нормализовать нечего`);
    }
  } catch (e) {
    if (!(e instanceof MeasureError) || e.code !== "NO_AUDIO") { console.error(`FAIL ${name} (${e.message})`); return; }
    loudness.skipped = "no_audio";
    console.error(`НЕТ ЗВУКА: ${name} — в исходнике нет звуковой дорожки, громкость не нормализуется`);
  }

  const fArgs = renderArgs(renderAudio(mask.filter, af));
  const r = spawnSync("ffmpeg", fArgs, { cwd: workDir, encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "inherit", "pipe"] });
  if (behind) rmSync(join(workDir, maskName), { force: true }); // маска — промежуточный файл рендера
  const errs = ffmpegErrors(r.stderr);
  for (const l of errs) console.error(l);
  if (r.status !== 0) {
    rmSync(join(workDir, part), { force: true });
    const why = r.error ? r.error.message : `ffmpeg exit ${r.status}`;
    const tail = errs.length ? "" : `: ${String(r.stderr ?? "").trim().split(/\r?\n/).slice(-3).join(" | ")}`;
    console.error(`FAIL ${name} (${why})${tail}${stale(name)}`);
    return;
  }

  if (af) {
    // режим второго прохода — из отчёта ffmpeg: linear=true он молча меняет на dynamic (lib/loudnorm.mjs)
    let lost = null;
    try { loudness.mode = parseLoudnormReport(r.stderr).mode; if (loudness.mode == null) lost = "в отчёте нет normalization_type"; }
    catch (e) { loudness.mode = null; lost = e.message; }
    if (lost) console.error(`РЕЖИМ НЕИЗВЕСТЕН: ${name} — отчёт второго прохода loudnorm: ${lost}`);
    if (loudness.mode === "dynamic") {
      console.error(`громкость: ${name} — второй проход loudnorm ушёл в dynamic: ${linearBlocker(first, AUDIO) ?? "препятствие по замеру первого прохода не видно"} (linear=true не исполнен, усиление плавает по клипу)`);
    }
  }

  // замер готового клипа: ffprobe и повторный замер громкости — та же функция lib/measure.mjs, один проход по черновику;
  // расхождение с ожидаемым (в том числе громкость дальше допуска от цели) — клип не готов
  let facts;
  try { facts = measureFile(join(workDir, part), { target: AUDIO }); }
  catch (e) { console.error(`FAIL ${name}: замер готового клипа не удался (${e.message}) — черновик ${part}${stale(name)}`); return; }
  const want = Math.round((c.end - c.start) * 1000) / 1000;
  const expected = {
    duration_s: { target: want, tolerance: durationTolerance(want, { fps: outFps }) },
    width: frame.width, height: frame.height,
    fps: { target: Number(outFps.toFixed(3)), tolerance: FPS_TOLERANCE },
    video_codec: "h264", audio_codec: "aac",
    ...(af ? { lufs: { target: AUDIO.I, tolerance: AUDIO.tolerance } } : {}),
  };
  const bad = verifyFacts(facts, expected);
  if (bad.length) {
    console.error(`FAIL ${name}: расхождение с ожидаемым — ${bad.map((b) => b.text).join("; ")} — черновик ${part}${stale(name)}`);
    return;
  }
  if (af) {
    loudness.lufs = facts.lufs; loudness.true_peak = facts.true_peak;
    // пик — в sidecar и предупреждением, не в вердикте: станция его не обещает
    const peak = peakAdvisory(facts.true_peak, AUDIO);
    if (peak) console.error(`ПИК: ${name} — ${peak}`);
  }
  let sidecar;
  try {
    sidecar = assertSidecar(buildClipSidecar({ clip: c, source, layout, cropX: cx, loudness, measured: measuredRecord(facts, expected), cta, ctaType, sourceUnit,
      follow: tracking?.follow, headBoxes: tracking?.headBoxes ?? outputBoxes(marks?.head_bbox ?? []),
      sourceSubtitleBand: band, vocabMask: mask.record, splitRanges,
      rights, speakerCuts, punchIn: punches.map((t) => ({ t, amount: PUNCH_AMOUNT })), hookBehind: Boolean(behind) }), { kind: "clip", what: `sidecar ${name}` });
  } catch (e) { die(e, USAGE); }

  if (version) {
    const assets = [
      ...(SUBS && parts.length ? [".srt"] : []),
      ...(HOOK && c.hook ? ["-hook.ass"] : []),
      ...(cta ? ["-cta.ass"] : []),
    ];
    writeClipVersion(version, { part: join(workDir, part), sidecar, kind: "clip", stage: workDir, assets });
  } else {
    try { renameSync(join(outDir, part), join(outDir, `${name}.mp4`)); }
    catch (e) { console.error(`FAIL ${name}: черновик ${part} не стал ${name}.mp4 (${e.message})${stale(name)}`); return; }
    writeSidecar(join(outDir, `${name}.json`), sidecar, { kind: "clip" });
  }

  ok++;
  const lufs = loudness.lufs != null ? `${loudness.lufs} LUFS ${loudness.mode ?? "режим ?"} · ` : "";
  console.log(`OK ${join(outDir, name)}.mp4 [${c.start}-${c.end}s] ${layout}${!tracking && cx != null ? `@${cx}` : ""} · ${lufs}${c.score != null ? `score ${c.score} · ` : ""}${c.title ?? ""}`);
}
try {
  if (version && !DRY) withClipVersionStage(version, (stage) => renderClip(selected, stage));
  else {
    for (const clip of clips) renderClip(clip, outDir);
  }
} catch (e) { die(e, USAGE); }
if (DRY) console.log(`[dry-run] рендер не выполнен, ничего не записано: клипов в плане ${ok}${weak.length ? ` (+${weak.length} отсеяно по score)` : ""} -> ${outDir}`);
else console.log(`${ok}/${clips.length} clips rendered -> ${outDir}${weak.length ? ` (+${weak.length} отсеяно по score)` : ""}`);
process.exit(ok === clips.length ? 0 : 1);
