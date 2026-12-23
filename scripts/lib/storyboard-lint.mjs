// storyboard-lint.mjs — каркас валидатора раскадровки
import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseStoryboard } from "./storyboard.mjs";

export const RULES_DIR = join(dirname(fileURLToPath(import.meta.url)), "storyboard-rules");
export const LEVELS = ["error", "warn"];
/** Имя «правила» у находок самого разборщика. */
export const PARSE_RULE = "разбор";

/** Правила каталога: [{id, check, error?}] по алфавиту имён файлов; нет каталога — отказ, а не «правил 0». */
export async function loadRules(dir = RULES_DIR) {
  let names;
  try {
    names = await readdir(dir);
  } catch (e) {
    if (e?.code === "ENOENT") throw new Error(`нет каталога правил: ${dir}`);
    throw e;
  }
  const rules = [];
  for (const f of names.filter((n) => n.endsWith(".mjs")).sort()) {
    const id = f.slice(0, -".mjs".length);
    try {
      const mod = await import(pathToFileURL(join(dir, f)).href);
      rules.push({ id, check: typeof mod.check === "function" ? mod.check : null });
    } catch (e) {
      rules.push({ id, check: null, error: e?.message ?? String(e) });
    }
  }
  return rules;
}

function shapeError(f) {
  if (!f || typeof f !== "object") return "не объект";
  if (!LEVELS.includes(f.level)) return `level не из ${LEVELS.join("|")}`;
  if (typeof f.where !== "string" || !f.where) return "пустой where";
  if (typeof f.detail !== "string" || !f.detail) return "пустой detail";
  return null;
}

export function lint(sb, rules, ctx = {}) {
  const dir = ctx.dir ?? null;
  const adjacentWords = dir && join(dir, "words.json");
  const words = ctx.words ?? (adjacentWords && existsSync(adjacentWords) ? adjacentWords : null);
  const context = { file: ctx.file ?? null, dir, words };
  const out = sb.findings.map((f) => ({ ...f, rule: PARSE_RULE }));
  for (const r of rules) {
    const broken = (detail) => out.push({ level: "error", where: `правило ${r.id}`, detail, rule: r.id });
    if (r.error) { broken(`правило не загрузилось: ${r.error}`); continue; }
    if (!r.check) { broken("в файле правила нет export function check(sb, ctx)"); continue; }
    let got;
    try {
      got = r.check(structuredClone(sb), structuredClone(context));
    } catch (e) {
      broken(`правило упало: ${e?.message ?? e}`);
      continue;
    }
    if (!Array.isArray(got)) { broken(`check вернул не массив находок: ${got === null ? "null" : typeof got}`); continue; }
    for (const f of got) {
      const bad = shapeError(f);
      if (bad) broken(`кривая находка (${bad}): ${JSON.stringify(f)}`);
      else out.push({ level: f.level, where: f.where, detail: f.detail, rule: r.id });
    }
  }
  return out;
}

const REPLACEMENT = String.fromCharCode(0xfffd); // чем мягкое чтение заменяет байты не по UTF-8

/**
 * Байты файла → {text} или {where, error}: файл не в UTF-8 не разбирается. Иначе UTF-16 (голый «>» в Windows
 * PowerShell пишет UTF-16LE) дал бы «нет раздела PROJECT» в файле, где PROJECT есть, а cp1251 — U+FFFD в значениях.
 */
export function decodeStoryboard(buf) {
  const how = buf[0] === 0xff && buf[1] === 0xfe ? "BOM FF FE"
    : buf[0] === 0xfe && buf[1] === 0xff ? "BOM FE FF"
      : buf.subarray(0, 4096).includes(0) ? "нулевые байты" : null;
  if (how) {
    return { where: "файл", error: `файл не UTF-8 — похоже на UTF-16 (${how}): разбор и правила не запускались. Голый «>» в Windows PowerShell пишет UTF-16LE — пересохрани файл в UTF-8 (Set-Content -Encoding utf8)` };
  }
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(buf) };
  } catch {
    const loose = buf.toString("utf8");
    const line = loose.slice(0, Math.max(0, loose.indexOf(REPLACEMENT))).split(/\r\n|\r|\n/).length;
    return { where: `файл (строка ${line})`, error: `файл не UTF-8: байты не по UTF-8 в строке ${line} (другая кодировка, например cp1251?) — разбор и правила не запускались; пересохрани файл в UTF-8` };
  }
}

export function lintFile(file, rules, { words } = {}) {
  const abs = resolve(file);
  const dec = decodeStoryboard(readFileSync(abs));
  if (dec.error) return [{ level: "error", where: dec.where, detail: dec.error, rule: PARSE_RULE }];
  return lint(parseStoryboard(dec.text), rules, { file: abs, dir: dirname(abs), words: words ? resolve(words) : null });
}

/** Код выхода станции: 1 только если есть error; warn и пустой список — 0. */
export function exitCode(findings) {
  return findings.some((f) => f.level === "error") ? 1 : 0;
}
