// atomic-json.test.mjs — запись JSON, которую правят несколько процессов. Дефект: смотровая и леджер читали, правили и писали файл целиком без
// замка — второй процесс терял чужую запись, обрыв посреди записи оставлял битый JSON.
// Здесь — сама библиотека в одном процессе; два процесса и обрыв — tests/regressions.test.mjs.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, utimesSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeJsonAtomic, updateJson, withLock } from "../scripts/lib/atomic-json.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "vf-atomic-"));
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

describe("writeJsonAtomic", () => {
  test("пишет и перезаписывает, каталог создаёт, временных файлов не оставляет", () => {
    const dir = tmp();
    try {
      const p = join(dir, "sub", "x.json");
      writeJsonAtomic(p, { a: 1 });
      writeJsonAtomic(p, { a: 2 });
      assert.deepEqual(readJson(p), { a: 2 });
      assert.deepEqual(readdirSync(join(dir, "sub")), ["x.json"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("updateJson — чтение свежей версии под замком", () => {
  test("нет файла → дефолт; общий объект дефолта не мутируется; правки копятся", () => {
    const dir = tmp();
    try {
      const p = join(dir, "v.json");
      const D = { clips: {} };
      updateJson(p, D, (v) => { v.clips.a = 1; });
      updateJson(p, D, (v) => { v.clips.b = 2; });
      assert.deepEqual(D, { clips: {} }, "дефолт мутирован — следующий вызов начнёт не с пустого");
      assert.deepEqual(readJson(p), { clips: { a: 1, b: 2 } });
      assert.equal(existsSync(`${p}.lock`), false, "замок не отпущен");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("битый JSON на диске — отказ с именем файла, файл не перезаписан дефолтом", () => {
    const dir = tmp();
    try {
      const p = join(dir, "v.json");
      writeFileSync(p, "{oops");
      assert.throws(() => updateJson(p, { clips: {} }, (v) => v), /v\.json.*не JSON/);
      assert.equal(readFileSync(p, "utf8"), "{oops");
      assert.equal(existsSync(`${p}.lock`), false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("withLock", () => {
  test("замок живого процесса держится: отказ по таймауту, fn не выполнена, чужой замок цел", () => {
    const dir = tmp();
    try {
      const p = join(dir, "v.json");
      writeFileSync(`${p}.lock`, `${process.pid} foreign`);
      let ran = false;
      assert.throws(() => withLock(p, () => { ran = true; }, { timeoutMs: 200 }), /замок .*занят/);
      assert.equal(ran, false);
      assert.equal(readFileSync(`${p}.lock`, "utf8"), `${process.pid} foreign`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("замок мёртвого процесса снимается, fn выполняется, замок отпущен", () => {
    const dir = tmp();
    try {
      const p = join(dir, "v.json");
      const dead = spawnSync(process.execPath, ["-e", ""]).pid;
      writeFileSync(`${p}.lock`, `${dead} crashed`);
      let ran = false;
      withLock(p, () => { ran = true; }, { timeoutMs: 2000 });
      assert.equal(ran, true);
      assert.equal(existsSync(`${p}.lock`), false);
      assert.deepEqual(readdirSync(dir), [], "после снятия брошенного замка остался мусор");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("замок старше staleMs снимается и при живом pid (держатель завис)", () => {
    const dir = tmp();
    try {
      const p = join(dir, "v.json");
      writeFileSync(`${p}.lock`, `${process.pid} hung`);
      const past = new Date(Date.now() - 60_000);
      utimesSync(`${p}.lock`, past, past);
      let ran = false;
      withLock(p, () => { ran = true; }, { timeoutMs: 2000, staleMs: 1000 });
      assert.equal(ran, true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  // Два претендента осудили один брошенный замок. Первый снял его и взял свой; второй, опоздав
  // на миг, снимает уже СВЕЖИЙ замок первого и тоже входит — двое под одним замком. Подмена делается в последний миг перед снимающим вызовом на
  // файле замка — unlink или rename, какой бы из них ни был у реализации.
  test("брошенный замок подменён свежим в миг снятия — свежий цел, fn не выполнена", () => {
    const dir = tmp();
    const { unlinkSync, renameSync, writeFileSync: writeRaw } = fs;
    try {
      const p = join(dir, "v.json");
      const lock = `${p}.lock`;
      const dead = spawnSync(process.execPath, ["-e", ""]).pid;
      writeFileSync(lock, `${dead} crashed`);
      const fresh = `${process.pid} winner`;
      let armed = true;
      const swap = (target) => { if (armed && String(target) === lock) { armed = false; writeRaw(lock, fresh); } };
      fs.unlinkSync = function (target, ...rest) { swap(target); return unlinkSync.call(this, target, ...rest); };
      fs.renameSync = function (from, ...rest) { swap(from); return renameSync.call(this, from, ...rest); };
      syncBuiltinESMExports();
      let ran = false;
      assert.throws(() => withLock(p, () => { ran = true; }, { timeoutMs: 300 }), /замок .*занят/);
      assert.equal(armed, false, "подмена не сработала: брошенный замок никто не снимал — тест ничего не проверил");
      assert.equal(ran, false, "второй претендент вошёл под свежий замок первого");
      assert.equal(readFileSync(lock, "utf8"), fresh, "свежий замок первого снят чужим процессом");
      assert.deepEqual(readdirSync(dir), ["v.json.lock"], "забранный замок остался мусором рядом");
    } finally {
      fs.unlinkSync = unlinkSync;
      fs.renameSync = renameSync;
      syncBuiltinESMExports();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("следы умерших писателей убираются под замком; живой pid и чужие имена целы", () => {
    const dir = tmp();
    try {
      const p = join(dir, "v.json");
      const dead = spawnSync(process.execPath, ["-e", ""]).pid;
      const gone = [`v.json.${dead}.0a1b2c3d.tmp`, `v.json.lock.stale.${dead}.deadbeef`];
      const kept = [
        `v.json.${process.pid}.0a1b2c3d.tmp`, // живой писатель (здесь — мы сами)
        `w.json.${dead}.0a1b2c3d.tmp`, // другой файл
        `vXjson.${dead}.0a1b2c3d.tmp`, // точка в имени — не «любой символ»
        `v.json.${dead}.tmp`, // не наш формат имени
      ];
      for (const n of [...gone, ...kept]) writeFileSync(join(dir, n), "{\"half\":");
      withLock(p, () => {});
      assert.deepEqual(readdirSync(dir).sort(), [...kept].sort(), "убрано не то или не всё");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("fn бросила — ошибка наружу, замок отпущен", () => {
    const dir = tmp();
    try {
      const p = join(dir, "v.json");
      assert.throws(() => withLock(p, () => { throw new Error("boom"); }), /boom/);
      assert.equal(existsSync(`${p}.lock`), false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

