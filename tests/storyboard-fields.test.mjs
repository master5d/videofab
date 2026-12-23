import assert from "node:assert/strict";
import test from "node:test";
import { parseStoryboard } from "../scripts/lib/storyboard.mjs";
import { lint, loadRules } from "../scripts/lib/storyboard-lint.mjs";

// Каркас автоматически подхватывает storyboard-rules/state-after.mjs и storyboard-rules/rubric.mjs.
const rules = await loadRules();
function findings(rule, text) {
  const sb = parseStoryboard(text);
  assert.deepEqual(sb.findings, []);
  return lint(sb, rules).filter((f) => f.rule === rule);
}

const state = "чашка стоит на столе";
function continuity({ before = "", after = `state_after: ${state}`, size = "wide",
  firstCamera = "size: wide, move: static", nextCamera = `move: static, size: ${size}`,
  location = "office", section = "" } = {}) {
  return findings("state-after", `## PROJECT
pace: explain
## SCENE 1
location: office
### SHOT 1.1
camera: { ${firstCamera} }
${after}
${section}
### SHOT 1.2
camera: { ${nextCamera} }
location: ${location}
${before}
`);
}

test("та же камера и локация требуют state_before со ссылкой на предыдущий шот", () => {
  for (const before of ["", `state_before: уже ${state}`, "state_before: чашка в руке"]) {
    const [finding, ...rest] = continuity({ before });
    assert.deepEqual(rest, []);
    assert.equal(finding?.level, "error", before);
    assert.match(finding.where, /^SHOT 1\.2 · state_before/);
    assert.ok(finding.detail.includes(state));
  }
});

test("state_before совпадает после обрезки пробелов", () => {
  assert.deepEqual(continuity({ before: `state_before: "  ${state}  "` }), []);
});

for (const [firstCamera, nextCamera] of [
  ["move: dolly-in", "move: dolly in"],
  ["move: [dolly-in, pan]", "move: [pan, DOLLY_IN]"],
  ["move: arc shot", "move: orbit"],
  ["size: cowboy shot, angle: eye-level", "size: medium wide shot, angle: eye-level angle"],
  ["move: unknown-travel", "move: UNKNOWN_TRAVEL"],
]) {
  test(`та же камера (${firstCamera} / ${nextCamera}) требует state_before`, () => {
    const found = continuity({ firstCamera, nextCamera });
    assert.deepEqual(found.map((f) => [f.level, f.where]), [["error", "SHOT 1.2 · state_before"]]);
  });
}

for (const [field, value, shot] of [
  ["state_after", "[чашка на столе]", "1.1"], ["state_before", "{ cup: table }", "1.2"],
]) {
  test(`тип ${field} проверяется на строке поля даже без перехода`, () => {
    const options = { after: "", before: "" };
    options[field === "state_after" ? "after" : "before"] = `${field}: ${value}`;
    const found = continuity(options);
    assert.deepEqual(found.map((f) => [f.level, f.detail]), [["error", `${field} — строка`]]);
    assert.ok(found[0].where.startsWith(`SHOT ${shot} · ${field} (строка `));
    assert.deepEqual(continuity({ after: 'state_after: ""', before: 'state_before: ""' }), []);
  });
}

test("смена камеры, локации или сцены и отсутствие state_after дают чистый линт", () => {
  for (const options of [{ size: "medium" }, { nextCamera: "size: wide, move: pan" },
    { location: "street" }, { section: "## SCENE 2" }, { after: "" }]) {
    assert.deepEqual(continuity(options), [], JSON.stringify(options));
  }
});

test("правило берёт непосредственно предыдущий шот той же сцены", () => {
  const text = `## PROJECT
pace: explain
### SHOT 1.1
scene: 1
location: office
camera: { size: wide }
state_after: ${state}
### SHOT 2.1
scene: 2
location: office
camera: { size: wide }
### SHOT 1.2
scene: 1
location: office
camera: { size: wide }
`;
  const sites = (input) => findings("state-after", input).map((f) => [f.level, f.where]);
  assert.deepEqual(sites(text), [["error", "SHOT 1.2 · state_before"]]);
  assert.deepEqual(sites(text.replace("scene: 2", "scene: 1")), [["error", "SHOT 2.1 · state_before"]]);
});

test("state_after разрешает первую локацию из subjects через LOCATIONS", () => {
  const text = `## PROJECT
## CAST
- id: maya
## LOCATIONS
- id: office
- id: street
### SHOT 1
subjects: [maya, office]
camera: { size: wide }
state_after: ${state}
### SHOT 2
subjects: [maya, office, street]
camera: { size: wide }
`;
  const sites = (input) => findings("state-after", input).map((f) => [f.level, f.where]);
  assert.deepEqual(sites(text), [["error", "SHOT 2 · state_before"]]);
  assert.deepEqual(sites(text.replace("[maya, office, street]", "[maya, street]")), []);
  assert.deepEqual(sites(text.replaceAll(/\[maya, office[^\]]*\]/g, "[maya]")), []);
});

test("state_after молчит при неизвестной локации или камере", () => {
  for (const [location, camera] of [["location: office", ""], ["location: office", "camera: {}"],
    ["", "camera: { size: wide }"]]) {
    assert.deepEqual(findings("state-after", `## PROJECT
### SHOT 1
${location}
${camera}
state_after: ${state}
### SHOT 2
${location}
${camera}
`), [], `${location} / ${camera}`);
  }
});

function rubric(shot, pace = "explain", project = "") {
  return findings("rubric", `## PROJECT\n${pace === null ? "" : `pace: ${pace}`}\n${project}\n### SHOT 1\n${shot}\n`);
}

test("рубрика вне списка даёт error", () => {
  for (const value of ["other", "", "[story]"]) {
    const result = rubric(`rubric: ${value}`);
    assert.deepEqual(result.map((f) => f.level), ["error"], value);
    assert.match(result[0].where, /SHOT 1 · rubric/);
  }
});

test("шесть рубрик проходят при согласованном pace, поле необязательно", () => {
  assert.deepEqual(rubric(""), []);
  for (const value of ["misconception", "mistake", "process", "question", "story", "takeaway"]) {
    assert.deepEqual(rubric(`rubric: ${value}`, value === "story" ? "story" : "explain"), [], value);
  }
});

test("нейтральные рубрики согласуются с обоими темпами проекта", () => {
  for (const value of ["misconception", "question", "takeaway"]) {
    for (const pace of ["story", "explain"]) {
      assert.deepEqual(rubric(`rubric: ${value}`, pace), [], `${value} / ${pace}`);
    }
  }
});

test("рубрика проекта проверяется на том же основании, что и рубрика шота", () => {
  const sites = (result) => result.map((f) => [f.level, f.where]);
  assert.deepEqual(sites(rubric("", "story", "rubric: other")), [["error", "PROJECT · rubric (строка 3)"]]);
  assert.deepEqual(sites(rubric("rubric: mistake", "story", "rubric: mistake")), [
    ["warn", "PROJECT · rubric (строка 3)"], ["warn", "SHOT 1 · rubric (строка 5)"],
  ]);
  assert.deepEqual(rubric("", "explain", "rubric: mistake"), []);
});

test("линт рубрики берёт только заданный pace проекта", () => {
  assert.deepEqual(rubric("rubric: mistake\npace: story", "explain"), []);
  for (const pace of ["", null, '"  "']) {
    assert.deepEqual(rubric("rubric: mistake\npace: story", pace, "rubric: mistake"), []);
  }
  assert.deepEqual(rubric("rubric: mistake", "{ trim: story }").map((f) => f.level), ["warn"]);
});

test("расхождение рубрики с pace даёт warn", () => {
  for (const [value, pace, expected] of [["mistake", "story", "explain"],
    ["process", "story", "explain"], ["story", "explain", "story"]]) {
    const result = rubric(`rubric: ${value}`, pace);
    assert.deepEqual(result.map((f) => f.level), ["warn"], value);
    assert.ok(result[0].detail.includes(`pace: ${expected}`));
  }
});

