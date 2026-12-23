// yield.mjs — выход клипов на час записи
//
// «Выше порога» — то же правило, по которому cut отсеивает слабое до рендера: слабый клип — оценка ниже
// порога (isWeak), на самом пороге клип проходит. Клип без оценки cut рендерит, но «выше порога» про него неизвестно —
// в число он не входит и назван отдельно (unscored), чтобы число не раздувалось молча.
// Час — длина ИСХОДНИКА (ffprobe по записи), а не сумма клипов.

/** Клип ниже порога: cut его не рендерит. Порог 0 — резать нечего; клип без оценки (null, нет поля) не слабый. */
export function isWeak(clip, minScore) {
  return minScore > 0 && clip?.score != null && clip.score < minScore;
}

/**
 * Выход клипов: { min_score, total, above, unscored, source_s, hours, per_hour }.
 * above — клипы с оценкой не ниже порога; unscored — без оценки (в above не входят); per_hour = above / часы исходника,
 * null, если длина исходника неизвестна или не положительна (не NaN и не Infinity).
 */
export function clipYield({ clips, minScore, sourceSeconds }) {
  const list = Array.isArray(clips) ? clips : [];
  const scored = list.filter((c) => c?.score != null);
  const above = scored.filter((c) => !isWeak(c, minScore)).length;
  const known = typeof sourceSeconds === "number" && Number.isFinite(sourceSeconds) && sourceSeconds > 0;
  const hours = known ? sourceSeconds / 3600 : null;
  return {
    min_score: minScore, total: list.length, above, unscored: list.length - scored.length,
    source_s: known ? sourceSeconds : null, hours, per_hour: known ? above / hours : null,
  };
}

/** Строка отчёта станции: «выход: клипов не ниже --min-score 55: 2 из 4 (без оценки: 1) · исходник 1.50 ч (5400 с) · 1.3 в час». */
export function yieldLine(y) {
  const head = `выход: клипов не ниже --min-score ${y.min_score}: ${y.above} из ${y.total} (без оценки: ${y.unscored})`;
  if (y.per_hour == null) return `${head} · длина исходника неизвестна — число на час не посчитано`;
  return `${head} · исходник ${y.hours.toFixed(2)} ч (${Number(y.source_s.toFixed(1))} с) · ${y.per_hour.toFixed(1)} в час`;
}
