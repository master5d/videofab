// curate.mjs — станция 2 клип-станка
import { readFileSync, writeFileSync, existsSync, copyFileSync, readdirSync, constants } from "node:fs";
import { dirname, join } from "node:path";
import { num, str, die, UsageError, SoftError, writeOut } from "./lib/args.mjs";
import { parseStation } from "./lib/contract.mjs";
import { chat, extractJson, vision } from "./lib/gateway.mjs";
import { batchExit, exitCodeOf } from "./lib/exit-codes.mjs";
import { frameTimes, lookClip, lookHook, lookSubtitleBand, hookWindow, DEFAULT_HOOK_WINDOW_S, LOOK_PROMPT, LOCAL_PROBES, applyLocalFaces } from "./lib/frames.mjs";
import { faceDetectorStatus } from "./lib/face-local.mjs";
import { restorePackedBounds, snapStart, snapEnd, MAX_BACK_S, MAX_FWD_S, MAX_BACK_END_S } from "./lib/clip-bounds.mjs";
import { packTranscript } from "./lib/pack-transcript.mjs";
import { loadVocab, vocabSignal } from "./lib/vocab.mjs";
import { assertValid, readJsonChecked } from "./lib/schema.mjs";
import { resolveRecordLength, trimTail } from "./lib/transcript-tail.mjs";
import { checkSpeech, NO_SPEECH, MIN_WORDS, MIN_WPM } from "./lib/speech-density.mjs";
import { CLIP_RULES, directiveBlock, formatLine, planWindows, describeWindowsPlan, selectByWindows } from "./lib/curate-windows.mjs";
import { noteReport } from "./lib/verdicts.mjs";
import { readWords } from "./lib/words.mjs";

const CONTRACT = {
  station: "curate",
  title: "станция 2 клип-станка: transcript.json → segments.json (кандидаты клипов со score, описанием и тегами)",
  usage: "usage: node scripts/curate.mjs <transcript.json> [--max 8] [--model reasoning] [--max-tokens 8000] [--reprompt \"...\"] [--windows] [--packed] [--vocab <словарь>] [--dry-run] [--video <исходник> [--frames-pool vision-pool] [--faces vision|local] [--frames-only] [--subs-band] [--hook-place [--hook-dur 2.5]]]",
  kind: "oneshot",
  inputs: [
    { name: "transcript.json", kind: "file", required: true, description: "транскрипт, формат — docs/files.md" },
    { name: "words.json", kind: "file", required: false, description: "рядом с транскриптом: пословные метки для границ внутри строк" },
    { name: "video", kind: "file", required: false, description: "исходник: длина записи по ffprobe (иначе source.* рядом с транскриптом) и кадры по запросу (флаг --video)" },
    { name: "verdicts.json", kind: "file", required: false, description: "рядом с транскриптом: замечания владельца к клипам прежней выдачи; при --reprompt станция их печатает (агенту), не исполняет и в модель не шлёт" },
    { name: "GATEWAY_API_KEY", kind: "env", required: true, description: "ключ OpenAI-совместимого сервиса (не печатать); адрес — GATEWAY_URL, значения по умолчанию нет" },
    { name: "gateway", kind: "service", required: true, description: "OpenAI-совместимый сервис: текстовая модель, с --video ещё и модель с картинками" },
  ],
  outputs: [
    { name: "кандидаты", kind: "file", path: "<transcript dir>/segments.json", description: "segments.json рядом с транскриптом; лучшие первыми" },
    { name: "откат", kind: "file", path: "<transcript dir>/segments.prev.json", description: "прежний segments.json при --reprompt и --frames-only" },
    { name: "версии", kind: "file", path: "<transcript dir>/segments.v<N>.json", description: "при --reprompt прежний segments.json откладывается в следующий свободный номер (максимум существующих + 1, с 1); каждая версия — по схеме segments, не по схеме — WARN и версия не пишется" },
  ],
  flags: [
    { name: "vocab", type: "string", description: "имя или путь словаря для отметки совпадений в кандидатах" },
    { name: "max", type: "number", default: 8, description: "сколько клипов просить у куратора; явный --max сильнее производного от длины записи (--windows)" },
    { name: "model", type: "string", default: "reasoning", description: "имя текстовой модели на вашем сервере; значение по умолчанию — условное имя, задайте флаг явно" },
    { name: "max-tokens", type: "number", default: 8000, description: "бюджет ответа модели" },
    { name: "reprompt", type: "string", description: "директива владельца: перекурировать на том же транскрипте" },
    { name: "video", type: "path", description: "исходник: 3 кадра на кандидата через vision-pool, отметки no_face / onscreen_text / speaker_x" },
    { name: "frames-pool", type: "string", default: "vision-pool", description: "имя модели, которая принимает картинки, на вашем сервере; значение по умолчанию — условное имя, с --video задайте флаг явно" },
    { name: "faces", type: "enum", default: "vision", values: ["vision", "local"], description: "откуда брать рамки лиц клипа: vision-pool (3 кадра) или локальный детектор (9 проб); нужен --video" },
    { name: "subs-band", type: "boolean", description: "отдельно проверить полосу вшитых субтитров (нужен --video)" },
    { name: "hook-place", type: "boolean", description: "сохранить рамки головы по шести кадрам окна хука (нужен --video)" },
    { name: "hook-dur", type: "number", default: DEFAULT_HOOK_WINDOW_S, description: "окно замера хука, как --hook-dur у cut" },
    { name: "frames-only", type: "boolean", description: "перемаркировать кадры у уже отобранных клипов, без нового отбора (нужен --video)" },
    { name: "windows", type: "boolean", description: "число клипов следует за длиной записи: окна ~90 с с баллом, шортлист, детали группами; дальше получаса — минимум «клип на 5 минут» (по умолчанию выключено)" },
    { name: "packed", type: "boolean", description: "передать модели пофразовый транскрипт, привязать границы к исходным строкам (по умолчанию выключено)" },
    { name: "dry-run", type: "boolean", description: "план отбора без вызова модели и без записи: длина записи, хвост, речь, режим, число запросов настоящего прогона (запросов 0)" },
  ],
  exit_codes: [0, 1, 2, 10, 11, 12, 13],
  timeout_s: 300,
  dry_run: "plan",
  dry_run_example: { args: ["{fixture}/transcript.json", "--dry-run"], expect: "план отбора" },
};
const USAGE = CONTRACT.usage;

// разбор флагов целиком под die: `--max abc` раньше падал необработанным UsageError со стеком и rc 1
let SUBS_BAND, HOOK_PLACE, HOOK_DUR, vocab, PACKED, LOCAL_FACES;
let file, MAX, MAX_EXPLICIT, MODEL, MAX_TOKENS, REPROMPT, VIDEO, FRAMES_POOL, FRAMES_ONLY, WINDOWS, DRY_RUN;
try {
  const { flags, positionals } = parseStation(CONTRACT);
  file = positionals[0];
  if (!file) throw new UsageError("нужен путь к transcript.json");
  MAX = num(flags, "max", 8);
  MAX_EXPLICIT = flags.max !== undefined; // названное владельцем число сильнее производного от длины (--windows)
  WINDOWS = flags.windows === true;
  PACKED = flags.packed === true;
  DRY_RUN = flags["dry-run"] === true;
  if (WINDOWS && !(MAX >= 1)) throw new UsageError("--windows: --max — число клипов, не меньше 1");
  MODEL = str(flags, "model", "reasoning");
  MAX_TOKENS = num(flags, "max-tokens", 8000);
  REPROMPT = str(flags, "reprompt", "");
  VIDEO = str(flags, "video", "");
  LOCAL_FACES = flags.faces === "local";
  if (LOCAL_FACES && !VIDEO) throw new UsageError("--faces local требует --video <исходник>");
  FRAMES_POOL = str(flags, "frames-pool", "vision-pool");
  FRAMES_ONLY = flags["frames-only"] === true;
  if (flags.vocab !== undefined) {
    if (FRAMES_ONLY) throw new UsageError("--vocab применяется при отборе, без --frames-only");
    vocab = loadVocab(flags.vocab);
  }
  SUBS_BAND = flags["subs-band"] === true;
  HOOK_PLACE = flags["hook-place"] === true;
  HOOK_DUR = num(flags, "hook-dur", DEFAULT_HOOK_WINDOW_S);
  if ((SUBS_BAND || HOOK_PLACE) && !VIDEO) throw new UsageError("--subs-band и --hook-place требуют --video <исходник>");
  if (HOOK_PLACE && !(HOOK_DUR > 0)) throw new UsageError("--hook-dur должен быть больше нуля");
  if (FRAMES_ONLY && !VIDEO) throw new UsageError("--frames-only требует --video <исходник>");
  if (VIDEO && !existsSync(VIDEO)) throw new UsageError(`нет исходника --video ${VIDEO}`);
} catch (e) { die(e, USAGE); }

const outPath = join(dirname(file), "segments.json");
const prevPath = join(dirname(file), "segments.prev.json");

// История отборов: откат segments.prev.json — один шаг, второй --reprompt его затирает. Поэтому каждый
// --reprompt, прежде чем перезаписать segments.json, откладывает прежний отбор в segments.v<N>.json. N — максимум
// существующих номеров плюс один (пробел в нумерации не ведёт к перезаписи чужой версии), нумерация с 1: v1 — самая первая
// выдача до перекурации, дальше — по порядку; текущий отбор — всегда segments.json без номера.
const versionPath = (n) => join(dirname(file), `segments.v${n}.json`);
function nextVersion() {
  let max = 0;
  for (const name of readdirSync(dirname(file))) {
    const m = name.match(/^segments\.v(\d+)\.json$/);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

function visionExtras() {
  return [
    ...(SUBS_BAND ? ["полоса субтитров: до 3 отдельных запросов на клип"] : []),
    ...(HOOK_PLACE ? [`рамки головы: до 6 запросов на клип с хуком (первые ${HOOK_DUR} с)`] : []),
  ];
}

function localFacesPlan() {
  if (!LOCAL_FACES) return [];
  const status = faceDetectorStatus();
  const detail = status.ok
    ? `доступен (${status.substituted ? "подмена трека" : `OpenCV ${status.opencv}`})`
    : `недоступен: ${status.reason}`;
  return [
    `лица: локальный детектор, ${LOCAL_PROBES} проб на клип (запросов к vision-pool не прибавляется)`,
    `детектор лиц: ${detail}`,
  ];
}

// кадры по запросу: отметки на кандидата; провал зрения громкий, но не роняет отбор (советующий слой)
async function markFrames(clips) {
  let blind = 0;
  const detector = LOCAL_FACES ? faceDetectorStatus() : null;
  if (detector && !detector.ok) {
    console.error(`FACES: локальный детектор недоступен (${detector.reason}) — лица от vision-pool`);
  }
  for (const c of clips) {
    const see = (prompt, jpg) => vision(prompt, jpg, { model: FRAMES_POOL });
    const look = { see: (jpg) => see(LOOK_PROMPT, jpg) };
    c.frames = await lookClip(c, VIDEO, look);
    if (c.frames.error) {
      blind++;
      console.error(`frames: ${String(c.title ?? "").slice(0, 40)} — ${c.frames.error}`);
      continue;
    }
    if (SUBS_BAND) {
      try { c.frames.source_subtitle_band = await lookSubtitleBand(frameTimes(c), VIDEO, { see }); }
      catch (e) {
        c.frames.subtitle_band_error = String(e?.message ?? e);
        console.error(`SUBTITLE_BAND: ${c.frames.subtitle_band_error} — полоса останется`);
      }
    }
    if (HOOK_PLACE && c.hook) {
      c.frames.hook_window_s = hookWindow(c, HOOK_DUR);
      try { c.frames.hook_head_bbox = await lookHook(c, VIDEO, HOOK_DUR, look); }
      catch (e) {
        c.frames.hook_head_bbox = null;
        c.frames.hook_head_bbox_error = String(e?.message ?? e);
        console.error(`HOOK_HEAD_BBOX: ${c.frames.hook_head_bbox_error} — хук останется на прежнем месте`);
      }
    }
    if (detector?.ok) applyLocalFaces(c, VIDEO);
    else if (detector) c.frames.faces_source = "vision";
    const source = detector ? ` src=${c.frames.faces_source}` : "";
    const sx = c.frames.speaker_x ? ` speaker_x=${c.frames.speaker_x.join("/")}` : "";
    const faces = c.frames.faces ? ` faces=${c.frames.faces.map((probe) => probe?.length ?? "?").join("/")}` : "";
    console.log(`frames: no_face=${c.frames.no_face} onscreen_text=${c.frames.onscreen_text}${sx}${faces}${source} (${c.frames.looked}/${c.frames.of}) · ${String(c.title ?? "").slice(0, 50)}`);
  }
  if (blind) console.error(`FRAMES_PARTIAL: ${blind}/${clips.length} клипов без отметок — у них раскладка останется кропом`);
  return blind;
}

// segments.json пишется только по схеме config/schemas/segments.schema.json: проверяется ровно тот текст,
// что ляжет на диск (JSON.stringify уже снял undefined), и ДО отката segments.prev.json — негодная выдача не затирает ни
// прежний файл, ни откат. Не по схеме — rc 2 (die → SchemaError), файл не пишется.
// Версия — копия прежнего segments.json, и она тоже обязана быть по той же схеме: файл не по схеме версией не называется — громкий WARN, а откат на один шаг остаётся в segments.prev.json.
function writeSegments(doc, { backup = false, version = false } = {}) {
  const text = JSON.stringify(doc, null, 2);
  try { assertValid("segments", JSON.parse(text), outPath); } catch (e) { die(e, USAGE); }
  if (backup && existsSync(outPath)) {
    if (version) {
      const n = nextVersion();
      try {
        readJsonChecked(outPath, "segments");
        copyFileSync(outPath, versionPath(n), constants.COPYFILE_EXCL);
        console.log(`версия: прежний отбор → ${versionPath(n)}`);
      } catch (e) {
        console.error(`WARN segments.v${n}.json не записан: прежний ${outPath} не прочитан или не по схеме segments (${e.message}) — откат на один шаг остаётся в ${prevPath}`);
      }
    }
    copyFileSync(outPath, prevPath);
  }
  writeFileSync(outPath, text);
}

const wordsPath = join(dirname(file), "words.json");
let words;
try {
  if (existsSync(wordsPath)) words = readWords(wordsPath);
} catch (e) { die(e, USAGE); }
const wordsStatus = words
  ? `words: ${words.length} слов — границы внутри строк по словам`
  : "words: words.json нет — границы по строкам";

if (FRAMES_ONLY) {
  // нет файла — один отказ (1) ниже; файл есть, но не JSON или не по схеме — rc 2 ДО кадров и сети
  let seg = null;
  if (existsSync(outPath)) {
    try { seg = readJsonChecked(outPath, "segments"); } catch (e) { die(e, USAGE); }
  }
  if (!seg?.clips?.length) {
    console.error(`--frames-only: ${outPath} нет или в нём нет клипов — нечего перемаркировать (сначала curate без флага)`);
    process.exit(1);
  }
  if (DRY_RUN) {
    // план перемаркировки: файл прочитан и проверен по схеме выше, кадры не берутся, vision-pool не зовётся, ничего не пишется
    writeOut(`${[
      "план отбора (--dry-run: кадры и модель не вызываются, запросов 0)",
      `--frames-only: перемаркировать ${seg.clips.length} клипов из ${outPath}; исходник ${VIDEO}`,
      `в настоящем прогоне: до ${seg.clips.length * 3} запросов к ${FRAMES_POOL} (3 кадра на клип); отбор не меняется, прежний → ${prevPath}`,
      ...visionExtras(),
      ...localFacesPlan(),
      wordsStatus,
    ].join("\n")}\n`);
    process.exit(0);
  }
  writeOut(`${wordsStatus}\n`);
  const blind = await markFrames(seg.clips);
  writeSegments({ ...seg, video: VIDEO, framesPool: FRAMES_POOL }, { backup: true });
  const total = seg.clips.length, marked = total - blind;
  console.log(`${blind ? "PARTIAL" : "OK"} ${outPath} (перемаркировано ${marked}/${total} клипов; отбор не менялся, прежний → segments.prev.json)`);
  // здесь отметки — вся работа прогона: часть клипов без них — частичный сбой пачки (1), а не 0
  console.log(JSON.stringify({ marked, blind, total }));
  process.exit(batchExit({ ok: marked, failed: blind }));
}

// ── вход отбора (всё до вызова модели): транскрипт → длина записи по файлу → хвост → речь ─────────────────────
if (!existsSync(file)) die(new SoftError(`нет файла транскрипта: ${file}`), USAGE);
const { segments: rawSegments } = JSON.parse(readFileSync(file, "utf8"));
if (!rawSegments?.length) die(new SoftError("no segments in transcript"), USAGE);

// замечания к прежней выдаче: читаем и печатаем ДО отбора и до записи нового segments.json — границы клипов в подписи
// берутся из прежнего файла, который этот прогон перезапишет. Печать синхронная: --dry-run и ошибки выходят process.exit сразу после.
if (REPROMPT) {
  let prior = null;
  if (existsSync(outPath)) {
    try { prior = readJsonChecked(outPath, "segments").clips; } catch { /* границы — лишь подпись к замечанию: нет их — строка без [начало–конец] */ }
  }
  const notes = noteReport(join(dirname(file), "verdicts.json"), { clips: prior });
  if (notes.error) console.error(`WARN замечания не прочитаны: ${notes.error} — отбор идёт без них`);
  else if (notes.count) writeOut(`${[`замечания владельца к прежней выдаче: ${notes.count} — станок их не исполняет, учти в директиве`, ...notes.lines].join("\n")}\n`);
}

// Длина записи — ffprobe по --video или исходнику рядом, а не конец транскрипта; строки за концом звука долой
const len = resolveRecordLength({ transcript: file, video: VIDEO, segments: rawSegments });
if (len.warn) console.error(`WARN ${len.warn}`);
const tail = trimTail(rawSegments, len.audio);
if (tail.dropped.length) {
  const shown = tail.dropped.slice(0, 3).map((s) => `${s.start.toFixed(1)}–${s.end.toFixed(1)} «${String(s.text).slice(0, 40)}»`).join("; ");
  console.error(`хвост: отброшено ${tail.dropped.length} строк за концом звука (${len.audio.toFixed(1)} с по ffprobe, ${len.how}): ${shown}${tail.dropped.length > 3 ? "; …" : ""}`);
}
const segments = tail.segments;
if (!segments.length) die(new SoftError(`${NO_SPEECH}: все ${rawSegments.length} строк транскрипта лежат за концом звука (${len.audio.toFixed(1)} с)`), USAGE);
const total = len.seconds;

// Редкая речь — отказ до модели (слова считаются после отсечения хвоста)
const speech = checkSpeech(segments, total);
if (!speech.ok) die(new SoftError(speech.reason), USAGE);

const explicitMax = MAX_EXPLICIT ? MAX : null;
const packed = PACKED ? packTranscript(segments) : null;
const promptSegments = packed?.phrases ?? segments;

if (DRY_RUN) {
  // план: что сделает настоящий прогон. Ни модели, ни записи (segments.json, откат) — запросов 0
  const mode = WINDOWS
    ? describeWindowsPlan(planWindows(promptSegments, total, { explicitMax }), { model: MODEL })
    : `режим: один проход — 1 запрос в настоящем прогоне, до ${MAX} клипов, пул ${MODEL}, бюджет ответа ${MAX_TOKENS} токенов`;
  writeOut(`${[
    "план отбора (--dry-run: модель не вызывается, запросов 0)",
    `транскрипт: ${file} — строк ${rawSegments.length}`,
    ...(packed ? [`упаковка: ${segments.length} строк → ${packed.map.length} фраз`] : []),
    len.via === "ffprobe"
      ? `длина записи: ${total.toFixed(1)} с — ffprobe, ${len.how}: ${len.file}`
      : `длина записи: ${total.toFixed(1)} с — по концу транскрипта, файл не проверен`,
    tail.dropped.length ? `хвост за концом звука: отброшено ${tail.dropped.length} строк` : "хвост за концом звука: нет",
    `речь: ${speech.words} слов, ${speech.wpm.toFixed(1)} сл/мин — достаточно (порог: ${MIN_WORDS} слов и ${MIN_WPM} сл/мин)`,
    mode,
    `запись: ${outPath}${REPROMPT ? (existsSync(outPath) ? ` (прежний → ${prevPath} и ${versionPath(nextVersion())})` : " (прежнего отбора нет — откат и версия не пишутся)") : ""} — в этом прогоне не пишется`,
    ...visionExtras(),
    ...(VIDEO ? [`кадры: ${VIDEO} — по 3 кадра на каждого отобранного кандидата через ${FRAMES_POOL} после отбора (в план не входят)`] : []),
    ...localFacesPlan(),
    wordsStatus,
  ].join("\n")}\n`);
  process.exit(0);
}

writeOut(`${wordsStatus}\n`);
const lines = packed?.text ?? segments.map(formatLine).join("\n");

const prompt = `Ты — куратор клипов для коротких вертикальных видео (Shorts/Reels).
Ниже транскрипт записи с таймкодами в секундах (длительность ${total.toFixed(0)}s).
Выбери до ${MAX} НЕпересекающихся сегментов 20–90 секунд, каждый = самодостаточная история:
хук в первые 3 секунды + завершённая мысль. Границы клипа ОБЯЗАНЫ совпадать с границами
строк транскрипта (start одной строки, end той же или более поздней строки).

${CLIP_RULES}
${directiveBlock(REPROMPT)}
ТРАНСКРИПТ:
${lines}`;
if (REPROMPT) console.log(`reprompt: «${REPROMPT.slice(0, 80)}»`);

// нормализация score (0–100, из sub-осей если score пустой)
const clamp = (n) => Math.max(0, Math.min(100, Math.round(Number(n) || 0)));
const scoreOf = (c) => {
  if (Number.isFinite(c.score)) return clamp(c.score);
  const subs = [c.hook_score, c.flow_score, c.payoff_score].filter((x) => Number.isFinite(x));
  return subs.length ? clamp(subs.reduce((a, b) => a + b, 0) / subs.length) : 50;
};

// валидация: в пределах записи, 15–120s (люфт), start<end, без пересечений (dedup по времени). Один проход и для
// ответа куратора, и для отбора по окнам (там по нему же считается минимум клипов); входной массив не мутируется.
const validateClips = (list) => list
  .filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end) && c.start < c.end)
  .map((c) => packed ? restorePackedBounds(c, segments, packed.map) : c)
  .filter((c) => c.start >= 0 && c.end <= total + 1 && c.end - c.start >= 15 && c.end - c.start <= 120)
  .map((c) => ({ ...c, score: scoreOf(c) }))
  .sort((a, b) => a.start - b.start)
  .filter((c, i, arr) => i === 0 || c.start >= arr[i - 1].end);

// таймаут + ретрай живут в клиенте; обрезанный по max_tokens ответ он называет своим именем,
// а не роняет нас в «битый JSON»
let clips, wantClips = Infinity;
try {
  if (WINDOWS) {
    const askJson = async (text, what) => extractJson(await chat(text, { model: MODEL, maxTokens: MAX_TOKENS }), what);
    const r = await selectByWindows({
      segments: promptSegments, total, askJson, accept: validateClips, explicitMax, reprompt: REPROMPT,
      log: (m) => console.log(m), warn: (m) => console.error(m),
    });
    clips = r.clips;
    wantClips = r.want;
  } else {
    const content = await chat(prompt, { model: MODEL, maxTokens: MAX_TOKENS });
    clips = extractJson(content, "curate").clips ?? [];
  }
} catch (e) {
  // класс сбоя — в код выхода: 401 (10) не повторяют, таймаут (12) и сеть (13) — повторяют с лимитом
  console.error(String(e.message ?? e));
  process.exit(exitCodeOf(e));
}

clips = validateClips(clips);

// старт с начала фразы (lib/clip-bounds.mjs): назад к строке после конца предложения, не дальше MAX_BACK_S,
// не заходя на предыдущий клип. Прежний старт куратора — в start_curated.
let snapped = 0, midStarts = 0, unjudged = 0;
clips.forEach((c, i) => {
  const r = snapStart(c, segments, { words, minStart: i > 0 ? clips[i - 1].end : 0 });
  if (r.start !== c.start) {
    c.start_curated = c.start;
    c.start = r.start;
    if (Math.abs(r.moved) >= 0.1) snapped++; // меньше 0,1 с — округление куратора до строки, не сдвиг фразы
  }
  c.mid_start = r.mid_start;
  if (r.mid_start === true) midStarts++;
  if (r.mid_start === null) unjudged++;
});
console.log(`starts: ${snapped}/${clips.length} сдвинуто к началу фразы (≥ 0,1 с); начало не найдено в пределах ${MAX_BACK_S} с — ${midStarts}; без пунктуации рядом, не судим — ${unjudged}`);

// конец на конце фразы: вперёд не дальше MAX_FWD_S, не заходя на следующий клип (его старт уже сдвинут выше)
let extended = 0, trimmed = 0, midEnds = 0, unjudgedEnds = 0;
clips.forEach((c, i) => {
  const nextStart = clips[i + 1]?.start ?? Infinity;
  // Пословная разметка может содержать хвост, который уже отброшен из строк по длине звука.
  const maxEnd = words?.length ? Math.min(nextStart, len.audio ?? Infinity) : nextStart;
  const r = snapEnd(c, segments, { words, maxEnd });
  if (r.end !== c.end) {
    c.end_curated = c.end;
    c.end = r.end;
    if (r.moved >= 0.1) extended++;
    else if (r.moved <= -0.1) trimmed++;
  }
  c.mid_end = r.mid_end;
  if (r.mid_end === true) midEnds++;
  if (r.mid_end === null) unjudgedEnds++;
});
console.log(`ends: ${extended}/${clips.length} продлено до конца фразы, ${trimmed}/${clips.length} подрезано до точки назад (≥ 0,1 с, не дальше ${MAX_BACK_END_S} с); конец не найден (вперёд ${MAX_FWD_S} с, назад ${MAX_BACK_END_S} с) — ${midEnds}; без пунктуации рядом, не судим — ${unjudgedEnds}`);

// выдача — ЛУЧШИЕ ПЕРВЫМИ (смотровая S1 показывает score)
clips.sort((a, b) => b.score - a.score);
// режим окон: просили до wantClips, а групп и добора могло вернуться больше — в выдачу идут лучшие по баллу
if (clips.length > wantClips) {
  console.log(`windows: клипов ${clips.length} при ${wantClips} запрошенных — оставлены ${wantClips} лучших по баллу`);
  clips = clips.slice(0, wantClips);
}

if (vocab) {
  for (const clip of clips) clip.vocab_signal = vocabSignal(vocab, segments, clip);
}
if (VIDEO) await markFrames(clips);

// reprompt перезаписывает прежнюю выдачу — сохраним предыдущую рядом (откат/сравнение), но только если новая годна
writeSegments({ source: file, model: MODEL, reprompt: REPROMPT || undefined, video: VIDEO || undefined, framesPool: VIDEO ? FRAMES_POOL : undefined, clips }, { backup: Boolean(REPROMPT), version: Boolean(REPROMPT) });
const top = clips.slice(0, 3).map((c) => `${c.score}·${c.title ?? ""}`.slice(0, 40)).join(" / ");
console.log(`OK ${outPath} (${clips.length} clips; топ: ${top})`);
