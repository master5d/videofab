// fake-gateway.mjs — подменённый гейтвей для тестов curate
import http from "node:http";
import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = join(HERE, "..", "..", "..", "..");
export const CURATE = join(REPO, "scripts", "curate.mjs");
export const FIXTURE_TRANSCRIPT = join(HERE, "transcript.json");

/** Ответ модели в форме chat/completions. */
const completion = (content) => ({ choices: [{ finish_reason: "stop", message: { content } }] });

/**
 * handler({prompt, model, max_tokens, n}) → объект, который модель «вернула» (станция разбирает его extractJson),
 * либо {__status, __body} — HTTP-ошибка гейтвея. requests — журнал всех запросов к гейтвею (сколько вызовов и что в промпте).
 */
export async function startGateway(handler = () => ({ clips: [] })) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", async () => {
      try {
        const j = JSON.parse(body);
        // vision-вызов (кадры по --video) несёт content массивом частей: текст — промпт, картинка не нужна
        const content = j.messages?.[0]?.content;
        const vision = Array.isArray(content);
        const prompt = vision ? content.map((p) => p.text ?? "").join("\n") : (content ?? "");
        const rec = { url: req.url, model: j.model, max_tokens: j.max_tokens, prompt, vision, n: requests.length };
        requests.push(rec);
        const answer = await handler(rec);
        if (answer && answer.__status) { res.writeHead(answer.__status); res.end(String(answer.__body ?? "")); return; }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(completion(JSON.stringify(answer))));
      } catch (e) {
        res.writeHead(500); res.end(String(e?.stack ?? e));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

/** curate.mjs процессом (асинхронно: сервер подменённого гейтвея живёт в процессе теста и должен успевать отвечать). */
export function runCurate(args, { gatewayUrl = "http://127.0.0.1:9/v1", env = {}, timeout = 120_000 } = {}) {
  return new Promise((resolve) => {
    const base = { ...process.env, GATEWAY_API_KEY: "test-key", GATEWAY_URL: gatewayUrl };
    // env: значение null снимает переменную (PATH без ffprobe: на Windows ключ может зваться Path — снимаем любой регистр)
    for (const [k, v] of Object.entries(env)) {
      for (const own of Object.keys(base)) if (own.toLowerCase() === k.toLowerCase()) delete base[own];
      if (v !== null) base[k] = v;
    }
    const child = spawn(process.execPath, [CURATE, ...args], { cwd: REPO, stdio: ["ignore", "pipe", "pipe"], env: base });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => child.kill(), timeout);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr, out: `${stdout}${stderr}` }); });
    child.on("error", (error) => { clearTimeout(timer); resolve({ status: null, stdout, stderr, out: `${stdout}${stderr}`, error }); });
  });
}

/** Строки транскрипта, которые промпт несёт как `[start-end] текст` (спикер в скобках, если есть). */
export function promptLines(prompt) {
  return [...prompt.matchAll(/^\[(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)\](?: \([^)]*\))? (.*)$/gm)]
    .map((m) => ({ start: Number(m[1]), end: Number(m[2]), text: m[3] }));
}

/** Клип в форме ответа куратора (достаточно полей для схемы segments). */
export function clip(start, end, score = 70, extra = {}) {
  return {
    start, end, title: `клип ${start}`, hook: "хук", rationale: "почему", hook_score: score, flow_score: score, payoff_score: score,
    score, description: "описание", tags: ["тема", "история"], ...extra,
  };
}
