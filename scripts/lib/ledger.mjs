// ledger.mjs — леджер публикаций
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { updateJson, withLock, writeJsonAtomic } from "./atomic-json.mjs";

const asList = (raw) => (Array.isArray(raw) ? raw : []);

export function readLedger(path) {
  if (!existsSync(path)) return [];
  return asList(JSON.parse(readFileSync(path, "utf8")));
}

/**
 * Заменить леджер целиком (атомарно, под замком). Список, прочитанный ДО вызова, мог устареть —
 * правка на основе прочитанного идёт через updateLedger, иначе чужая дописка между чтением и
 * записью теряется.
 */
export function writeLedger(path, entries) {
  withLock(path, () => writeJsonAtomic(path, entries));
}

/** Прочитать-изменить-записать под замком: fn получает свежий список и возвращает новый. */
export function updateLedger(path, fn) {
  return updateJson(path, [], (raw) => fn(asList(raw)));
}

export function appendLedger(path, entry) {
  // путь — абсолютный: findPublished резолвит против cwd, относительная запись ломала дедуп
  // при запуске из другого каталога
  const row = entry.file ? { ...entry, file: resolve(entry.file) } : entry;
  return updateLedger(path, (entries) => [...entries, row]);
}

/** Уже публиковали этот файл? Сравнение по абсолютному пути — леджер хранит его же. */
export function findPublished(ledger, file) {
  const target = resolve(file);
  return ledger.find((e) => e.file && resolve(e.file) === target) ?? null;
}

