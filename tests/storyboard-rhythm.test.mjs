import assert from "node:assert/strict";
import test from "node:test";
import { lint, loadRules } from "../scripts/lib/storyboard-lint.mjs";
import { parseStoryboard } from "../scripts/lib/storyboard.mjs";

// Проверяем автоматическое подключение storyboard-rules/rhythm.mjs.
const rules = await loadRules();
function findings(project, ...shots) {
  const sb = parseStoryboard(`## PROJECT\n${project}\n` +
    shots.map((shot, i) => `### SHOT ${i + 1}\n${shot}\n`).join(""));
  assert.deepEqual(sb.findings, []);
  return lint(sb, rules);
}

const moving = "camera: { move: dolly-in }\nintent: показать деталь\n";

test("динамичные шоты держат включительный диапазон 1–2,5 с", () => {
  assert.deepEqual(findings("dynamic: true", "duration: 1s", "duration: 2.5s"), []);
  const found = findings("dynamic: true", "duration: 0.9s", "duration: 2.6s");
  assert.deepEqual(found.map((f) => f.level), ["warn", "warn"]);
  assert.ok(found.every((f) => f.rule === "rhythm" && /duration/.test(f.where)));
  assert.deepEqual(findings("pace: explain", "duration: 4s"), []);
});

test("explain требует задержку 0,1–0,3 с и удержание от 1 с", () => {
  const shot = (start, end, duration = "2s") => `${moving}duration: ${duration}\nmotion_start: ${start}\nmotion_end: ${end}`;
  assert.deepEqual(findings("pace: explain", shot("0.1s", "1s"), shot("0.3s", "1s")), []);
  assert.deepEqual(findings("pace: explain", shot("0.1s", "0.2s", "1.2s")), []);
  for (const bad of [shot("0.09s", "1s"), shot("0.31s", "1s"), shot("0.2s", "1.01s")]) {
    const [finding] = findings("pace: explain", bad);
    assert.equal(finding?.level, "warn");
    assert.match(finding.detail, /explain/);
  }
});

test("story склеивает движение с движением и допускает статичную финальную карточку", () => {
  const shot = (start, end) => `${moving}duration: 2s\nmotion_start: ${start}\nmotion_end: ${end}`;
  const good = shot("0s", "2s");
  assert.deepEqual(findings("pace: story", good, good, "camera: { move: static }\nend_card: true"), []);
  for (const bad of [shot("0.1s", "2s"), shot("0s", "1.9s"), "camera: { move: static }\nend_card: true"]) {
    const [finding] = findings("pace: story", good, bad, good);
    assert.equal(finding?.level, "warn");
    assert.match(finding.detail, /story/);
  }
});

test("четвёртый эффектный переход даёт одно предупреждение по ролику", () => {
  const transitions = ["transition: whip-pan", "transition: cross-dissolve", "transition: wipe"];
  assert.deepEqual(findings("pace: explain", ...transitions, "transition: cut", "duration: 2s"), []);
  const found = findings("pace: explain", ...transitions, "transition: whip-pan", "duration: 2s");
  assert.deepEqual(found.map((f) => f.level), ["warn"]);
  assert.match(found[0].detail, /4/);
});

test("движение требует непустой intent, static проходит без причины", () => {
  assert.deepEqual(findings("", moving, "camera: { move: static }"), []);
  for (const intent of ['', 'intent: "  "\n']) {
    const found = findings("", `camera: { move: dolly-in }\n${intent}`);
    assert.deepEqual(found.map((f) => f.level), ["error"]);
    assert.match(found[0].detail, /intent/);
  }
});

test("motion_intent и camera.move сверяются по значениям словаря, включая пару", () => {
  const shot = (intent) => `camera: { move: [dolly-in, pan] }\nintent: показать деталь\nmotion_intent: ${intent}`;
  assert.deepEqual(findings("", shot("[pan, dolly in]")), []);
  for (const bad of [shot("pan"), shot("[dolly-in, wipe]"), "camera: { move: статично }\nintent: причина"]) {
    const [finding] = findings("", bad);
    assert.equal(finding?.level, "error");
    assert.match(finding.detail, /camera\.move/);
  }
});
