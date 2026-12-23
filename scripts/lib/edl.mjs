import { UsageError } from "./args.mjs";

/** EDL перечисляет вырезы в секундах исходника. Пустой список оставляет весь файл. */
export function validateEdl(edl, duration = Infinity) {
  if (!Array.isArray(edl)) throw new UsageError("EDL: ожидался массив вырезов");
  let previousEnd = 0;
  let previousBeat = 0;
  for (const [i, cut] of edl.entries()) {
    if (!cut || !Number.isFinite(cut.start) || !Number.isFinite(cut.end)
      || cut.start < previousEnd || cut.end <= cut.start || cut.end > duration
      || !Number.isInteger(cut.beat) || cut.beat <= previousBeat
      || !["source", "quote", "reason"].every((key) => typeof cut[key] === "string")
      || !cut.source.trim() || !cut.reason.trim()) {
      throw new UsageError(`EDL: запись №${i + 1} — нужны source, quote, reason, возрастающий beat и непересекающиеся start/end в пределах видео`);
    }
    previousEnd = cut.end;
    previousBeat = cut.beat;
  }
  return edl;
}

export function edlFromDuplicates(words, { minWords = 4, windowS = 20, source = "source" } = {}) {
  if (!Number.isInteger(minWords) || minWords < 1 || !Number.isFinite(windowS) || windowS <= 0) {
    throw new UsageError("EDL: minWords должно быть положительным целым, windowS — положительным числом");
  }
  const tokens = words.map((word) => ({
    ...word, key: word.word.toLowerCase().replace(/\p{P}/gu, ""),
  })).filter((word) => word.key);
  const keyAt = (i) => JSON.stringify(tokens.slice(i, i + minWords).map((word) => word.key));
  const occurrences = new Map();
  for (let i = 0; i + minWords <= tokens.length; i++) {
    const key = keyAt(i);
    if (!occurrences.has(key)) occurrences.set(key, { indices: [], cursor: 0 });
    occurrences.get(key).indices.push(i);
  }
  const cuts = [];
  for (let i = 0; i + minWords <= tokens.length; i++) {
    const group = occurrences.get(keyAt(i));
    // Более ранние позиции уже не понадобятся при поиске этой же фразы.
    while (group.indices[group.cursor] < i + minWords) group.cursor++;
    for (let j = group.cursor; j < group.indices.length; j++) {
      const next = group.indices[j];
      if (tokens[next].start - tokens[i].start > windowS) break;
      let length = minWords;
      while (i + length < next && tokens[next + length]?.key === tokens[i + length].key) length++;
      const first = tokens.slice(i, i + length).find((word) => word.end > word.start);
      const restart = tokens.slice(next, next + length).find((word) => word.end > word.start);
      if (!first || !restart || restart.start <= first.start) continue;
      const quote = tokens.slice(i, i + length).map((word) => word.word).join(" ");
      const previous = cuts.at(-1);
      if (previous?.end === first.start) {
        previous.end = restart.start;
        previous.quote += ` / ${quote}`;
      } else {
        cuts.push({ source, start: first.start, end: restart.start, beat: cuts.length + 1, quote, reason: "ранний дубль" });
      }
      i = next - 1;
      break;
    }
  }
  return cuts;
}

/** Сдвигает края внутрь выреза, если таймкоды пересекаются, и сохраняет поле в доступной паузе. */
export function alignEdl(edl, words, pad) {
  const seconds = (n) => Number(n.toFixed(9));
  const speech = [];
  for (const { start, end } of words) {
    if (end <= start) continue;
    const previous = speech.at(-1);
    if (previous && start < previous.end) previous.end = Math.max(previous.end, end);
    else speech.push({ start, end });
  }
  function neighbors(time) {
    let lo = 0;
    let hi = speech.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (speech[mid].start < time) lo = mid + 1;
      else hi = mid;
    }
    return [speech[lo - 1], speech[lo]];
  }
  return edl.flatMap((cut) => {
    let { start, end } = cut;
    const [beforeStart] = neighbors(start);
    if (beforeStart?.end > start) start = beforeStart.end;
    const [beforeEnd] = neighbors(end);
    if (beforeEnd?.end > end) end = beforeEnd.start;
    const [left, afterStart] = neighbors(start);
    const [right, afterEnd] = neighbors(end);
    if (left) start = Math.max(start, Math.min(seconds(left.end + pad), afterStart?.start ?? end));
    if (afterEnd) end = Math.min(end, Math.max(right?.end ?? start, seconds(afterEnd.start - pad)));
    return end > start ? [{ ...cut, start, end }] : [];
  });
}

export function keepFromEdl(edl, duration) {
  validateEdl(edl, duration);
  const keep = [];
  let cursor = 0;
  for (const { start, end } of edl) {
    if (start > cursor) keep.push([cursor, start]);
    cursor = end;
  }
  if (cursor < duration) keep.push([cursor, duration]);
  return keep;
}
