// camera-vocab.mjs — словарь операторских приёмов файлом
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SoftError } from "./args.mjs";
import { EXIT } from "./exit-codes.mjs";
import { check } from "./schema.mjs";

export const VOCAB_PATH = join(import.meta.dirname, "..", "..", "config", "camera-vocab.json");
export const GROUPS = Object.freeze(["move", "time", "transition", "size", "angle"]);
/** Группы, термины которых ищутся в motion: движение камеры и два поля монтажа. */
export const MOTION_GROUPS = Object.freeze(["move", "time", "transition"]);

const ORIGINS = {
  move: ["reference", "extension", "service"], time: ["reference"], transition: ["reference", "service"], size: ["general"], angle: ["general"],
};

// ---- схема файла -------------------------------------------------------------------------------------------------
const ID = "^[a-z][a-z0-9]*(-[a-z0-9]+)*$";
const entrySchema = (extra = {}, required = []) => ({
  type: "object",
  additionalProperties: false,
  required: ["id", "term", "why", "origin", ...required],
  properties: {
    id: { type: "string", pattern: ID },
    term: { type: "string", minLength: 1 },
    aliases: { type: "array", items: { type: "string", minLength: 1 } },
    why: { type: "string", minLength: 5 },
    origin: { enum: ["reference", "extension", "service", "general"] },
    ...extra,
  },
});
const group = (item) => ({ type: "array", minItems: 1, items: item });

/** Схема config/camera-vocab.json (подмножество JSON Schema, которое понимает lib/schema.mjs). */
export const CAMERA_VOCAB_SCHEMA = Object.freeze({
  title: "camera-vocab/v1",
  type: "object",
  additionalProperties: false,
  required: ["schema", "max_moves", "sources", ...GROUPS],
  properties: {
    _doc: { type: "string" },
    schema: { const: "camera-vocab/v1" },
    max_moves: { type: "integer", minimum: 1, maximum: 3 },
    sources: {
      type: "object",
      additionalProperties: false,
      required: ["reference", "extensions", "size_angle"],
      properties: { reference: { type: "string", minLength: 1 }, extensions: { type: "string", minLength: 1 }, size_angle: { type: "string", minLength: 1 } },
    },
    move: group(entrySchema({ visible_when: { type: ["string", "null"] } }, ["visible_when"])),
    time: group(entrySchema()),
    transition: group(entrySchema()),
    size: group(entrySchema({ abbr: { type: "string", minLength: 1 } }, ["abbr"])),
    angle: group(entrySchema()),
  },
});

/** Написание для сравнения: регистр, дефис, подчёркивание и пробелы не важны. */
export const normalizeText = (s) => String(s).toLowerCase().replace(/[\s_\-–—]+/g, " ").trim();
const phrasesOf = (e) => [...new Set([e.id, e.term, ...(e.aliases ?? [])].map(normalizeText))];

/**
 * Все нарушения словаря; пустой список — файл годен. Структура — по схеме (при ошибке схемы смысловые проверки не идут:
 * они читают поля, которых может не быть), дальше — то, что схема выразить не может: уникальность id по всему файлу,
 * непересечение терминов групп motion, одна строка «зачем», условие видимости у каждого расширения, происхождение по группе.
 * @returns {string[]}
 */
export function vocabProblems(vocab) {
  const out = check(CAMERA_VOCAB_SCHEMA, vocab).map((e) => `${e.path || "(корень)"}: ${e.message}`);
  if (out.length) return out;
  const bad = (m) => out.push(m);
  const idAt = new Map();
  const phraseAt = new Map();
  for (const g of GROUPS) {
    for (const e of vocab[g]) {
      const at = `${g}/${e.id}`;
      if (idAt.has(e.id)) bad(`повтор id «${e.id}»: ${idAt.get(e.id)} и ${at}`);
      else idAt.set(e.id, at);
      if (e.why !== e.why.trim() || /[\r\n]/.test(e.why)) bad(`${at}: why — одна строка без переводов строки и пробелов по краям`);
      if (!ORIGINS[g].includes(e.origin)) bad(`${at}: origin «${e.origin}» не для группы ${g} (допустимо ${ORIGINS[g].join("|")})`);
      if (g === "move") {
        const w = e.visible_when;
        if (e.origin === "extension" && !(typeof w === "string" && w.trim().length >= 10 && w.trim() !== "—")) {
          bad(`${at}: расширение без visible_when — без условия видимости значение в словарь не входит`);
        } else if (w !== null && (typeof w !== "string" || !w.trim() || w !== w.trim() || /[\r\n]/.test(w))) {
          bad(`${at}: visible_when — одна непустая строка или null`);
        }
      }
      if (MOTION_GROUPS.includes(g)) {
        for (const p of phrasesOf(e)) {
          if (phraseAt.has(p) && phraseAt.get(p) !== at) bad(`термин «${p}» у двух значений: ${phraseAt.get(p)} и ${at}`);
          else phraseAt.set(p, at);
        }
      }
    }
  }
  return out;
}

/**
 * Файл словаря негоден или не читается: баг данных, а не входа — код 1, не 2. Код несёт сам (как UsageError), чтобы die() станции
 * печатал одну строку причины, а не стек, будто упал инструмент. SoftError он НЕ наследует: SoftError означает
 * негодный вход, а негодный словарь — ошибка данных самого репозитория, и он останавливает станцию целиком.
 */
export class VocabError extends Error {
  exitCode = EXIT.FAIL;
}

const deepFreeze = (v) => {
  if (v && typeof v === "object" && !Object.isFrozen(v)) { Object.freeze(v); for (const k of Object.keys(v)) deepFreeze(v[k]); }
  return v;
};
const LOADED = new Map();

/** Словарь с диска: читается и проверяется один раз на путь; негодный — VocabError со всеми причинами. */
export function loadVocab(path = VOCAB_PATH) {
  if (!LOADED.has(path)) {
    let vocab;
    try { vocab = JSON.parse(readFileSync(path, "utf8")); } catch (e) { throw new VocabError(`словарь приёмов ${path} не читается: ${e.message}`); }
    const problems = vocabProblems(vocab);
    if (problems.length) {
      throw new VocabError(`словарь приёмов ${path} негоден: ${problems.slice(0, 5).join("; ")}${problems.length > 5 ? `; и ещё ${problems.length - 5}` : ""}`);
    }
    LOADED.set(path, deepFreeze(vocab));
  }
  return LOADED.get(path);
}

// ---- разбор motion -------------------------------------------------------------------------------------------------
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const COMPILED = new WeakMap();

/** Термины группы motion, готовые к поиску: [{group, id, phrase, re}]. Считаются один раз на объект словаря. */
function compiled(vocab) {
  if (!COMPILED.has(vocab)) {
    const list = [];
    for (const g of MOTION_GROUPS) {
      for (const e of vocab[g]) {
        for (const phrase of phrasesOf(e)) {
          list.push({ group: g, id: e.id, phrase, re: new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(phrase)}(?![\\p{L}\\p{N}])`, "gu") });
        }
      }
    }
    COMPILED.set(vocab, list);
  }
  return COMPILED.get(vocab);
}

export function findTerms(motion, vocab = loadVocab()) {
  if (typeof motion !== "string") return [];
  const text = normalizeText(motion);
  const hits = [];
  for (const t of compiled(vocab)) {
    for (const m of text.matchAll(t.re)) hits.push({ group: t.group, id: t.id, found: t.phrase, start: m.index, end: m.index + t.phrase.length });
  }
  hits.sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start);
  const chosen = [];
  for (const h of hits) if (!chosen.some((c) => h.start < c.end && c.start < h.end)) chosen.push(h);
  return chosen.sort((a, b) => a.start - b.start).map(({ group, id, found }) => ({ group, id, found }));
}

const clip = (s, n = 80) => { const t = typeof s === "string" ? s : JSON.stringify(s) ?? String(s); return t.length > n ? `${t.slice(0, n)}…` : t; };
const WORD_MAX = { 1: "одного", 2: "двух", 3: "трёх" };
const movesWord = (n) => (n === 3 ? "три движения" : n === 4 ? "четыре движения" : `${n} движений`);
const HINT = "motion правится в исходных данных, станок текст не переписывает";

/** Допустимые значения move для сообщения об отказе: термины по порядку файла. */
export const allowedMoves = (vocab = loadVocab()) => vocab.move.map((e) => e.term).join(", ");

/**
 * Проверка motion по словарю, без исключений: {ok, moves, kind?, message?, montage?}.
 * moves — id разных движений (group move), найденных в тексте, по порядку; montage — найденные термины time и transition.
 * @param {*} motion  текст motion реплики (не строка — вольный текст)
 * @param {{vocab?: object}} [o]  vocab — шов тестов: свой словарь вместо config/camera-vocab.json
 */
export function checkMotion(motion, { vocab = loadVocab() } = {}) {
  const terms = findTerms(motion, vocab);
  const moves = [...new Set(terms.filter((t) => t.group === "move").map((t) => t.id))];
  const montage = terms.filter((t) => t.group !== "move");
  const refuse = (kind, message) => ({ ok: false, kind, message, moves, montage, terms });
  const shown = `motion «${clip(motion)}»`;
  if (montage.length) {
    const named = [...new Map(montage.map((t) => [t.id, t])).values()].map((t) => `«${t.found}» (${t.group}, ${t.id})`).join(", ");
    return refuse("montage-term", `${shown}: термин ${named} — это поле монтажа, а не движение камеры: time и transition исполняет монтаж ` +
      `(docs/camera-vocabulary.md), в motion они не идут; ${HINT}`);
  }
  if (!moves.length) {
    return refuse("freeform", `${shown} вне словаря: нужен один или два термина группы move из config/camera-vocab.json или static ` +
      `(допустимо: ${allowedMoves(vocab)}); вольный текст не принимается; ${HINT}`);
  }
  if (moves.length > vocab.max_moves) {
    return refuse("too-many-moves", `${shown}: ${movesWord(moves.length)} (${moves.join(", ")}) — до ${WORD_MAX[vocab.max_moves] ?? vocab.max_moves} ` +
      `на шот (docs/camera-vocabulary.md), остальное — отдельным шотом; ${HINT}`);
  }
  return { ok: true, moves, montage, terms };
}

/** Отказ motion по словарю: SoftError с кодом 2; kind — montage-term | freeform | too-many-moves. */
export class MotionRefusal extends SoftError {
  constructor(message, kind, detail = {}) {
    super(message, { exitCode: EXIT.USAGE });
    this.kind = kind;
    this.moves = detail.moves ?? [];
  }
}

/**
 * checkMotion, а отказ — MotionRefusal «реплика N: …» (код 2). Годный motion возвращает {ok, moves, …}.
 * @param {{n?: number|string, vocab?: object}} [o]  n — номер реплики для сообщения
 */
export function assertMotion(motion, { n, vocab } = {}) {
  const r = checkMotion(motion, vocab ? { vocab } : undefined);
  if (r.ok) return r;
  throw new MotionRefusal(`${n === undefined ? "" : `реплика ${n}: `}${r.message}`, r.kind, { moves: r.moves });
}
