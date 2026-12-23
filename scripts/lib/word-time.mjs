import { UsageError } from "./args.mjs";
import { eventsOf } from "./storyboard.mjs";
import { findWord, sourceToTight } from "./word-cue.mjs";

export function checkAnchor(words, { wordIndex, word }) {
  if (!Number.isInteger(wordIndex) || wordIndex < 0 || wordIndex >= words.length) {
    return { ok: false, reason: `нет слова с индексом ${wordIndex}: в words.json ${words.length} слов` };
  }
  const anchor = words[wordIndex];
  const candidates = [];
  for (let distance = 0; distance <= 10; distance++) {
    const indices = distance === 0 ? [wordIndex] : [wordIndex - distance, wordIndex + distance];
    for (const index of indices) {
      // findWord нужен только для сравнения текста. Длительность здесь условная, чтобы искать и нулевые слова.
      if (words[index]) candidates.push({ word: words[index].word, index, start: 0, end: 1 });
    }
  }
  let match;
  try {
    match = findWord(candidates, word, { nearest: false });
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
  }
  if (match?.index === wordIndex) {
    return anchor.end <= anchor.start ? { ok: true, warn: "время слова приблизительное" } : { ok: true };
  }
  const hint = match ? `; ближайшее совпадение — индекс ${match.index}` : "";
  return { ok: false, reason: `индекс ${wordIndex} — «${anchor.word}», в сценарии «${word}»${hint}` };
}

export function anchorTime(words, event, { factor = 1, report } = {}) {
  const verified = checkAnchor(words, event);
  if (!verified.ok) throw new UsageError(verified.reason);
  return Math.max(0, sourceToTight(words[event.wordIndex].start, report, { factor }) - (event.appear ?? 0));
}

export function resolveEvents(sb, words, opts) {
  return sb.shots.flatMap((shot) => eventsOf(shot).events.map((event) => {
    const row = { shot: shot.id, kind: event.kind, word_index: event.wordIndex, word: event.word };
    try {
      return { ...row, t: anchorTime(words, event, opts) };
    } catch (e) {
      if (!(e instanceof UsageError)) throw e;
      return { ...row, error: e.message };
    }
  }));
}
