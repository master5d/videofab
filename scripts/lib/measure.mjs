// measure.mjs — общий замер файла станций. Громкость — ОДНА функция (measureLoudness): ею меряет
// первый проход loudnorm в cut и ею же повторный замер готового клипа; отчёт второго прохода
// (режим linear/dynamic) cut читает тем же разбором parseLoudnormReport. Второго разбора
// loudnorm/ebur128 в репо нет (тест tests/loudnorm.test.mjs ищет следы по коду).
//
// Замер готового файла после станции: probeMedia/parseProbe — ffprobe (длительность, размер, кадр,
// fps, кодеки), measureFile — он же плюс громкость и true peak той же measureLoudness, verifyFacts — сверка с ожиданием
// станции (расхождение называет поле), measuredRecord — запись в sidecar (config/schemas/sidecar.schema.json, $defs/measured).
// Станция рендерит в черновик (draftPath), меряет его, сверяет и только потом даёт файлу настоящее имя.
import { spawnSync } from "node:child_process";
import { parse, join } from "node:path";

/** Опция фильтра loudnorm, при которой он печатает отчёт, понятный parseLoudnormReport (уровень info). */
export const LOUDNORM_REPORT = "print_format=json";

/** Отказ замера. code: NO_AUDIO — в файле нет звуковой дорожки; FFMPEG — ffmpeg упал или не
 *  запустился; NO_REPORT — отчёта loudnorm в выводе нет или он битый; FFPROBE — ffprobe упал или не
 *  запустился; NO_PROBE — вывод ffprobe не JSON-объект. */
export class MeasureError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const FIELDS = { i: "input_i", tp: "input_tp", lra: "input_lra", thresh: "input_thresh", targetOffset: "target_offset" };

// loudnorm пишет числа строками; тишина — "-inf", цель недостижима — "inf"
const toNum = (s) => {
  const t = String(s).trim().toLowerCase();
  if (t === "-inf") return -Infinity;
  if (t === "inf" || t === "+inf") return Infinity;
  return t === "" ? NaN : Number(t);
};

const MODES = new Set(["linear", "dynamic"]);

/**
 * stderr прохода `loudnorm=…:print_format=json` → { i, tp, lra, thresh, targetOffset, mode } (LUFS, dBTP,
 * LU; mode — normalization_type: "linear" | "dynamic", null — поля в отчёте нет). Берётся последний
 * JSON-блок с "input_i" — перед ним ffmpeg печатает свой заголовок (и префиксы -loglevel level+info).
 */
export function parseLoudnormReport(stderr) {
  const text = String(stderr ?? "");
  const at = text.lastIndexOf('"input_i"');
  const open = at < 0 ? -1 : text.lastIndexOf("{", at);
  const close = at < 0 ? -1 : text.indexOf("}", at);
  if (open < 0 || close < 0) throw new MeasureError("NO_REPORT", `нет отчёта loudnorm в выводе ffmpeg: ${tail(text)}`);
  let raw;
  try { raw = JSON.parse(text.slice(open, close + 1)); }
  catch (e) { throw new MeasureError("NO_REPORT", `отчёт loudnorm не читается: ${e.message}`); }
  const out = {};
  for (const [k, name] of Object.entries(FIELDS)) {
    const v = toNum(raw[name]);
    if (Number.isNaN(v)) throw new MeasureError("NO_REPORT", `отчёт loudnorm: ${name} = «${raw[name]}» — не число`);
    out[k] = v;
  }
  const mode = raw.normalization_type == null ? null : String(raw.normalization_type).trim().toLowerCase();
  if (mode != null && !MODES.has(mode)) {
    throw new MeasureError("NO_REPORT", `отчёт loudnorm: normalization_type = «${raw.normalization_type}» — ждали linear или dynamic`);
  }
  out.mode = mode;
  return out;
}

const tail = (s) => String(s).trim().split(/\r?\n/).slice(-3).join(" | ") || "(пусто)";
const n = (x) => String(x);

/**
 * Интегральная громкость, true peak и LRA файла (или отрезка start–end) — проход loudnorm без вывода.
 * target {I, TP, LRA} — цель, от которой loudnorm считает targetOffset (нужен второму проходу);
 * на input_* цель не влияет. run — шов для тестов (сигнатура spawnSync).
 */
export function measureLoudness(file, { start, end, target, run = spawnSync, timeout = 300_000 } = {}) {
  const goal = target ? `I=${n(target.I)}:TP=${n(target.TP)}:LRA=${n(target.LRA)}:` : "";
  const args = [
    "-hide_banner", "-nostats",
    ...(start != null ? ["-ss", n(start)] : []), ...(end != null ? ["-to", n(end)] : []),
    "-i", file,
    "-vn", "-sn", "-dn", "-af", `loudnorm=${goal}${LOUDNORM_REPORT}`,
    "-f", "null", "-",
  ];
  const r = run("ffmpeg", args, { encoding: "utf8", timeout, maxBuffer: 16 << 20 });
  const err = String(r.stderr ?? "");
  if (r.status !== 0) {
    if (/does not contain any stream|matches no streams/.test(err)) {
      throw new MeasureError("NO_AUDIO", `в ${file} нет звуковой дорожки`);
    }
    const why = r.error ? r.error.message : `ffmpeg exit ${r.status}${r.signal ? ` (${r.signal})` : ""}`;
    throw new MeasureError("FFMPEG", `замер громкости ${file}: ${why}: ${tail(err)}`);
  }
  return parseLoudnormReport(err);
}

// ---- ffprobe: разбор вывода ----------------------------------------------------------------------------------

/** Допуск частоты кадров, к/с: 30000/1001 и 30 — разные частоты, а округление ffprobe — нет. */
export const FPS_TOLERANCE = 0.01;

// stream_side_data=rotation — поворот из display matrix (портретная запись телефона): без него размеры — кодированные
const PROBE_ENTRIES = "format=duration,size:stream=codec_type,codec_name,pix_fmt,width,height,r_frame_rate,avg_frame_rate,sample_rate,channels,nb_read_frames:stream_side_data=rotation";

// ffprobe печатает числа строками, а отсутствующее — "N/A"
const toFinite = (x) => {
  if (x == null || x === "") return null;
  const v = Number(x);
  return Number.isFinite(v) ? v : null;
};
const toInt = (x) => { const v = toFinite(x); return v != null && Number.isInteger(v) ? v : null; };
const rate = (s) => {
  const m = /^(\d+)\/(\d+)$/.exec(String(s ?? "").trim());
  if (!m || Number(m[2]) === 0) return null;
  const r = Number(m[1]) / Number(m[2]);
  return r > 0 && Number.isFinite(r) ? r : null;
};

/** Частота так, как её выбирает ffmpeg (av_guess_frame_rate): r_frame_rate, а при r выше 210 и avg ниже 70 — avg. */
function guessFps(stream) {
  let r = rate(stream.r_frame_rate);
  const avg = rate(stream.avg_frame_rate);
  if (avg && r && avg < 70 && r > 210) r = avg;
  return r ?? avg;
}

/**
 * Поворот видеопотока из display matrix, градусы (по side_data_list ffprobe), 0 — поворота нет. ffmpeg при перекодировании
 * применяет его автоповоротом (fftools: transpose на 90 и 270 с допуском 1°, hflip+vflip на 180, rotate на прочих), поэтому
 * размеры выхода — «после поворота», а не кодированные.
 */
export function rotationOf(s) {
  const list = Array.isArray(s?.side_data_list) ? s.side_data_list : [];
  for (const d of list) {
    const deg = toFinite(d?.rotation);
    if (deg != null) return ((deg % 360) + 360) % 360;
  }
  return 0;
}

/**
 * Видеопоток ffprobe → {width, height, fps, video_codec, pix_fmt, frames}; потока нет — всё null. width и height — как
 * после автоповорота ffmpeg: при повороте 90/270 (display matrix) кодированные размеры поменяны местами, потому что
 * выход перекодирования идёт уже развёрнутым и без метаданных поворота; станция по этим размерам и ждёт выход.
 */
export function videoFacts(s) {
  const turned = Math.abs(rotationOf(s) - 90) < 1 || Math.abs(rotationOf(s) - 270) < 1;
  const [w, h] = [toInt(s?.width), toInt(s?.height)];
  return {
    width: turned ? h : w, height: turned ? w : h, fps: s ? guessFps(s) : null,
    video_codec: s?.codec_name ?? null, pix_fmt: s?.pix_fmt ?? null, frames: toInt(s?.nb_read_frames),
  };
}

/** Звуковой поток ffprobe → {audio_codec, sample_rate}; дорожки нет — null. */
export function audioFacts(s) {
  return { audio_codec: s?.codec_name ?? null, sample_rate: toInt(s?.sample_rate) };
}

/**
 * Вывод `ffprobe -of json` (текст) → плоские факты файла: {duration_s, size_bytes, width, height, fps, video_codec,
 * pix_fmt, frames, audio_codec, sample_rate}; чего нет в файле — null. Длительность и размер — контейнера
 * (длительность — максимум по потокам, то, что показывает плеер). Не JSON-объект — MeasureError NO_PROBE.
 */
export function parseProbe(text) {
  let j;
  try { j = JSON.parse(String(text ?? "")); }
  catch (e) { throw new MeasureError("NO_PROBE", `вывод ffprobe не JSON (${e.message}): ${tail(text ?? "")}`); }
  if (j === null || typeof j !== "object" || Array.isArray(j)) throw new MeasureError("NO_PROBE", `вывод ffprobe — не объект JSON: ${tail(text ?? "")}`);
  const streams = Array.isArray(j.streams) ? j.streams : [];
  const format = j.format !== null && typeof j.format === "object" ? j.format : {};
  return {
    duration_s: toFinite(format.duration), size_bytes: toInt(format.size),
    ...videoFacts(streams.find((s) => s?.codec_type === "video")),
    ...audioFacts(streams.find((s) => s?.codec_type === "audio")),
  };
}

/**
 * ffprobe по файлу → parseProbe. countFrames — ещё и число кадров (декодирует весь файл: только когда оно нужно).
 * run — шов для тестов (сигнатура spawnSync). Отказ ffprobe — MeasureError FFPROBE.
 */
export function probeMedia(file, { run = spawnSync, ffprobe = "ffprobe", countFrames = false, timeout = 120_000 } = {}) {
  const args = ["-v", "error", ...(countFrames ? ["-count_frames"] : []), "-show_entries", PROBE_ENTRIES, "-of", "json", file];
  const r = run(ffprobe, args, { encoding: "utf8", timeout, maxBuffer: 16 << 20 });
  if (r.status !== 0) {
    const why = r.error ? r.error.message : `ffprobe exit ${r.status}${r.signal ? ` (${r.signal})` : ""}`;
    throw new MeasureError("FFPROBE", `ffprobe ${file}: ${why}: ${tail(r.stderr ?? "")}`);
  }
  return parseProbe(r.stdout);
}

/**
 * Полный замер файла: probeMedia плюс громкость и true peak той же measureLoudness, если в файле есть звук.
 * Цифровая тишина (−inf) и файл без дорожки дают lufs и true_peak null — в JSON бесконечность не пишется.
 */
export function measureFile(file, { target, run = spawnSync, ffprobe = "ffprobe", countFrames = false } = {}) {
  const facts = probeMedia(file, { run, ffprobe, countFrames });
  let lufs = null, truePeak = null;
  if (facts.audio_codec != null) {
    const m = measureLoudness(file, { target, run });
    lufs = Number.isFinite(m.i) ? m.i : null;
    truePeak = Number.isFinite(m.tp) ? m.tp : null;
  }
  return { ...facts, lufs, true_peak: truePeak };
}

// ---- сверка с ожиданием станции --------------------------------------------------------------------------------

const LABELS = {
  duration_s: "длительность, с", size_bytes: "размер файла, байт", width: "ширина", height: "высота", fps: "частота кадров",
  video_codec: "видеокодек", pix_fmt: "формат пикселей", frames: "кадров", audio_codec: "аудиокодек", sample_rate: "частота дискретизации",
  lufs: "громкость, LUFS", true_peak: "true peak, dBTP",
};

const round = (x, d) => (x == null || !Number.isFinite(x) ? x : Math.round(x * 10 ** d) / 10 ** d);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const show = (v) => (v == null ? "нет" : typeof v === "number" ? String(round(v, 3)) : String(v));
const wantText = (w) => {
  if (isObj(w) && "target" in w) return `${show(w.target)} ± ${show(w.tolerance)}`;
  if (isObj(w) && "max" in w) return `не выше ${show(w.max)}`;
  if (isObj(w) && "min" in w) return `не ниже ${show(w.min)}`;
  return show(w);
};

/**
 * Факты (measureFile/parseProbe) против ожидания станции → список расхождений {field, expected, actual, text}; пусто —
 * сошлось. Проверяются только поля из expected, в его порядке. Ожидание поля:
 *   {target, tolerance} — число с допуском (разница округляется до сотых, как показывает ffmpeg);
 *   {max} / {min}       — потолок / пол;
 *   значение            — точное совпадение; null — «этого быть не должно» (файл без звука).
 * Число там, где замера нет (null), — расхождение «не измерено», а не молчаливый успех.
 */
export function verifyFacts(facts, expected) {
  const bad = [];
  for (const [field, want] of Object.entries(expected ?? {})) {
    const got = facts?.[field] ?? null;
    const head = `${field} (${LABELS[field] ?? field}): ожидали ${wantText(want)}`;
    const add = (tail_) => bad.push({ field, expected: want, actual: got, text: `${head}${tail_}` });
    if (isObj(want)) {
      if (typeof got !== "number" || !Number.isFinite(got)) { add(", не измерено"); continue; }
      if ("target" in want) {
        const diff = round(got - want.target, 2);
        if (Math.abs(diff) > want.tolerance) add(`, получили ${show(got)} (разница ${diff})`);
      } else if ("max" in want) {
        if (got > want.max) add(`, получили ${show(got)}`);
      } else if ("min" in want) {
        if (got < want.min) add(`, получили ${show(got)}`);
      } else throw new Error(`verifyFacts: ожидание поля ${field} — ${JSON.stringify(want)}: нужны target+tolerance, max или min`);
    } else if (got !== want) add(`, получили ${show(got)}`);
  }
  return bad;
}

/**
 * Предупреждение о пике: true peak выше потолка цели (TP + допуск) — строка, иначе null. Не вердикт: пик после loudnorm
 * и AAC станция не гарантирует (limiter держит TP в float, кодек перелетает), поэтому он пишется в sidecar и называется
 * вслух, а клип не отбрасывается. Нет замера пика — null (нечего сравнивать).
 */
export function peakAdvisory(truePeak, { TP, tolerance }) {
  if (!Number.isFinite(truePeak)) return null;
  const ceiling = round(TP + tolerance, 3);
  if (truePeak <= ceiling) return null;
  return `true peak ${show(truePeak)} dBTP выше ${ceiling} (цель TP ${TP} + допуск ${tolerance}); клип выдан, пик в вердикт не входит`;
}

/**
 * Допуск длительности готового файла, с: пол 0.25 с (кадр видео, приминг и хвост AAC), несколько кадров на округление
 * (frames — по числу стыков), доля длины на длинных файлах (атемпо и склейка копят доли секунды).
 */
export function durationTolerance(expectedS, { fps = 25, frames = 3, floor = 0.25, rel = 0.005 } = {}) {
  return round(Math.max(floor, frames / fps, rel * expectedS), 3);
}

// ---- запись в sidecar ------------------------------------------------------------------------------------------

/**
 * Замер → запись sidecar ($defs/measured схемы): verified, длительность, размер, кадр, fps, кодеки, LUFS и true peak (если
 * измерены) и ожидание, против которого шла сверка. Станция зовёт её после verifyFacts без расхождений; записи
 * без verified:true на готовый файл она не пишет.
 */
export function measuredRecord(facts, expected, { verified = true } = {}) {
  const rec = {
    verified, duration_s: round(facts.duration_s, 3), size_bytes: facts.size_bytes, width: facts.width, height: facts.height,
    fps: round(facts.fps, 3), video_codec: facts.video_codec,
  };
  if (facts.pix_fmt != null) rec.pix_fmt = facts.pix_fmt;
  rec.audio_codec = facts.audio_codec ?? null;
  if (Number.isFinite(facts.lufs)) rec.lufs = facts.lufs;
  if (Number.isFinite(facts.true_peak)) rec.true_peak = facts.true_peak;
  rec.expected = expected;
  return rec;
}

/** Черновик рядом с файлом: `<имя>.part<расширение>` (расширение остаётся — по нему ffmpeg выбирает контейнер). */
export function draftPath(file) {
  const { dir, name, ext } = parse(file);
  return join(dir, `${name}.part${ext}`);
}
