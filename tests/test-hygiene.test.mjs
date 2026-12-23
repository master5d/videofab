// Гигиена самих тестов: память. assert.deepEqual на Buffer/Uint8Array при провале раздувает node до десятков ГБ.
// Байты сравнивают через assertBytesEqual (tests/helpers/bytes.mjs), а этот заслон не даёт вернуть deepEqual на байты.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { assertBytesEqual } from "./helpers/bytes.mjs";
import { findByteDeepEquals } from "./helpers/bytes-guard.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

// Образцы собираются из кусков: буквальный вызов в тексте этого файла заслон принял бы за настоящий.
const call = (fn, args) => "assert." + fn + "(" + args + ");";
const scanOf = (src) => findByteDeepEquals(src);

describe("заслон: assert.deepEqual на байтах", () => {
  test("ловит: бинарный readFileSync, Buffer/типизированный массив, имя-байты из этого же файла", () => {
    const cases = [
      call("deepEqual", "readFileSync(path), expected"),
      call("deepStrictEqual", "expected, readFileSync(join(dir, 'a.mp4'))"),
      call("deepEqual", "Buffer.from([1, 2]), other"),
      call("deepEqual", "got, new Uint8Array(3)"),
      call("notDeepEqual", "readFileSync(p).subarray(0, 8), x"),
      "const MP4 = Buffer.from([0, 0]);\n" + call("deepEqual", "got, MP4"),
      "const bytes = (k) => Buffer.concat([a, Buffer.from([k])]);\n" + call("deepEqual", "got, bytes(2)"),
      "function frame() { return Buffer.alloc(4); }\n" + call("deepEqual", "frame(), x"),
      // два объявления подряд: байтовое стоит в пределах 240 знаков от предыдущего (регрессия: захват съедал соседа)
      "const dir = tmp();\nconst MP4 = Buffer.from([0]);\n" + call("deepEqual", "got, MP4"),
      call("deepEqual", "await readFileSync(p), x"),
    ];
    for (const src of cases) {
      const r = scanOf(src);
      assert.equal(r.hits.length, 1, `должен поймать: ${src}`);
      assert.equal(r.unparsed.length, 0);
    }
  });

  test("не трогает: текстовый readFileSync, Buffer только как вход функции, обычные значения, assert.ok(equals)", () => {
    const cases = [
      call("deepEqual", "JSON.parse(readFileSync(p, 'utf8')), expected"),
      call("deepEqual", "readFileSync(p, { encoding: 'utf8' }), 'text'"),
      call("deepEqual", "lintFile(sbFile(Buffer.concat([a, b]))).findings, []"),
      call("deepEqual", "b.json.fingerprint, { sha256: sha(Buffer.alloc(100, 1)), start: 10 }"),
      call("deepEqual", "readFileSync(p).toString().split('\\n'), lines"),
      call("deepEqual", "rows.map((x) => x.id), ['a']"),
      "const side = JSON.parse(readFileSync(p, 'utf8'));\n" + call("deepEqual", "side.files, ['a']"),
      "assert.ok(a.equals(b));",
    ];
    for (const src of cases) {
      const r = scanOf(src);
      assert.equal(r.hits.length, 0, `не должен ловить: ${src}`);
      assert.equal(r.unparsed.length, 0);
    }
  });

  test("осознанное исключение: комментарий «bytes-deepequal: осознанно, <причина>» в строке или строкой выше", () => {
    const body = call("deepEqual", "readFileSync(p), x");
    assert.equal(scanOf(body).hits.length, 1);
    assert.equal(scanOf("// bytes-deepequal: осознанно, 8 байт\n" + body).hits.length, 0);
    assert.equal(scanOf(body + " // bytes-deepequal: осознанно, 8 байт").hits.length, 0);
  });

  test("не разобрал — не молчит: несбалансированный вызов уходит в unparsed, а не в «чисто»", () => {
    const r = scanOf("assert." + "deepEqual(readFileSync(p, x");
    assert.equal(r.hits.length, 0);
    assert.equal(r.unparsed.length, 1);
  });

  test("строки со скобками и запятыми в аргументах не сбивают разбор", () => {
    const r = scanOf(call("deepEqual", "got.map((s) => [s.a, \"x,)\"]), [[1, \"y(\"]]"));
    assert.equal(r.calls, 1);
    assert.equal(r.hits.length, 0);
    assert.equal(r.unparsed.length, 0);
  });

  test("дерево tests/: ни одного deepEqual на байтах и ни одного вызова, который не удалось разобрать", () => {
    const files = [];
    (function walk(d) {
      for (const n of readdirSync(d)) {
        const p = join(d, n);
        if (statSync(p).isDirectory()) { if (n !== "node_modules") walk(p); }
        else if (n.endsWith(".mjs")) files.push(p);
      }
    })(HERE);
    assert.ok(files.length > 20, `заслон нашёл только ${files.length} файлов — обход сломан`);
    let calls = 0;
    const hits = [], unparsed = [];
    for (const f of files) {
      const r = findByteDeepEquals(readFileSync(f, "utf8"));
      calls += r.calls;
      for (const h of r.hits) hits.push(`${relative(HERE, f)}:${h.line}  ${h.call}`);
      for (const u of r.unparsed) unparsed.push(`${relative(HERE, f)}:${u.line}`);
    }
    assert.ok(calls > 100, `заслон просмотрел только ${calls} вызовов deepEqual — регулярка сломана, зелёное не считается`);
    assert.equal(hits.length, 0,
      `assert.deepEqual на байтах (на провале раздувает память до десятков ГБ) — заменить на assertBytesEqual из tests/helpers/bytes.mjs:\n  ${hits.join("\n  ")}`);
    assert.equal(unparsed.length, 0, `вызовы deepEqual, которые заслон не смог разобрать (скобки, регэксп в аргументах?):\n  ${unparsed.join("\n  ")}`);
  });
});

describe("assertBytesEqual", () => {
  test("равные байты (Buffer и Uint8Array вперемешку) проходят", () => {
    assertBytesEqual(Buffer.from([1, 2, 3]), new Uint8Array([1, 2, 3]));
    assertBytesEqual(Buffer.alloc(0), new Uint8Array(0));
  });

  test("разные: сообщение называет длины и первое расхождение, а сами буферы в него не попадают", () => {
    assert.throws(
      () => assertBytesEqual(Buffer.from([1, 2, 3, 4]), Buffer.from([1, 2, 9, 4]), "клип"),
      { message: "клип: байты различаются: длины 4 и 4, первое расхождение на смещении 2 (0304 против 0904)" },
    );
    assert.throws(() => assertBytesEqual(Buffer.from([1, 2]), Buffer.from([1, 2, 3])), /длины 2 и 3, первое расхождение на смещении 2/);
  });

  test("не байты — отказ с понятным текстом, а не сравнение объектов", () => {
    assert.throws(() => assertBytesEqual("abc", Buffer.from("abc")), /actual — не байты/);
    assert.throws(() => assertBytesEqual(Buffer.from("abc"), [97, 98, 99]), /expected — не байты/);
  });

  test("память: два разных буфера по 300 КБ не раздувают процесс (assert.deepEqual здесь давал десятки ГБ)", () => {
    const a = Buffer.alloc(300 * 1024, 7), b = Buffer.alloc(300 * 1024, 7);
    b[150_000] = 8;
    const before = process.memoryUsage().rss;
    assert.throws(() => assertBytesEqual(a, b), /смещении 150000/);
    const grown = (process.memoryUsage().rss - before) / 1024 / 1024;
    assert.ok(grown < 200, `rss вырос на ${grown.toFixed(0)} МБ`);
  });
});
