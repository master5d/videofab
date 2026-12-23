import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { parseStoryboard } from "../scripts/lib/storyboard.mjs";

const station = fileURLToPath(new URL("../scripts/storyboard-sheet.mjs", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/contract/storyboard-sheet/storyboard.md", import.meta.url));
const run = (...args) => spawnSync(process.execPath, [station, ...args], { encoding: "utf8", timeout: 10000 });
const render = async (source, exists = () => false) => {
  const { buildStoryboardSheet } = await import("../scripts/lib/storyboard-sheet.mjs");
  return buildStoryboardSheet(parseStoryboard(source), { directory: dirname(fixture), exists });
};

for (const n of [1, 5, 12]) {
  test(`лист содержит ${n} шотов с накопленными границами`, async () => {
    const source = readFileSync(fixture, "utf8") + Array.from({ length: n - 1 }, (_, i) =>
      `\n${i === 0 ? "## SCENE 2 — Продолжение\n" : ""}### SHOT 2.${i + 1}\nduration: 4s\n`).join("");
    const { html, summary } = await render(source);
    const cards = html.split("<article").slice(1);
    assert.equal(cards.length, n);
    for (const [i, card] of cards.entries()) assert.match(card, new RegExp(`${i * 4}–${(i + 1) * 4} с`));
    assert.match(summary, new RegExp(`${n} шотов · суммарно ${n * 4} с · отрендерено 0 · частично 0 · не отрендерено ${n}`));
    assert.match(html, /Проверка листа[\s\S]*aspect[\s\S]*Начало[\s\S]*Общий план[\s\S]*показать место[\s\S]*wide \/ eye \/ static[\s\S]*draft/);
    if (n > 1) assert.match(html, /Продолжение/);
    assert.match(html, /<meta charset=utf-8>/);
    assert.match(html, /<meta name=viewport/);
    assert.match(html, /prefers-color-scheme/);
  });
}

test("наличие файлов определяет статус и доступные кадры", async () => {
  const { html, summary } = await render(`## PROJECT
### SHOT 1
status: rendered
duration: 1s
### SHOT 2
frames: { first: кадр #1.png }
### SHOT 3
duration: 2s
frames: { mid: mid.png, last: absent.png }
`, (path) => /(?:mid\.png|кадр #1\.png)$/.test(path));
  const [none, partial, rendered] = html.split("<article").slice(1);
  assert.match(none, /поле говорит rendered, файлов нет/);
  assert.match(partial, /частично/);
  assert.match(partial, /loading="lazy" src="%D0%BA%D0%B0%D0%B4%D1%80%20%231\.png"/);
  assert.match(partial, /длительность не указана/);
  assert.match(rendered, /1–3 с \(приблизительно\)/);
  assert.match(rendered, /отрендерен/);
  assert.match(rendered, /нет кадра/);
  assert.match(summary, /отрендерено 1 · частично 1 · не отрендерено 1/);
});

test("HTML экранируется, пути за пределами каталога даже не проверяются, события читаются", async () => {
  const checked = [];
  const { html } = await render(`## PROJECT
### SHOT 1 — <script>
intent: <script> & ' "
frames: { first: ../x.png, mid: /etc/x, last: "http://example.invalid/x" }
events: [{ kind: broll, word_index: 41, word: деньги }]
### SHOT 2
frames: { mid: "file:x.png" }
`, (path) => { checked.push(path); return true; });
  assert.deepEqual(checked, []);
  assert.equal(html.match(/путь вне каталога раскадровки/g)?.length, 4);
  assert.doesNotMatch(html, /<script\b|<img\b|example\.invalid/);
  assert.match(html, /&lt;script&gt; &amp; &#39; &quot;/);
  assert.match(html, /B-roll → «деньги» \(слово 41\)/);
});

test("станция печатает план без записи и атомарно заменяет страницу", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vf-storyboard-sheet-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, "input.md");
  const output = join(dir, "input.sheet.html");
  writeFileSync(input, readFileSync(fixture));
  const contract = run("--contract", "--json");
  assert.equal(contract.status, 0, contract.stderr);
  assert.equal(JSON.parse(contract.stdout).dry_run, "plan");
  const plan = run(input, "--dry-run");
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /1 шотов · суммарно 4 с · отрендерено 0 · частично 0 · не отрендерено 1/);
  assert.ok(plan.stdout.includes(output));
  assert.deepEqual(readdirSync(dir), ["input.md"]);
  writeFileSync(output, "прежняя страница");
  const result = run(input);
  assert.equal(result.status, 0, result.stderr);
  assert.match(readFileSync(output, "utf8"), /<!doctype html>/);
  assert.deepEqual(readdirSync(dir), ["input.md", "input.sheet.html"]);
  const custom = join(dir, "custom.html");
  writeFileSync(input, "\n## PROJECT\n## Примечание\n### SHOT 1\nduration: 2s\n");
  const warn = run(input, "--out", custom);
  assert.equal(warn.status, 0, warn.stderr);
  assert.match(warn.stderr, /warn.*Примечание/);
  assert.match(readFileSync(custom, "utf8"), /0–2 с/);
});

test("станция отказывает при ошибке разбора, кодировки, отсутствующем файле и совпадении путей", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vf-storyboard-sheet-error-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, "input.md");
  let result = run(input);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr.trim(), /^[^\r\n]*нет файла[^\r\n]*$/);
  writeFileSync(input, Buffer.from([0xff, 0xfe, 0]));
  result = run(input);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /файл не UTF-8/);
  writeFileSync(input, "## PROJECT\n## SHOT 1\n");
  result = run(input);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /SHOT[\s\S]*сначала запусти storyboard-lint/);
  writeFileSync(input, readFileSync(fixture));
  result = run(input, "--out", input);
  assert.equal(result.status, 2, result.stderr);
  assert.match(readFileSync(input, "utf8"), /^## PROJECT/);
  assert.deepEqual(readdirSync(dir), ["input.md"]);
});
