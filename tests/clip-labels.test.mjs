import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CTA_TYPES, SOURCE_UNIT_MAX, parseCtaType, parseSourceUnit, readClipMeta, labelsFor } from "../scripts/lib/clip-labels.mjs";

test("вид CTA ограничен четырьмя значениями", () => {
  const where = "clip-meta.json · clip-02";
  assert.deepEqual(CTA_TYPES, ["link", "follow", "question", "next"]);
  for (const value of CTA_TYPES) assert.equal(parseCtaType(value, where), value);
  for (const value of ["other", " link ", 1, null]) {
    assert.throws(() => parseCtaType(value, where), { exitCode: 2, message: /clip-meta\.json.*clip-02.*cta_type/ });
  }
});

test("метка урока очищается по краям и ограничена по длине и символам", () => {
  const where = "segments.json · clip-02";
  assert.equal(SOURCE_UNIT_MAX, 120);
  assert.equal(parseSourceUnit("  Урок 3  ", where), "Урок 3");
  assert.equal(parseSourceUnit("🎬".repeat(120), where), "🎬".repeat(120));
  for (const value of [42, null, "", "  ", "а".repeat(121), "а\nб", "а\r", "а\tб", "а\u0085б", "а\u2028б"]) {
    assert.throws(() => parseSourceUnit(value, where), { exitCode: 2, message: /segments\.json.*clip-02.*source_unit/ });
  }
});

test("clip-meta.json необязателен, а существующий файл должен быть экспортом v1", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vf-clip-meta-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "clip-meta.json");
  assert.equal(readClipMeta(dir), null);
  for (const raw of ["{", "null", '{"v":2,"clips":{}}', '{"v":1,"clips":[]}', '{"v":1,"clips":{"clip-02":null}}']) {
    writeFileSync(file, raw);
    assert.throws(() => readClipMeta(dir), { exitCode: 2, message: /clip-meta\.json/ });
  }
  const meta = { v: 1, clips: { "clip-02": { cta_type: "link", title: "Тема" } } };
  writeFileSync(file, JSON.stringify(meta));
  assert.deepEqual(readClipMeta(dir), meta);
});

test("labelsFor берёт вид только из исходных данных, а флаг урока сильнее записи segments", () => {
  const id = "clip-02";
  assert.deepEqual(labelsFor({ id, clip: { cta_type: "link" }, meta: null }), {});
  const clip = { source_unit: " Урок 2 " };
  const meta = { v: 1, clips: { [id]: { cta_type: "next", source_unit: "Лишнее поле" } } };
  assert.deepEqual(labelsFor({ id, clip, meta }), { cta_type: "next", source_unit: "Урок 2" });
  assert.deepEqual(labelsFor({ id, clip, meta, sourceUnitFlag: "Урок 3" }),
    { cta_type: "next", source_unit: "Урок 3" });
});

