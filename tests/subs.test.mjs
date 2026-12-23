import { test } from "node:test";
import assert from "node:assert/strict";
import { shape } from "../scripts/lib/subs.mjs";

test("режет по словам, держит все пороги и покрывает весь блок", () => {
  const text = "да сверхдлинноеслово сверхдлинноеслово сверхдлинноеслово и ещё два слова";
  const cues = shape(text, 2.5);
  assert.equal(cues.map(({ text }) => text).join(" "), text);
  let end = 0;
  for (const cue of cues) {
    assert.equal(cue.start, end);
    const duration = cue.end - cue.start;
    assert.ok(cue.text.split(" ").length <= 4);
    assert.ok(cue.text.length <= 42);
    assert.ok(duration >= 0.4 - 1e-9);
    assert.ok(cue.text.length / duration <= 30 + 1e-9);
    end = cue.end;
  }
  assert.equal(end, 2.5);
});

test("слово неделимо, а слишком короткий блок не растягивается", () => {
  assert.throws(() => shape("а".repeat(43), 8), /42/);
  assert.throws(() => shape("слово", 0.39), /длительность/);
  assert.throws(() => shape("сверхдлинноеслово", 0.4), /длительность/);
});

test("точные границы допустимы", () => {
  assert.deepEqual(shape("а".repeat(42), 1.4), [{ start: 0, end: 1.4, text: "а".repeat(42) }]);
  assert.deepEqual(shape("один", 0.4), [{ start: 0, end: 0.4, text: "один" }]);
});
