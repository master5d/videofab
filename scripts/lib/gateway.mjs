// gateway.mjs — единственный сетевой клиент video-fab

import { httpClass, fetchFailureKind, exitOfKind } from "./exit-codes.mjs";

// Адрес читается при вызове; значения по умолчанию нет: без GATEWAY_URL станция никуда не ходит.
const gatewayUrl = () => (process.env.GATEWAY_URL || "").replace(/\/+$/, "");

// Сколько тела ответа несёт ошибка: хватает на сообщение провайдера, не тащит HTML-страницу целиком.
const BODY_HEAD = 300;

/**
 * Сбой гейтвея с классом. status — HTTP-статус (null — ответа не было: таймаут, сеть, нет ключа);
 * kind — класс (access | quota | timeout | network | conflict | upstream | http); body — начало тела ответа;
 * exitCode — код выхода по таблице (класс без строки в таблице — 1).
 */
export class GatewayError extends Error {
  constructor(message, { status = null, kind = "http", body = "", cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "GatewayError";
    this.status = status;
    this.kind = kind;
    this.body = body;
    this.exitCode = exitOfKind(kind);
  }
}

/** Ответ не-2xx → GatewayError. Ключ в текст ошибки не попадает: печатаем только тело ответа. */
async function httpError(res) {
  let text = "";
  try { text = await res.text(); } catch { /* тело оборвалось — хватит статуса */ }
  const body = text.slice(0, BODY_HEAD);
  return new GatewayError(`gateway ${res.status}: ${body}`, { status: res.status, kind: httpClass(res.status), body });
}

/** Сбой самого fetch → GatewayError таймаута или сети; прочее (не сетевое) — как есть. */
function fetchError(e, timeoutMs, path) {
  const kind = fetchFailureKind(e);
  const code = e?.cause?.code ?? e?.code;
  if (kind === "timeout") {
    const msg = e?.name === "TimeoutError" ? `gateway молчит дольше ${timeoutMs}ms (${path})` : `gateway: таймаут ${code} (${path})`;
    return new GatewayError(msg, { kind, cause: e });
  }
  if (kind === "network") {
    return new GatewayError(`gateway недоступен (${path}): ${code ?? e?.cause?.message ?? e?.message}`, { kind, cause: e });
  }
  return e;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function gatewayKey() {
  const k = process.env.GATEWAY_API_KEY || "";
  // бросаем, а не exit: библиотека не решает за точку входа; нет ключа — класс «доступ» (10)
  if (!k) throw new GatewayError("GATEWAY_API_KEY не задан (ключ живёт в окружении, не в коде)", { kind: "access" });
  return k;
}

async function post(path, body, { timeoutMs, retries }) {
  // ключ — до цикла: его нет, значит повтор ничего не изменит, и ждать ретрая незачем
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${gatewayKey()}`,
  };
  const base = gatewayUrl();
  if (!base) throw new GatewayError("GATEWAY_URL не задан: нужен адрес OpenAI-совместимого сервиса, например http://localhost:4000/v1", { kind: "usage" });
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt) await sleep(2000 * attempt);
    try {
      const res = await fetch(`${base}${path}`, {
        method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return await res.json();
      lastErr = await httpError(res);
      // 4xx (кроме 429) — наша вина, ретрай ничего не изменит
      if (res.status < 500 && res.status !== 429) break;
    } catch (e) {
      lastErr = fetchError(e, timeoutMs, path);
    }
  }
  throw lastErr;
}

/**
 * Один chat-вызов. Бросает, если модель обрезала ответ — молча отдавать половину JSON нельзя.
 */
export async function chat(prompt, {
  model = "reasoning", maxTokens = 8000, timeoutMs = 300_000, retries = 1,
} = {}) {
  const d = await post("/chat/completions",
    { model, messages: [{ role: "user", content: prompt }], max_tokens: maxTokens },
    { timeoutMs, retries });
  const choice = d.choices?.[0];
  if (choice?.finish_reason === "length") {
    throw new Error(
      `ответ модели обрезан по max_tokens=${maxTokens} (пул «${model}» тратит бюджет на ` +
      `размышление) — подними --max-tokens или укороти вход`);
  }
  const content = choice?.message?.content ?? "";
  if (!content.trim()) throw new Error(`пустой ответ модели (пул «${model}»)`);
  return content;
}

export async function vision(prompt, jpeg, {
  model = "vision-pool", maxTokens = 300, timeoutMs = 120_000, retries = 1,
} = {}) {
  const d = await post("/chat/completions", {
    model, max_tokens: maxTokens,
    messages: [{ role: "user", content: [
      { type: "text", text: prompt },
      { type: "image_url", image_url: { url: `data:image/jpeg;base64,${Buffer.from(jpeg).toString("base64")}` } },
    ] }],
  }, { timeoutMs, retries });
  const content = d.choices?.[0]?.message?.content ?? "";
  if (!content.trim()) throw new Error(`пустой ответ модели (пул «${model}»)`);
  return content;
}

/** Достать JSON-объект из ответа модели с внятной диагностикой вместо стектрейса. */
export function extractJson(text, what = "ответ модели") {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error(`${what}: JSON не найден\n--- начало ответа ---\n${text.slice(0, 300)}`);
  try {
    return JSON.parse(m[0]);
  } catch (e) {
    throw new Error(`${what}: JSON битый (${e.message})\n--- хвост ---\n${m[0].slice(-300)}`);
  }
}

