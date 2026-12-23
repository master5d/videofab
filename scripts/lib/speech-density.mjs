// speech-density.mjs — редкая речь.
export const MIN_WORDS = 8;
export const MIN_WPM = 5;
export const NO_SPEECH = "речи нет, отбор по тексту невозможен";

// слово — пробег букв и цифр; дефис и апостроф внутри слова его не рвут («stop-motion», «don't»)
const WORD = /[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu;

// Языки без пробелов между словами (китайский, японский, тайский, лаосский, кхмерский, бирманский): пробег букв без знаков
// препинания — целая фраза, а не слово, и запись без запятых получила бы «речи нет». Такие пробеги режет словарь ICU
// (Intl.Segmenter); остальные — как раньше, одним словом на пробег (Segmenter рвёт «stop-motion» на два, а тесты и порог
// отлажены на прежнем счёте). Границы слов в словаре приблизительные: счёт для этих языков — оценка, не точное число.
// Нет Intl.Segmenter (сборка Node без ICU) — пробег считается одним словом: счёт занижается, станция отказывает «речи нет»
// чаще, а не реже (отказ назван числом слов, не молчит).
const NO_SPACE_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const SEGMENTER = typeof Intl?.Segmenter === "function" ? new Intl.Segmenter("en", { granularity: "word" }) : null;

function runWords(run) {
  if (!SEGMENTER || !NO_SPACE_SCRIPT.test(run)) return 1;
  let n = 0;
  for (const s of SEGMENTER.segment(run)) if (s.isWordLike) n++;
  return n || 1;
}

export function countWords(text) {
  if (typeof text !== "string") return 0;
  let n = 0;
  for (const m of text.matchAll(WORD)) n += runWords(m[0]);
  return n;
}

export function transcriptWords(segments) {
  return segments.reduce((n, s) => n + countWords(s?.text), 0);
}

/**
 * @param {{text: string}[]} segments  строки транскрипта (после обрезки хвоста за концом звука)
 * @param {number} durationS           длина записи в секундах
 * @returns {{ok: boolean, words: number, minutes: number|null, wpm: number|null, reason?: string}}
 *   «меньше» — строго: ровно 8 слов и ровно 5 слов в минуту ещё речь.
 */
export function checkSpeech(segments, durationS) {
  const words = transcriptWords(segments);
  if (!(Number.isFinite(durationS) && durationS > 0)) {
    return { ok: false, words, minutes: null, wpm: null, reason: `${NO_SPEECH}: длина записи неизвестна или нулевая, темп слов не посчитать (слов ${words})` };
  }
  const minutes = durationS / 60;
  const wpm = words / minutes;
  if (words >= MIN_WORDS && wpm >= MIN_WPM) return { ok: true, words, minutes, wpm };
  return {
    ok: false, words, minutes, wpm,
    reason: `${NO_SPEECH}: ${words} слов за ${minutes.toFixed(1)} мин (${wpm.toFixed(1)} сл/мин); нужно не меньше ${MIN_WORDS} слов и ${MIN_WPM} сл/мин`,
  };
}
