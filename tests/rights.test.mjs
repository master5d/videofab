import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { RIGHTS_KINDS, RightsError, parseRights, readRights, rightsFields, rightsWarning, findRightsFile } from "../scripts/lib/rights.mjs";

const record = { rights: "public-domain", rights_source: "https://example.test/film", rights_checked: null };

test("четыре вида прав, собственный материал с null или строкой и календарная дата", () => {
  assert.deepEqual(RIGHTS_KINDS, ["own", "licensed", "public-domain", "open-access"]);
  for (const rights of RIGHTS_KINDS) {
    const data = { ...record, rights, rights_checked: "2024-02-29" };
    assert.deepEqual(parseRights(data), data);
  }
  for (const rights_source of [null, "личный архив"]) {
    const own = { ...record, rights: "own", rights_source };
    assert.deepEqual(parseRights(own), own);
  }
  assert.deepEqual(rightsFields(record), { rights: record.rights, rights_source: record.rights_source });
});

test("негодная запись даёт RightsError с кодом 2, именем файла и полем", () => {
  for (const [field, value] of [
    ["rights", "unknown"], ["rights_checked", "2026-02-30"], ["rights_checked", undefined],
    ["rights_checked", "2026-2-03"], ["rights_source", "ftp://example.test/film"],
    ["rights_source", "https://"], ["rights_source", null],
  ]) {
    assert.throws(() => parseRights({ ...record, [field]: value }, "run/rights.json"), (e) =>
      e instanceof RightsError && e.exitCode === 2 && e.message.includes("run/rights.json") && e.message.includes(field));
  }
});

test("поиск rights.json: рядом с клипом, у прогона, ближний файл имеет приоритет", (t) => {
  const run = mkdtempSync(join(tmpdir(), "vf-rights-"));
  t.after(() => rmSync(run, { recursive: true, force: true }));
  const clips = join(run, "clips");
  mkdirSync(clips);
  const clip = join(clips, "clip-01.mp4");
  const near = join(clips, "rights.json");
  const parent = join(run, "rights.json");
  assert.equal(findRightsFile(clip), null);
  assert.equal(readRights(near), null);
  writeFileSync(parent, JSON.stringify(record));
  assert.equal(findRightsFile(clip), parent);
  assert.deepEqual(readRights(parent), record);
  const previous = process.cwd();
  try {
    process.chdir(clips);
    const found = findRightsFile("clip-01.mp4");
    assert.ok(found);
    assert.equal(resolve(found), parent);
  } finally {
    process.chdir(previous);
  }
  writeFileSync(near, "{");
  assert.equal(findRightsFile(clip), near);
  assert.throws(() => readRights(near), (e) => e instanceof RightsError && e.exitCode === 2 && e.message.includes(near));
});

test("текст совета зависит от вида прав и отметки", () => {
  for (const kind of ["public-domain", "open-access"]) {
    const rights = { ...record, rights: kind };
    assert.equal(rightsWarning({ rights, checked: null }),
      `права на музыку и реставрацию не проверены (rights: ${kind}, источник: https://example.test/film)`);
    assert.equal(rightsWarning({ rights, checked: "2026-11-29" }), null);
  }
  for (const kind of ["own", "licensed", undefined]) {
    assert.equal(rightsWarning({ rights: { ...record, rights: kind }, checked: null }), null);
  }
});
