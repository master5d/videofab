// Эвристический поиск assert.deepEqual-семейства на БАЙТАХ в исходнике теста (см. tests/helpers/bytes.mjs).
//
// Ярус заслона: советующий-но-красный — тест падает, пока место не исправлено. Что умеет: смотрит на аргументы ВЕРХНЕГО уровня
// самого вызова deepEqual и считает байтами выражение, которое начинается с Buffer/типизированного массива/бинарного
// readFileSync (без кодировки) либо с имени, объявленного в этом же файле как такое значение. Чего не умеет: значения, пришедшие
// из чужих функций и полей (r.stdout, helper()) — их заслон не видит. «Проверено, чисто» и «разобрать не смог» различаются:
// вызов с несбалансированными скобками попадает в `unparsed`, а не молча пропускается.
//
// Осознанное исключение — комментарий `bytes-deepequal: осознанно, <причина>` в строке вызова или строкой выше.

const CALL = /\bassert\.(deepEqual|deepStrictEqual|notDeepEqual|notDeepStrictEqual|partialDeepStrictEqual)\(/g;
const BYTES_HEAD = /^(?:new\s+)?(?:Buffer|Uint8Array|Uint8ClampedArray|Int8Array|Uint16Array|Int16Array|Uint32Array|Int32Array|Float32Array|Float64Array|BigInt64Array|BigUint64Array)\b/;
const ENCODING = /utf-?8|latin1|ascii|ucs-?2|utf-?16le|base64|hex|encoding/;
const ESCAPE = /bytes-deepequal:\s*осознанно/;

// Идёт от открывающей скобки openIdx до парной закрывающей. Пропускает строки, шаблоны и комментарии. null — не сошлось.
function scan(src, openIdx, onTopComma) {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      const q = c;
      for (i++; i < src.length && src[i] !== q; i++) if (src[i] === "\\") i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "/" && src[i + 1] === "*") { const e = src.indexOf("*/", i + 2); if (e < 0) return null; i = e + 1; continue; }
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") { depth--; if (depth === 0) return i; if (depth < 0) return null; }
    else if (c === "," && depth === 1 && onTopComma) onTopComma(i);
  }
  return null;
}

function topArgs(src, openIdx) {
  const cuts = [];
  const close = scan(src, openIdx, (i) => cuts.push(i));
  if (close == null) return null;
  const out = [];
  let from = openIdx + 1;
  for (const c of cuts) { out.push(src.slice(from, c)); from = c + 1; }
  out.push(src.slice(from, close));
  return out.map((s) => s.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "").trim()).filter((s) => s.length);
}

// Имена, объявленные в файле байтами: const X = Buffer.from(...), const f = (k) => Buffer.concat(...), function f() { return Buffer... }.
export function byteNames(src) {
  const names = new Set();
  // хвост берётся через lookahead: иначе захват в 240 знаков съедает следующие объявления (matchAll не пересекается)
  for (const m of src.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?=([\s\S]{0,240}))/g)) {
    let rhs = m[2].trim();
    rhs = rhs.replace(/^(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*/, "");
    rhs = rhs.replace(/^\{\s*return\s+/, "");
    if (isBytesHead(rhs)) names.add(m[1]);
  }
  for (const m of src.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{\s*return\s+(?=([\s\S]{0,120}))/g)) {
    if (isBytesHead(m[2].trim())) names.add(m[1]);
  }
  return names;
}

function isBytesHead(expr) {
  if (BYTES_HEAD.test(expr)) return true;
  const m = /^(?:\w+\.)*readFileSync\(/.exec(expr);
  if (!m) return false;
  const open = m[0].length - 1;
  const close = scan(expr, open);
  if (close == null) return false;
  if (ENCODING.test(expr.slice(open, close))) return false;
  const rest = expr.slice(close + 1).trim();
  return rest === "" || /^\.(?:subarray|slice)\(/.test(rest);
}

function isBytesArg(arg, names) {
  const e = arg.replace(/^await\s+/, "");
  if (isBytesHead(e)) return true;
  const m = /^([A-Za-z_$][\w$]*)\s*(\()?/.exec(e);
  if (!m || !names.has(m[1])) return false;
  if (!m[2]) return e === m[1] || /^[A-Za-z_$][\w$]*\.(?:subarray|slice)\(/.test(e);
  const close = scan(e, m[0].length - 1);
  return close != null && e.slice(close + 1).trim() === "";
}

// → { calls: сколько вызовов deepEqual-семейства просмотрено, hits: [{ line, call }], unparsed: [{ line }] }
export function findByteDeepEquals(src) {
  const names = byteNames(src);
  const lines = src.split("\n");
  const hits = [], unparsed = [];
  let calls = 0;
  for (const m of src.matchAll(CALL)) {
    calls++;
    const line = src.slice(0, m.index).split("\n").length;
    if (ESCAPE.test(lines[line - 1] ?? "") || ESCAPE.test(lines[line - 2] ?? "")) continue;
    const args = topArgs(src, m.index + m[0].length - 1);
    if (!args) { unparsed.push({ line }); continue; }
    if (args.slice(0, 2).some((a) => isBytesArg(a, names))) hits.push({ line, call: `assert.${m[1]}(${args[0].slice(0, 60)}, …)` });
  }
  return { calls, hits, unparsed };
}
