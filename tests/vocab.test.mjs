import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const fixture = {
  name: "animals", language: "ru", purpose: "тест",
  units: [{ forms: ["кошка", "кошки"], weight: 2 }, { word: "собака", weight: 1 }],
};

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "vf-vocab-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("читает боевой словарь и отклоняет неверную форму словаря", async (t) => {
  const { loadVocab } = await import("../scripts/lib/vocab.mjs");
  const dict = loadVocab("profanity-ru");
  assert.ok(dict.units.length > 0);
  assert.ok(dict.units.every((unit) => unit.forms.length && Number.isFinite(unit.weight)));
  const bad = join(scratch(t), "bad.json");
  writeFileSync(bad, JSON.stringify({ ...fixture, units: [{ word: "кошка", weight: "2" }] }));
  assert.throws(() => loadVocab(bad), /weight/);
});

test("совпадает словоформа целиком и сохраняются соседние слова", async (t) => {
  const { loadVocab, matchVocab, maskVocab } = await import("../scripts/lib/vocab.mjs");
  const file = join(scratch(t), "animals.json");
  writeFileSync(file, JSON.stringify(fixture));
  const dict = loadVocab(file);
  assert.deepEqual(matchVocab(dict, "У КОШКИ, кошки и кошкин дом.").map(({ form, unit }) => [form, unit.weight]),
    [["КОШКИ", 2], ["кошки", 2]]);
  assert.equal(maskVocab(dict, "У КОШКИ, кошки и кошкин дом."), "У *****, ***** и кошкин дом.");
});

test("curate сохраняет балл модели и объясняет сигнал словаря в кандидате", (t) => {
  const dir = scratch(t);
  const file = join(dir, "animals.json");
  const transcript = join(dir, "transcript.json");
  writeFileSync(file, JSON.stringify(fixture));
  writeFileSync(transcript, JSON.stringify({ segments: [
    { start: 0, end: 20, text: "У кошки был уютный дом и очень большое окно." },
    { start: 20, end: 40, text: "Собака увидела в саду дерево и остановилась." },
  ] }));
  const response = { choices: [{ message: { content: JSON.stringify({ clips: [
    { start: 0, end: 20, score: 73, title: "Дом", tags: [] },
    { start: 20, end: 40, score: 81, title: "Сад", tags: [] },
  ] }) } }] };
  const preload = `globalThis.fetch = async () => new Response(${JSON.stringify(JSON.stringify(response))});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(preload)}`,
    "scripts/curate.mjs", transcript, "--vocab", file], {
    encoding: "utf8", timeout: 30_000, env: { ...process.env, GATEWAY_API_KEY: "test", GATEWAY_URL: "http://127.0.0.1:9/v1" },
  });
  assert.equal(result.status, 0, result.stderr);
  const { clips } = JSON.parse(readFileSync(join(dir, "segments.json"), "utf8"));
  assert.deepEqual(clips.map(({ score, vocab_signal }) => [score, vocab_signal]), [
    [81, { name: "animals", weight: 1, why: [{ unit: "собака", forms: ["Собака"], count: 1, weight: 1 }] }],
    [73, { name: "animals", weight: 2, why: [{ unit: "кошка", forms: ["кошки"], count: 1, weight: 2 }] }],
  ]);
});
