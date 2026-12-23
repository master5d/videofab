// schema.mjs — свой валидатор подмножества JSON Schema
//
// Зачем свой, а не ajv: корневой package.json репо без зависимостей (станции — stdlib), а контрактам нужен малый
// набор. Подмножество (всё остальное — отказ при загрузке схемы, не молчаливый пропуск):
//   type (в т. ч. список), enum, const, required, properties, additionalProperties (bool | схема), propertyNames,
//   items, minItems, maxItems, minLength, maxLength, pattern, format (только date-time), minimum, maximum,
//   allOf, $ref (локальный: "#", "#/$defs/имя"); аннотации $schema, $id, $comment, title, description, default,
//   examples и $defs валидатор пропускает.
//
// «Проверено, чисто» и «проверить не смогли» выглядят по-разному: схема с ключевым словом вне
// подмножества или с опечаткой в нём — SchemaDefinitionError при первом обращении (баг схемы, код 1), а не схема,
// которая тихо пропускает всё. Данные не по схеме — SchemaError с кодом 2: станция,
// которой его бросили, падает через die() этим кодом.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT } from "./exit-codes.mjs";

export const SCHEMA_DIR = join(import.meta.dirname, "..", "..", "config", "schemas");

/** Данные не по схеме или не JSON: код 2. `errors` — [{path, message}], path — JSON Pointer ("" — корень). */
export class SchemaError extends Error {
  exitCode = EXIT.USAGE;
  constructor(message, errors = []) {
    super(message);
    this.name = "SchemaError";
    this.errors = errors;
  }
}

/** Сама схема негодна (ключевое слово вне подмножества, битая ссылка, плохая регулярка): баг схемы, а не входа. */
export class SchemaDefinitionError extends Error {
  constructor(message) {
    super(message);
    this.name = "SchemaDefinitionError";
  }
}

const ANNOTATIONS = new Set(["$schema", "$id", "$comment", "title", "description", "default", "examples", "$defs"]);
const KEYWORDS = new Set([
  "type", "enum", "const", "required", "properties", "additionalProperties", "propertyNames", "items", "minItems", "maxItems",
  "minLength", "maxLength", "pattern", "format", "minimum", "maximum", "allOf", "$ref",
]);
const TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
const FORMATS = new Set(["date-time"]);
const MAX_DEPTH = 200;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const def = (message) => new SchemaDefinitionError(message);

// ---- сама схема: проверка ключевых слов один раз на корень -----------------------------------------------

const REGEXES = new Map();
const regexOf = (pattern) => {
  let re = REGEXES.get(pattern);
  if (!re) { re = new RegExp(pattern, "u"); REGEXES.set(pattern, re); }
  return re;
};

function resolveRef(root, ref) {
  if (typeof ref !== "string" || !ref.startsWith("#")) throw def(`$ref «${ref}»: поддержаны только локальные ссылки («#», «#/$defs/имя»)`);
  let node = root;
  for (const raw of ref.slice(1).split("/").slice(1)) {
    const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!isObject(node) || !Object.hasOwn(node, key)) throw def(`$ref «${ref}»: в схеме нет «${key}»`);
    node = node[key];
  }
  if (!isObject(node)) throw def(`$ref «${ref}»: адрес указывает не на схему`);
  return node;
}

function checkNode(node, root, at) {
  if (!isObject(node)) throw def(`${at}: схема должна быть объектом`);
  for (const k of Object.keys(node)) {
    if (!KEYWORDS.has(k) && !ANNOTATIONS.has(k)) {
      throw def(`${at}: ключевое слово «${k}» не поддержано валидатором (поддержаны: ${[...KEYWORDS].join(", ")}) — опечатка или нужное слово ещё не добавлено в lib/schema.mjs`);
    }
  }
  if ("type" in node) {
    for (const t of [].concat(node.type)) if (!TYPES.has(t)) throw def(`${at}: тип «${t}» не из ${[...TYPES].join(", ")}`);
  }
  if ("enum" in node && !Array.isArray(node.enum)) throw def(`${at}: enum — не массив`);
  if ("required" in node && !(Array.isArray(node.required) && node.required.every((k) => typeof k === "string"))) throw def(`${at}: required — не массив строк`);
  if ("pattern" in node) {
    try { regexOf(node.pattern); } catch (e) { throw def(`${at}: pattern «${node.pattern}» не компилируется (${e.message})`); }
  }
  if ("format" in node && !FORMATS.has(node.format)) throw def(`${at}: format «${node.format}» не поддержан (есть: ${[...FORMATS].join(", ")})`);
  for (const k of ["minItems", "maxItems", "minLength", "maxLength", "minimum", "maximum"]) {
    if (k in node && typeof node[k] !== "number") throw def(`${at}: ${k} — не число`);
  }
  if ("$ref" in node) resolveRef(root, node.$ref);
  if ("properties" in node) {
    if (!isObject(node.properties)) throw def(`${at}: properties — не объект`);
    for (const [k, v] of Object.entries(node.properties)) checkNode(v, root, `${at}.properties.${k}`);
  }
  if ("additionalProperties" in node && typeof node.additionalProperties !== "boolean") checkNode(node.additionalProperties, root, `${at}.additionalProperties`);
  if ("propertyNames" in node) checkNode(node.propertyNames, root, `${at}.propertyNames`);
  if ("items" in node) checkNode(node.items, root, `${at}.items`);
  if ("allOf" in node) {
    if (!Array.isArray(node.allOf)) throw def(`${at}: allOf — не массив`);
    node.allOf.forEach((s, i) => checkNode(s, root, `${at}.allOf[${i}]`));
  }
  if ("$defs" in node) {
    if (!isObject(node.$defs)) throw def(`${at}: $defs — не объект`);
    for (const [k, v] of Object.entries(node.$defs)) checkNode(v, root, `${at}.$defs.${k}`);
  }
}

const CHECKED = new WeakSet();
function ensureChecked(root) {
  if (CHECKED.has(root)) return;
  checkNode(root, root, "$");
  CHECKED.add(root);
}

// ---- данные ---------------------------------------------------------------------------------------------

function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  if (isObject(a) && isObject(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

const typeName = (v) => {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isFinite(v) ? "number" : String(v);
  return typeof v;
};

const isType = (t, v) => {
  switch (t) {
    case "object": return isObject(v);
    case "array": return Array.isArray(v);
    case "string": return typeof v === "string";
    case "number": return typeof v === "number" && Number.isFinite(v);
    case "integer": return Number.isInteger(v);
    case "boolean": return typeof v === "boolean";
    case "null": return v === null;
    default: return false;
  }
};

const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;
function isDateTime(s) {
  const m = DATE_TIME.exec(s);
  if (!m) return false;
  const [y, mo, d, h, mi, se] = m.slice(1, 7).map(Number);
  const day = new Date(Date.UTC(y, mo - 1, d));
  return mo >= 1 && mo <= 12 && day.getUTCMonth() === mo - 1 && day.getUTCDate() === d && h <= 23 && mi <= 59 && se <= 60;
}

const ptr = (path, key) => `${path}/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`;

function run(root, node, data, path, errors, depth) {
  if (depth > MAX_DEPTH) throw def(`схема уходит в рекурсию глубже ${MAX_DEPTH} (ссылка на саму себя без продвижения по данным?)`);
  const err = (p, message) => errors.push({ path: p, message });

  if ("$ref" in node) run(root, resolveRef(root, node.$ref), data, path, errors, depth + 1);
  if ("allOf" in node) for (const s of node.allOf) run(root, s, data, path, errors, depth + 1);

  if ("const" in node && !deepEqual(node.const, data)) err(path, `ожидалось ${JSON.stringify(node.const)}, получено ${JSON.stringify(data)}`);
  if ("enum" in node && !node.enum.some((v) => deepEqual(v, data))) {
    err(path, `значение ${JSON.stringify(data)} вне списка ${node.enum.map((v) => JSON.stringify(v)).join(", ")}`);
  }
  if ("type" in node) {
    const types = [].concat(node.type);
    // тип не тот — остальные ключевые слова про другой тип и шумели бы вторым сообщением о том же поле
    if (!types.some((t) => isType(t, data))) { err(path, `ожидалось ${types.join(" | ")}, получено ${typeName(data)}`); return; }
  }

  if (isObject(data)) {
    // поле со значением undefined в JSON не попадёт (JSON.stringify его снимает): для схемы его нет, как и в файле
    for (const k of node.required ?? []) if (!Object.hasOwn(data, k) || data[k] === undefined) err(ptr(path, k), "нет обязательного поля");
    const props = node.properties ?? {};
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined) continue;
      if (Object.hasOwn(props, k)) run(root, props[k], v, ptr(path, k), errors, depth + 1);
      else if (node.additionalProperties === false) err(ptr(path, k), "лишнее поле");
      else if (isObject(node.additionalProperties)) run(root, node.additionalProperties, v, ptr(path, k), errors, depth + 1);
      if ("propertyNames" in node) run(root, node.propertyNames, k, ptr(path, k), errors, depth + 1);
    }
  } else if (Array.isArray(data)) {
    if (typeof node.minItems === "number" && data.length < node.minItems) err(path, `элементов ${data.length}, нужно не меньше ${node.minItems}`);
    if (typeof node.maxItems === "number" && data.length > node.maxItems) err(path, `элементов ${data.length}, нужно не больше ${node.maxItems}`);
    if (isObject(node.items)) data.forEach((v, i) => run(root, node.items, v, ptr(path, i), errors, depth + 1));
  } else if (typeof data === "string") {
    const len = [...data].length;
    if (typeof node.minLength === "number" && len < node.minLength) err(path, `строка короче ${node.minLength}`);
    if (typeof node.maxLength === "number" && len > node.maxLength) err(path, `строка длиннее ${node.maxLength}`);
    if ("pattern" in node && !regexOf(node.pattern).test(data)) err(path, `строка «${data.length > 40 ? `${data.slice(0, 40)}…` : data}» не подходит под ${node.pattern}`);
    if (node.format === "date-time" && !isDateTime(data)) err(path, `«${data.length > 40 ? `${data.slice(0, 40)}…` : data}» — не дата-время ISO 8601`);
  } else if (typeof data === "number" && Number.isFinite(data)) {
    if (typeof node.minimum === "number" && data < node.minimum) err(path, `${data} меньше ${node.minimum}`);
    if (typeof node.maximum === "number" && data > node.maximum) err(path, `${data} больше ${node.maximum}`);
  }
}

/**
 * @param {object} schema  схема-объект (корень; на него ссылаются $ref)
 * @param {*} data
 * @param {{at?: string}} [opts]  at — ссылка на подсхему корня, например "#/$defs/clip": проверять по ней
 * @returns {{path: string, message: string}[]}  пусто — данные годны
 */
export function validate(schema, data, { at } = {}) {
  ensureChecked(schema);
  const errors = [];
  run(schema, at ? resolveRef(schema, at) : schema, data, "", errors, 0);
  return errors;
}

// ---- схемы на диске -------------------------------------------------------------------------------------

const LOADED = new Map();

/** config/schemas/<name>.schema.json: segments, verdicts, sidecar. Читается и проверяется один раз. */
export function loadSchema(name) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw def(`имя схемы «${name}» — не имя файла из config/schemas (латиница, цифры, дефис)`);
  if (!LOADED.has(name)) {
    const file = join(SCHEMA_DIR, `${name}.schema.json`);
    let schema;
    try { schema = JSON.parse(readFileSync(file, "utf8")); } catch (e) { throw def(`схема ${file} не читается: ${e.message}`); }
    ensureChecked(schema);
    LOADED.set(name, schema);
  }
  return LOADED.get(name);
}

const rootOf = (nameOrSchema) => (typeof nameOrSchema === "string" ? loadSchema(nameOrSchema) : nameOrSchema);
const labelOf = (nameOrSchema, def_) => `${typeof nameOrSchema === "string" ? nameOrSchema : (nameOrSchema.title ?? "схеме")}${def_ ? `#${def_}` : ""}`;

/** Ошибки по схеме с именем (или по схеме-объекту); def — имя подсхемы из $defs ("clip" у sidecar). */
export function check(nameOrSchema, data, { def: defName } = {}) {
  return validate(rootOf(nameOrSchema), data, defName ? { at: `#/$defs/${defName}` } : {});
}

const show = (e) => `${e.path || "(корень)"}: ${e.message}`;

/** Годные данные возвращает как есть; негодные — SchemaError (код 2): «<что>: не по схеме <имя> — путь: причина; …». */
export function assertValid(nameOrSchema, data, what = "данные", { def: defName } = {}) {
  const errors = check(nameOrSchema, data, { def: defName });
  if (!errors.length) return data;
  const head = errors.slice(0, 5).map(show).join("; ");
  const more = errors.length > 5 ? `; и ещё ${errors.length - 5}` : "";
  throw new SchemaError(`${what}: не по схеме ${labelOf(nameOrSchema, defName)} — ${head}${more}`, errors);
}

/**
 * Прочитать JSON-файл и проверить по схеме. Нет файла и прочие сбои ФС — исключение как есть (это не «не по схеме»);
 * не JSON и не по схеме — SchemaError с именем файла.
 */
export function readJsonChecked(path, nameOrSchema, { def: defName } = {}) {
  const raw = readFileSync(path, "utf8");
  let data;
  try { data = JSON.parse(raw); } catch (e) { throw new SchemaError(`${path}: не JSON (${e.message}) — файл не тронут, почини или убери`); }
  return assertValid(nameOrSchema, data, path, { def: defName });
}
