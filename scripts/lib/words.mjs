import { readFileSync, writeFileSync, renameSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EXIT, exitCodeOf } from "./exit-codes.mjs";

export class WordsError extends Error {
  constructor(message) {
    super(message);
    this.name = "WordsError";
    this.exitCode = EXIT.USAGE;
  }
}

const isNum = (x) => typeof x === "number" && Number.isFinite(x);

export const speakerLabel = (id) => `SPEAKER_${String(id).padStart(2, "0")}`;

export function parseWords(data, label = "words.json") {
  if (!data || typeof data !== "object" || !Array.isArray(data.words)) {
    const keys = data && typeof data === "object" ? (Object.keys(data).join(", ") || "—") : typeof data;
    throw new WordsError(`${label}: ожидалась форма {"words":[…]} (пословный транскрипт), в файле ключи: ${keys}`);
  }
  const words = [];
  data.words.forEach((w, i) => {
    const n = i + 1;
    const bad = (why) => new WordsError(`${label}: слово №${n} — ${why}`);
    if (!w || typeof w !== "object" || typeof w.word !== "string") throw bad("нет строки word");
    if (!isNum(w.start) || !isNum(w.end)) throw bad("start и end должны быть числами (секунды)");
    if (w.end < w.start) throw bad(`end ${w.end} раньше start ${w.start}`);
    let sp = w.speaker === "" ? null : (w.speaker ?? null); // пустая строка — тот же «спикера нет», что и null
    if (typeof sp === "number") {
      if (!Number.isInteger(sp) || sp < 0 || sp > 0xFFFFFFFF) throw bad(`speaker ${sp} — не целое от 0 до 4294967295 (u32)`);
      sp = speakerLabel(sp);
    } else if (sp !== null && typeof sp !== "string") {
      throw bad("speaker — целое число (id, с нуля), строка или null");
    }
    const prev = words[i - 1];
    if (prev && w.start < prev.start) throw bad(`начинается раньше предыдущего слова (${w.start} < ${prev.start})`);
    words.push({
      word: w.word, start: w.start, end: w.end,
      speaker: sp, speaker_confidence: isNum(w.speaker_confidence) ? w.speaker_confidence : null,
      zero_length: w.start === w.end, speaker_inferred: false,
    });
  });

  // ближайший слева и справа слова с известным спикером (по исходным значениям — выведенные за соседей не считаются)
  const known = words.map((w) => w.speaker !== null);
  const left = new Array(words.length).fill(-1);
  const right = new Array(words.length).fill(-1);
  for (let i = 0, last = -1; i < words.length; i++) { left[i] = last; if (known[i]) last = i; }
  for (let i = words.length - 1, next = -1; i >= 0; i--) { right[i] = next; if (known[i]) next = i; }
  words.forEach((w, i) => {
    if (known[i]) return;
    const p = left[i], q = right[i];
    if (p < 0 && q < 0) return;
    const dPrev = p < 0 ? Infinity : Math.max(0, w.start - words[p].end);
    const dNext = q < 0 ? Infinity : Math.max(0, words[q].start - w.end);
    w.speaker = words[dPrev <= dNext ? p : q].speaker;
    w.speaker_inferred = true;
  });
  return words;
}

/** Читает words.json с диска: parseWords + имя файла в отказе. */
export function readWords(file) {
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new WordsError(`${file}: не прочитан (${e.code ?? e.message})`);
  }
  return parseWords(data, file);
}

/**
 * Спикер строки [start, end) — тот, у кого больше слов внутри. Слово внутри, если его середина в [start, end):
 * слово на стыке двух строк голосует ровно в одной. Ничья — спикер, чьё слово в строке раньше. Внутри нет слов
 * с известным спикером — null (ближайшего спикера не подставляем).
 * @param {ReturnType<typeof parseWords>} words
 */
export function segmentSpeaker(words, start, end) {
  const votes = new Map(); // Map держит порядок вставки: при равенстве побеждает вставленный раньше
  for (const w of words) {
    if (w.start >= end) break; // слова по порядку start: дальше середина не может быть левее end
    const mid = (w.start + w.end) / 2;
    if (mid >= start && mid < end && w.speaker !== null) votes.set(w.speaker, (votes.get(w.speaker) ?? 0) + 1);
  }
  let best = null, bestN = 0;
  for (const [speaker, n] of votes) if (n > bestN) { best = speaker; bestN = n; }
  return best;
}

/** Копии строк с полем speaker (null, если спикера нет); вход не меняется. */
export function assignSpeakers(segments, words) {
  return segments.map((s) => ({ ...s, speaker: segmentSpeaker(words, s.start, s.end) }));
}

const KARAOKE_CUE = /^(?:(\d+):)?(\d{2}):(\d{2})\.(\d{3})\s+-->\s+(?:(\d+):)?(\d{2}):(\d{2})\.(\d{3})\s*$/;
const KARAOKE_TAG = /<(\d+):(\d{2})\.(\d{3})>/g;
const vttMs = (h, m, s, ms) => ((Number(h ?? 0) * 60 + Number(m)) * 60 + Number(s)) * 1000 + Number(ms);

export function parseKaraoke(text, label = "karaoke.vtt") {
  const lines = String(text).replace(/^﻿/, "").split(/\r?\n/);
  if (!/^WEBVTT\b/.test(lines[0] ?? "")) {
    throw new WordsError(`${label}: ожидался WebVTT (первая строка WEBVTT) — караоке-разметка`);
  }
  const words = [];
  let cueNo = 0;
  for (let i = 1; i < lines.length; i++) {
    const cue = KARAOKE_CUE.exec(lines[i]);
    if (!cue) continue; // заголовок реплики, NOTE и пустые строки — не слова
    cueNo++;
    const cueEnd = vttMs(cue[5], cue[6], cue[7], cue[8]) / 1000;
    const body = [];
    for (i++; i < lines.length && lines[i].trim() !== ""; i++) body.push(lines[i]);
    const text = body.join(" ").replace(/<\/?v[^>]*>/g, "");
    const tags = [...text.matchAll(KARAOKE_TAG)];
    if (tags.length === 0) throw new WordsError(`${label}: реплика №${cueNo} без меток слов (ждали <MM:SS.mmm>слово)`);
    if (text.slice(0, tags[0].index).trim() !== "") {
      throw new WordsError(`${label}: реплика №${cueNo} — текст до первой метки слова: «${text.slice(0, tags[0].index).trim()}»`);
    }
    const cueWords = tags.map((t, k) => {
      const from = t.index + t[0].length;
      const to = k + 1 < tags.length ? tags[k + 1].index : text.length;
      return { word: text.slice(from, to).trim(), start: vttMs(0, t[1], t[2], t[3]) / 1000 };
    });
    cueWords.forEach((w, k) => {
      const end = k + 1 < cueWords.length ? cueWords[k + 1].start : cueEnd;
      if (w.word !== "") words.push({ word: w.word, start: w.start, end, speaker: null, speaker_confidence: null });
    });
  }
  const out = { words, source: "karaoke" };
  parseWords(out, label); // монотонность и end ≥ start — теми же правилами, что у words.json от диаризации
  return out;
}

const USAGE = "usage: node scripts/lib/words.mjs speakers <transcript.json> <words.json> | karaoke <words.vtt> <words.json>";

function karaokeMain(vttPath, wordsPath) {
  let text;
  try {
    text = readFileSync(vttPath, "utf8");
  } catch (e) {
    throw new WordsError(`${vttPath}: не прочитан (${e.code ?? e.message})`);
  }
  const out = parseKaraoke(text, vttPath);
  const tmp = `${wordsPath}.tmp`;
  writeFileSync(tmp, JSON.stringify(out, null, 2), "utf8"); // UTF-8 без BOM; результат появляется только после разбора
  renameSync(tmp, wordsPath);
  console.log(`karaoke: ${out.words.length} words → ${wordsPath} (конец слова — по началу следующего, спикеров нет)`);
  return EXIT.OK;
}

function main(argv) {
  const [cmd, transcriptPath, wordsPath] = argv;
  if ((cmd !== "speakers" && cmd !== "karaoke") || !transcriptPath || !wordsPath) { console.error(USAGE); return EXIT.USAGE; }
  if (cmd === "karaoke") {
    try {
      return karaokeMain(transcriptPath, wordsPath);
    } catch (e) {
      console.error(`FAIL ${e.message}`);
      return exitCodeOf(e);
    }
  }
  try {
    let transcript;
    try {
      transcript = JSON.parse(readFileSync(transcriptPath, "utf8"));
    } catch (e) {
      throw new WordsError(`${transcriptPath}: не прочитан (${e.code ?? e.message})`);
    }
    const segments = transcript?.segments;
    if (!Array.isArray(segments) || segments.length === 0) {
      throw new Error(`${transcriptPath}: 0 segments — размечать спикеров нечему`);
    }
    const out = { ...transcript, segments: assignSpeakers(segments, readWords(wordsPath)) };
    const tmp = `${transcriptPath}.tmp`;
    writeFileSync(tmp, JSON.stringify(out, null, 2), "utf8"); // UTF-8 без BOM
    renameSync(tmp, transcriptPath);
    const marked = out.segments.filter((s) => s.speaker !== null).length;
    console.log(`speakers: ${marked}/${out.segments.length} строк размечено → ${transcriptPath}`);
    // rc 0 остаётся (transcript.json цел и пригоден), но «спикеров нет» не должно выглядеть как «размечено»
    if (marked === 0) console.error(`WARN speakers: 0/${out.segments.length} строк размечено — в ${wordsPath} нет слов со спикером внутри строк`);
    return EXIT.OK;
  } catch (e) {
    console.error(`FAIL ${e.message}`);
    return exitCodeOf(e);
  }
}

// запуск как скрипта; сравнение по realpath — путь с эмодзи, junction и 8.3-имена не должны превращать вызов в тихое «ничего»
const entry = process.argv[1] ? (() => { try { return realpathSync(process.argv[1]); } catch { return null; } })() : null;
if (entry && entry === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
