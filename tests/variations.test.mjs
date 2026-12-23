import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readVariations, packGate, partFingerprint, requireApprovedPack } from "../scripts/lib/variations.mjs";

test("gate различает отказ, замену того же размера и нечитаемую часть", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vf-variations-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "variations.json");
  const body = { id: "body", file: "body.mp4" };
  const intro = { id: "intro-1", file: "intro.mp4" };
  const save = (intros) => writeFileSync(file, JSON.stringify({ v: 1, body, intros }));
  save([intro, { ...intro, id: "escape", file: "../outside.mp4" }]);
  assert.throws(() => readVariations(file), /escape/);
  save([intro, intro]);
  assert.throws(() => readVariations(file), /intro-1/);
  save([intro]);
  const pack = readVariations(file);
  writeFileSync(join(dir, body.file), "body");
  writeFileSync(join(dir, intro.file), "intro");
  const parts = Object.fromEntries([pack.body, ...pack.intros].map((p) => [
    p.id, { ...partFingerprint(p), verdict: "approved" },
  ]));
  assert.equal(packGate(pack, parts).ok, true);
  parts["intro-1"].verdict = "rejected";
  assert.match(packGate(pack, parts).why, /intro-1.*rejected/);
  parts["intro-1"].verdict = "approved";
  writeFileSync(join(dir, intro.file), "other");
  assert.match(packGate(pack, parts).why, /intro-1.*sha256/);
  rmSync(join(dir, intro.file));
  assert.equal(packGate(pack, parts).code, 3);
  assert.match(packGate(pack, parts).why, /intro-1/);
});

for (const [description, input, code] of [
  ["битый JSON", "{", 2],
  ["нарушение схемы", JSON.stringify({ clips: {}, parts: { intro: {} } }), 2],
  ["каталог вместо файла", null, 3],
]) {
  test(`requireApprovedPack: ${description} в verdicts.json даёт код ${code}`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "vf-variations-verdicts-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const manifest = join(dir, "variations.json");
    writeFileSync(manifest, JSON.stringify({
      v: 1, body: { id: "body", file: "body.mp4" }, intros: [{ id: "intro", file: "intro.mp4" }],
    }));
    const path = join(dir, "verdicts.json");
    if (input === null) mkdirSync(path);
    else writeFileSync(path, input);
    const pack = readVariations(manifest);
    assert.throws(() => requireApprovedPack(pack), (e) => {
      assert.equal(e.exitCode, code, e.message);
      assert.ok(e.message.includes(path), e.message);
      if (code === 3) assert.match(e.message, /НЕ ПРОВЕРЕНО/);
      return true;
    });
  });
}

