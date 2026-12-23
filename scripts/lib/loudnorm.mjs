// loudnorm.mjs — нормализация громкости клипа двумя проходами loudnorm
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LOUDNORM_REPORT } from "./measure.mjs";

export const AUDIO_CONFIG_PATH = join(import.meta.dirname, "..", "..", "config", "audio.json");

// допустимые значения параметров фильтра loudnorm (ffmpeg): вне них ffmpeg отказал бы уже на рендере
const RANGES = { I: [-70, -5], TP: [-9, 0], LRA: [1, 50] };

/** config/audio.json → { I, TP, LRA, tolerance, path }. Битый конфиг — исключение, тихого дефолта нет. */
export function loadAudioConfig(path = AUDIO_CONFIG_PATH) {
  let raw;
  try { raw = JSON.parse(readFileSync(path, "utf8")); }
  catch (e) { throw new Error(`audio-конфиг ${path} не читается: ${e.message}`); }
  const ln = raw?.loudnorm ?? {};
  const cfg = { path };
  for (const [k, [lo, hi]] of Object.entries(RANGES)) {
    const v = ln[k];
    if (typeof v !== "number" || !Number.isFinite(v) || v < lo || v > hi) {
      throw new Error(`audio-конфиг ${path}: loudnorm.${k} = ${JSON.stringify(v)} — нужно число от ${lo} до ${hi}`);
    }
    cfg[k] = v;
  }
  const tol = raw?.tolerance_lu;
  if (typeof tol !== "number" || !Number.isFinite(tol) || tol <= 0) {
    throw new Error(`audio-конфиг ${path}: tolerance_lu = ${JSON.stringify(tol)} — нужно положительное число LU`);
  }
  cfg.tolerance = tol;
  return cfg;
}

const f2 = (x) => x.toFixed(2);
const r2 = (x) => Number(f2(x)); // то, что второй проход получает в measured_* (два знака)

/**
 * Второй проход: отчёт первого (parseLoudnormReport/measureLoudness) → строка фильтра loudnorm.
 * Фильтр печатает свой отчёт (LOUDNORM_REPORT): из него cut узнаёт, исполнил ли ffmpeg linear.
 * Тишина (-inf) и прочие нечисла — исключение: нормализовать нечего, решает вызывающий.
 */
export function secondPassFilter(measured, cfg) {
  const m = { measured_I: measured?.i, measured_TP: measured?.tp, measured_LRA: measured?.lra, measured_thresh: measured?.thresh, offset: measured?.targetOffset };
  for (const [k, v] of Object.entries(m)) {
    if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`второй проход loudnorm: ${k} = ${v} — замер не годится`);
  }
  return `loudnorm=I=${cfg.I}:TP=${cfg.TP}:LRA=${cfg.LRA}`
    + `:measured_I=${f2(m.measured_I)}:measured_TP=${f2(m.measured_TP)}:measured_LRA=${f2(m.measured_LRA)}`
    + `:measured_thresh=${f2(m.measured_thresh)}:offset=${f2(m.offset)}:linear=true:${LOUDNORM_REPORT}`;
}

/**
 * Почему второй проход с linear=true уйдёт в dynamic: строка причин или null (препятствия нет).
 * Условие — init() af_loudnorm ffmpeg 9.1: значения measured_* не по умолчанию (LRA ≠ 0 — ровный
 * сигнал отсекается молча), пик после усиления measured_TP + (I − measured_I) ≤ TP, measured_LRA ≤ LRA.
 * Только для объяснения в stderr: режим, который ffmpeg исполнил на деле, cut читает из отчёта.
 */
export function linearBlocker(measured, cfg) {
  const i = r2(measured.i), tp = r2(measured.tp), lra = r2(measured.lra), thresh = r2(measured.thresh);
  const why = [];
  if (lra === 0) why.push("LRA отрезка 0 LU (ровный сигнал) — linear=true ffmpeg не исполняет");
  if (i === 0 || thresh === -70 || tp === 99) why.push(`замер совпал со значением по умолчанию ffmpeg (I ${i}, TP ${tp}, thresh ${thresh})`);
  const peak = r2(tp + (cfg.I - i));
  if (peak > cfg.TP) why.push(`пик после усиления ${peak} dBTP выше потолка TP ${cfg.TP}`);
  if (lra > cfg.LRA) why.push(`LRA отрезка ${lra} LU шире цели ${cfg.LRA}`);
  return why.length ? why.join("; ") : null;
}

/** Повторный замер готового файла против цели: { ok, lufs, delta } (delta = замер − цель, LU). */
export function loudnessVerdict(measured, cfg) {
  const lufs = measured?.i;
  const delta = Number.isFinite(lufs) ? Math.round((lufs - cfg.I) * 100) / 100 : lufs - cfg.I;
  return { ok: Number.isFinite(lufs) && Math.abs(delta) <= cfg.tolerance, lufs, delta };
}
