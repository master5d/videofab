import { formatLine } from "./curate-windows.mjs";

// Метка спикера входит в текст строки, чтобы тот же formatLine работал и в промптах окон.
export function packTranscript(segments) {
  const speakers = new Map();
  const phrases = [];
  const map = [];
  segments.forEach((row, index) => {
    const previous = segments[index - 1];
    const speaker = row.speaker || null;
    const text = row.text.trim();
    if (previous && speaker === (previous.speaker || null) && row.start < previous.end + 0.5) {
      const phrase = phrases.at(-1);
      phrase.end = row.end;
      phrase.text += ` ${text}`;
      map.at(-1)[1] = index;
      return;
    }
    if (speaker && !speakers.has(speaker)) speakers.set(speaker, speakers.size);
    phrases.push({ start: row.start, end: row.end, text: speaker ? `S${speakers.get(speaker)} ${text}` : text });
    map.push([index, index]);
  });
  return { phrases, map, text: phrases.map(formatLine).join("\n") };
}

// Грубая оценка одним правилом для обоих представлений, без выбора токенизатора модели.
export function estimateTokens(text) {
  return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}
