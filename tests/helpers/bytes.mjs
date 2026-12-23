// Сравнение байтов в тестах БЕЗ assert.deepEqual.
//
// Почему: assert.deepEqual/deepStrictEqual на Buffer/Uint8Array при провале раздувает node до десятков ГБ.
// Здесь сравнение идёт
// через Buffer.compare, а текст провала содержит только длины и первое расхождение — сами буферы в сообщение не попадают.
// Заслон, который не даёт вернуть deepEqual на байты, — tests/test-hygiene.test.mjs.
import assert from "node:assert/strict";

const toBuf = (x) => (Buffer.isBuffer(x) ? x : Buffer.from(x.buffer, x.byteOffset, x.byteLength));

export function assertBytesEqual(actual, expected, message) {
  for (const [name, v] of [["actual", actual], ["expected", expected]]) {
    assert.ok(ArrayBuffer.isView(v), `${message ? message + ": " : ""}${name} — не байты (${typeof v})`);
  }
  const a = toBuf(actual), b = toBuf(expected);
  if (Buffer.compare(a, b) === 0) return;
  let at = 0;
  const n = Math.min(a.length, b.length);
  while (at < n && a[at] === b[at]) at++;
  const hex = (x) => x.subarray(at, at + 8).toString("hex") || "(конец)";
  assert.fail(
    `${message ? message + ": " : ""}байты различаются: длины ${a.length} и ${b.length}, первое расхождение на смещении ${at} ` +
    `(${hex(a)} против ${hex(b)})`,
  );
}
