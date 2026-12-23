import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { UsageError, SoftError } from "./args.mjs";
import { EXIT } from "./exit-codes.mjs";
import { SchemaError } from "./schema.mjs";
import { sha256File } from "./select.mjs";
import { readVerdictDocument } from "./verdicts.mjs";

const PART_ID = /^[A-Za-z0-9._-]+$/;
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const inside = (root, path) => {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
};

export function parseVariations(doc, dir) {
  if (!object(doc) || doc.v !== 1 || !Array.isArray(doc.intros) || !doc.intros.length) {
    throw new UsageError("вариации: нужны v: 1, body и непустой список intros");
  }
  const ids = new Set();
  const files = new Set();
  const part = (raw) => {
    if (!object(raw) || typeof raw.id !== "string" || !PART_ID.test(raw.id)) {
      throw new UsageError("вариации: id части допускает латиницу, цифры и . _ -");
    }
    const { id, file } = raw;
    if (ids.has(id)) throw new UsageError(`вариации: повтор id ${id}`);
    if (typeof file !== "string" || !file.trim() || /[:\x00-\x1f]/.test(file) || /^[\\/]/.test(file) ||
        !inside(dir, resolve(dir, file))) {
      throw new UsageError(`часть ${id}: нужен относительный путь внутри прогона`);
    }
    const path = resolve(dir, file);
    const key = process.platform === "win32" ? path.toLowerCase() : path;
    if (files.has(key)) throw new UsageError(`часть ${id}: повтор файла ${file}`);
    if (basename(path).includes("+")) throw new UsageError(`часть ${id}: указана машинная склейка ${file}`);
    ids.add(id);
    files.add(key);
    return { id, file, path, dir };
  };
  return { dir, body: part(doc.body), intros: doc.intros.map(part) };
}

export function readVariations(file) {
  let text;
  try { text = readFileSync(file, "utf8"); }
  catch (e) { throw new SoftError(`НЕ ПРОВЕРЕНО: ${file}: ${e.message}`, { exitCode: EXIT.UNVERIFIED }); }
  try { return parseVariations(JSON.parse(text), dirname(resolve(file))); }
  catch (e) { throw new UsageError(`${file}: ${e.message}`); }
}

export function partMediaPath(part) {
  const path = realpathSync(part.path);
  if (!inside(realpathSync(part.dir), path) || !statSync(path).isFile() || basename(path).includes("+")) {
    throw new Error("нужен файл части внутри прогона");
  }
  return path;
}

export function partFingerprint(part) {
  const path = partMediaPath(part);
  const before = statSync(path, { bigint: true });
  const sha256 = sha256File(path);
  const after = statSync(path, { bigint: true });
  if (partMediaPath(part) !== path || ["dev", "ino", "size", "mtimeNs", "ctimeNs"].some((key) => before[key] !== after[key])) {
    throw new Error("файл изменился при чтении");
  }
  return { sha256, size: Number(after.size) };
}

export function packGate(pack, parts, fingerprint = partFingerprint) {
  const fingerprints = new Map();
  for (const part of [pack.body, ...pack.intros]) {
    try { fingerprints.set(part.id, fingerprint(part)); }
    catch (e) { return { ok: false, code: EXIT.UNVERIFIED, why: `НЕ ПРОВЕРЕНО: часть ${part.id}: ${e.message}` }; }
  }
  for (const [id, current] of fingerprints) {
    const entry = Object.hasOwn(parts ?? {}, id) ? parts[id] : undefined;
    if (entry?.verdict !== "approved") {
      return { ok: false, code: EXIT.HUMAN, why: `часть ${id}: вердикт ${entry?.verdict ?? "отсутствует"}` };
    }
    if (entry.sha256 !== current.sha256) {
      return { ok: false, code: EXIT.HUMAN, why: `часть ${id}: sha256 изменился — нужен повторный просмотр` };
    }
  }
  return { ok: true, fingerprints };
}

export function requireApprovedPack(pack) {
  const file = join(pack.dir, "verdicts.json");
  let doc;
  try { doc = readVerdictDocument(file); }
  catch (e) {
    if (e instanceof SchemaError) throw e;
    throw new SoftError(`НЕ ПРОВЕРЕНО: ${file}: ${e.message}`, { exitCode: EXIT.UNVERIFIED });
  }
  const gate = packGate(pack, doc.parts);
  if (!gate.ok) throw new SoftError(gate.why, { exitCode: gate.code });
  return gate.fingerprints;
}
