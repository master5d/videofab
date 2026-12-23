// clip-bounds.mjs — старт клипа с начала фразы

export const MAX_BACK_S = 10;
export const MAX_FWD_S = 5;
export const MAX_BACK_END_S = 3;
export const MIN_BACK_END_LEN_S = 10;

const EPS = 0.05; // старт курирования округлён до 0,1 с, строка транскрипта — до 0,01 с
const SENTENCE_END = /[.?!…]["»”')\]]*$/;
const ANY_PUNCT = /[.,?!;:…]/;
const r2 = (x) => Math.round(x * 100) / 100;
const endsSentence = (text) => SENTENCE_END.test(String(text).trim());
const hasPunctuation = (text) => ANY_PUNCT.test(String(text));

function snapStartWithWords(clip, segments, { words, maxBack, minStart, maxLen }) {
  const floor = Math.max(clip.start - maxBack - EPS, minStart, clip.end - maxLen);
  let nearest = -Infinity;
  const consider = (start) => {
    if (start >= floor && start <= clip.start + EPS
      && Math.abs(start - clip.start) < Math.abs(nearest - clip.start)) nearest = start;
  };
  segments.forEach((s, i) => {
    if (i === 0 || endsSentence(segments[i - 1].text)) consider(s.start);
  });
  words.forEach((w, i) => {
    if (!w.zero_length && (i === 0 || endsSentence(words[i - 1].word))) consider(w.start);
  });
  if (nearest !== -Infinity) return { start: nearest, moved: r2(clip.start - nearest), mid_start: false };

  // Пунктуация внутри строки со стартом клипа учитывается целиком, как при снапе по строкам.
  const current = segments.find((s) => s.end > clip.start + EPS);
  const nearFrom = Math.min(clip.start - maxBack - EPS, current?.start ?? Infinity);
  const near = (s) => s.end >= nearFrom && s.start <= Math.max(clip.start + EPS, current?.end ?? -Infinity);
  const punct = segments.some((s) => near(s) && hasPunctuation(s.text))
    || words.some((w) => near(w) && hasPunctuation(w.word));
  return { start: clip.start, moved: 0, mid_start: punct ? true : null };
}

function snapEndWithWords(clip, segments, { words, maxFwd, maxEnd, maxLen, maxBackEnd, minLen }) {
  const limit = Math.min(clip.end + maxFwd + EPS, maxEnd, clip.start + maxLen);
  const floor = Math.max(clip.end - maxBackEnd - EPS, clip.start + minLen);
  let forward = Infinity;
  let back = -Infinity;
  const consider = (end) => {
    if (end >= clip.end - EPS && end <= limit) forward = Math.min(forward, Math.max(end, clip.end));
    if (end < clip.end - EPS && end >= floor && end <= maxEnd) back = Math.max(back, end);
  };
  segments.forEach((s) => {
    if (endsSentence(s.text)) consider(s.end);
  });
  words.forEach((w) => {
    if (!w.zero_length && endsSentence(w.word)) consider(w.end);
  });
  const end = forward !== Infinity ? forward : back;
  if (end !== -Infinity) return { end, moved: r2(end - clip.end), mid_end: false };

  const near = (s) => s.end >= clip.end - maxBackEnd - EPS && s.start <= clip.end + maxFwd + EPS;
  const punct = segments.some((s) => near(s) && hasPunctuation(s.text))
    || words.some((w) => near(w) && hasPunctuation(w.word));
  return { end: clip.end, moved: 0, mid_end: punct ? true : null };
}

/** Границы фразы из промпта → точные границы строк. Внутренний таймкод расширяется до края фразы. */
export function restorePackedBounds(clip, segments, phraseMap) {
  const bounds = (time, column, key) => {
    const exact = phraseMap.find((pair) => Number(segments[pair[column]][key].toFixed(1)) === time);
    const strict = exact ?? phraseMap.find(([from, to]) => {
      const start = segments[from].start;
      const end = segments[to].end;
      return key === "start" ? time >= start && time < end : time > start && time <= end;
    });
    const containing = strict ?? phraseMap.find(([from, to]) => time >= segments[from].start - EPS
      && time <= segments[to].end + EPS);
    return containing ? segments[containing[column]][key] : NaN;
  };
  return { ...clip, start: bounds(clip.start, 0, "start"), end: bounds(clip.end, 1, "end") };
}

/**
 * @param {{start:number, end:number}} clip
 * @param {{start:number, end:number, text:string}[]} segments  строки transcript.json по порядку
 * @param {{maxBack?: number, minStart?: number, maxLen?: number, words?: ReturnType<typeof import("./words.mjs").parseWords>|null}} opts
 *   minStart — конец предыдущего клипа (не заходить на него), maxLen — предел длины клипа после сдвига
 * @returns {{start:number, moved:number, mid_start: boolean|null}}
 *   mid_start: false — клип начат с начала фразы; true — начало фразы не найдено в пределах сдвига;
 *   null — рядом в транскрипте нет ни одного знака, по тексту не судим (кусок нарезан по словам без пунктуации)
 */
export function snapStart(clip, segments, { maxBack = MAX_BACK_S, minStart = 0, maxLen = 120, words } = {}) {
  if (words?.length) return snapStartWithWords(clip, segments, { words, maxBack, minStart, maxLen });
  const stay = (mid) => ({ start: clip.start, moved: 0, mid_start: mid });
  const j = segments.findIndex((s) => s.end > clip.start + EPS); // строка, в которой (или перед которой) старт
  if (j < 0) return stay(null);
  const floor = Math.max(clip.start - maxBack, minStart) - EPS;
  let k = j;
  for (; k >= 0 && segments[k].start >= floor; k--) {
    const sentenceStart = k === 0 || endsSentence(segments[k - 1].text);
    if (!sentenceStart) continue;
    const start = segments[k].start;
    if (clip.end - start > maxLen) break;
    return { start, moved: r2(clip.start - start), mid_start: false };
  }
  // начала фразы нет в пределах сдвига: судим, есть ли вообще пунктуация в этом куске транскрипта
  const near = segments.filter((s, i) => i === j || (s.start >= clip.start - maxBack - EPS && s.start <= clip.start + EPS));
  return stay(near.some((s) => hasPunctuation(s.text)) ? true : null);
}

export function snapEnd(clip, segments, { maxFwd = MAX_FWD_S, maxEnd = Infinity, maxLen = 120, maxBackEnd = MAX_BACK_END_S, minLen = MIN_BACK_END_LEN_S, words } = {}) {
  if (words?.length) return snapEndWithWords(clip, segments, { words, maxFwd, maxEnd, maxLen, maxBackEnd, minLen });
  const stay = (mid) => ({ end: clip.end, moved: 0, mid_end: mid });
  const inside = segments.findIndex((s) => s.start < clip.end - EPS && s.end > clip.end + EPS);
  let from = inside;
  if (inside < 0) {
    const k = segments.findLastIndex((s) => s.end <= clip.end + EPS); // строка, на которой (или после которой) конец
    if (k >= 0 && endsSentence(segments[k].text)) {
      // конец уже после точки; если он на доли секунды раньше конца строки — до конца строки, не резать слово
      return segments[k].end > clip.end
        ? { end: segments[k].end, moved: r2(segments[k].end - clip.end), mid_end: false }
        : stay(false);
    }
    from = k + 1;
  }
  const limit = Math.min(clip.end + maxFwd, maxEnd) + EPS;
  for (let m = from; m < segments.length && segments[m].end <= limit; m++) {
    if (!endsSentence(segments[m].text)) continue;
    const end = segments[m].end;
    if (end - clip.start > maxLen) break;
    return { end, moved: r2(end - clip.end), mid_end: false };
  }
  // вперёд конца фразы нет: конец стоит в 0,1–3 с после точки предыдущего предложения — назад на неё
  const back = segments.findLast((s) => s.end <= clip.end + EPS && endsSentence(s.text));
  if (back && clip.end - back.end <= maxBackEnd + EPS && back.end - clip.start >= minLen) {
    return { end: back.end, moved: r2(back.end - clip.end), mid_end: false };
  }
  const near = segments.filter((s, i) => i >= Math.max(0, from - 1) && s.start <= clip.end + maxFwd + EPS);
  return stay(near.some((s) => hasPunctuation(s.text)) ? true : null);
}
