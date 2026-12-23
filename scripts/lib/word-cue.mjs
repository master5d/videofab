import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { UsageError } from "./args.mjs";
import { seamSeconds } from "./jumpcut-graph.mjs";
import { readWords } from "./words.mjs";

const normalized = (text) => text.toLowerCase().replace(/\p{P}/gu, "").trim();

/** Слова идут в порядке исходной записи. При совпадении берём первое. */
export function findWord(words, query, { nearest = true } = {}) {
  const key = typeof query === "string" ? normalized(query) : "";
  const match = key && words.find((w) => normalized(w.word) === key);
  if (!match) throw new UsageError(`слово «${query}» не найдено`);
  if (match.end > match.start) return match;

  let best, distance = Infinity;
  if (nearest) for (const word of words) {
    if (word.end <= word.start) continue;
    const gap = Math.max(0, match.start - word.end, word.start - match.end);
    if (gap < distance) {
      best = word;
      distance = gap;
    }
  }
  if (!best) throw new UsageError(`слово «${query}» без ненулевой метки`);
  return best;
}

function leadIn(start, appear = 0) {
  if (!Number.isFinite(appear) || appear < 0) throw new UsageError("appear — неотрицательная длительность в секундах");
  return Math.max(0, start - appear);
}

export function cueStart(words, query, { appear } = {}) {
  return leadIn(findWord(words, query).start, appear);
}

/** keep — полуоткрытые интервалы исходника в порядке монтажа. */
export function sourceToTight(sourceSec, jumpcutReport, { factor = 1 } = {}) {
  if (!Number.isFinite(factor) || factor <= 0) throw new UsageError("factor — положительный постоянный множитель");
  if (!Number.isFinite(sourceSec) || sourceSec < 0) throw new UsageError(`неверная секунда исходника: ${sourceSec}`);
  if (!jumpcutReport || (!jumpcutReport.keep && jumpcutReport.cuts === 0)) return sourceSec / factor;

  const { keep, seam = "none", fps } = jumpcutReport;
  if (!Array.isArray(keep)) throw new UsageError("в отчёте jumpcut нет интервалов keep");
  let elapsed = 0, previousEnd = 0, previousLength = 0;
  for (const interval of keep) {
    const [start, end] = Array.isArray(interval) ? interval : [];
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < previousEnd || end <= start) {
      throw new UsageError("неверный интервал keep в отчёте jumpcut");
    }
    if (sourceSec < start) break;
    const length = end - start;
    if (previousLength) {
      if (seam === "morph") elapsed += seamSeconds({ seam, fps });
      if (seam === "xfade") elapsed -= Math.min(seamSeconds({ seam, fps }), 0.4 * Math.min(previousLength, length));
    }
    if (sourceSec < end) return (elapsed + sourceSec - start) / factor;
    elapsed += length;
    previousEnd = end;
    previousLength = length;
  }
  throw new UsageError(`секунда ${sourceSec} попала в вырез jumpcut или за пределы исходника`);
}

export function lineCueTime(lines, id, point, { factor, inputs }) {
  const lineId = point?.id ?? id;
  const line = lines.find((l) => l.id === lineId);
  if (!line) throw new UsageError(`нет реплики ${lineId}`);
  if (typeof point === "number") return line.start + line.dur * point;
  try {
    const { words, report } = inputs(lineId);
    const start = findWord(words, point.word).start;
    return line.start + leadIn(sourceToTight(start, report, { factor }), point.appear);
  } catch (e) {
    throw new UsageError(`${lineId}, слово «${point.word}»: ${e.message}`);
  }
}

export function circleInputs({ circlesDir, raw }) {
  return (id) => {
    const words = readWords(join(circlesDir, id, "words.json"));
    const file = join(circlesDir, `${id}.jumpcut.json`);
    const report = !raw && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
    return { words, report };
  };
}

export function planWindows(brollPlan, timeline, { factor, inputs }) {
  return brollPlan.map((row) => {
    const start = lineCueTime(timeline, row.id, row.from, { factor, inputs });
    const end = lineCueTime(timeline, row.id, row.until, { factor, inputs });
    if (end <= start) throw new UsageError(`${row.clip}: конец окна B-roll должен быть позже начала`);
    return { ...row, start, end, win: end - start };
  });
}

export function wordRefIds(brollPlan) {
  const ids = new Set();
  for (const { id, from, until } of brollPlan) {
    for (const point of [from, until]) {
      if (point && typeof point === "object") ids.add(point.id ?? id);
    }
  }
  return ids;
}
