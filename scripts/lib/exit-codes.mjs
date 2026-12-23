// exit-codes.mjs — коды выхода станций по одной таблице. Код выхода — первое, по чему вызывающая программа решает,
// что делать дальше: ошибка вызова, отказ в доступе, квота, таймаут и обрыв сети имеют разные коды.
//
// Код 14 (отказ политики) в таблице есть, но ответ гейтвея с ним НЕ сопоставляется: форма ответа фильтра контента
// с гейтвея не снята, а угаданная форма дала бы
// ложный «отказ политики». Пока формы нет, такой ответ уходит общим HTTP-сбоем (1) и несёт начало тела ответа —
// по нему форму и снимут.

export const EXIT = Object.freeze({
  OK: 0, FAIL: 1, USAGE: 2, UNVERIFIED: 3, HUMAN: 4, CONFLICT: 5,
  ACCESS: 10, QUOTA: 11, TIMEOUT: 12, NETWORK: 13, POLICY: 14,
});

/** Таблица: код, класс, что значит, что делает вызывающий. */
export const EXIT_TABLE = Object.freeze([
  { code: 0, kind: "ok", means: "сделано, постусловие проверено", caller: "идёт дальше" },
  { code: 1, kind: "fail", means: "провал: проверено, результат плохой, или ошибка без класса; частичный сбой пачки — тоже 1, числа в JSON", caller: "чинит или отдаёт владельцу" },
  { code: 2, kind: "usage", means: "использование: флаг, аргумент, формат входа", caller: "чинит вызов, не повторяет как есть" },
  { code: 3, kind: "unverified", means: "не проверено: зависимость недоступна, дедлайн, часть не определена ", caller: "не считает успехом; повторяет позже или называет «не проверено»" },
  { code: 4, kind: "human", means: "ждёт человека: нужно слово или действие владельца", caller: "спрашивает владельца, сам не обходит" },
  { code: 5, kind: "conflict", means: "конфликт: состояние сдвинулось (версия, sha, замок, 409)", caller: "перечитывает и решает заново" },
  { code: 10, kind: "access", means: "доступ: ключ, 401 / 403, сессия разлогинена", caller: "не повторяет; называет, какой доступ" },
  { code: 11, kind: "quota", means: "квота или потолок трат (429)", caller: "ждёт окна или просит владельца" },
  { code: 12, kind: "timeout", means: "таймаут", caller: "повторяет с лимитом попыток (платный POST — не повторяет)" },
  { code: 13, kind: "network", means: "сеть: DNS, соединение, TLS", caller: "повторяет с лимитом попыток" },
  { code: 14, kind: "policy", means: "отказ политики: фильтр контента провайдера, свой заслон", caller: "не переформулирует ради обхода; отдаёт владельцу" },
].map(Object.freeze));

const CODES = new Set(EXIT_TABLE.map((r) => r.code));
const BY_KIND = new Map(EXIT_TABLE.map((r) => [r.kind, r.code]));

/** Код по классу; класс без строки в таблице (upstream, http, …) — 1, «ошибка без класса». */
export function exitOfKind(kind) {
  const c = BY_KIND.get(kind);
  return c === undefined || c === EXIT.OK ? EXIT.FAIL : c;
}

/**
 * Класс HTTP-ответа. 408 и 504 — таймаут по смыслу статуса (LiteLLM отдаёт свой Timeout как 408); 409 — конфликт
 * (назван в таблице). 5xx и прочие 4xx — без класса: в том числе 400, под которым может прийти отказ фильтра.
 */
export function httpClass(status) {
  if (status === 401 || status === 403) return "access";
  if (status === 429) return "quota";
  if (status === 408 || status === 504) return "timeout";
  if (status === 409) return "conflict";
  if (status >= 500) return "upstream";
  return "http";
}

// undici кладёт системную причину в cause.code. Таймауты заголовков и тела — это «сервер молчит», а не сеть;
// таймаут соединения (ETIMEDOUT, UND_ERR_CONNECT_TIMEOUT) — сеть: до сервера не достучались.
const SLOW = /^UND_ERR_(HEADERS|BODY)_TIMEOUT$/;
const NET = /^(ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ENETDOWN|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|UND_ERR_CLOSED|CERT_|ERR_TLS_|ERR_SSL_|UNABLE_TO_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN)/;

/** Класс сбоя самого fetch (ответа не было): "timeout" | "network" | null — не сетевой сбой. */
export function fetchFailureKind(err) {
  if (!err) return null;
  if (err.name === "TimeoutError") return "timeout";
  const code = err.cause?.code ?? err.code;
  if (typeof code === "string") {
    if (SLOW.test(code)) return "timeout";
    if (NET.test(code)) return "network";
  }
  if (err instanceof TypeError && err.message === "fetch failed") return "network";
  return null;
}

/**
 * Код выхода для ошибки: её exitCode, если он из таблицы или свой класс от 20;
 * иначе класс голого сбоя fetch; иначе 1. Ошибка никогда не даёт 0.
 */
export function exitCodeOf(err) {
  const c = err?.exitCode;
  if (Number.isInteger(c) && c !== EXIT.OK && (CODES.has(c) || (c >= 20 && c <= 125))) return c;
  const k = fetchFailureKind(err);
  return k ? exitOfKind(k) : EXIT.FAIL;
}

/**
 * Код пачки: без сбоев — 0; часть сделана, часть упала — 1 (числа вызывающий печатает в JSON);
 * не сделано ничего — класс сбоя (после 401 на первом клипе вызывающему важен доступ, а не «частично»).
 */
export function batchExit({ ok = 0, failed = 0, error = null } = {}) {
  if (!failed) return EXIT.OK;
  if (ok > 0) return EXIT.FAIL;
  return exitCodeOf(error);
}
