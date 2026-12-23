import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { latestClipVersion, listClipVersions, planClipVersion, writeClipVersion } from "../scripts/lib/clip-versions.mjs";
import { sha256File } from "../scripts/lib/select.mjs";
import { assertSidecar, readSidecar } from "../scripts/lib/sidecar.mjs";

test("версии по готовым MP4, числовая сортировка и запись после последней версии", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vf-versions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ["clip-01.mp4", "clip-01-v2.mp4", "clip-01-v10.mp4", "clip-01-v11.part.mp4", "clip-02-v99.mp4"]) {
    writeFileSync(join(dir, name), name);
  }
  assert.deepEqual(listClipVersions(dir, "clip-01").map(({ version }) => version), [1, 2, 10]);
  assert.equal(latestClipVersion(dir, "clip-03"), undefined);
  const base = latestClipVersion(dir, "clip-01");
  assert.equal(base.file, "clip-01-v10.mp4");
  const plan = planClipVersion(dir, "clip-01");
  assert.equal(plan.name, "clip-01-v12");
  const part = join(dir, "stage.part.mp4");
  writeFileSync(part, "новая версия");
  writeClipVersion(plan, { part, sidecar: { synthetic: false } });
  const output = join(dir, "clip-01-v12.mp4");
  assert.equal(readFileSync(output, "utf8"), "новая версия");
  assert.deepEqual(readSidecar(join(dir, "clip-01-v12.json")).replaces, { file: base.file, sha256: sha256File(base.path) });
  writeFileSync(part, "конкурирующая версия");
  assert.throws(() => writeClipVersion(plan, { part, sidecar: { synthetic: false } }), /основ/);
  assert.equal(readFileSync(output, "utf8"), "новая версия");
  assert.equal(planClipVersion(dir, "clip-01").name, "clip-01-v13");
  assert.throws(() => planClipVersion(dir, "clip-03"), /основ/);
  const next = planClipVersion(dir, "clip-01");
  assert.throws(() => writeClipVersion(next, { part, sidecar: { synthetic: "нет" } }), /synthetic/);
  assert.ok(!existsSync(join(dir, "clip-01-v13.mp4")));
});

test("сироты v2 занимают номер, запись v3 сохраняет каждый прежний файл", (t) => {
  for (const suffix of [".json", ".srt", "-hook.ass", ".part.mp4"]) {
    const dir = mkdtempSync(join(tmpdir(), "vf-orphan-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const orphan = "clip-01-v2" + suffix;
    writeFileSync(join(dir, orphan), "остаток прерванной записи");
    const digest = sha256File(join(dir, orphan));
    writeFileSync(join(dir, "clip-01.mp4"), "основа");
    const part = join(dir, "test.part.mp4");
    writeFileSync(part, "результат");
    const lib = new URL("../scripts/lib/clip-versions.mjs", import.meta.url);
    const r = spawnSync(process.execPath, ["--input-type=module", "--eval", `
      import { planClipVersion, writeClipVersion } from ${JSON.stringify(lib.href)};
      const [, dir, part] = process.argv;
      writeClipVersion(planClipVersion(dir, "clip-01"), { part, sidecar: { synthetic: false } });
    `, dir, part], { encoding: "utf8", timeout: 10_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stderr.includes("осиротевшие файлы версии v2 без mp4: " + orphan), r.stderr);
    assert.equal(readFileSync(join(dir, "clip-01-v3.mp4"), "utf8"), "результат");
    assert.equal(sha256File(join(dir, orphan)), digest);
  }
});

test("схема проверяет ссылку на основу и факты вырезанного отрезка", () => {
  assert.throws(() => assertSidecar({ synthetic: false, replaces: { file: "clip-01.mp4", sha256: "bad" } }), /sha256/);
  assert.throws(() => assertSidecar({ synthetic: false, tightened: { from: 1, to: 2, removed_s: -1 } }), /removed_s/);
  assert.throws(() => assertSidecar({ synthetic: false, tightened: { from: 1, to: 2 } }), /removed_s/);
});
