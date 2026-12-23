import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as storyboard from "../scripts/lib/storyboard.mjs";
import { readWords } from "../scripts/lib/words.mjs";

const sb = storyboard.parseStoryboard(readFileSync(new URL("./fixtures/storyboard/anchors.md", import.meta.url), "utf8"));
const words = readWords(new URL("./fixtures/words/six-words.json", import.meta.url));

test("eventsOf проверяет форму и сохраняет строку поля", () => {
  const { eventsOf, whereOf, parseStoryboard } = storyboard;
  assert.deepEqual(sb.findings, []);
  assert.deepEqual(eventsOf(sb.shots[0]), { events: [
    { kind: "broll", wordIndex: 1, word: "W2!", appear: 0.2, ref: "кадр-12", line: 6 },
    { kind: "title", wordIndex: 4, word: "w5", appear: 0, ref: undefined, line: 6 },
  ], findings: [] });
  assert.deepEqual(eventsOf(sb.shots[2]), { events: [], findings: [] });
  const valid = "kind: title, word_index: 1, word: w2";
  for (const raw of ["text", "[str]", "[{ kind: other, word_index: 1, word: w2 }]",
    ...["-1", "1.5", "abc"].map((index) => `[{ kind: title, word_index: ${index}, word: w2 }]`),
    "[{ kind: title, word_index: 1, word: \"\" }]",
    ...["at", "t", "time", "sec", "start", "seconds"].map((key) => `[{ ${valid}, ${key}: 12 }]`),
    ...["-1", "abc", "Infinity"].map((value) => `[{ ${valid}, appear: ${value} }]`)]) {
    const [shot] = parseStoryboard(`## PROJECT\n### SHOT 1\nevents: ${raw}`).shots;
    const parsed = eventsOf(shot);
    assert.deepEqual(parsed.events, [], raw);
    assert.equal(parsed.findings.length, 1, raw);
    assert.equal(parsed.findings[0].level, "error", raw);
    assert.equal(parsed.findings[0].where, whereOf(shot, "events"), raw);
  }
});

test("три события после speedup, упреждение и два выреза", async () => {
  const { anchorTime, resolveEvents } = await import("../scripts/lib/word-time.mjs");
  const moved = resolveEvents(sb, words, { factor: 1.25 });
  assert.deepEqual(moved.map(({ shot, kind, word_index, word }) => [shot, kind, word_index, word]),
    [["1", "broll", 1, "W2!"], ["1", "title", 4, "w5"], ["2", "effect", 5, "w6"]]);
  for (const [i, expected] of [0.12, 1.28, 1.6].entries()) assert.ok(Math.abs(moved[i].t - expected) < 1e-9);
  assert.equal(anchorTime(words, { wordIndex: 1, word: "w2", appear: 1 }), 0);
  const report = { keep: [[0, 0.5], [1, 1.75], [2, 3]] };
  assert.equal(anchorTime(words, { wordIndex: 5, word: "w6" }, { report }), 1.25);
  assert.throws(() => anchorTime(words, { wordIndex: 2, word: "w3" }, { report }), /вырез/);
  assert.match(resolveEvents(sb, words, { report: { keep: [[0, 0.5]] } })[1].error, /вырез/);
});

test("индекс, нормализация, ближайшая подсказка и нулевая метка", async () => {
  const { checkAnchor } = await import("../scripts/lib/word-time.mjs");
  assert.deepEqual(checkAnchor(words, { wordIndex: 1, word: "«W2!»" }), { ok: true });
  assert.deepEqual(checkAnchor(words, { wordIndex: 2, word: "w3" }), { ok: true, warn: "время слова приблизительное" });
  assert.match(checkAnchor(words, { wordIndex: 99, word: "w2" }).reason, /нет слова с индексом 99: в words.json 6 слов/);
  assert.match(checkAnchor(words, { wordIndex: 0, word: "w2" }).reason, /индекс 0 — «w1», в сценарии «w2».*1/);
  const repeated = [...words, words[0], words[1]];
  assert.match(checkAnchor(repeated, { wordIndex: 5, word: "w2" }).reason, /индекс 7$/);
});
