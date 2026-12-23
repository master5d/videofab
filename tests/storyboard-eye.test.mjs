import assert from "node:assert/strict";
import test from "node:test";
import { lint, loadRules } from "../scripts/lib/storyboard-lint.mjs";
import { parseStoryboard } from "../scripts/lib/storyboard.mjs";

// Проверяем автоматическое подключение storyboard-rules/eye-chain.mjs.
const rules = await loadRules();
const left = "{ place: top-left, shape: лицо, direction: вправо }";
const right = "{ place: right-line, shape: лицо, direction: вправо }";
const center = "{ place: center, shape: лицо, direction: вправо }";
const shot = (input, output = input) => `eye_in: ${input}\neye_out: ${output}\n`;
function findings(...shots) {
  const sb = parseStoryboard("## PROJECT\n" + shots.map((s, i) => `### SHOT ${i + 1}\n${s}\n`).join(""));
  assert.deepEqual(sb.findings, []);
  return lint(sb, rules);
}

test("выход совпадает со входом следующего шота по месту, форме и направлению", () => {
  assert.deepEqual(findings(shot(left), shot("{ direction: вправо, shape: лицо, place: top-left }")), []);
  for (const changed of [right, left.replace("лицо", "рука"), left.replace("вправо", "влево")]) {
    const found = findings(shot(left), shot(changed));
    assert.deepEqual(found.map((f) => f.level), ["error"]);
    assert.match(found[0].where, /SHOT 1.*eye_out/);
  }
});

test("перенос взгляда внутри шота требует объяснения", () => {
  const moved = shot(left, right);
  assert.deepEqual(findings(moved + "eye_lead: рука ведёт взгляд вправо"), []);
  assert.deepEqual(findings(shot(left)), []);
  for (const tail of ["", 'eye_lead: "  "']) {
    const [finding] = findings(moved + tail);
    assert.equal(finding?.level, "error");
    assert.match(finding.detail, /eye_lead/);
  }
});

test("разрыв цепочки на склейке требует названного акцента; transition: cut сам по себе его не разрешает", () => {
  const out = shot(left) + "transition: cut\n";
  assert.deepEqual(findings(out, shot(left)), []);
  assert.deepEqual(findings(out + "eye_break: на удар барабана", shot(right)), []);
  assert.deepEqual(findings(out, shot(right)).map((f) => f.level), ["error"]);
});

test("только целиком размеченная центральная цепочка предупреждает", () => {
  const found = findings(shot(center), shot(center));
  assert.deepEqual(found.map((f) => f.level), ["warn"]);
  assert.match(found[0].detail, /центр/);
  assert.deepEqual(findings(shot(center), "duration: 2s"), []);
  assert.deepEqual(findings(shot(left), "duration: 2s", shot(right)), []);
  assert.deepEqual(findings(shot(center, right) + "eye_lead: поворот головы", shot(right)), []);
});

test("точки, линии и full допустимы, неверное место или неполная отметка выявляются", () => {
  for (const place of ["top-left", "center", "bottom-right", "left-line", "full"]) {
    assert.deepEqual(findings(shot(left.replace("top-left", place))), []);
  }
  for (const bad of [left.replace("top-left", "outside"), "{ place: center, direction: вправо }", "центр"]) {
    const found = findings(`eye_in: ${bad}`);
    assert.deepEqual(found.map((f) => f.level), ["error"]);
    assert.match(found[0].where, /eye_in/);
  }
});
