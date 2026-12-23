import { test, describe, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EXIT, EXIT_TABLE, exitCodeOf, exitOfKind, httpClass, batchExit } from "../scripts/lib/exit-codes.mjs";
import { UsageError, SoftError } from "../scripts/lib/args.mjs";
import { chat, GatewayError } from "../scripts/lib/gateway.mjs";
import { needTool } from "./helpers/need-tool.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ARGS_URL = pathToFileURL(join(ROOT, "scripts", "lib", "args.mjs")).href;

describe("таблица кодов живёт в lib/exit-codes.mjs", () => {
  test("ровно коды таблицы, у каждого — что значит и что делает вызывающий", () => {
    assert.deepEqual(EXIT_TABLE.map((r) => r.code), [0, 1, 2, 3, 4, 5, 10, 11, 12, 13, 14]);
    for (const r of EXIT_TABLE) {
      assert.ok(r.means?.trim() && r.caller?.trim() && r.kind?.trim(), `строка ${r.code} неполная`);
    }
  });

  test("имена кодов совпадают с таблицей", () => {
    assert.deepEqual({ ...EXIT }, {
      OK: 0, FAIL: 1, USAGE: 2, UNVERIFIED: 3, HUMAN: 4, CONFLICT: 5,
      ACCESS: 10, QUOTA: 11, TIMEOUT: 12, NETWORK: 13, POLICY: 14,
    });
    assert.ok(Object.isFrozen(EXIT) && Object.isFrozen(EXIT_TABLE));
  });

});

describe("exitCodeOf — код по классу ошибки", () => {
  test("UsageError → 2, SoftError → 1, ошибка без класса → 1", () => {
    assert.equal(exitCodeOf(new UsageError("x")), EXIT.USAGE);
    assert.equal(exitCodeOf(new SoftError("x")), EXIT.FAIL);
    assert.equal(exitCodeOf(new Error("x")), EXIT.FAIL);
    assert.equal(exitCodeOf(undefined), EXIT.FAIL);
  });

  test("SoftError может нести код таблицы (потолок денег → 11)", () => {
    assert.equal(exitCodeOf(new SoftError("дорого", { exitCode: EXIT.QUOTA })), EXIT.QUOTA);
  });

  test("ошибка никогда не даёт 0; код вне таблицы и ниже 20 — 1; свой класс от 20 проходит", () => {
    assert.equal(exitCodeOf(Object.assign(new Error("x"), { exitCode: 0 })), EXIT.FAIL);
    assert.equal(exitCodeOf(Object.assign(new Error("x"), { exitCode: 7 })), EXIT.FAIL);
    assert.equal(exitCodeOf(Object.assign(new Error("x"), { exitCode: 21 })), 21);
  });

  test("голый сбой fetch: таймаут → 12, сеть → 13", () => {
    assert.equal(exitCodeOf(new DOMException("aborted due to timeout", "TimeoutError")), EXIT.TIMEOUT);
    const net = new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND x"), { code: "ENOTFOUND" }) });
    assert.equal(exitCodeOf(net), EXIT.NETWORK);
  });

  test("HTTP-статус → класс: 401/403 доступ, 429 квота, 409 конфликт, 5xx и прочие 4xx — без класса", () => {
    assert.equal(httpClass(401), "access");
    assert.equal(httpClass(403), "access");
    assert.equal(httpClass(429), "quota");
    assert.equal(httpClass(409), "conflict");
    assert.equal(exitOfKind(httpClass(503)), EXIT.FAIL);
    assert.equal(exitOfKind(httpClass(400)), EXIT.FAIL);
    assert.equal(exitOfKind(httpClass(404)), EXIT.FAIL);
  });
});

describe("die() — код выхода по классу", () => {
  const dieWith = (expr) => {
    const code = `import { die, UsageError, SoftError } from ${JSON.stringify(ARGS_URL)}; die(${expr}, "usage: станция <вход>");`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 20_000 });
    return { status: r.status, err: r.stderr ?? "" };
  };

  test("UsageError → 2, сообщение и usage без стека", () => {
    const r = dieWith(`new UsageError("флаг --k требует значения")`);
    assert.equal(r.status, EXIT.USAGE, r.err);
    assert.match(r.err, /флаг --k требует значения\nusage: станция/);
    assert.doesNotMatch(r.err, /^\s+at /m);
  });

  test("SoftError → 1 одной строкой", () => {
    const r = dieWith(`new SoftError("уже публиковался")`);
    assert.equal(r.status, EXIT.FAIL, r.err);
    assert.doesNotMatch(r.err, /^\s+at /m);
  });

  test("ошибка с кодом таблицы выходит этим кодом, без стека", () => {
    const r = dieWith(`Object.assign(new Error("gateway 401: bad key"), { exitCode: 10 })`);
    assert.equal(r.status, EXIT.ACCESS, r.err);
    assert.match(r.err, /gateway 401: bad key/);
    assert.doesNotMatch(r.err, /^\s+at /m);
  });

  test("ошибка без класса → 1 со стеком (это поломка инструмента)", () => {
    const r = dieWith(`new Error("неожиданное")`);
    assert.equal(r.status, EXIT.FAIL, r.err);
    assert.match(r.err, /^\s+at /m);
  });
});

// ---- GatewayError: фальшивый fetch на каждый класс ------------------------------------------------
const realFetch = globalThis.fetch;
const realKey = process.env.GATEWAY_API_KEY;
process.env.GATEWAY_URL = "http://127.0.0.1:9/v1";
afterEach(() => {
  globalThis.fetch = realFetch;
  if (realKey === undefined) delete process.env.GATEWAY_API_KEY; else process.env.GATEWAY_API_KEY = realKey;
});

function fake(handler) {
  process.env.GATEWAY_API_KEY = "test-key";
  const seen = [];
  globalThis.fetch = async (url, init = {}) => { seen.push({ url, method: init.method ?? "GET" }); return handler(url, init, seen.length); };
  return seen;
}
const status = (code, body = "") => () => new Response(body, { status: code });
const timeout = () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); };
const netDown = (code) => () => {
  throw new TypeError("fetch failed", { cause: Object.assign(new Error(`connect ${code} 127.0.0.1:9`), { code }) });
};
const caught = async (p) => { try { await p; } catch (e) { return e; } assert.fail("ожидался отказ"); };

describe("GatewayError несёт статус, класс и начало тела ответа", () => {
  for (const [code, kind, rc] of [[401, "access", 10], [403, "access", 10], [429, "quota", 11]]) {
    test(`${code} → ${kind}, код ${rc}`, async () => {
      fake(status(code, `{"error":"${kind} from upstream"}`));
      const e = await caught(chat("q", { retries: 0 }));
      assert.ok(e instanceof GatewayError, String(e));
      assert.equal(e.status, code);
      assert.equal(e.kind, kind);
      assert.equal(e.exitCode, rc);
      assert.equal(exitCodeOf(e), rc);
      assert.match(e.body, new RegExp(`${kind} from upstream`));
      assert.match(e.message, new RegExp(`gateway ${code}`));
    });
  }

  test("таймаут → 12, статуса нет", async () => {
    fake(timeout);
    const e = await caught(chat("q", { retries: 0, timeoutMs: 50 }));
    assert.ok(e instanceof GatewayError, String(e));
    assert.equal(e.kind, "timeout");
    assert.equal(e.status, null);
    assert.equal(e.exitCode, EXIT.TIMEOUT);
    assert.match(e.message, /молчит дольше 50ms/);
  });

  for (const code of ["ECONNREFUSED", "ENOTFOUND"]) {
    test(`сеть (${code}) → 13, причина названа`, async () => {
      fake(netDown(code));
      const e = await caught(chat("a", { retries: 0 }));
      assert.ok(e instanceof GatewayError, String(e));
      assert.equal(e.kind, "network");
      assert.equal(e.exitCode, EXIT.NETWORK);
      assert.match(e.message, new RegExp(code));
    });
  }

  test("тело ответа — только начало (≤ 300 знаков)", async () => {
    const long = "x".repeat(1000);
    fake(status(401, long));
    const e = await caught(chat("q", { retries: 0 }));
    assert.equal(e.body, long.slice(0, 300));
  });

  test("5xx — сбой без класса (1), статус сохранён", async () => {
    fake(status(503, "upstream down"));
    const e = await caught(chat("q", { retries: 0 }));
    assert.equal(e.status, 503);
    assert.equal(e.exitCode, EXIT.FAIL);
  });

  // Форма ответа фильтра контента с гейтвея не снята (свой класс или общий 400 — не определено). Пока её нет,
  // ответ, похожий на отказ фильтра, НЕ становится 14: угаданная форма дала бы ложный «отказ политики».
  test("400 с телом «как у фильтра» — общий HTTP-сбой (1), не 14; тело сохранено для снятия формы", async () => {
    const body = '{"error":{"message":"content_policy_violation: blocked by content filter","code":"content_filter"}}';
    fake(status(400, body));
    const e = await caught(chat("q", { retries: 0 }));
    assert.equal(e.kind, "http");
    assert.notEqual(e.exitCode, EXIT.POLICY);
    assert.equal(e.exitCode, EXIT.FAIL);
    assert.equal(e.body, body);
  });

  test("нет ключа → доступ (10), до сети не доходит и не ретраится", async () => {
    const seen = fake(status(200, "{}"));
    delete process.env.GATEWAY_API_KEY;
    const e = await caught(chat("q"));
    assert.equal(e.exitCode, EXIT.ACCESS);
    assert.match(e.message, /GATEWAY_API_KEY/);
    assert.equal(seen.length, 0);
  });

});

describe("частичный сбой пачки — 1, числа в JSON", () => {
  const e401 = new GatewayError("gateway 401: x", { status: 401, kind: "access" });
  test("без сбоев — 0", () => assert.equal(batchExit({ ok: 3, failed: 0 }), EXIT.OK));
  test("часть сделана, часть упала — 1, а не 0 и не класс сбоя", () => assert.equal(batchExit({ ok: 1, failed: 1, error: e401 }), EXIT.FAIL));
  test("ничего не сделано — класс сбоя", () => assert.equal(batchExit({ ok: 0, failed: 1, error: e401 }), EXIT.ACCESS));
  test("ничего не сделано, класса нет — 1", () => assert.equal(batchExit({ ok: 0, failed: 2 }), EXIT.FAIL));
});

// ---- станции выходят по классу: фальшивый гейтвей в процессе станции --------------------------------
// Шаги отдаются по очереди, последний повторяется. Каждый вызов пишет след FAKE_FETCH в stderr: станция,
// которая его не оставила, до подменённой сети не дошла, и её код ничего не доказывает.
const PRELOAD = `
const steps = JSON.parse(process.env.VF_FAKE_FETCH || "[]");
let i = 0;
globalThis.fetch = async (url, init = {}) => {
  const s = steps[Math.min(i++, steps.length - 1)] ?? { status: 599 };
  process.stderr.write("FAKE_FETCH " + (init.method ?? "GET") + " " + url + "\\n");
  if (s.throw === "timeout") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  if (s.throw === "network") {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), { code: "ECONNREFUSED" }) });
  }
  const body = typeof s.body === "string" ? s.body : JSON.stringify(s.body ?? {});
  return new Response(body, { status: s.status ?? 200 });
};
`;

describe("станции выходят по классу ошибки (curate)", () => {
  let TMP, PRELOAD_URL;
  before(() => {
    TMP = mkdtempSync(join(tmpdir(), "vf-exit-"));
    const p = join(TMP, "fake-fetch.mjs");
    writeFileSync(p, PRELOAD);
    PRELOAD_URL = pathToFileURL(p).href;
    writeFileSync(join(TMP, "transcript.json"), JSON.stringify({ segments: [
      // 15 слов за 30 с = 30 сл/мин: не меньше порога «речи нет», отбор доходит до модели
      { start: 0, end: 10, text: "Первая фраза записи с достаточным числом слов." }, { start: 10, end: 30, text: "Вторая фраза, длиннее первой и тоже со словами." },
    ] }));
    writeFileSync(join(TMP, "lines.json"), JSON.stringify({ lines: [
      { n: 1, scene: "lake", motion: "dolly in" }, { n: 2, scene: "forest", motion: "truck" }, { n: 3, scene: "rack", motion: "rack focus" },
    ] }));
  });
  after(() => rmSync(TMP, { recursive: true, force: true }));

  const station = (script, args, steps = []) => {
    const r = spawnSync(process.execPath, ["--import", PRELOAD_URL, join("scripts", script), ...args], {
      cwd: ROOT, encoding: "utf8", timeout: 60_000,
      env: { ...process.env, GATEWAY_API_KEY: "test-key", GATEWAY_URL: "http://127.0.0.1:9/v1", VF_FAKE_FETCH: JSON.stringify(steps) },
    });
    return { status: r.status, out: r.stdout ?? "", err: r.stderr ?? "", all: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  };
  const touchedFake = (r) => assert.match(r.err, /FAKE_FETCH /, `станция не дошла до подменённой сети:\n${r.all.slice(0, 400)}`);

  test("curate: 401 гейтвея → 10, segments.json не пишется", () => {
    const r = station("curate.mjs", [join(TMP, "transcript.json")], [{ status: 401, body: "bad key" }]);
    touchedFake(r);
    assert.equal(r.status, EXIT.ACCESS, r.all);
    assert.match(r.err, /gateway 401/);
    assert.ok(!existsSync(join(TMP, "segments.json")));
  });

  test("curate: --max abc → 2 до всякой сети", () => {
    const r = station("curate.mjs", [join(TMP, "transcript.json"), "--max", "abc"]);
    assert.equal(r.status, EXIT.USAGE, r.all);
    assert.match(r.err, /--max ожидает число/);
    assert.doesNotMatch(r.err, /FAKE_FETCH|^\s+at /m);
  });

});

// ---- настоящий ffmpeg: speedup и curate --frames-only --------------------------------------------
const noFfmpeg = needTool("ffmpeg") || needTool("ffprobe");

function makeClip(path, sec) {
  return spawnSync("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", `testsrc=duration=${sec}:size=160x120:rate=25`,
    "-f", "lavfi", "-i", `sine=frequency=440:duration=${sec}:sample_rate=48000`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path,
  ], { encoding: "utf8" });
}

describe("speedup: «цель недостижима» — ждёт человека (4), а не ошибка использования", { skip: noFfmpeg }, () => {
  let dir, src;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "vf-speed-"));
    src = join(dir, "s.mp4");
    const r = makeClip(src, 4);
    assert.equal(r.status, 0, r.stderr);
  });
  after(() => rmSync(dir, { recursive: true, force: true }));
  const speedup = (args) => spawnSync(process.execPath, [join(ROOT, "scripts", "speedup.mjs"), src, ...args], { encoding: "utf8", timeout: 60_000 });

  test("--target 1 при 4 с речи → 4 и «сколько секунд резать», без рендера", () => {
    const r = speedup(["--target", "1", "--dry-run"]);
    assert.equal(r.status, EXIT.HUMAN, `${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /не влезает.*резать текст/);
  });

  test("--factor выше потолка речи — ошибка вызова (2)", () => {
    const r = speedup(["--factor", "2", "--dry-run"]);
    assert.equal(r.status, EXIT.USAGE, `${r.stdout}${r.stderr}`);
  });

  test("достижимая цель — 0", () => {
    const r = speedup(["--target", "10", "--dry-run"]);
    assert.equal(r.status, EXIT.OK, `${r.stdout}${r.stderr}`);
  });
});

describe("curate --frames-only: часть клипов без отметок — 1 и числа в JSON (было 0)", { skip: noFfmpeg }, () => {
  let dir, src, PRELOAD_URL;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "vf-frames-"));
    src = join(dir, "s.mp4");
    const r = makeClip(src, 8);
    assert.equal(r.status, 0, r.stderr);
    writeFileSync(join(dir, "fake-fetch.mjs"), PRELOAD);
    PRELOAD_URL = pathToFileURL(join(dir, "fake-fetch.mjs")).href;
    mkdirSync(join(dir, "run"));
    writeFileSync(join(dir, "run", "transcript.json"), JSON.stringify({ segments: [{ start: 0, end: 8, text: "x" }] }));
    writeFileSync(join(dir, "run", "segments.json"), JSON.stringify({ clips: [
      { start: 0, end: 4, title: "a", score: 60 }, { start: 4, end: 8, title: "b", score: 60 },
    ] }));
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test("первый клип размечен, второй — 401 на всех кадрах → rc 1, {marked:1, blind:1, total:2}", () => {
    const look = { body: { choices: [{ message: { content: '{"face": false, "slide_or_screen_text": false}' } }] } };
    const r = spawnSync(process.execPath, ["--import", PRELOAD_URL, join("scripts", "curate.mjs"),
      join(dir, "run", "transcript.json"), "--frames-only", "--video", src], {
      cwd: ROOT, encoding: "utf8", timeout: 120_000,
      env: { ...process.env, GATEWAY_API_KEY: "test-key", GATEWAY_URL: "http://127.0.0.1:9/v1",
        VF_FAKE_FETCH: JSON.stringify([look, look, look, { status: 401, body: "bad key" }]) },
    });
    const all = `${r.stdout}${r.stderr}`;
    assert.match(r.stderr, /FAKE_FETCH /, all);
    assert.equal(r.status, EXIT.FAIL, all);
    assert.match(r.stderr, /FRAMES_PARTIAL: 1\/2/);
    const line = r.stdout.split(/\r?\n/).find((l) => l.startsWith("{"));
    assert.ok(line, `нет JSON-итога:\n${all.slice(0, 600)}`);
    assert.deepEqual(JSON.parse(line), { marked: 1, blind: 1, total: 2 });
  });
});
