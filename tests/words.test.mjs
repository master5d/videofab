import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readWords, parseWords, parseKaraoke, segmentSpeaker, assignSpeakers, WordsError } from "../scripts/lib/words.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIX = join(ROOT, "tests", "fixtures", "words");
const WORDS_MJS = join(ROOT, "scripts", "lib", "words.mjs");

describe("readWords — форма words.json читается одной функцией", () => {
  test("фикстура из 6 слов: порядок и поля сохранены", () => {
    const w = readWords(join(FIX, "six-words.json"));
    assert.equal(w.length, 6);
    assert.deepEqual(w.map((x) => x.word), ["w1", "w2", "w3", "w4", "w5", "w6"]);
    assert.deepEqual([w[0].start, w[0].end, w[0].speaker, w[0].speaker_confidence], [0.0, 0.4, "SPEAKER_00", 0.91]);
    assert.deepEqual([w[4].start, w[4].end, w[4].speaker, w[4].speaker_confidence], [1.6, 2.0, "SPEAKER_01", 0.79]);
  });

  test("слова нулевой длины (start == end) помечены, остальные нет", () => {
    const w = readWords(join(FIX, "six-words.json"));
    assert.deepEqual(w.map((x) => x.zero_length), [false, false, true, true, false, false]);
  });

  test("speaker: null берётся у ближайшего по времени соседа; свой speaker не трогается", () => {
    const w = readWords(join(FIX, "six-words.json"));
    // w3 (0.8–0.8): слева w2 вплотную, справа w5 через 0.8 с → SPEAKER_00
    assert.equal(w[2].speaker, "SPEAKER_00");
    // w4 (1.6–1.6): слева w2 в 0.8 с, справа w5 вплотную → SPEAKER_01 (не «всегда предыдущий»)
    assert.equal(w[3].speaker, "SPEAKER_01");
    // w6: справа никого — единственный сосед слева
    assert.equal(w[5].speaker, "SPEAKER_01");
    assert.deepEqual(w.map((x) => x.speaker_inferred), [false, false, true, true, false, true]);
    assert.equal(w[0].speaker, "SPEAKER_00");
    assert.equal(w[4].speaker, "SPEAKER_01");
  });

  test("speaker приходит числом, 0-based — на выходе непустая строка, 0 не ложен", () => {
    const w = readWords(join(FIX, "six-words.json"));
    assert.equal(typeof w[0].speaker, "string", "число 0 → строка: curate.mjs ставит метку по `s.speaker ?`, и 0 она бы потеряла");
    assert.ok(w[0].speaker, "первый спикер (id 0) — истинное значение");
    assert.deepEqual([w[0].speaker, w[4].speaker], ["SPEAKER_00", "SPEAKER_01"]);
    const big = parseWords({ words: [{ word: "a", start: 0, end: 1, speaker: 12, speaker_confidence: 1 }] });
    assert.equal(big[0].speaker, "SPEAKER_12");
  });

  test("строковый speaker остаётся как есть; пустая строка — «спикера нет», как null", () => {
    const w = parseWords({ words: [
      { word: "a", start: 0, end: 1, speaker: "Алиса", speaker_confidence: 1 },
      { word: "b", start: 1, end: 2, speaker: "", speaker_confidence: null },
    ] });
    assert.deepEqual(w.map((x) => [x.speaker, x.speaker_inferred]), [["Алиса", false], ["Алиса", true]]);
  });

  test("числовой speaker не из u32 (отрицательный, дробный) — отказ с номером слова", () => {
    const ok = { word: "a", start: 0, end: 1, speaker: 0, speaker_confidence: 1 };
    assert.throws(() => parseWords({ words: [ok, { ...ok, speaker: -1 }] }), /слово №2\b.*speaker/);
    assert.throws(() => parseWords({ words: [{ ...ok, speaker: 1.5 }] }), /слово №1\b.*speaker/);
  });

  test("слово раньше предыдущего — отказ с номером слова", () => {
    assert.throws(() => readWords(join(FIX, "out-of-order.json")), (e) => {
      assert.ok(e instanceof WordsError);
      assert.equal(e.exitCode, 2, "формат входа — код 2 по таблице кодов");
      assert.match(e.message, /слово №4\b/);
      assert.match(e.message, /раньше предыдущего/);
      return true;
    });
  });

  test("слово с тем же start, что у предыдущего, — не «раньше»", () => {
    const w = parseWords({ words: [
      { word: "a", start: 1, end: 1, speaker: "S", speaker_confidence: 1 },
      { word: "b", start: 1, end: 2, speaker: "S", speaker_confidence: 1 },
    ] });
    assert.equal(w.length, 2);
  });

  test("не та форма — отказ, а не пустой список: segments вместо words, words не массив", () => {
    assert.throws(() => parseWords({ segments: [{ start: 0, end: 1, text: "a" }] }), /words/);
    assert.throws(() => parseWords({ words: "нет" }), /words/);
    assert.throws(() => parseWords(null), /words/);
    assert.throws(() => parseWords([]), /words/);
  });

  test("битое слово — отказ с его номером: нет числа в start/end, end раньше start, слово не строка", () => {
    const ok = { word: "a", start: 0, end: 1, speaker: "S", speaker_confidence: 1 };
    assert.throws(() => parseWords({ words: [ok, { ...ok, start: "1" }] }), /слово №2\b/);
    assert.throws(() => parseWords({ words: [ok, ok, { ...ok, start: 2, end: 1.5 }] }), /слово №3\b/);
    assert.throws(() => parseWords({ words: [{ ...ok, word: 7 }] }), /слово №1\b/);
    assert.throws(() => parseWords({ words: [{ ...ok, speaker: {} }] }), /слово №1\b/);
  });

  test("пустой words — пустой список; все speaker null — null остаётся, спикера не придумываем", () => {
    assert.deepEqual(parseWords({ words: [] }), []);
    const w = parseWords({ words: [
      { word: "a", start: 0, end: 1, speaker: null, speaker_confidence: null },
      { word: "b", start: 1, end: 1, speaker: null, speaker_confidence: null },
    ] });
    assert.deepEqual(w.map((x) => [x.speaker, x.speaker_inferred]), [[null, false], [null, false]]);
  });

  test("нет файла или битый JSON — отказ с именем файла", () => {
    const dir = mkdtempSync(join(tmpdir(), "vf-words-"));
    try {
      assert.throws(() => readWords(join(dir, "нет.json")), /нет\.json/);
      writeFileSync(join(dir, "bad.json"), "{не json");
      assert.throws(() => readWords(join(dir, "bad.json")), /bad\.json/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("segmentSpeaker — спикер строки = большинство слов внутри её start–end", () => {
  const words = () => readWords(join(FIX, "six-words.json"));

  test("строка 0.8–2.4: w3(S0) w4 w5 w6 (S1) → SPEAKER_01, три против одного", () => {
    assert.equal(segmentSpeaker(words(), 0.8, 2.4), "SPEAKER_01");
  });

  test("строка 0–2.0: три слова S0 против двух S1 → SPEAKER_00, а не спикер последнего слова", () => {
    assert.equal(segmentSpeaker(words(), 0, 2.0), "SPEAKER_00");
  });

  test("слово считается по середине: слово, торчащее за край строки наполовину, голосует там, где его середина", () => {
    const w = parseWords({ words: [
      { word: "a", start: 0.0, end: 1.0, speaker: "A", speaker_confidence: 1 },
      { word: "b", start: 0.9, end: 3.1, speaker: "B", speaker_confidence: 1 }, // середина 2.0
    ] });
    assert.equal(segmentSpeaker(w, 0, 1.5), "A");
    assert.equal(segmentSpeaker(w, 1.5, 3), "B");
  });

  test("слово на стыке двух строк голосует ровно в одной (интервал [start, end))", () => {
    const w = parseWords({ words: [{ word: "a", start: 1, end: 1, speaker: "A", speaker_confidence: 1 }] });
    assert.equal(segmentSpeaker(w, 0, 1), null);
    assert.equal(segmentSpeaker(w, 1, 2), "A");
  });

  test("внутри строки слов нет — null, а не ближайший спикер", () => {
    assert.equal(segmentSpeaker(words(), 10, 12), null);
  });

  test("ничья — спикер, чьё слово в строке раньше", () => {
    const w = parseWords({ words: [
      { word: "a", start: 0, end: 1, speaker: "B", speaker_confidence: 1 },
      { word: "b", start: 1, end: 2, speaker: "A", speaker_confidence: 1 },
    ] });
    assert.equal(segmentSpeaker(w, 0, 2), "B");
  });

  test("assignSpeakers: у каждой строки поле speaker, прочие поля и порядок целы, вход не мутируется", () => {
    const segs = [
      { start: 0, end: 0.8, text: "t1", extra: 1 },
      { start: 0.8, end: 2.4, text: "t2" },
      { start: 5, end: 6, text: "t3" },
    ];
    const before = JSON.stringify(segs);
    const out = assignSpeakers(segs, words());
    assert.equal(JSON.stringify(segs), before);
    assert.deepEqual(out, [
      { start: 0, end: 0.8, text: "t1", extra: 1, speaker: "SPEAKER_00" },
      { start: 0.8, end: 2.4, text: "t2", speaker: "SPEAKER_01" },
      { start: 5, end: 6, text: "t3", speaker: null },
    ]);
  });
});

describe("words.mjs speakers — раскладка спикеров по строкам transcript.json", () => {
  const run = (...args) => {
    const r = spawnSync(process.execPath, [WORDS_MJS, ...args], { encoding: "utf8", timeout: 30_000 });
    return { ...r, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  };
  const sandbox = (transcript, wordsFile = "six-words.json") => {
    const dir = mkdtempSync(join(tmpdir(), "vf-words-cli-"));
    const t = join(dir, "transcript.json");
    writeFileSync(t, JSON.stringify(transcript));
    return { dir, t, w: join(FIX, wordsFile) };
  };

  test("переписывает transcript.json: speaker у каждой строки, прочие ключи целы", () => {
    const { dir, t, w } = sandbox({ language: "xx", segments: [{ start: 0, end: 0.8, text: "t1" }, { start: 0.8, end: 2.4, text: "t2" }] });
    try {
      const r = run("speakers", t, w);
      assert.equal(r.status, 0, r.out);
      const got = JSON.parse(readFileSync(t, "utf8"));
      assert.equal(got.language, "xx");
      assert.ok(got.segments[0].speaker, "строка первого спикера (id 0) получает метку, а не ложное значение");
      assert.deepEqual(got.segments.map((s) => s.speaker), ["SPEAKER_00", "SPEAKER_01"]);
      assert.deepEqual(got.segments.map((s) => s.text), ["t1", "t2"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("слова не по порядку — rc 2 с номером слова, transcript.json не тронут", () => {
    const { dir, t, w } = sandbox({ segments: [{ start: 0, end: 1, text: "t1" }] }, "out-of-order.json");
    const before = readFileSync(t, "utf8");
    try {
      const r = run("speakers", t, w);
      assert.equal(r.status, 2, r.out);
      assert.match(r.out, /слово №4\b/);
      assert.equal(readFileSync(t, "utf8"), before);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("ноль строк в transcript.json — отказ, а не «ничего не размечено»", () => {
    const { dir, t, w } = sandbox({ segments: [] });
    try {
      const r = run("speakers", t, w);
      assert.notEqual(r.status, 0, r.out);
      assert.match(r.out, /0 segments/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("ни одна строка не размечена — rc 0, но «WARN … 0/N» в stderr: пусто и «не смогли» не выглядят одинаково", () => {
    const { dir, t, w } = sandbox({ segments: [{ start: 10, end: 11, text: "t1" }, { start: 12, end: 13, text: "t2" }] });
    try {
      const r = run("speakers", t, w);
      assert.equal(r.status, 0, r.out);
      assert.match(r.stderr, /WARN.*0\/2/);
      assert.deepEqual(JSON.parse(readFileSync(t, "utf8")).segments.map((s) => s.speaker), [null, null]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("часть строк размечена — без WARN", () => {
    const { dir, t, w } = sandbox({ segments: [{ start: 0, end: 0.8, text: "t1" }, { start: 10, end: 11, text: "t2" }] });
    try {
      const r = run("speakers", t, w);
      assert.equal(r.status, 0, r.out);
      assert.doesNotMatch(r.stderr, /WARN/);
      assert.match(r.stdout, /1\/2/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("голый вызов — usage и rc 2", () => {
    const r = run();
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /usage:/);
  });
});

describe("parseKaraoke — слова из пословного WebVTT без диаризации", () => {
  const vtt = () => readFileSync(join(FIX, "karaoke.vtt"), "utf8");

  test("начало слова — из метки, конец — по началу следующего, у последнего в реплике — конец реплики", () => {
    const { words } = parseKaraoke(vtt(), "karaoke.vtt");
    assert.deepEqual(words.map((w) => [w.word, w.start, w.end]), [
      ["w1", 0, 0.4], ["w2.", 0.4, 1], ["w3,", 1.2, 1.8], ["w4", 1.8, 2.5],
      ["w7", 7, 7.5], ["w8", 7.5, 8], ["w5", 3665, 3665.5], ["w6!", 3665.5, 3666],
    ]);
  });

  test("метка с минутами больше 59 (`<61:05.000>`) — 3665 с, часов в метке нет", () => {
    const w = parseKaraoke(vtt()).words.find((x) => x.word === "w5");
    assert.equal(w.start, 3665);
  });

  test("форма общая: speaker и speaker_confidence — null (диаризации нет), префикс <v …> в слово не попадает", () => {
    const { words } = parseKaraoke(vtt());
    assert.ok(words.every((w) => w.speaker === null && w.speaker_confidence === null));
    assert.ok(words.every((w) => !w.word.includes("<") && !w.word.includes(">") && w.word === w.word.trim()));
    assert.deepEqual(Object.keys(words[0]).sort(), ["end", "speaker", "speaker_confidence", "start", "word"]);
  });

  test("результат читается тем же parseWords, что и words.json от диаризации; источник помечен", () => {
    const body = parseKaraoke(vtt());
    assert.equal(body.source, "karaoke");
    const parsed = parseWords(body);
    assert.equal(parsed.length, 8);
    assert.ok(parsed.every((w) => w.zero_length === false && w.speaker === null));
  });

  test("только заголовок WEBVTT — {words: []}: пусто не падает здесь (станция скажет WARN про 0 слов)", () => {
    assert.deepEqual(parseKaraoke("WEBVTT\n").words, []);
  });

  test("реплика без меток слов — отказ с номером реплики: слов из неё не выдумываем", () => {
    const bad = "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n<00:00.000>w1 <00:00.400>w2\n\n00:00:01.000 --> 00:00:02.000\nпросто текст\n";
    assert.throws(() => parseKaraoke(bad, "k.vtt"), (e) => e instanceof WordsError && /k\.vtt/.test(e.message) && /реплика №2/.test(e.message));
  });

  test("не WebVTT — отказ с именем файла", () => {
    assert.throws(() => parseKaraoke("1\n00:00:00,000 --> 00:00:01,000\na\n", "k.srt"), (e) => e instanceof WordsError && /WEBVTT/.test(e.message) && /k\.srt/.test(e.message));
  });

  test("конец реплики раньше начала последнего слова — отказ, а не слово с отрицательной длиной", () => {
    const bad = "WEBVTT\n\n00:00:00.000 --> 00:00:00.300\n<00:00.000>w1 <00:00.400>w2\n";
    assert.throws(() => parseKaraoke(bad), WordsError);
  });

  test("метки слов не по порядку — отказ (parseWords ловит монотонность)", () => {
    const bad = "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n<00:01.000>w1 <00:00.500>w2\n";
    assert.throws(() => parseKaraoke(bad), WordsError);
  });
});

describe("words.mjs karaoke — CLI: WebVTT → words.json", () => {
  const run = (...args) => {
    const r = spawnSync(process.execPath, [WORDS_MJS, ...args], { encoding: "utf8", timeout: 30_000 });
    return { ...r, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  };

  test("пишет words.json (UTF-8 без BOM), его читает readWords; в stdout — число слов", () => {
    const dir = mkdtempSync(join(tmpdir(), "vf-karaoke-"));
    try {
      const out = join(dir, "words.json");
      const r = run("karaoke", join(FIX, "karaoke.vtt"), out);
      assert.equal(r.status, 0, r.out);
      assert.match(r.stdout, /8 words/);
      const raw = readFileSync(out);
      assert.notEqual(raw[0], 0xef, "BOM в words.json");
      assert.equal(readWords(out).length, 8);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("битый вход — rc 2 (формат входа) и FAIL с причиной, файл результата не создаётся", () => {
    const dir = mkdtempSync(join(tmpdir(), "vf-karaoke-"));
    try {
      const bad = join(dir, "bad.vtt");
      writeFileSync(bad, "не вебвтт");
      const out = join(dir, "words.json");
      const r = run("karaoke", bad, out);
      assert.equal(r.status, 2, r.out);
      assert.match(r.out, /FAIL .*WEBVTT/);
      assert.throws(() => readFileSync(out));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("нет файла входа — rc 2, а не исключение мимо контракта", () => {
    const r = run("karaoke", join(FIX, "нет-такого.vtt"), join(tmpdir(), "vf-karaoke-none.json"));
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /FAIL/);
  });
});
