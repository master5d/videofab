// verdicts.mjs — единственная дверь чтения и записи ЗАМЕЧАНИЙ к клипам.
//
// Формат файла знает только эта дверь: смотровая, curate и cut замечаний не разбирают сами, а зовут её. Запись — под
// замком lib/atomic-json.mjs, по свежему чтению и с проверкой по схеме verdicts до и после: вторая смотровая рядом, агент
// с добавленным замечанием и обрыв записи замечаний не теряют и файла не ломают.
import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { updateJson } from "./atomic-json.mjs";
import { assertValid, readJsonChecked, SchemaError } from "./schema.mjs";
import { UsageError } from "./args.mjs";

/** Предел текста замечания, в символах (кодовых точках): совпадает с maxLength в config/schemas/verdicts.schema.json. */
export const NOTE_TEXT_MAX = 2000;
/** Сколько замечаний принимает одна запись (пачка из смотровой — одно, из скрипта — несколько). */
export const NOTES_PER_WRITE_MAX = 50;

const CLIP_ID = /^clip-\d+$/;
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const sizeOf = (s) => [...s].length;

/** Негодное замечание или номер клипа: ошибка вызова (код 2, у смотровой — 400), а не негодный файл (его называет SchemaError). */
export class NoteError extends UsageError {}
export class ReviewConflict extends NoteError {}

export const INCOMPLETE_REQUEST = "запись просьбы неполная: результат без отпечатка — создайте просьбу заново";
export function resultDigest(note, id) {
  const digest = note.result_sha256?.[id];
  return typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest) ? digest : null;
}

let reviewMoves;
export function loadReviewMoves() {
  return reviewMoves ??= JSON.parse(readFileSync(new URL("../../config/review-moves.json", import.meta.url), "utf8"));
}
export const moveOf = (name) => loadReviewMoves().moves.find((move) => move.name === name);

function checkKeys(value, keys, label) {
  if (!isObject(value) || Object.keys(value).some((key) => !keys.includes(key))) {
    throw new NoteError(`просьба: неверные поля ${label}`);
  }
}

function checkRequest(request) {
  checkKeys(request, ["id", "move", "at", "args", "not_asked", "status", "base", "result", "closed"], "просьбы");
  const { aspects: knownAspects, rules } = loadReviewMoves();
  const move = moveOf(request.move);
  if (!move) throw new NoteError(`просьба: ход «${String(request.move)}» вне списка`);
  if (typeof request.id !== "string" || !/^r[1-9]\d*$/.test(request.id) || !Number.isSafeInteger(Number(request.id.slice(1)))) {
    throw new NoteError("просьба: нужен id вида r1");
  }
  const { at, args, not_asked: aspects, status, base, result, closed } = request;
  const second = (n) => Number.isFinite(n) && n >= 0;
  const atFields = { moment: ["t"], span: ["from", "to"], whole: ["whole"] };
  checkKeys(at, atFields[move.at], "at");
  if (!(move.at === "moment" ? second(at.t)
    : move.at === "span" ? second(at.from) && second(at.to) && at.to > at.from : at.whole === true)) {
    throw new NoteError(`просьба: неверное at для ${move.name}`);
  }
  checkKeys(args, Object.keys(move.args), "args");
  for (const [key, rule] of Object.entries(move.args)) {
    if (!Object.hasOwn(args, key) && rule.optional) continue;
    if (!(rule.type === "number" ? Number.isFinite(args[key]) : rule.values.includes(args[key]))) {
      throw new NoteError(`просьба: неверное значение args.${key}`);
    }
  }
  if (Object.hasOwn(args, "crop_x") && (args.layout !== "crop" || args.crop_x < 0 || args.crop_x > 1)) {
    throw new NoteError("просьба: crop_x от 0 до 1, только с layout=crop");
  }
  if (!Array.isArray(aspects) || !aspects.length || new Set(aspects).size !== aspects.length ||
      aspects.some((a) => typeof a !== "string" || !Object.hasOwn(knownAspects, a) || move.touches.includes(a))) {
    throw new NoteError("просьба: not_asked — непустой список разных аспектов вне touches");
  }
  if (!rules.statuses.includes(status)) throw new NoteError("просьба: неверный status");
  if ((status !== "open" || base !== undefined) &&
      (!Number.isSafeInteger(base?.version) || base.version < 1 || !/^[0-9a-f]{64}$/.test(base?.sha256))) {
    throw new NoteError("просьба: base требует номер версии и sha256");
  }
  if (status === "open" ? result !== undefined : (!Number.isSafeInteger(result?.version) || result.version <= base.version ||
      result.before !== rules.result_before || result.after !== rules.addressed_after[move.check.kind])) {
    throw new NoteError("просьба: result не соответствует статусу или виду проверки");
  }
  if (status === "closed" ? closed?.by !== rules.closed_by || typeof closed.at !== "string" : closed !== undefined) {
    throw new NoteError("просьба: closed записывает владелец");
  }
}

function checkRequests(requests) {
  if (!Array.isArray(requests)) throw new NoteError("просьбы — список");
  const ids = new Set();
  for (const request of requests) {
    checkRequest(request);
    if (ids.has(request.id)) throw new NoteError(`повтор id просьбы: ${request.id}`);
    ids.add(request.id);
  }
}

/**
 * Замечание из входа → то, что ляжет в файл (без at). Известны t, text и requests: чужое поле — отказ, а не молчаливая
 * потеря. t: null и отсутствие t — одно и то же («таймкода нет»); ключа t в результате тогда нет.
 * @returns {{t?: number, text: string, requests?: object[]}}
 */
export function parseNote(raw) {
  if (!isObject(raw)) throw new NoteError("замечание — объект {t?, text}");
  const extra = Object.keys(raw).filter((k) => !["t", "text", "requests"].includes(k));
  if (extra.length) throw new NoteError(`замечание: лишнее поле «${extra.join("», «")}» — допустимы t, text и requests`);
  if (typeof raw.text !== "string" || !raw.text.trim()) throw new NoteError("замечание: text — непустая строка");
  const text = raw.text.trim();
  if (sizeOf(text) > NOTE_TEXT_MAX) throw new NoteError(`замечание: text длиннее ${NOTE_TEXT_MAX} символов (${sizeOf(text)})`);
  const note = { text };
  if (raw.requests !== undefined) {
    checkRequests(raw.requests);
    if (raw.requests.some((r) => r.status !== "open" || r.base !== undefined)) throw new NoteError("новая просьба должна быть open без base");
    note.requests = structuredClone(raw.requests);
  }
  if (raw.t == null) return note;
  if (typeof raw.t !== "number" || !Number.isFinite(raw.t) || raw.t < 0) throw new NoteError(`замечание: t — число секунд от начала клипа, не меньше 0 (получено ${JSON.stringify(raw.t)})`);
  return { t: raw.t, ...note };
}

/** Пачка замечаний → годные; не список, больше предела или хоть одно негодное — отказ всей пачки. */
export function parseNotes(raw) {
  if (!Array.isArray(raw)) throw new NoteError("замечания — список [{t?, text}, …]");
  if (raw.length > NOTES_PER_WRITE_MAX) throw new NoteError(`замечаний за раз не больше ${NOTES_PER_WRITE_MAX}, получено ${raw.length}`);
  return raw.map((n, i) => {
    try { return parseNote(n); } catch (e) { throw new NoteError(`замечание №${i + 1}: ${e.message.replace(/^замечание: ?/, "")}`); }
  });
}

function assertClip(clip) {
  if (typeof clip !== "string" || !CLIP_ID.test(clip)) throw new NoteError(`клип «${String(clip)}»: нужен номер вида clip-NN`);
}

/** Замечания клипа из уже прочитанного verdicts.json (копии: правка результата файл не меняет). Нет — пустой список. */
export function notesOf(doc, clip) {
  const list = doc?.notes?.[clip];
  if (!Array.isArray(list)) return [];
  for (const note of list) if (note.requests !== undefined) checkRequests(note.requests);
  return structuredClone(list);
}

/**
 * Документ verdicts.json с дописанными замечаниями клипа — чистая функция, ничего не пишет. Для записи под своим замком
 * (смотровая пишет вердикт и замечание одним обновлением). clips и всё прочее в документе остаются как были.
 */
export function withNotes(doc, clip, rawNotes, at = new Date().toISOString()) {
  assertClip(clip);
  const parsed = parseNotes(rawNotes);
  if (!parsed.length) return doc;
  const prior = notesOf(doc, clip);
  return { ...doc, notes: { ...(doc?.notes ?? {}), [clip]: [...prior, ...parsed.map((n) => ({ ...n, at }))] } };
}

/**
 * Дописать замечания клипа в verdicts.json. Вход проверяется ДО файла: негодное замечание не создаёт ни файла, ни замка.
 * Под замком: файл читается свежим, проверяется по схеме до дописи (рядом с негодной записью новая не ложится) и после.
 * @returns {Array<{t?: number, text: string, requests?: object[], at: string}>} то, что легло в файл
 */
export function addNotes(vFile, clip, rawNotes, { now = () => new Date() } = {}) {
  assertClip(clip);
  const parsed = parseNotes(rawNotes);
  if (!parsed.length) return [];
  const at = now().toISOString();
  updateVerdictDocument(vFile, (v) => withNotes(v, clip, parsed, at));
  return parsed.map((n) => ({ ...n, at }));
}

/** Одно замечание — addNotes с одним элементом; возвращает записанное. */
export const addNote = (vFile, clip, note, opts) => addNotes(vFile, clip, [note], opts)[0];

function checkDocumentRequests(doc, vFile) {
  for (const [clip, notes] of Object.entries(doc.notes ?? {})) {
    for (const [index, note] of notes.entries()) {
      if (note.requests === undefined) continue;
      try { checkRequests(note.requests); }
      catch (e) { throw new SchemaError(`${vFile}: /notes/${clip}/${index}/requests: ${e.message}`); }
    }
  }
  return doc;
}

export function readVerdictDocument(vFile) {
  return existsSync(vFile) ? checkDocumentRequests(readJsonChecked(vFile, "verdicts"), vFile) : { clips: {} };
}

/** Сливает изменения вердикта и замечаний под одним замком. */
function updateVerdictDocument(vFile, change) {
  const checked = (doc) => checkDocumentRequests(assertValid("verdicts", doc, vFile), vFile);
  return updateJson(vFile, { clips: {} }, (doc) => checked(change(checked(doc))));
}

/** Замечания клипа из файла, свежим чтением. Нет файла — []. Файл не JSON или не по схеме — исключение (SchemaError) с путём. */
export const readNotes = (vFile, clip) => notesOf(readVerdictDocument(vFile), clip);

function changeRequest(doc, clip, noteIndex, id, change) {
  assertClip(clip);
  const notes = notesOf(doc, clip);
  const note = notes[noteIndex];
  const index = note?.requests?.findIndex((r) => r.id === id) ?? -1;
  if (index < 0) throw new NoteError("просьба не найдена");
  const request = change(note.requests[index], note.requests, note);
  checkRequest(request);
  note.requests[index] = request;
  return { ...doc, notes: { ...doc.notes, [clip]: notes } };
}

/** Запрещает запуск просьбы, пока более ранняя просьба замечания открыта. */
export function assertRequestOrder(request, requests) {
  if (requests.some((r) => Number(r.id.slice(1)) < Number(request.id.slice(1)) && r.status === "open")) {
    throw new NoteError("сначала обработайте предыдущую открытую просьбу");
  }
}

/** Записывает прогон проверки по прежнему состоянию просьбы, под замком файла. */
export function updateAgentRequest(vFile, clip, noteIndex, expected, { status, base, result, resultSha256 }) {
  if (status !== "open" && !loadReviewMoves().rules.agent_may_set.includes(status)) {
    throw new NoteError("агент не может закрыть или вернуть просьбу");
  }
  let saved;
  updateVerdictDocument(vFile, (doc) =>
    changeRequest(doc, clip, noteIndex, expected.id, (request, requests, note) => {
      if (request.status !== "open" || !isDeepStrictEqual(request, expected)) throw new NoteError("просьба изменилась или уже обработана");
      assertRequestOrder(request, requests);
      if (request.base && !isDeepStrictEqual(base, request.base)) throw new NoteError("основа просьбы изменилась");
      if (status === "addressed") {
        if (!/^[0-9a-f]{64}$/.test(resultSha256)) throw new NoteError("нет sha256 проверенного результата");
        note.result_sha256 = { ...note.result_sha256, [request.id]: resultSha256 };
      }
      saved = { ...request, status, base, ...(result === undefined ? {} : { result }) };
      return saved;
    }));
  return saved;
}

/** Готовит решение владельца для того же атомарного обновления, что и вердикт смотровой. */
function withOwnerRequestDecision(doc, clip, { noteIndex, id, action }, at, expected) {
  const closure = { by: loadReviewMoves().rules.closed_by, at };
  if (!expected) {
    const notes = notesOf(doc, clip);
    const note = notes[noteIndex];
    if (!note || note.requests?.length || action !== "close" || note.closed) throw new NoteError("нужно открытое замечание без просьб");
    note.closed = closure;
    return { ...doc, notes: { ...doc.notes, [clip]: notes } };
  }
  return changeRequest(doc, clip, noteIndex, id, (request, requests, note) => {
    const digest = resultDigest(note, id);
    if (request.status === "addressed" && !digest) throw new ReviewConflict(INCOMPLETE_REQUEST);
    if (!isDeepStrictEqual(request, expected.request) || digest !== expected.digest) {
      throw new ReviewConflict("просьба изменилась во время проверки");
    }
    if (action === "close") {
      return { ...request, status: "closed", closed: closure };
    }
    delete note.result_sha256[id];
    const { base, result, ...open } = request;
    return { ...open, status: "open" };
  });
}

const HISTORY_FIELDS = ["verdict", "reason", "at", "sha256", "size", "start", "end", "version"];
const historyRow = (entry) => Object.fromEntries(HISTORY_FIELDS.filter((key) => entry[key] !== undefined).map((key) => [key, entry[key]]));

/** Отпечаток сверяется по свежему чтению под тем же замком, что и история. */
export function writePartReview(vFile, id, { verdict, reason, sha256, readFingerprint }) {
  updateVerdictDocument(vFile, (doc) => {
    const current = readFingerprint();
    if (current.sha256 !== sha256) throw new ReviewConflict(`часть ${id} изменилась — обновите страницу`);
    const entry = { verdict, reason, at: new Date().toISOString(), ...current };
    const prior = Object.hasOwn(doc.parts ?? {}, id) ? doc.parts[id] : undefined;
    return { ...doc, parts: { ...doc.parts, [id]: { ...entry, history: [...(prior?.history ?? []), historyRow(entry)] } } };
  });
}

/** Внутренняя запись обработчика /api/verdict после проверки Origin и JSON в смотровой. */
export function writeOwnerReview(vFile, clip, { readEntry, requestDecision, readComparison, checkFiles, notes = [], at }) {
  assertClip(clip);
  let expected, comparison;
  if (requestDecision !== undefined && (!Number.isSafeInteger(requestDecision.noteIndex) || requestDecision.noteIndex < 0 ||
      !["close", "reopen"].includes(requestDecision.action))) throw new NoteError("нужны noteIndex и action (close или reopen)");
  if (requestDecision?.id !== undefined || requestDecision?.version !== undefined) {
    const { noteIndex, id, action, version } = requestDecision;
    const note = readNotes(vFile, clip)[noteIndex];
    const request = note?.requests?.find((r) => r.id === id);
    if (!request) throw new NoteError("просьба не найдена");
    const digest = resultDigest(note, id);
    if (request.status === "addressed" && !digest) throw new ReviewConflict(INCOMPLETE_REQUEST);
    if (request.status !== "addressed" || request.result.version !== version) throw new NoteError("версия результата изменилась или просьба не addressed");
    expected = { request, digest };
    if (action === "close") comparison = readComparison(request, digest);
  }
  const entry = readEntry(comparison);
  updateVerdictDocument(vFile, (doc) => {
    let next = requestDecision === undefined ? doc : withOwnerRequestDecision(doc, clip, requestDecision, at, expected);
    if (entry) {
      if (requestDecision?.id !== undefined && entry.version !== requestDecision.version) {
        throw new NoteError("вердикт и просьба указывают на разные версии");
      }
      const prior = doc.clips[clip];
      const history = [...(prior?.history ?? (prior ? [historyRow(prior)] : [])), historyRow(entry)];
      next = { ...next, clips: { ...next.clips, [clip]: { ...entry, history } } };
    }
    next = withNotes(next, clip, notes, at);
    checkFiles();
    return next;
  });
}

/** Все замечания прогона { "clip-NN": [...] } свежим чтением; нет файла — {}. */
export function readAllNotes(vFile) {
  const doc = readVerdictDocument(vFile);
  return Object.fromEntries(Object.keys(doc.notes ?? {}).map((clip) => [clip, notesOf(doc, clip)]));
}

// ── печать: то, что станции показывают агенту ──────────────────────────────────────────────────────────────────

const flat = (s) => String(s).replace(/\s+/g, " ").trim();
const secs = (x) => String(Math.round(x * 100) / 100);

/**
 * Одна строка печати: `замечание clip-02 [30–60 с] t=12.5 с: текст`. Границы клипа — из segments.json, если известны;
 * без таймкода — без t=. Текст в одну строку: перевод строки в замечании не рвёт печать, по которой агент ищет строки.
 */
export function noteLine(clip, note, segment = null) {
  const span = Number.isFinite(segment?.start) && Number.isFinite(segment?.end) ? ` [${secs(segment.start)}–${secs(segment.end)} с]` : "";
  const at = note.t == null ? "" : ` t=${secs(note.t)} с`;
  return `замечание ${clip}${span}${at}: ${flat(note.text)}`;
}

const byNumber = (a, b) => Number(a.slice(5)) - Number(b.slice(5));

/**
 * Строки печати замечаний прогона для станции. only — множество номеров клипов (cut печатает замечания тех, что рендерит),
 * clips — массив из segments.json для границ клипов. Не прочиталось (файл не JSON или не по схеме) — error словами, а не
 * исключение: станция скажет «не смогли проверить» в stderr и пойдёт дальше; «замечаний нет» и «не смогли прочитать» различимы.
 * @returns {{lines: string[], byClip: Map<string, string[]>, count: number, error: string|null}}
 */
export function noteReport(vFile, { only = null, clips = null } = {}) {
  let doc;
  try { doc = readVerdictDocument(vFile); } catch (e) { return { lines: [], byClip: new Map(), count: 0, error: e?.message ?? String(e) }; }
  const byClip = new Map();
  for (const clip of Object.keys(doc.notes ?? {}).sort(byNumber)) {
    if (only && !only.has(clip)) continue;
    const segment = clips?.[Number(clip.slice(5)) - 1] ?? null;
    const lines = notesOf(doc, clip).map((n) => noteLine(clip, n, segment));
    if (lines.length) byClip.set(clip, lines);
  }
  const lines = [...byClip.values()].flat();
  return { lines, byClip, count: lines.length, error: null };
}
