import { readFileSync } from "node:fs";
import { join } from "node:path";
import { UsageError } from "./args.mjs";

export const CTA_TYPES = Object.freeze(["link", "follow", "question", "next"]);
export const SOURCE_UNIT_MAX = 120;

export function parseCtaType(value, where) {
  if (!CTA_TYPES.includes(value)) throw new UsageError(`${where}: cta_type — допустимы ${CTA_TYPES.join(", ")}`);
  return value;
}

export function parseSourceUnit(value, where) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || [...trimmed].length > SOURCE_UNIT_MAX || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) {
    throw new UsageError(`${where}: source_unit — нужна строка от 1 до ${SOURCE_UNIT_MAX} знаков без переводов строк и управляющих символов`);
  }
  return trimmed;
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export function readClipMeta(runDir) {
  const file = join(runDir, "clip-meta.json");
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw new UsageError(`${file}: ${e.message}`);
  }
  let meta;
  try {
    meta = JSON.parse(raw);
  } catch {
    throw new UsageError(`${file}: некорректный JSON`);
  }
  if (!isObject(meta) || meta.v !== 1 || !isObject(meta.clips)) {
    throw new UsageError(`${file}: нужен файл подписи v=1 с объектом clips`);
  }
  for (const [id, entry] of Object.entries(meta.clips)) {
    const where = `${file} · ${id}`;
    if (!isObject(entry)) throw new UsageError(`${where}: запись клипа должна быть объектом`);
    if (entry.cta_type !== undefined) parseCtaType(entry.cta_type, where);
  }
  return meta;
}

export function labelsFor({ id, clip, meta, sourceUnitFlag }) {
  const labels = {};
  const ctaType = meta?.clips[id]?.cta_type;
  if (ctaType !== undefined) labels.cta_type = parseCtaType(ctaType, `clip-meta.json · ${id}`);
  if (sourceUnitFlag !== undefined) labels.source_unit = parseSourceUnit(sourceUnitFlag, `segments.json · --source-unit · ${id}`);
  else if (clip.source_unit !== undefined) labels.source_unit = parseSourceUnit(clip.source_unit, `segments.json · ${id}`);
  return labels;
}
