import { eventsOf, whereOf } from "../storyboard.mjs";
import { checkAnchor } from "../word-time.mjs";
import { readWords, WordsError } from "../words.mjs";

export function check(sb, ctx) {
  const parsed = sb.shots.map((shot) => ({ shot, ...eventsOf(shot) }));
  const findings = parsed.flatMap(({ findings }) => findings);
  const anchors = parsed.filter(({ events }) => events.length);
  if (!anchors.length) return findings;

  const where = whereOf(anchors[0].shot, "events");
  if (!ctx.words) {
    findings.push({ level: "warn", where, detail: "НЕ ПРОВЕРЕНО: words.json не найден (--words или рядом с раскадровкой) — ссылки на слова не сверены" });
    return findings;
  }

  let words;
  try {
    words = readWords(ctx.words);
  } catch (e) {
    if (!(e instanceof WordsError)) throw e;
    findings.push({ level: "error", where, detail: e.message });
    return findings;
  }

  for (const { shot, events } of anchors) {
    const where = whereOf(shot, "events");
    for (const event of events) {
      const anchor = checkAnchor(words, event);
      if (!anchor.ok) findings.push({ level: "error", where, detail: `слово не найдено: ${anchor.reason}` });
      else if (anchor.warn) findings.push({ level: "warn", where, detail: `индекс ${event.wordIndex} — «${event.word}»: ${anchor.warn}` });
    }
  }
  return findings;
}
