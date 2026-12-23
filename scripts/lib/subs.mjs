export const MAX_WORDS = 4;
export const MAX_CHARS = 42;
export const MIN_SECONDS = 0.4;
export const MAX_CHARS_PER_SECOND = 30;

const EPSILON = 1e-12;

/**
 * Делит блок по границам слов. Без длительности строит план на минимальном
 * времени показа выбранных кусков. Невыполнимые пороги означают отказ.
 */
export function shape(text, duration, { maxWords = MAX_WORDS } = {}) {
  const words = String(text ?? "").trim().split(/\s+/u).filter(Boolean);
  if (!words.length) return [];
  if (!Number.isInteger(maxWords) || maxWords < 1) throw new RangeError("maxWords должен быть целым числом ≥ 1");
  if (duration !== undefined && (!Number.isFinite(duration) || duration <= 0)) {
    throw new RangeError("длительность блока должна быть конечным числом > 0");
  }
  if (words.some((word) => [...word].length > MAX_CHARS)) {
    throw new RangeError(`слово длиннее ${MAX_CHARS} знаков`);
  }

  // Минимум времени на остаток позволяет взять длинный кусок, только если
  // оставшиеся слова тоже можно показать в отведённое время.
  const choices = [];
  const minimum = [];
  minimum[words.length] = 0;
  for (let start = words.length - 1; start >= 0; start--) {
    const candidates = [];
    for (let end = start + 1; end <= Math.min(start + maxWords, start + MAX_WORDS, words.length); end++) {
      const chunk = words.slice(start, end).join(" ");
      const length = [...chunk].length;
      if (length > MAX_CHARS) break;
      const seconds = Math.max(MIN_SECONDS, length / MAX_CHARS_PER_SECOND);
      candidates.unshift({ end, text: chunk, seconds, total: seconds + minimum[end] });
    }
    choices[start] = candidates;
    minimum[start] = Math.min(...candidates.map(({ total }) => total));
  }
  if (duration !== undefined && minimum[0] > duration + EPSILON) {
    throw new RangeError("длительность блока не позволяет соблюсти пороги титров");
  }

  const chunks = [];
  let remaining = duration ?? Infinity;
  for (let start = 0; start < words.length;) {
    const candidate = choices[start].find(({ total }) => total <= remaining + EPSILON);
    chunks.push({ ...candidate, count: candidate.end - start });
    remaining -= candidate.seconds;
    start = candidate.end;
  }
  const needed = chunks.reduce((sum, chunk) => sum + chunk.seconds, 0);
  const blockSeconds = duration ?? needed;
  const perWord = blockSeconds / words.length;
  const proportional = chunks.every(({ count, seconds }) => count * perWord + EPSILON >= seconds);
  let start = 0;
  return chunks.map(({ text, count, seconds, end: wordEnd }) => {
    const share = proportional ? count * perWord : seconds + (blockSeconds - needed) * count / words.length;
    const end = wordEnd === words.length ? blockSeconds : start + share;
    const cue = { start, end, text };
    start = end;
    return cue;
  });
}
