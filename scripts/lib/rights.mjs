import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { UsageError } from "./args.mjs";

export const RIGHTS_KINDS = Object.freeze(["own", "licensed", "public-domain", "open-access"]);

export class RightsError extends UsageError {
  name = "RightsError";
}

function isCalendarDay(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.length !== 10) return false;
  if (value.startsWith("0000-")) return false;
  const day = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

export function parseRights(data, label = "rights.json") {
  const { rights, rights_source, rights_checked } = data ?? {};
  if (!RIGHTS_KINDS.includes(rights)) {
    throw new RightsError(`${label}: rights — допустимы ${RIGHTS_KINDS.join(", ")}`);
  }
  if (rights === "own") {
    if (rights_source !== null && typeof rights_source !== "string") {
      throw new RightsError(`${label}: rights_source — нужна строка или null`);
    }
  } else if (typeof rights_source !== "string" || !/^https?:\/\/[^/\s]/i.test(rights_source) ||
      !URL.canParse(rights_source)) {
    throw new RightsError(`${label}: rights_source — нужен адрес http(s)`);
  }
  if (rights_checked !== null && !isCalendarDay(rights_checked)) {
    throw new RightsError(`${label}: rights_checked — нужна календарная дата ГГГГ-ММ-ДД или null`);
  }
  return { rights, rights_source, rights_checked };
}

export function readRights(file) {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw new RightsError(`${file}: ${e.message}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new RightsError(`${file}: некорректный JSON`);
  }
  return parseRights(data, file);
}

export function rightsFields({ rights, rights_source }) {
  return { rights, rights_source };
}

export function rightsWarning({ rights, checked }) {
  if (checked || (rights?.rights !== "public-domain" && rights?.rights !== "open-access")) return null;
  return `права на музыку и реставрацию не проверены (rights: ${rights.rights}, источник: ${rights.rights_source})`;
}

export function findRightsFile(clipFile) {
  const dir = dirname(clipFile);
  for (const folder of new Set([dir, join(dir, "..")])) {
    const file = join(folder, "rights.json");
    try {
      lstatSync(file);
      return file;
    } catch (e) {
      if (e.code !== "ENOENT") throw new RightsError(`${file}: ${e.message}`);
    }
  }
  return null;
}
