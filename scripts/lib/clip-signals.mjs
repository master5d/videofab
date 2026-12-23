// clip-signals.mjs — сигналы готового клипа
//
// Что видно в выводе ffmpeg 9.1:
// - blackdetect закрывает чёрный отрезок на конце файла сам (black_end = последний кадр);
// - freezedetect замерший кадр до конца файла печатает только началом — конец берётся из `Duration:`
//   с отметкой to_end; длительности нет (N/A) — конец null, а не выдуманное число;
// - чёрное длиннее порога стопа — одновременно и чёрное, и замерший кадр (чёрный кадр не меняется).
import { spawnSync } from "node:child_process";
import { statSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { basename } from "node:path";
import { UsageError, SoftError, num } from "./args.mjs";
import { siblingPath } from "./media.mjs";

export const SCHEMA = "clip-signals/v1";

// Пороги по умолчанию — значения самих фильтров ffmpeg, кроме чёрного: у blackdetect d=2, но в коротком клипе
// полсекунды чёрного уже дефект (вспышка чёрного на склейке, пустой первый кадр).
export const DEFAULTS = Object.freeze({
  black_min_s: 0.5,     // blackdetect d: минимальная длина чёрного отрезка, с
  black_pix_th: 0.10,   // blackdetect pix_th: порог «чёрного» пикселя, доля 0..1
  freeze_min_s: 2,      // freezedetect d: минимальная длина замершего кадра, с
  freeze_noise_db: -60, // freezedetect n: допуск шума, дБ
  scene_threshold: 10,  // scdet t: порог смены сцены, 0..100
});
const KEYS = Object.keys(DEFAULTS);

/** Флаг станции → параметр, с границами. Вне границ или не число — UsageError (rc 1 и usage). */
const FLAGS = [
  ["black", "black_min_s", (v) => v > 0, "больше 0 (секунды)"],
  ["pix-th", "black_pix_th", (v) => v >= 0 && v <= 1, "от 0 до 1"],
  ["freeze", "freeze_min_s", (v) => v > 0, "больше 0 (секунды)"],
  ["noise", "freeze_noise_db", (v) => v < 0, "меньше 0 (дБ)"],
  ["scene", "scene_threshold", (v) => v >= 0 && v <= 100, "от 0 до 100"],
];
export const FLAG_NAMES = FLAGS.map(([f]) => f);

export function paramsFromFlags(flags) {
  const p = { ...DEFAULTS };
  for (const [flag, key, ok, range] of FLAGS) {
    const v = num(flags, flag, DEFAULTS[key]);
    if (!ok(v)) throw new UsageError(`--${flag} ожидает число ${range}, получено «${flags[flag]}»`);
    p[key] = v;
  }
  return p;
}

export function filterChain(p) {
  return `blackdetect=d=${p.black_min_s}:pix_th=${p.black_pix_th},` +
    `freezedetect=n=${p.freeze_noise_db}dB:d=${p.freeze_min_s},` +
    `scdet=t=${p.scene_threshold}`;
}

/** Аргументы ОДНОГО прохода: три фильтра в одной цепочке -vf, кадры никуда не пишутся. */
export function signalsArgs(src, p = DEFAULTS) {
  return ["-hide_banner", "-nostats", "-loglevel", "info", "-i", src, "-map", "0:v:0",
    "-vf", filterChain(p), "-an", "-sn", "-dn", "-f", "null", "-"];
}

const NUM = "(-?[\\d.]+(?:e[-+]?\\d+)?)";
const RE_DURATION = /Duration:\s*(\d+):(\d+):([\d.]+)/;
const RE_BLACK = new RegExp(`black_start:\\s*${NUM}\\s+black_end:\\s*${NUM}\\s+black_duration:\\s*${NUM}`);
const RE_FREEZE_START = new RegExp(`lavfi\\.freezedetect\\.freeze_start:\\s*${NUM}`);
const RE_FREEZE_END = new RegExp(`lavfi\\.freezedetect\\.freeze_end:\\s*${NUM}`);
const RE_SCENE = new RegExp(`lavfi\\.scd\\.score:\\s*${NUM},\\s*lavfi\\.scd\\.time:\\s*${NUM}`);

const round = (x) => Math.round(x * 1e6) / 1e6;

/** stderr ffmpeg → { duration_s, black[], freeze[], scenes[] }. Чистая функция. */
export function parseSignals(stderr) {
  let duration_s = null;
  const black = [], freeze = [], scenes = [];
  let open = null; // начатый, но не закрытый замерший кадр
  for (const line of String(stderr).split(/\r?\n/)) {
    let m;
    if (duration_s === null && (m = RE_DURATION.exec(line))) {
      duration_s = round(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]));
    } else if ((m = RE_BLACK.exec(line))) {
      black.push({ start: Number(m[1]), end: Number(m[2]), duration: Number(m[3]) });
    } else if ((m = RE_FREEZE_START.exec(line))) {
      open = Number(m[1]);
    } else if ((m = RE_FREEZE_END.exec(line))) {
      const end = Number(m[1]);
      const start = open ?? end; // конец без начала в выводе не встречался — не терять отрезок
      freeze.push({ start, end, duration: round(end - start), to_end: false });
      open = null;
    } else if ((m = RE_SCENE.exec(line))) {
      scenes.push({ time: Number(m[2]), score: Number(m[1]) });
    }
  }
  if (open !== null) {
    const end = duration_s;
    freeze.push({ start: open, end, duration: end === null ? null : round(end - open), to_end: true });
  }
  return { duration_s, black, freeze, scenes };
}

export const fingerprint = (st) => ({ size: st.size, mtime_ms: st.mtimeMs });
export const sidecarPath = (src) => siblingPath(src, ".signals.json");

/** sidecar годен, если схема, отпечаток файла и пороги совпадают. */
export function isFresh(side, fp, p) {
  return side?.schema === SCHEMA &&
    side.fingerprint?.size === fp.size && side.fingerprint?.mtime_ms === fp.mtime_ms &&
    KEYS.every((k) => side.params?.[k] === p[k]);
}

/** Настоящий ffmpeg. Нет в PATH — SoftError, а не стек ENOENT. */
export function runFfmpeg(args) {
  const r = spawnSync("ffmpeg", args, { encoding: "utf8", maxBuffer: 256 << 20, windowsHide: true });
  if (r.error) throw new SoftError(`ffmpeg не запустился: ${r.error.code === "ENOENT" ? "нет ffmpeg в PATH" : r.error.message}`);
  return { status: r.status, stderr: r.stderr ?? "" };
}

function readSidecar(path) {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } // битый — пересчитать
}

/**
 * Сигналы клипа: из sidecar, если файл не менялся (размер + mtime) и пороги те же, иначе один проход ffmpeg.
 * @returns {{ path: string, cached: boolean, signals: object }}
 */
export function clipSignals(src, { params = DEFAULTS, force = false, run = runFfmpeg, now = () => new Date() } = {}) {
  const p = Object.fromEntries(KEYS.map((k) => [k, params[k] ?? DEFAULTS[k]]));
  const path = sidecarPath(src);
  const fp = fingerprint(statSync(src)); // до прохода: файл, сменившийся во время прохода, пересчитается в следующий раз
  if (!force) {
    const side = readSidecar(path);
    if (isFresh(side, fp, p)) return { path, cached: true, signals: side };
  }
  const r = run(signalsArgs(src, p));
  if (r.status !== 0) {
    const tail = String(r.stderr ?? "").trim().split(/\r?\n/).slice(-8).join("\n");
    throw new SoftError(`ffmpeg rc ${r.status} на ${src}:\n${tail}`);
  }
  const signals = {
    schema: SCHEMA, source: basename(src), fingerprint: fp, params: p, filters: filterChain(p),
    ...parseSignals(r.stderr), at: now().toISOString(),
  };
  writeFileSync(path, `${JSON.stringify(signals, null, 2)}\n`, "utf8");
  return { path, cached: false, signals };
}

const span = (a) => `${a.start.toFixed(2)}–${a.end === null ? "?" : a.end.toFixed(2)}`;

/** Одна строка сводки для станции. */
export function summary(src, { path, cached, signals: s }) {
  const list = (xs) => (xs.length ? ` (${xs.slice(0, 5).map(span).join(", ")}${xs.length > 5 ? ", …" : ""} с)` : "");
  return `${src}: чёрное ${s.black.length}${list(s.black)} · замерший кадр ${s.freeze.length}${list(s.freeze)} · ` +
    `смен сцены ${s.scenes.length} → ${path}${cached ? " (из sidecar, файл не менялся)" : ""}`;
}
