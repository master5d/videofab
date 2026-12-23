// review-server.test.mjs — смотровая через живой сервер, а не через чистую функцию.
//
// Порт: смотровая поднимается с REVIEW_PORT=0 — порт выдаёт ОС, фактический читается из
// строки запуска. Случайный порт из диапазона сталкивается, когда
// тесты идут в нескольких копиях разом. Так же обязаны поднимать смотровую все следующие тесты с живым сервером.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { request as httpRequest } from "node:http";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createContext, runInContext } from "node:vm";
import { check } from "../scripts/lib/schema.mjs";
import { needTool } from "./helpers/need-tool.mjs";
import { assertBytesEqual } from "./helpers/bytes.mjs";
import { addNote, readNotes, readVerdictDocument, updateAgentRequest } from "../scripts/lib/verdicts.mjs";
import { applyRequest } from "../scripts/lib/requests.mjs";
import { planClipVersion, writeClipVersion } from "../scripts/lib/clip-versions.mjs";
import { selectApproved } from "../scripts/lib/select.mjs";
import { writeSidecar } from "../scripts/lib/sidecar.mjs";
import { RUN_SUMMARY_CLIENT } from "../scripts/lib/run-summary.mjs";
import { cssVars } from "../scripts/lib/tokens.mjs";

const ROOT =join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(ROOT, "scripts", "review-server.mjs");
const LAUNCH = /смотровая: http:\/\/localhost:(\d+)/;

/** Поднять смотровую на порту от ОС; порт и адрес — из строки запуска. */
function startServer(out, { env = {}, nodeArgs = [] } = {}) {
  const child = spawn(process.execPath, [...nodeArgs, SERVER], {
    env: { ...process.env, REVIEW_PORT: "0", REVIEW_OUT: out, ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise((ok) => child.once("exit", (code, signal) => ok({ code, signal })));
  let stdout = "", stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  return new Promise((ok, no) => {
    const timer = setTimeout(() => no(new Error(`смотровая не поднялась за 10 с:\n${stdout}${stderr}`)), 10_000);
    child.stdout.on("data", (d) => {
      stdout += d;
      const m = stdout.match(LAUNCH);
      if (m) { clearTimeout(timer); ok({ child, exited, port: Number(m[1]), base: `http://127.0.0.1:${m[1]}`, stderr: () => stderr }); }
    });
    exited.then(({ code }) => { clearTimeout(timer); no(new Error(`смотровая вышла с ${code} до строки запуска:\n${stderr}`)); });
  });
}
const stop = async (s) => {
  if (!s) return;
  if (s.child.exitCode === null && s.child.signalCode === null) s.child.kill();
  await s.exited;
};

let OUT, srv, BASE;
const verdictsPath = () => join(OUT, "run1", "verdicts.json");
const readVerdicts = () => (existsSync(verdictsPath()) ? JSON.parse(readFileSync(verdictsPath(), "utf8")).clips : null);

before(async () => {
  OUT = mkdtempSync(join(tmpdir(), "vf-review-"));
  mkdirSync(join(OUT, "run1", "clips"), { recursive: true });
  writeFileSync(join(OUT, "run1", "segments.json"), JSON.stringify({ clips: [{ start: 10, end: 40, title: "t", score: 70 }] }));
  writeFileSync(join(OUT, "run1", "clips", "clip-01.mp4"), Buffer.alloc(100, 1));
  srv = await startServer(OUT);
  BASE = srv.base;
});
after(async () => { await stop(srv); rmSync(OUT, { recursive: true, force: true }); });

test("лист шотов появляется в прогоне и отдаётся как HTML с CSP", async (t) => {
  const get = (path) => fetch(BASE + path, { signal: AbortSignal.timeout(5000) });
  const page = async () => (await get("/run/run1")).text();
  assert.doesNotMatch(await page(), /Лист шотов/);
  const dir = join(OUT, "run1");
  const files = ["лист #1.sheet.html", "second.sheet.html", "other.html"];
  for (const file of files) writeFileSync(join(dir, file), "<!doctype html><title>Шоты</title>");
  t.after(() => { for (const file of files) rmSync(join(dir, file)); });
  const html = await page();
  assert.equal(html.match(/Лист шотов/g)?.length, 2);
  assert.doesNotMatch(html, /other\.html/);
  for (const file of files.slice(0, 2)) {
    const href = "/media/run1/" + encodeURIComponent(file);
    assert.ok(html.includes(`href="${href}"`));
    const response = await get(href);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(response.headers.get("content-security-policy"), "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'");
    assert.match(await response.text(), /<title>Шоты<\/title>/);
  }
  const other = await get("/media/run1/other.html");
  assert.equal(other.headers.get("content-type"), "application/octet-stream");
  await other.arrayBuffer();
});

const post = (body, headers = {}, base = BASE) => fetch(`${base}/api/verdict`, {
  method: "POST", body, headers: { "content-type": "application/json", "sec-fetch-site": "same-origin", origin: base, ...headers },
  signal: AbortSignal.timeout(15_000),
});

test("смотровая подписывает конкретную версию и одна закрывает просьбу", async (t) => {
  const out = mkdtempSync(join(tmpdir(), "vf-review-requests-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const run = "requests";
  const clip = "clip-01";
  const runDir = join(out, run);
  const dir = join(runDir, "clips");
  const clips = [{ start: 10, end: 40, title: "t", score: 80 }];
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(runDir, "segments.json"), JSON.stringify({ clips }));
  writeFileSync(join(dir, "clip-01.mp4"), "original");
  writeFileSync(join(dir, "clip-01-v2.mp4"), "edited");
  const sha256 = createHash("sha256").update("original").digest("hex");
  const v2Side = {
    synthetic: false, start: 10, end: 40, replaces: { file: "clip-01.mp4", sha256 },
    tightened: { from: 3, to: 8, removed_s: 1 },
  };
  const vFile = join(out, run, "verdicts.json");
  const request = { id: "r1", status: "open", move: "tighten_pauses", at: { from: 3, to: 8 }, args: {}, not_asked: ["bounds"] };
  const ledgerFile = join(out, "ledger.json");
  writeFileSync(ledgerFile, "[]");
  const server = await startServer(out, { env: { VF_LEDGER: ledgerFile } });
  try {
    const send = (payload, headers) => post(JSON.stringify({ run, clip, ...payload }), headers, server.base);
    const getPage = async () => {
      const page = await fetch(`${server.base}/run/${run}`, { signal: AbortSignal.timeout(15_000) });
      assert.equal(page.status, 200);
      return page.text();
    };
    const missing = await send({ verdict: "approve", version: 2 });
    assert.equal(missing.status, 400);
    assert.match(await missing.text(), /sidecar/);
    assert.equal(existsSync(vFile), false);
    writeSidecar(join(dir, "clip-01-v2.json"), v2Side);

    assert.equal((await send({ verdict: "approve" })).status, 200);
    const v1Verdicts = readVerdictDocument(vFile).clips;
    assert.equal(v1Verdicts[clip].version, 1);
    assert.equal(v1Verdicts[clip].sha256, sha256);
    assert.equal(selectApproved({ runDir, clips, verdicts: v1Verdicts }).publish[0].mp4, join(dir, "clip-01.mp4"));
    const latestHtml = await getPage();
    assert.match(latestHtml, /class="card " data-id="clip-01" data-version="2"/);
    assert.match(latestHtml, /href="[^"]*\/clip-01\.mp4">v1<\/a>/);
    const raw = latestHtml.match(/<pre\b[^>]*>([\s\S]*?)<\/pre>/);
    assert.ok(raw, "есть диагностический блок карточки");
    const diagnostics = JSON.parse(unesc(raw[1]));
    assert.equal(diagnostics.fingerprint.version, 2);
    assert.equal(diagnostics.selectApproved.publish, true);
    assert.equal((await send({ notes: [{ text: "x", requests: [{ ...request, move: "unknown" }] }] })).status, 400);
    assert.equal((await send({ notes: [{ text: "паузы", requests: [request] }] })).status, 200);
    const addressed = updateAgentRequest(vFile, clip, 0, request, {
      status: "addressed", base: { version: 1, sha256 }, result: { before: "fail", after: "awaiting_owner", version: 2 },
      resultSha256: createHash("sha256").update("edited").digest("hex"),
    });
    assert.throws(() => updateAgentRequest(vFile, clip, 0, addressed, { ...addressed, status: "closed" }), { exitCode: 2 });
    const decision = { noteIndex: 0, id: "r1", action: "close", version: 2 };
    assert.equal((await send({ requestDecision: decision }, { "sec-fetch-site": "cross-site" })).status, 403);
    const unsigned = readFileSync(vFile, "utf8");
    const noOrigin = await fetch(server.base + "/api/verdict", {
      method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ run, clip, requestDecision: decision }),
    });
    assert.equal(noOrigin.status, 403);
    assert.equal(readFileSync(vFile, "utf8"), unsigned);
    for (const headers of [{ origin: "https://other.invalid" }, { "content-type": "text/plain" }]) {
      assert.equal((await send({ requestDecision: decision }, headers)).status, 403);
      assert.equal(readFileSync(vFile, "utf8"), unsigned);
    }
    assert.equal((await send({ requestDecision: { ...decision, version: 1 } })).status, 400);
    assert.equal(readNotes(vFile, clip)[0].requests[0].status, "addressed");
    const html = await getPage();
    assert.match(html, /clip-01-v2\.mp4/);
    assert.match(html, /clip-01\.mp4#t=3,8/);
    assert.match(html, /clip-01-v2\.mp4#t=3,7/);
    assert.match(html, /data-decision=reopen data-note="0" data-request="r1" data-version="2"/);
    const reopen = { ...decision, action: "reopen" };
    const before = readFileSync(vFile, "utf8");
    const mismatch = await send({ verdict: "approve", version: 1, requestDecision: reopen });
    assert.equal(mismatch.status, 400);
    assert.match(await mismatch.text(), /вердикт и просьба указывают на разные версии/);
    assert.equal(readFileSync(vFile, "utf8"), before);
    assert.equal((await send({ requestDecision: reopen })).status, 200);
    assert.deepEqual(readNotes(vFile, clip)[0].requests[0], request);
    const reapplied = applyRequest({ runDir, clip, noteIndex: 0, requestId: "r1" }, {
      runStation: (_file, [base]) => {
        assert.equal(base, join(dir, "clip-01-v2.mp4"));
        const part = join(dir, "test.part.mp4");
        writeFileSync(part, "edited again");
        writeClipVersion(planClipVersion(dir, clip), { part, sidecar: v2Side });
      },
    });
    assert.equal(reapplied.code, 4);
    assert.equal(reapplied.request.base.version, 2);
    assert.equal(reapplied.request.result.version, 3);
    assert.equal((await send({ verdict: "approve", version: 3, requestDecision: { ...decision, version: 3 } })).status, 200);
    assert.equal(readNotes(vFile, clip)[0].requests[0].closed.by, "owner");
    const entry = readVerdictDocument(vFile).clips[clip];
    assert.equal(entry.version, 3);
    assert.equal(entry.history.at(-1).version, 3);
    assert.equal(entry.sha256, createHash("sha256").update("edited again").digest("hex"));
    addNote(vFile, clip, { text: "ещё" });
    assert.equal(readNotes(vFile, clip)[0].requests[0].status, "closed");
    assert.equal((await send({ requestDecision: { noteIndex: 1, action: "close" } })).status, 200);
    assert.equal(readNotes(vFile, clip)[1].closed.by, "owner");
  } finally { await stop(server); }
});

test("approve до первого рендера получает 400, появившийся клип требует просмотра", async () => {
  const run = "before-render";
  const clip = "clip-01";
  const runDir = join(OUT, run);
  mkdirSync(join(runDir, "clips"), { recursive: true });
  const clips = [{ start: 0, end: 5, score: 80 }];
  writeFileSync(join(runDir, "segments.json"), JSON.stringify({ clips }));
  const r = await post(JSON.stringify({ run, clip, verdict: "approve", version: 1 }));
  assert.equal(r.status, 400);
  assert.match(await r.text(), /файла версии нет/);
  writeFileSync(join(runDir, "clips", clip + ".mp4"), "теперь есть");
  const file = join(runDir, "verdicts.json");
  assert.equal(existsSync(file), false);
  assert.equal(selectApproved({ runDir, clips, verdicts: readVerdictDocument(file).clips }).publish.length, 0);
});

test("плеер карточки клипа с кнопкой play: без controls воспроизведение только клавишей Space", async () => {
  const run = "player-controls";
  const dir = join(OUT, run, "clips");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(OUT, run, "segments.json"), JSON.stringify({ clips: [{ start: 0, end: 5, score: 80 }, { start: 5, end: 9, score: 70 }] }));
  writeFileSync(join(dir, "clip-01.mp4"), "первый");
  const html = await (await fetch(BASE + "/run/" + run, { signal: AbortSignal.timeout(10_000) })).text();
  assert.match(html, /<video controls preload="metadata" src="\/media\/player-controls\/clips\/clip-01\.mp4"><\/video>/);
  assert.doesNotMatch(html, /<video preload="metadata"/, "у плеера без controls нет кнопки play");
  assert.match(html, /нет файла clip-02\.mp4/);
});

for (const change of ["замена основы", "замена результата", "исчезновение результата", "без изменений"]) {
  test(`сравнение после открытия карточки: ${change}`, async () => {
    const run = "shift-" + encodeURIComponent(change);
    const clip = "clip-01";
    const runDir = join(OUT, run);
    const dir = join(runDir, "clips");
    mkdirSync(dir, { recursive: true });
    const base = join(dir, clip + ".mp4");
    const side = { synthetic: false, start: 10, end: 40, layout: "none", source: "source.mp4" };
    writeFileSync(join(runDir, "segments.json"), JSON.stringify({ clips: [{ start: 10, end: 40, score: 80 }] }));
    writeFileSync(base, "before");
    writeSidecar(join(dir, clip + ".json"), side);
    const vFile = join(runDir, "verdicts.json");
    addNote(vFile, clip, { text: "начать раньше", requests: [
      { id: "r1", status: "open", move: "shift_start", at: { t: 0 }, args: { by: -2 }, not_asked: ["layout"] },
    ] });
    applyRequest({ runDir, clip, noteIndex: 0, requestId: "r1" }, { runStation: () => {
      const part = join(dir, "stage.mp4");
      writeFileSync(part, "after");
      writeClipVersion(planClipVersion(dir, clip), { part, sidecar: { ...side, start: 8 } });
    } });
    const page = async () => (await fetch(BASE + "/run/" + encodeURIComponent(run), { signal: AbortSignal.timeout(10_000) })).text();
    const html = await page();
    assert.match(html, /data-decision=close/);
    const v2 = join(dir, clip + "-v2.mp4");
    if (change === "замена основы") writeFileSync(base, "BEFORE");
    if (change === "замена результата") writeFileSync(v2, "AFTER");
    if (change === "исчезновение результата") rmSync(v2);
    const before = readFileSync(vFile, "utf8");
    const r = await post(JSON.stringify({ run, clip, requestDecision: { noteIndex: 0, id: "r1", version: 2, action: "close" } }));
    if (change === "без изменений") {
      assert.equal(r.status, 200);
      assert.equal(readNotes(vFile, clip)[0].requests[0].closed.by, "owner");
      assert.match(html, /class=tag>8–40 с<\/span>/);
    } else {
      assert.equal(r.status, 409);
      assert.match(await r.text(), /сравнение устарело/);
      const combined = await post(JSON.stringify({ run, clip, verdict: "approve", version: 2,
        requestDecision: { noteIndex: 0, id: "r1", version: 2, action: "close" } }));
      assert.equal(combined.status, 409);
      assert.equal(readFileSync(vFile, "utf8"), before);
      const stale = await page();
      assert.match(stale, /сравнение устарело: файлы изменились/);
      assert.doesNotMatch(stale, /data-decision=close/);
    }
  });
}

function comparisonFixture(run) {
  const clip = "clip-01";
  const runDir = join(OUT, run);
  const dir = join(runDir, "clips");
  mkdirSync(dir, { recursive: true });
  const clips = [{ start: 10, end: 40, score: 80 }];
  writeFileSync(join(runDir, "segments.json"), JSON.stringify({ clips }));
  writeFileSync(join(dir, clip + ".mp4"), "before");
  writeFileSync(join(dir, clip + "-v2.mp4"), "after");
  const digest = (text) => createHash("sha256").update(text).digest("hex");
  const base = { version: 1, sha256: digest("before") };
  const sidecar = join(dir, clip + "-v2.json");
  writeSidecar(sidecar, { synthetic: false, start: 8, end: 40, replaces: { file: clip + ".mp4", sha256: base.sha256 } });
  const vFile = join(runDir, "verdicts.json");
  const request = { id: "r1", status: "open", move: "shift_start", at: { t: 0 }, args: { by: -2 }, not_asked: ["layout"] };
  addNote(vFile, clip, { text: "раньше", requests: [request] });
  updateAgentRequest(vFile, clip, 0, request, {
    status: "addressed", base, result: { before: "fail", after: "pass", version: 2 }, resultSha256: digest("after"),
  });
  const decision = { noteIndex: 0, id: "r1", version: 2, action: "close" };
  const send = (payload, server = BASE) => post(JSON.stringify({ run, clip, ...payload }), {}, server);
  const page = async () => {
    const response = await fetch(BASE + "/run/" + encodeURIComponent(run), { signal: AbortSignal.timeout(10_000) });
    assert.equal(response.status, 200);
    return response.text();
  };
  return { clip, runDir, clips, sidecar, vFile, decision, send, page };
}

test("ошибка sidecar карточки v2 сохраняет результат отбора одобренной v1", async () => {
  const f = comparisonFixture("approved-base");
  assert.equal((await f.send({ verdict: "approve", version: 1 })).status, 200);
  rmSync(f.sidecar);
  const selection = selectApproved({ runDir: f.runDir, clips: f.clips, verdicts: readVerdictDocument(f.vFile).clips, minScore: 55 });
  assert.equal(selection.publish[0].mp4, join(f.runDir, "clips", "clip-01.mp4"));
  const raw = JSON.parse(unesc((await f.page()).match(/<pre>([\s\S]*?)<\/pre>/)[1]));
  assert.match(raw.sidecar.error, /clip-01-v2\.json/);
  assert.equal(raw.selectApproved.publish, selection.publish.length > 0);
});

for (const action of ["карточка", "close", "reopen"]) {
  test(`addressed без отпечатка результата: ${action}`, async () => {
    const f = comparisonFixture("incomplete-" + encodeURIComponent(action));
    const doc = readVerdictDocument(f.vFile);
    delete doc.notes[f.clip][0].result_sha256;
    const verdictBytes = Buffer.from(JSON.stringify(doc));
    writeFileSync(f.vFile, verdictBytes);
    const reason = /запись просьбы неполная: результат без отпечатка — создайте просьбу заново/;
    if (action === "карточка") {
      const html = await f.page();
      assert.match(html, reason);
      assert.doesNotMatch(html, /data-decision=(?:reopen|close)/);
    } else {
      const response = await f.send({ requestDecision: { ...f.decision, action } });
      assert.equal(response.status, 409);
      assert.match(await response.text(), reason);
    }
    assertBytesEqual(readFileSync(f.vFile), verdictBytes);
  });
}

// Перехватываем чтение MP4 реальным хэшером. При захвате verdicts.json.lock можно изменить уже прочитанный файл.
const probeReads = `
  import fs from "node:fs";
  import { join, basename } from "node:path";
  import { syncBuiltinESMExports } from "node:module";
  const { VF_TEST_RUN: dir, VF_TEST_CHANGE: change } = process.env;
  const lock = join(dir, "verdicts.json.lock");
  const open = fs.openSync;
  const reads = [];
  fs.openSync = (file, flags, ...rest) => {
    const fd = open(file, flags, ...rest);
    if (String(file).endsWith(".mp4") && flags === "r") {
      reads.push({ file: basename(file), locked: fs.existsSync(lock) });
      fs.writeFileSync(join(dir, "reads.json"), JSON.stringify(reads));
    }
    if (file === lock && flags === "wx" && change && reads.length) {
      const media = join(dir, "clips", change);
      if (change === "clip-01.mp4") fs.appendFileSync(media, "changed");
      else {
        fs.writeFileSync(media, "AFTER");
        fs.utimesSync(media, new Date(0), new Date(0));
      }
    }
    return fd;
  };
  syncBuiltinESMExports();`;

for (const scenario of ["хэши вне замка", "общий хэш результата", "clip-01.mp4", "clip-01-v2.mp4"]) {
  test(`закрытие с approve: ${scenario}`, async (t) => {
    const f = comparisonFixture("hash-" + encodeURIComponent(scenario));
    const change = scenario.endsWith(".mp4") ? scenario : "";
    const server = await startServer(OUT, { env: { VF_TEST_RUN: f.runDir, VF_TEST_CHANGE: change },
      nodeArgs: ["--import", "data:text/javascript," + encodeURIComponent(probeReads)] });
    t.after(() => stop(server));
    const verdictBytes = readFileSync(f.vFile);
    const response = await f.send({ requestDecision: f.decision, verdict: "approve", version: 2 }, server.base);
    if (change) {
      assert.equal(response.status, 409);
      assert.match(await response.text(), /сравнение устарело/);
      assertBytesEqual(readFileSync(f.vFile), verdictBytes);
      return;
    }
    assert.equal(response.status, 200);
    const reads = JSON.parse(readFileSync(join(f.runDir, "reads.json"), "utf8"));
    if (scenario === "хэши вне замка") assert.equal(reads.filter((r) => r.locked).length, 0);
    else assert.deepEqual(reads.map((r) => r.file).sort(), ["clip-01-v2.mp4", "clip-01.mp4"]);
    const doc = readVerdictDocument(f.vFile);
    assert.equal(doc.clips[f.clip].sha256, doc.notes[f.clip][0].result_sha256.r1);
    assert.equal(doc.notes[f.clip][0].requests[0].status, "closed");
  });
}

test("схема sidecar обложки проверяет фокус и геометрию окон", () => {
  const bounds = { x: 0, y: 0, width: 720, height: 720 };
  const windows = { "16:9": bounds, "9:16": bounds, "1:1": bounds };
  for (const [side, field] of [
    [{ focus_x: 1.01 }, "/focus_x"],
    [{ focus_y: -0.01 }, "/focus_y"],
    [{ windows: { ...windows, "1:1": { ...bounds, width: "720" } } }, "/windows/1:1/width"],
    [{ windows: { "16:9": bounds } }, "/windows/9:16"],
  ]) {
    assert.ok(check("sidecar", { synthetic: true, ...side }).some(({ path }) => path === field), field);
  }
});

const alive = async () => (await fetch(`${BASE}/`, { signal: AbortSignal.timeout(10_000) })).status === 200;

describe("human-gate через живую смотровую", () => {
  test("чужая страница не может поставить approve (простой POST без preflight)", async () => {
    const r = await post(JSON.stringify({ run: "run1", clip: "clip-01", verdict: "approve" }), {
      "content-type": "text/plain", origin: "https://evil.example", "sec-fetch-site": "cross-site",
    });
    assert.equal(r.status, 403);
    assert.equal(readVerdicts(), null, "вердикт записан чужой страницей");
  });

  test("JSON с чужим sec-fetch-site тоже отбивается", async () => {
    const r = await post(JSON.stringify({ run: "run1", clip: "clip-01", verdict: "approve" }), { "sec-fetch-site": "cross-site" });
    assert.equal(r.status, 403);
    assert.equal(readVerdicts(), null);
  });

  test("свой approve проходит и привязывается к содержимому клипа (sha256 + границы)", async () => {
    const r = await post(JSON.stringify({ run: "run1", clip: "clip-01", verdict: "approve" }));
    assert.equal(r.status, 200);
    const v = readVerdicts()["clip-01"];
    assert.equal(v.verdict, "approve");
    assert.equal(v.sha256, createHash("sha256").update(Buffer.alloc(100, 1)).digest("hex"), "sha256 mp4 на момент вердикта");
    assert.deepEqual([v.start, v.end], [10, 40], "границы сегмента на момент вердикта");
  });

  test("вердикт без sec-fetch-site (curl/скрипт с петли) принимается", async () => {
    const r = await post(JSON.stringify({ run: "run1", clip: "clip-01", verdict: "reject", reason: "x" }), { "sec-fetch-site": "" });
    assert.equal(r.status, 200);
    assert.equal(readVerdicts()["clip-01"].verdict, "reject");
  });
});

describe("смотровая не умирает от одного запроса", () => {
  test("битый JSON → 400, процесс жив", async () => {
    const r = await post("{not json");
    assert.equal(r.status, 400);
    assert.ok(await alive());
  });

  test("Range за пределом файла → 416, процесс жив", async () => {
    const r = await fetch(`${BASE}/media/run1/clips/clip-01.mp4`, { headers: { range: "bytes=999-" }, signal: AbortSignal.timeout(10_000) });
    assert.equal(r.status, 416);
    assert.ok(await alive());
  });

  test("out/ не читается как каталог → POST вердикта даёт 500, процесс жив", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vf-review-notdir-"));
    const notDir = join(dir, "out");
    writeFileSync(notDir, "не каталог");
    let s;
    try {
      s = await startServer(notDir);
      const r = await post(JSON.stringify({ run: "run1", clip: "clip-01", verdict: "approve" }), {}, s.base).catch((e) => e);
      assert.ok(!(r instanceof Error), `POST оборван (${r?.cause?.code ?? r?.message}) — процесс умер:\n${s.stderr()}`);
      assert.equal(r.status, 500);
      // GET страницы на том же out/: сборка страницы падала ПОСЛЕ writeHead(200) → второй
      // writeHead в catch → ERR_HTTP_HEADERS_SENT, процесс мёртв (найдено этим тестом)
      const again = await fetch(`${s.base}/`, { signal: AbortSignal.timeout(10_000) }).catch((e) => e);
      assert.ok(!(again instanceof Error), `GET / оборван (${again?.cause?.code ?? again?.message}) — процесс умер:\n${s.stderr()}`);
      assert.equal(again.status, 500);
      const media = await fetch(`${s.base}/media/run1/clips/clip-01.mp4`, { signal: AbortSignal.timeout(10_000) }).catch((e) => e);
      assert.ok(!(media instanceof Error) && s.child.exitCode === null, `смотровая не отвечает после GET /:\n${s.stderr()}`);
    } finally {
      await stop(s);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("палитра смотровой из design/tokens.json", () => {
  test("страница несёт --acc из канона, а не свою копию", async () => {
    const html = await (await fetch(`${BASE}/`, { signal: AbortSignal.timeout(10_000) })).text();
    const { colors } = JSON.parse(readFileSync(join(ROOT, "design", "tokens.json"), "utf8"));
    assert.match(html, new RegExp(`--acc:${colors.accent}`));
    assert.doesNotMatch(html, /#e34234/);
  });
});

describe("порт от ОС", () => {
  test("REVIEW_PORT=0 → строка запуска называет фактический порт, по нему отвечает", async () => {
    assert.ok(srv.port > 0, `строка запуска назвала порт ${srv.port}, а не выданный ОС`);
    assert.ok(await alive());
  });
});

const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const unesc = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

describe("история вердиктов и сырой JSON в смотровой", () => {
  const HOSTILE = '<script>alert("x")</script> & \'q\'';
  const TAG_BREAK = "</pre><img src=x onerror=alert(1)>";
  const SIDECAR = { title: "<b>side</b>", synthetic: false, tags: ["a&b"] };
  let dir, out, s, base, ledgerFile;
  const mp4 = (n) => join(out, "run2", "clips", `clip-0${n}.mp4`);
  const vFile = () => join(out, "run2", "verdicts.json");
  const stored = () => JSON.parse(readFileSync(vFile(), "utf8")).clips;
  const send = (clip, verdict, reason) => post(JSON.stringify({ run: "run2", clip: `clip-0${clip}`, verdict, ...(reason === undefined ? {} : { reason }) }), {}, base);

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "vf-review-w5-"));
    out = join(dir, "out");
    ledgerFile = join(dir, "ledger.json");
    mkdirSync(join(out, "run2", "clips"), { recursive: true });
    writeFileSync(join(out, "run2", "segments.json"), JSON.stringify({ clips: [
      { start: 10, end: 40, title: HOSTILE, hook: TAG_BREAK, rationale: "почему <b>так</b>", score: 70 },
      { start: 50, end: 80, title: "второй", score: 80 },
      { start: 90, end: 120, title: "третий", score: 90 },
      { start: 130, end: 160, title: "слабый", score: 30 },
      { start: 170, end: 200, title: "уже ушёл", score: 90 },
      { start: 210, end: 240, title: "без вердикта", score: 90 },
    ] }));
    for (let n = 1; n <= 6; n++) writeFileSync(mp4(n), Buffer.alloc(100, n));
    writeFileSync(join(out, "run2", "clips", "clip-01.json"), JSON.stringify(SIDECAR));
    writeFileSync(ledgerFile, JSON.stringify([{ file: mp4(5), videoId: "vid9", uploadedAt: "2026-11-01T10:00:00Z", channel: "youtube" }]));
    s = await startServer(out, { env: { VF_LEDGER: ledgerFile } });
    base = s.base;
  });
  after(async () => { await stop(s); rmSync(dir, { recursive: true, force: true }); });

  test("два вердикта подряд: history[] хранит оба — время, вердикт, причина, отпечаток; верхняя запись — последний", async () => {
    assert.equal((await send(2, "approve")).status, 200);
    assert.equal((await send(2, "reject", "слабый хук")).status, 200);
    const e = stored()["clip-02"];
    assert.equal(e.history.length, 2, JSON.stringify(e));
    const [first, second] = e.history;
    assert.equal(first.verdict, "approve");
    assert.equal(first.reason, "");
    assert.equal(second.verdict, "reject");
    assert.equal(second.reason, "слабый хук");
    for (const h of e.history) {
      assert.ok(Number.isFinite(Date.parse(h.at)) && h.at.endsWith("Z"), `время вердикта: ${h.at}`);
      assert.equal(h.sha256, sha(Buffer.alloc(100, 2)), "отпечаток: sha256 mp4");
      assert.deepEqual([h.start, h.end], [50, 80], "отпечаток: границы сегмента");
    }
    assert.ok(Date.parse(first.at) <= Date.parse(second.at), "строки идут по порядку записи");
    assert.equal(e.verdict, "reject", "верхняя запись — по-прежнему последний вердикт (его читает отбор)");
    assert.equal(e.reason, "слабый хук");
    assert.equal(e.at, second.at);
    assert.deepEqual(check("verdicts", JSON.parse(readFileSync(vFile(), "utf8"))), [], "файл с историей проходит схему verdicts");
  });

  test("история клипа своя: вердикт на другом клипе её не трогает, третий вердикт — третья строка", async () => {
    await send(3, "approve");
    await send(2, "approve", "передумал");
    const all = stored();
    assert.deepEqual(all["clip-03"].history.map((h) => h.verdict), ["approve"]);
    assert.deepEqual(all["clip-02"].history.map((h) => h.verdict), ["approve", "reject", "approve"]);
    assert.deepEqual(all["clip-02"].history.map((h) => h.reason), ["", "слабый хук", "передумал"]);
  });

  test("вердикт старого формата без history становится её первой строкой, а не пропадает", async () => {
    const v = JSON.parse(readFileSync(vFile(), "utf8"));
    v.clips["clip-04"] = { verdict: "approve", reason: "давний", at: "2026-08-20T10:00:00.000Z", size: 100, start: 130, end: 160 };
    writeFileSync(vFile(), JSON.stringify(v));
    await send(4, "reject", "позже");
    const e = stored()["clip-04"];
    assert.equal(e.history.length, 2, JSON.stringify(e));
    assert.deepEqual(e.history[0], { verdict: "approve", reason: "давний", at: "2026-08-20T10:00:00.000Z", size: 100, start: 130, end: 160 });
    assert.equal(e.history[1].verdict, "reject");
    assert.equal(e.verdict, "reject");
    assert.deepEqual(check("verdicts", JSON.parse(readFileSync(vFile(), "utf8"))), []);
  });

  test("схема verdicts описывает history: годная проходит, не-массив и строка без вердикта/с чужим вердиктом/с битым временем — нет", () => {
    const item = { verdict: "approve", reason: "", at: "2026-11-28T10:00:00.000Z", sha256: "a".repeat(64), start: 1, end: 2 };
    const doc = (history) => ({ clips: { "clip-01": { verdict: "approve", history } } });
    const paths = (history) => check("verdicts", doc(history)).map((e) => e.path);
    assert.deepEqual(check("verdicts", doc([item, { ...item, verdict: "reject", reason: "x" }])), []);
    assert.deepEqual(check("verdicts", doc([])), []);
    assert.deepEqual(paths("вчера"), ["/clips/clip-01/history"]);
    assert.deepEqual(paths([{ ...item, verdict: "maybe" }]), ["/clips/clip-01/history/0/verdict"]);
    assert.deepEqual(paths([{ reason: "x" }]), ["/clips/clip-01/history/0/verdict"]);
    assert.deepEqual(paths([item, { ...item, at: "вчера" }]), ["/clips/clip-01/history/1/at"]);
    assert.deepEqual(paths([{ ...item, sha256: 12 }]), ["/clips/clip-01/history/0/sha256"]);
  });

  /** HTML карточки → { details: открывающий тег <details>, pre: текст блока после снятия экранирования, rawPre: как лежит в HTML }. */
  async function rawBlock(n) {
    const html = await (await fetch(`${base}/run/run2`, { signal: AbortSignal.timeout(15_000) })).text();
    const card = html.split('data-id="clip-').slice(1).find((c) => c.startsWith(`0${n}"`));
    assert.ok(card, `карточки clip-0${n} нет на странице`);
    const m = card.match(/(<details\b[^>]*>)([\s\S]*?)<\/details>/);
    assert.ok(m, `у карточки clip-0${n} нет блока <details>`);
    const pre = m[2].match(/<pre\b[^>]*>([\s\S]*?)<\/pre>/);
    assert.ok(pre && /<summary\b/.test(m[2]), "блок: <summary> и <pre>");
    return { html, details: m[1], rawPre: pre[1], json: JSON.parse(unesc(pre[1])) };
  }

  test("карточка: свёрнутый блок несёт segment, verdict, sidecar, текущий отпечаток и причину selectApproved", async () => {
    await send(1, "approve");
    const b = await rawBlock(1);
    assert.ok(!/\bopen\b/.test(b.details), `блок должен быть свёрнут: ${b.details}`);
    // notes — замечания клипа; здесь их нет, но ключ в блоке стоит всегда: пустой список = «проверено, замечаний нет»
    assert.deepEqual(Object.keys(b.json).sort(), ["fingerprint", "notes", "segment", "selectApproved", "sidecar", "verdict"]);
    assert.deepEqual(b.json.notes, []);
    assert.equal(b.json.segment.title, HOSTILE, "сегмент как в segments.json, после снятия экранирования — дословно");
    assert.equal(b.json.segment.hook, TAG_BREAK);
    assert.equal(b.json.verdict.verdict, "approve");
    assert.equal(b.json.verdict.history.length, 1, "в блоке вердикт целиком, с историей");
    assert.deepEqual(b.json.sidecar, SIDECAR);
    assert.deepEqual(b.json.fingerprint, { sha256: sha(Buffer.alloc(100, 1)), start: 10, end: 40 });
    assert.equal(b.json.selectApproved.publish, true);
    assert.match(b.json.selectApproved.why, /пройдёт/);
  });

  test("экранирование: чужой текст из segments, sidecar и вердикта не выходит из <pre> и не становится разметкой", async () => {
    await send(1, "reject", "<i>причина</i> & \"кавычки\"");
    const b = await rawBlock(1);
    assert.ok(!/[<>]/.test(b.rawPre), `в блоке остались сырые < или >:\n${b.rawPre.slice(0, 400)}`);
    assert.match(b.rawPre, /&lt;script&gt;/);
    assert.match(b.rawPre, /&lt;\/pre&gt;&lt;img/);
    assert.equal(b.json.verdict.reason, "<i>причина</i> & \"кавычки\"");
    assert.ok(!b.html.includes(HOSTILE), "сырой <script> из заголовка попал на страницу как есть");
    assert.ok(!b.html.includes(TAG_BREAK), "сырой </pre><img …> из хука попал на страницу как есть");
    assert.ok(!b.html.includes("<b>side</b>"), "сырой тег из sidecar попал на страницу как есть");
  });

  test("причина selectApproved названа по случаю: вердикт reject, клип изменён после вердикта, score ниже порога, уже в леджере, вердикта нет", async () => {
    await send(2, "reject", "нет");
    assert.match((await rawBlock(2)).json.selectApproved.why, /вердикт «reject»/);
    assert.equal((await rawBlock(2)).json.selectApproved.publish, false);

    await send(3, "approve");
    const before3 = await rawBlock(3);
    assert.equal(before3.json.selectApproved.publish, true);
    writeFileSync(mp4(3), Buffer.alloc(100, 99));
    const after3 = await rawBlock(3);
    assert.equal(after3.json.selectApproved.publish, false);
    assert.match(after3.json.selectApproved.why, /клип изменился после вердикта/);
    assert.equal(after3.json.verdict.sha256, sha(Buffer.alloc(100, 3)), "вердикт держит прежний отпечаток");
    assert.equal(after3.json.fingerprint.sha256, sha(Buffer.alloc(100, 99)), "блок показывает ТЕКУЩИЙ отпечаток файла");

    await send(4, "approve");
    assert.match((await rawBlock(4)).json.selectApproved.why, /score 30 < порога 55/);

    await send(5, "approve");
    assert.match((await rawBlock(5)).json.selectApproved.why, /уже опубликован .*vid9/, "леджер читается тем же швом VF_LEDGER, что у отбора");

    const none = await rawBlock(6);
    assert.equal(none.json.verdict, null);
    assert.equal(none.json.selectApproved.publish, false);
    assert.match(none.json.selectApproved.why, /вердикта нет/);
  });

  test("клипа без sidecar и без mp4 блок не ломает: sidecar null, отпечаток sha256 null", async () => {
    rmSync(mp4(6));
    const b = await rawBlock(6);
    assert.equal(b.json.sidecar, null);
    assert.deepEqual(b.json.fingerprint, { sha256: null, start: 210, end: 240 });
  });
});

describe("замечания {t, text} из смотровой", () => {
  const HOSTILE_NOTE = '<img src=x onerror=alert(1)> & "q" \'z\'';
  let dir, out, s, base;
  const vFile = () => join(out, "run3", "verdicts.json");
  const doc = () => JSON.parse(readFileSync(vFile(), "utf8"));
  const notes = (clip) => (existsSync(vFile()) ? (doc().notes?.[clip] ?? []) : []);
  const send = (body, headers = {}) => post(JSON.stringify({ run: "run3", ...body }), headers, base);

  /** Карточка clip-0n из страницы прогона: её HTML и список замечаний <ul class=nl> (тексты после снятия экранирования). */
  async function cardOf(n) {
    const html = await (await fetch(`${base}/run/run3`, { signal: AbortSignal.timeout(15_000) })).text();
    const card = html.split('data-id="clip-').slice(1).find((c) => c.startsWith(`0${n}"`));
    assert.ok(card, `карточки clip-0${n} нет на странице`);
    const ul = card.match(/<ul class="?nl"?[^>]*>([\s\S]*?)<\/ul>/);
    const items = ul ? [...ul[1].matchAll(/<li\b([^>]*)>([\s\S]*?)<\/li>/g)].map((m) => ({ attrs: m[1], text: unesc(m[2].replace(/<[^>]+>/g, "")).trim() })) : null;
    return { html, card, items };
  }

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "vf-review-w6-"));
    out = join(dir, "out");
    mkdirSync(join(out, "run3", "clips"), { recursive: true });
    writeFileSync(join(out, "run3", "segments.json"), JSON.stringify({ clips: [
      { start: 10, end: 40, title: "один", score: 70 }, { start: 50, end: 80, title: "два", score: 80 }, { start: 90, end: 120, title: "три", score: 90 },
    ] }));
    for (let n = 1; n <= 3; n++) writeFileSync(join(out, "run3", "clips", `clip-0${n}.mp4`), Buffer.alloc(100, n));
    s = await startServer(out);
    base = s.base;
  });
  after(async () => { await stop(s); rmSync(dir, { recursive: true, force: true }); });

  test("/api/verdict принимает замечание {t, text}: verdicts.json его несёт, вердикта оно не ставит", async () => {
    const r = await send({ clip: "clip-01", notes: [{ t: 12.5, text: "обрезан звук на «деньги»" }] });
    assert.equal(r.status, 200, await r.text());
    const [n] = notes("clip-01");
    assert.equal(n.t, 12.5);
    assert.equal(n.text, "обрезан звук на «деньги»");
    assert.ok(Number.isFinite(Date.parse(n.at)) && n.at.endsWith("Z"), `время замечания: ${n.at}`);
    assert.deepEqual(doc().clips, {}, "замечание — не вердикт: approve/reject оно не ставит, отбор его не видит");
    assert.deepEqual(check("verdicts", doc()), []);
  });

  test("замечание без таймкода допустимо: t в файле нет", async () => {
    const r = await send({ clip: "clip-01", notes: [{ text: "хук слабый" }] });
    assert.equal(r.status, 200, await r.text());
    const n = notes("clip-01")[1];
    assert.equal(n.text, "хук слабый");
    assert.ok(!("t" in n), JSON.stringify(n));
    assert.deepEqual(notes("clip-01").map((x) => x.text), ["обрезан звук на «деньги»", "хук слабый"], "дописывается, а не заменяет");
  });

  test("вердикт и замечание одним запросом: оба на месте, в history одна строка", async () => {
    const r = await send({ clip: "clip-02", verdict: "reject", reason: "хук", notes: [{ t: 3, text: "начать с цифры" }] });
    assert.equal(r.status, 200, await r.text());
    const e = doc().clips["clip-02"];
    assert.equal(e.verdict, "reject");
    assert.deepEqual(e.history.map((h) => h.verdict), ["reject"]);
    assert.deepEqual(notes("clip-02").map((n) => [n.t, n.text]), [[3, "начать с цифры"]]);
    assert.equal(e.sha256, sha(Buffer.alloc(100, 2)), "отпечаток снят, как у обычного вердикта");
  });

  test("замечание не стирает history и поля вердикта; вердикт после замечания не стирает замечаний", async () => {
    assert.equal((await send({ clip: "clip-02", verdict: "approve", reason: "передумал" })).status, 200);
    const before = structuredClone(doc().clips["clip-02"]);
    assert.equal(before.history.length, 2);
    assert.equal((await send({ clip: "clip-02", notes: [{ t: 9, text: "и вот здесь" }] })).status, 200);
    assert.deepEqual(doc().clips["clip-02"], before, "запись замечания не тронула вердикт клипа (слияние по ключу)");
    assert.deepEqual(notes("clip-02").map((n) => n.text), ["начать с цифры", "и вот здесь"]);
    assert.equal((await send({ clip: "clip-02", verdict: "reject", reason: "всё-таки нет" })).status, 200);
    assert.deepEqual(notes("clip-02").map((n) => n.text), ["начать с цифры", "и вот здесь"], "новый вердикт замечания не стёр");
    assert.deepEqual(doc().clips["clip-02"].history.map((h) => h.verdict), ["reject", "approve", "reject"]);
    assert.deepEqual(check("verdicts", doc()), []);
  });

  test("same-origin гейт прежний: чужая страница и не-JSON не пишут замечаний", async () => {
    const before = readFileSync(vFile(), "utf8");
    const cross = await send({ clip: "clip-03", notes: [{ text: "чужое" }] }, { "sec-fetch-site": "cross-site", origin: "https://evil.example" });
    assert.equal(cross.status, 403);
    const plain = await post(JSON.stringify({ run: "run3", clip: "clip-03", notes: [{ text: "чужое" }] }), { "content-type": "text/plain" }, base);
    assert.equal(plain.status, 403);
    assert.equal(readFileSync(vFile(), "utf8"), before, "чужой запрос записал замечание");
    const curl = await send({ clip: "clip-03", notes: [{ text: "из скрипта с петли" }] }, { "sec-fetch-site": "" });
    assert.equal(curl.status, 200, "запрос без Sec-Fetch-Site (curl с петли) принимается, как и вердикт");
    assert.deepEqual(notes("clip-03").map((n) => n.text), ["из скрипта с петли"]);
  });

  test("негодные замечания — 400 и файл не тронут: пустой text, t < 0, t строкой, чужое поле, notes не списком; процесс жив", async () => {
    const before = readFileSync(vFile(), "utf8");
    const bad = [
      { notes: [{ text: "" }] }, { notes: [{ text: "   " }] }, { notes: [{ t: -1, text: "x" }] }, { notes: [{ t: "3", text: "x" }] },
      { notes: [{ t: 1 }] }, { notes: [{ text: "x", extra: 1 }] }, { notes: "текстом" }, { notes: { text: "x" } }, { notes: [null] },
      { notes: [{ text: "годное" }, { text: "" }] },
      { verdict: "maybe", notes: [{ text: "годное" }] },
      { notes: [] }, {}, { reason: "без вердикта" },
    ];
    for (const b of bad) {
      const r = await send({ clip: "clip-03", ...b });
      assert.equal(r.status, 400, `${JSON.stringify(b)} → ${r.status}`);
    }
    assert.equal((await send({ clip: "clip-99x", notes: [{ text: "x" }] })).status, 400);
    assert.equal((await send({ clip: "clip-03", run: "нет-такого", notes: [{ text: "x" }] })).status, 400);
    assert.equal(readFileSync(vFile(), "utf8"), before, "негодный запрос что-то записал");
    assert.equal((await fetch(`${base}/`, { signal: AbortSignal.timeout(10_000) })).status, 200, "процесс не отвечает");
  });

  test("карточка показывает замечания клипа из verdicts.json, включая записанные НЕ через /api/verdict — без перезапуска сервера", async () => {
    const before = await cardOf(3);
    assert.deepEqual(before.items.map((i) => i.text), ["из скрипта с петли"], "замечание из запроса с петли видно");
    const { addNote: viaDoor } = await import("../scripts/lib/verdicts.mjs");
    viaDoor(vFile(), "clip-03", { t: 7.25, text: HOSTILE_NOTE });
    const after = await cardOf(3);
    assert.equal(after.items.length, 2);
    assert.equal(after.items[0].text, "из скрипта с петли");
    const timed = after.items[1];
    assert.ok(timed.text.includes(HOSTILE_NOTE), `текст замечания на карточке: ${timed.text}`);
    assert.match(timed.text, /7\.25/, "таймкод замечания показан");
    assert.match(timed.attrs, /data-t="?7\.25"?/, "таймкод в атрибуте — по клику плеер переходит на него");
    assert.ok(!after.items[0].attrs.includes("data-t"), "без таймкода — без перехода");
    assert.ok(!after.html.includes("<img src=x"), "чужой текст замечания попал на страницу сырой разметкой");
    const other = await cardOf(1);
    assert.ok(!other.items.some((i) => i.text.includes("<img")), "замечание клипа 3 показано на карточке клипа 1");
    viaDoor(vFile(), "clip-03", { text: "ещё одно, дописано снова мимо сервера" });
    assert.equal((await cardOf(3)).items.length, 3, "второе замечание тоже видно без перезапуска");
  });

  test("клип без замечаний: список пуст, но форма «замечание» на карточке есть (поля t и text)", async () => {
    const c = await cardOf(1);
    assert.ok(c.card.includes("<form"), "формы замечания нет");
    assert.match(c.card, /<form class="?note"?/);
    assert.match(c.card, /<input[^>]*name="?t"?/);
    assert.match(c.card, /<input[^>]*name="?text"?/);
  });

  test("сырой JSON карточки несёт замечания клипа", async () => {
    const html = await (await fetch(`${base}/run/run3`, { signal: AbortSignal.timeout(15_000) })).text();
    const card = html.split('data-id="clip-').slice(1).find((c) => c.startsWith('03"'));
    const raw = JSON.parse(unesc(card.match(/<pre\b[^>]*>([\s\S]*?)<\/pre>/)[1]));
    assert.deepEqual(raw.notes.map((n) => n.text), ["из скрипта с петли", HOSTILE_NOTE, "ещё одно, дописано снова мимо сервера"]);
    assert.equal(raw.notes[1].t, 7.25);
  });

  test("индекс считает вердикты, а не замечания: клип только с замечанием вердиктом не числится", async () => {
    const html = await (await fetch(`${base}/`, { signal: AbortSignal.timeout(10_000) })).text();
    const m = html.match(/run3<\/a> — (\d+) клипов, вердиктов: (\d+)/);
    assert.ok(m, html);
    assert.deepEqual([Number(m[1]), Number(m[2])], [3, Object.keys(doc().clips).length]);
    assert.equal(Object.keys(doc().clips).length, 1, "вердикт стоит только у clip-02");
  });

  test("verdicts.json с негодными замечаниями на старте — отказ rc 2, как и с негодными вердиктами", async () => {
    const bad = mkdtempSync(join(tmpdir(), "vf-review-w6-bad-"));
    try {
      mkdirSync(join(bad, "run1"), { recursive: true });
      writeFileSync(join(bad, "run1", "segments.json"), JSON.stringify({ clips: [{ start: 1, end: 20, title: "t" }] }));
      writeFileSync(join(bad, "run1", "verdicts.json"), JSON.stringify({ clips: {}, notes: { "clip-01": [{ t: -5, text: "x" }] } }));
      await assert.rejects(startServer(bad), /вышла с 2 до строки запуска[\s\S]*notes/);
    } finally { rmSync(bad, { recursive: true, force: true }); }
  });
});

const packManifest = (bodyFile) => JSON.stringify({
  v: 1, body: { id: "body", file: bodyFile }, intros: [{ id: "intro", file: "intro.mp4" }],
});

describe("сравнение версий", () => {
  const run = "версии #1 & #2";
  const encoded = encodeURIComponent(run);
  const clip = "clip-01";
  const path = `/compare/${encoded}/${clip}`;
  const get = (path) => fetch(BASE + path, { signal: AbortSignal.timeout(5000) });
  let dir, vFile;
  before(() => {
    const runDir = join(OUT, run);
    dir = join(runDir, "clips");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(runDir, "segments.json"), JSON.stringify({ clips: [
      { start: 1, end: 9, title: "Слово <монтажёра> & ответ" }, { start: 0, end: 5 },
    ] }));
    for (const [name, end] of [["clip-01", 9], ["clip-01-v2", 8], ["clip-01-v4", 7], ["clip-02", 5]]) {
      writeFileSync(join(dir, name + ".mp4"), name);
      const side = { synthetic: false, start: 0, end };
      if (name === "clip-01-v4") side.repacked = {
        removed_s: 0, seams: 0, zoom: { base: 1.06, seam: 0.04 }, vignette: true,
        titles: [{ word: "<титр>", word_index: 0, t: 2 }],
      };
      writeSidecar(join(dir, name + ".json"), side);
    }
    vFile = join(runDir, "verdicts.json");
    // Прогон прежнего формата, когда у вердикта ещё не было номера версии.
    writeFileSync(vFile, JSON.stringify({ clips: { [clip]: { verdict: "approve", reason: "прежняя запись" } } }));
    const packClips = join(OUT, "compare-pack", "clips");
    mkdirSync(packClips, { recursive: true });
    for (const name of ["clip-01.mp4", "clip-01-v2.mp4"]) writeFileSync(join(packClips, name), name);
    writeFileSync(join(OUT, "compare-pack", "variations.json"), packManifest("body.mp4"));
  });
  after(() => {
    rmSync(join(OUT, run), { recursive: true, force: true });
    rmSync(join(OUT, "compare-pack"), { recursive: true, force: true });
  });
  const page = async (query = "") => {
    const r = await get(path + query);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "text/html; charset=utf-8");
    return r.text();
  };

  test("две последние версии и явная пара используют файлы прогона", async () => {
    for (const [query, first, last] of [["", "-v2", "-v4"], ["?a=1&b=2", "", "-v2"]]) {
      const html = await page(query);
      assert.match(html, /<html lang="ru">/);
      assert.match(html, /<meta name="viewport" content="width=device-width,initial-scale=1">/);
      const title = unesc(html.match(/<title>(.*?)<\/title>/)[1]);
      assert.ok(title.includes(run) && title.includes(clip));
      const videos = html.match(/<video\b[^>]*>/g) ?? [];
      assert.equal(videos.length, 2);
      for (const [index, suffix] of [first, last].entries()) {
        assert.match(videos[index], /preload="metadata"/);
        assert.doesNotMatch(videos[index], /\bcontrols\b/);
        assert.ok(videos[index].includes(`src="/media/${encoded}/clips/${clip}${suffix}.mp4"`));
      }
      const captions = html.match(/<figcaption>[\s\S]*?<\/figcaption>/g);
      assert.match(captions[0], new RegExp((first.slice(1) || "v1") + "[\\s\\S]*основа"));
      assert.match(captions[1], new RegExp(last.slice(1) + "[\\s\\S]*новая версия"));
    }
  });

  test("отказы сравнения передают причину и сохраняют сервер доступным", async () => {
    for (const [url, code, reason] of [
      ["/compare/unknown/clip-01", 404], ["/compare/compare-pack/clip-01", 404, "сравнение не найдено"],
      [`/compare/${encoded}/bad`, 404], [`/compare/${encoded}/clip-77`, 404, "нет клипа clip-77"],
      [`/compare/${encoded}/clip-02`, 404, "нечего сравнивать: у клипа одна версия"],
      ["/compare/%GG/clip-01", 400], [`/compare/${encoded}/clip-%ZZ`, 400],
      [path + "?a=", 400, "некорректный номер версии"],
      [path + "?a=4&b=2", 400, "версия a должна быть раньше версии b"],
      [path + "?b=3", 404, "нет версии v3"], [path + "?b=1", 404, "нет версии раньше v1"],
    ]) {
      const res = await get(url);
      assert.equal(res.status, code, url);
      assert.match(res.headers.get("content-type"), /^text\/plain/);
      if (reason) assert.equal(await res.text(), reason);
      assert.ok(await alive());
    }
  });

  test("крошки ведут на прогон и показывают экранированный заголовок или номер клипа", async (t) => {
    const breadcrumb = html => html.match(/<nav aria-label="Путь">([\s\S]*?)<\/nav>/)[1];
    const nav = breadcrumb(await page());
    assert.ok(nav.includes(`<a href="/run/${encoded}">`));
    assert.match(nav, /Слово &lt;монтажёра&gt; &amp; ответ/);
    assert.doesNotMatch(nav.replace(/<[^>]+>/g, ""), /ответ\s*\//);
    const file = join(dir, "clip-02-v2.mp4");
    writeFileSync(file, "clip-02-v2");
    t.after(() => rmSync(file));
    const response = await get(`/compare/${encoded}/clip-02`);
    assert.equal(response.status, 200);
    assert.match(breadcrumb(await response.text()), /clip-02/);
  });

  test("битый verdicts.json даёт причину 500, после восстановления сравнение снова открывается", async () => {
    const saved = readFileSync(vFile);
    try {
      writeFileSync(vFile, "{");
      const response = await get(path);
      assert.equal(response.status, 500);
      assert.match(await response.text(), /verdicts\.json: не JSON/);
    } finally {
      writeFileSync(vFile, saved);
    }
    await page();
  });

  test("на телефоне плееры стоят рядом, таблица занимает обе колонки и транспорт закреплён снизу", async () => {
    const css = (await page()).match(/<style>([\s\S]*?)<\/style>/)[1];
    const mobile = css.split("@media(max-width:600px)")[1];
    assert.match(mobile, /\.stage\{[^}]*grid-template-columns:repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
    assert.match(mobile, /aside\{[^}]*grid-column:1\s*\/\s*-1/);
    assert.match(css, /\.transport\{(?=[^}]*position:sticky)(?=[^}]*bottom:0)/);
  });

  test("таблица показывает факты пересборки с экранированными титрами", async () => {
    const table = (await page()).match(/<table>[\s\S]*?<\/table>/)[0];
    for (const label of ["Вырезано пауз, с", "Виньетка"]) assert.ok(table.includes(`<th scope="row">${label}</th>`), label);
    assert.match(table, /<td>1: &lt;титр&gt;/);
  });

  test("таблица различает значения, отсутствие файла и ошибку схемы", async () => {
    const table = (html) => html.match(/<table>[\s\S]*?<\/table>/)?.[0] ?? "";
    const valid = table(await page());
    assert.match(valid, /<caption\b[^>]*>[^<]+<\/caption>/);
    for (const version of [2, 4]) assert.ok(valid.includes(`<th scope="col">v${version}</th>`));
    for (const label of ["Раскладка", "Узлов траектории", "Ход окна", "Лицо найдено", "Громкость, LUFS", "Длительность, с"]) {
      assert.ok(valid.includes(`<th scope="row">${label}</th>`));
    }
    const duration = valid.match(/Длительность, с<\/th>([\s\S]*?)<\/tr>/)[1];
    assert.match(duration, />8<.*>7</s);
    assert.match(duration, /<td>7<span class="diff" aria-hidden="true">≠<\/span><span class="sr"> изменилось<\/span><\/td>/);
    assert.match(valid, /<td>—<\/td>/);
    const file = join(dir, "clip-01-v2.json");
    rmSync(file);
    try {
      const absent = await page();
      assert.match(table(absent), /<td>нет sidecar<\/td>/);
      assert.doesNotMatch(absent, /НЕ ПРОВЕРЕНО: sidecar/);
      writeFileSync(file, "{}");
      const invalid = await page();
      assert.match(table(invalid), /<td>НЕ ПРОВЕРЕНО<\/td>/);
      assert.match(invalid.slice(invalid.indexOf("</table>")), /НЕ ПРОВЕРЕНО: sidecar v2:[^<]*&amp;[^<]*synthetic/);
      assert.equal(invalid.match(/НЕ ПРОВЕРЕНО: sidecar/g).length, 1);
    } finally {
      writeSidecar(file, { synthetic: false, start: 0, end: 8 });
    }
  });

  test("решение для последней версии подписывает показанный файл", async () => {
    const before = readFileSync(vFile);
    const html = await page();
    const attrs = html.match(/data-run="([^"]+)" data-clip="([^"]+)" data-version="(\d+)"/);
    assert.ok(attrs);
    const [, name, id, version] = attrs;
    assert.deepEqual([unesc(name), id, Number(version)], [run, clip, 4]);
    assert.match(html, /<button[^>]*data-verdict="approve"[^>]*>Принять v4<\/button>/);
    assert.match(html, /<button[^>]*data-verdict="reject"[^>]*>Отклонить v4<\/button>/);
    assert.match(html, /<label for="reason">/);
    assert.match(html, /<input(?=[^>]*id="reason")(?=[^>]*maxlength="200")[^>]*>/);
    assert.match(html, /role="status" aria-live="polite"/);
    assert.ok(html.includes("Станция ничего не принимает за вас. Решение записывается на версию v4 и отпечаток её файла. Отклонение не возвращает прежнюю версию: оно только отмечает v4."));
    const earlier = await page("?b=2");
    const [baseCaption, nextCaption] = earlier.match(/<figcaption>[\s\S]*?<\/figcaption>/g);
    assert.match(baseCaption, /одобрена · прежняя запись/);
    assert.match(nextCaption, /без решения/);
    assertBytesEqual(readFileSync(vFile), before);
    assert.doesNotMatch(earlier, /<button[^>]*data-verdict/);
    assert.match(earlier, /Решение принимается на последней версии v4/);
    assert.ok(earlier.includes(`href="${path}?b=4"`));

    const reason = "<img src=x onerror=alert(1)>";
    for (const [verdict, label] of [["approve", "одобрена"], ["reject", "отклонена"]]) {
      const r = await post(JSON.stringify({ run: unesc(name), clip: id, version: Number(version), verdict, reason }));
      assert.equal(r.status, 200);
      const saved = readVerdictDocument(vFile).clips[clip];
      assert.deepEqual([saved.version, saved.verdict, saved.reason, saved.sha256], [4, verdict, reason, sha("clip-01-v4")]);
      const updated = await page();
      const captions = updated.match(/<figcaption>[\s\S]*?<\/figcaption>/g);
      assert.match(captions[0], /без решения/);
      assert.ok(captions[1].includes(label) && captions[1].includes("&lt;img src=x onerror=alert(1)&gt;"));
      assert.ok(!updated.includes(reason));
      assert.equal((await page("?b=2")).match(/<figcaption>[\s\S]*?<\/figcaption>/g).filter(c => c.includes("без решения")).length, 2);
    }
  });

  test("общая шкала, звук и доступные отметки только у замечаний со временем", async () => {
    addNote(vFile, clip, { t: 0, text: "начало" });
    addNote(vFile, clip, { t: 6.25, text: "<редактор>" });
    addNote(vFile, clip, { text: "ко всему клипу" });
    const html = await page();
    const videos = html.match(/<video\b[^>]*>/g) ?? [];
    assert.equal(videos.length, 2);
    assert.doesNotMatch(videos[0], /\bmuted\b/);
    assert.match(videos[1], /\bmuted\b/);
    assert.match(html, /<button[^>]*aria-label="Играть оба видео"/);
    assert.match(html, /<input(?=[^>]*type="range")(?=[^>]*aria-label="[^"]+")[^>]*>/);
    assert.match(html, /0:00 \/ 0:00/);
    assert.match(html, /<button[^>]*aria-pressed="true"[^>]*>Слева</);
    assert.match(html, /<button[^>]*aria-pressed="false"[^>]*>Справа</);
    const marks = html.match(/<button[^>]*class="mark"[^>]*>/g) ?? [];
    assert.equal(marks.length, 2);
    for (const [i, t, label] of [[0, 0, "замечание 0:00 — начало"], [1, 6.25, "замечание 0:06 — &lt;редактор&gt;"]]) {
      for (const attr of ['type="button"', `data-t="${t}"`, `title="${label}"`, `aria-label="${label}"`]) assert.ok(marks[i].includes(attr));
    }
    assert.ok(!html.includes("<редактор>"));
    assert.match(html, /min-height:44px/);
    assert.match(html.match(/\.mark\{[^}]*\}/)[0], /min-width:44px/);
    assert.match(html, /:focus-visible/);
  });

  test("из карточки есть ссылка только при наличии пары версий", async () => {
    const html = await (await get("/run/" + encoded)).text();
    const links = html.match(/<a href="[^"]+">Сравнить версии<\/a>/g);
    assert.deepEqual(links, [`<a href="${path}">Сравнить версии</a>`]);
  });

  test("контракт описывает страницу и дверь записи решения", () => {
    const result = spawnSync(process.execPath, [SERVER, "--contract", "--json"], { encoding: "utf8" });
    assert.equal(result.status, 0);
    const output = JSON.parse(result.stdout).outputs.find(o => o.path === "/compare/<run>/<clip>");
    assert.ok(output);
    assert.match(output.description, /\/api\/verdict/);
  });
});

for (const [description, input, reason] of [
  ["машинная склейка", packManifest("intro+body.mp4"), /машинная склейка/],
  ["битый JSON", "{", /Expected property name|Unexpected end/],
]) {
  test(`смотровая при старте отклоняет variations.json: ${description}`, async (t) => {
    const out = mkdtempSync(join(tmpdir(), "vf-review-bad-pack-"));
    let server;
    t.after(async () => {
      await stop(server);
      rmSync(out, { recursive: true, force: true });
    });
    const run = join(out, "pack");
    mkdirSync(run);
    const path = join(run, "variations.json");
    writeFileSync(path, input);
    await assert.rejects(async () => { server = await startServer(out); }, (e) => {
      assert.match(e.message, /вышла с 2 до строки запуска/);
      assert.ok(e.message.includes(path), e.message);
      assert.match(e.message, reason);
      return true;
    });
  });
}

test("нечитаемый variations.json оставляет смотровую работающей и даёт предупреждение при старте", async (t) => {
  const out = mkdtempSync(join(tmpdir(), "vf-review-unreadable-pack-"));
  let server;
  t.after(async () => {
    await stop(server);
    rmSync(out, { recursive: true, force: true });
  });
  const path = join(out, "pack", "variations.json");
  mkdirSync(path, { recursive: true });
  server = await startServer(out);
  const response = await fetch(server.base + "/", { signal: AbortSignal.timeout(10_000) });
  assert.ok(server.stderr().includes(path), server.stderr());
  assert.match(server.stderr(), /не прочитан при старте .*схема не проверена/);
  assert.equal(response.status, 200);
});

test("индекс изолирует манифест, испорченный после старта, и экранирует причину", async (t) => {
  const out = mkdtempSync(join(tmpdir(), "vf-review-pack-index-"));
  let server;
  t.after(async () => {
    await stop(server);
    rmSync(out, { recursive: true, force: true });
  });
  mkdirSync(join(out, "clips-run"));
  writeFileSync(join(out, "clips-run", "segments.json"), JSON.stringify({ clips: [{ start: 0, end: 3, title: "Клип" }] }));
  mkdirSync(join(out, "pack"));
  const path = join(out, "pack", "variations.json");
  writeFileSync(path, packManifest("body.mp4"));
  server = await startServer(out);
  writeFileSync(path, packManifest("<img src=x>+body.mp4"));
  const response = await fetch(server.base + "/", { signal: AbortSignal.timeout(10_000) });
  const html = await response.text();
  assert.equal(response.status, 200, html);
  assert.match(html, /<a href="\/run\/clips-run">clips-run<\/a> — 1 клипов/);
  assert.match(html, /<a href="\/run\/pack">pack<\/a> — [^\n]*машинная склейка &lt;img src=x&gt;\+body\.mp4/);
  assert.doesNotMatch(html, /<img src=x>/);
});

test("смотровая показывает тело и вступления, записывает отпечатки и перечитывает историю", async () => {
  const run = "pack";
  const dir = join(OUT, run);
  mkdirSync(join(dir, "clips"), { recursive: true });
  writeFileSync(join(dir, "segments.json"), JSON.stringify({ clips: [{ start: 0, end: 3, title: "Машинная склейка" }] }));
  const names = ["body", "first", "second"];
  const [body, ...intros] = names.map((id) => ({ id, file: id + ".mp4" }));
  writeFileSync(join(dir, "variations.json"), JSON.stringify({ v: 1, body, intros }));
  for (const id of names) writeFileSync(join(dir, id + ".mp4"), id);
  writeFileSync(join(dir, "clips", "first+body.mp4"), "joined");
  const get = (path) => fetch(BASE + path, { signal: AbortSignal.timeout(15_000) });
  const load = async () => {
    const page = await get("/run/pack");
    assert.equal(page.status, 200);
    return page.text();
  };
  const html = await load();
  const partIds = [...html.matchAll(/data-part="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(partIds, names);
  assert.doesNotMatch(html, /Машинная склейка|first\+body/);
  assert.match(html, /src="\/part-media\?run=pack&amp;part=first"/);
  assert.match(html, /<video controls preload="metadata" src="\/part-media\?run=pack&amp;part=first"><\/video>/);
  const media = await get("/part-media?run=pack&part=first");
  assert.equal(media.status, 200);
  assertBytesEqual(Buffer.from(await media.arrayBuffer()), Buffer.from("first"));
  const vote = (part, verdict, headers) => post(JSON.stringify({
    run, part, verdict, reason: "проверено",
    sha256: createHash("sha256").update(part).digest("hex"),
  }), headers);
  assert.equal((await vote("first", "approve", { origin: "http://other.invalid" })).status, 403);
  assert.equal((await vote("unknown", "approve")).status, 400);
  assert.equal((await vote("body", "approve")).status, 200);
  assert.equal((await vote("first", "approve")).status, 200);
  assert.equal((await vote("first", "reject")).status, 200);
  const { clips, parts } = readVerdictDocument(join(dir, "verdicts.json"));
  assert.deepEqual(clips, {});
  assert.equal(parts.body.verdict, "approved");
  assert.equal(parts.first.verdict, "rejected");
  assert.equal(parts.first.reason, "проверено");
  assert.equal(parts.first.size, 5);
  assert.equal(parts.first.sha256, createHash("sha256").update("first").digest("hex"));
  assert.deepEqual(parts.first.history.map((e) => e.verdict), ["approved", "rejected"]);
  assert.match(await load(), /class="card reject" data-id="first"/);
  writeFileSync(join(dir, "first.mp4"), "other");
  assert.equal((await vote("first", "approve")).status, 409);
  assert.match(await load(), /class="card " data-id="first"/);
  rmSync(join(dir, "segments.json"));
  assert.match(await (await get("/")).text(), /\/run\/pack">pack<\/a> — 3 частей/);
  assert.match(await load(), /data-part="second"/);
});

test("предложение пересборки показывает сравнение и подписывает версию, проверяя файл", async t => {
  const run = "repack";
  const dir = join(OUT, run, "clips");
  mkdirSync(dir, { recursive: true });
  t.after(() => rmSync(join(OUT, run), { recursive: true, force: true }));
  writeFileSync(join(OUT, run, "segments.json"), JSON.stringify({ clips: [{ start: 10, end: 40, title: "t", score: 80 }] }));
  const original = join(dir, "clip-01.mp4"), edited = join(dir, "clip-01-v2.mp4");
  writeFileSync(original, "original");
  writeFileSync(edited, "edited");
  const hash = file => createHash("sha256").update(readFileSync(file)).digest("hex");
  const side = { synthetic: false, start: 10, end: 40 };
  const facts = { removed_s: 1, seams: 2, zoom: { base: 1.06, seam: 0.04 }, vignette: true,
    titles: [{ word: "<test>", word_index: 0, t: 3 }] };
  const get = async () => (await fetch(BASE + "/run/" + run, { signal: AbortSignal.timeout(5000) })).text();
  writeSidecar(join(dir, "clip-01-v2.json"), {
    ...side, repacked: facts, replaces: { file: "clip-01.mp4", sha256: hash(original) },
  });
  const before = await get();
  writeSidecar(join(dir, "clip-01.json"), side);
  const withoutProposal = await get();
  assert.equal(withoutProposal, before);
  assert.doesNotMatch(withoutProposal, /Пересборка/);
  writeSidecar(join(dir, "clip-01.json"), { ...side,
    pro_suggested: { ...facts, file: "clip-01-v2.mp4", sha256: hash(edited), at: new Date(0).toISOString() },
  });
  const proposed = await get();
  const proposalRow = page => page.match(/<a\b[^>]*\sdata-row="clip-01"[^>]*>[\s\S]*?<\/a>/)?.[0] ?? "";
  assert.match(proposalRow(proposed), /\sdata-kind="repack"/);
  assert.match(proposed, /data-version="2"/);
  assert.match(proposed, /Пересборка «говорящей головы» предложена: clip-01-v2/);
  assert.match(proposed, /Принять пересборку/);
  assert.match(proposed, /Отклонить пересборку/);
  assert.match(proposed, /пересборка: отклонена/);
  assert.match(proposed, /class=compare/);
  assert.match(proposed, /&lt;test&gt;/);
  const reply = await post(JSON.stringify({ run, clip: "clip-01", version: 2, verdict: "approve" }));
  assert.equal(reply.status, 200);
  assert.equal(readVerdictDocument(join(OUT, run, "verdicts.json")).clips["clip-01"].version, 2);
  for (const change of [() => writeFileSync(edited, "changed"), () => rmSync(edited)]) {
    change();
    const stale = await get();
    const row = proposalRow(stale);
    assert.match(row, /\sdata-kind="unverified"/);
    assert.match(row, /\sdata-unverified(?=[\s>])/);
    assert.match(row, /<span class="badge">НЕ ПРОВЕРЕНО<\/span>/);
    assert.match(stale, /НЕ ПРОВЕРЕНО: файл предложения изменился/);
    assert.doesNotMatch(stale, /Принять пересборку|Отклонить пересборку/);
    const rejected = await post(JSON.stringify({ run, clip: "clip-01", version: 2, verdict: "approve" }));
    assert.equal(rejected.status, existsSync(edited) ? 409 : 400);
  }
});

describe("страница прогона клипов", () => {
  const run = "список & деталь";
  const hostile = "<img src=x onerror=alert(1)>";
  const escaped = "&lt;img src=x onerror=alert(1)&gt;";
  let html, list, rows, details;

  async function load(runName) {
    const response = await fetch(BASE + "/run/" + encodeURIComponent(runName), { signal: AbortSignal.timeout(10_000) });
    assert.equal(response.status, 200);
    return response.text();
  }

  before(async () => {
    const runDir = join(OUT, run), dir = join(runDir, "clips");
    mkdirSync(dir, { recursive: true });
    const ids = ["clip-01", "clip-02", "clip-03", "clip-04", "clip-05", "clip-06", "clip-07"];
    const clips = ids.map(id => ({ start: 1, end: 30, title: id + " " + hostile, score: 77 }));
    clips[1].end = 33.25;
    writeFileSync(join(runDir, "segments.json"), JSON.stringify({ clips }));
    for (const id of ids.filter(id => id !== "clip-04")) writeFileSync(join(dir, id + ".mp4"), id);
    const review = async (clip, fields) => {
      const r = await post(JSON.stringify({ run, clip, ...fields }));
      assert.equal(r.status, 200, await r.text());
    };
    await review("clip-02", { verdict: "approve", version: 1 });
    await review("clip-03", { verdict: "reject", version: 1, reason: hostile });
    await review("clip-05", { verdict: "approve", version: 1 });
    await review("clip-05", { notes: [{ text: "Пауза", requests: [{
      id: "r1", status: "open", move: "tighten_pauses", at: { from: 3, to: 8 }, args: {}, not_asked: ["bounds"],
    }] }, { text: "Проверить конец" }] });
    writeFileSync(join(dir, "clip-05-v2.mp4"), "edited");
    writeSidecar(join(dir, "clip-05-v2.json"), { synthetic: false, start: 3.5, end: 30 });
    const facts = { removed_s: 1, seams: 2, zoom: { base: 1.06, seam: 0.04 }, vignette: true, titles: [] };
    const hash = value => createHash("sha256").update(value).digest("hex");
    writeFileSync(join(dir, "clip-06-v2.mp4"), "repacked");
    writeSidecar(join(dir, "clip-06-v2.json"), { synthetic: false, start: 1, end: 30,
      replaces: { file: "clip-06.mp4", sha256: hash("clip-06") }, repacked: facts });
    writeSidecar(join(dir, "clip-06.json"), { synthetic: false, start: 1, end: 30,
      pro_suggested: { ...facts, file: "clip-06-v2.mp4", sha256: hash("repacked"), at: new Date(0).toISOString() } });
    writeFileSync(join(dir, "clip-07-v2.mp4"), "нет sidecar для отпечатка");
    html = await load(run);
    list = html.match(/<aside aria-label="Клипы прогона">([\s\S]*?)<\/aside>/)?.[1] ?? "";
    rows = [...list.matchAll(/<a\b([^>]*\bdata-row="([^"]+)"[^>]*)>([\s\S]*?)<\/a>/g)];
    details = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/)?.[1] ?? "";
  });

  test("шапка показывает текущие версии, долю решённых и счётчики фильтров", () => {
    const header = html.match(/<header\b[^>]*>[\s\S]*?<\/header>/)?.[0] ?? "";
    assert.match(header, /<h1>список &amp; деталь<\/h1>/);
    assert.match(header, /<a href="\/">все прогоны<\/a>/);
    assert.match(html, /<title>список &amp; деталь · смотровая<\/title>/);
    assert.match(header, /data-summary[^>]*>2 из 7 решено</);
    assert.match(header, /role="img" aria-label="Решено 2 из 7"[^>]*>\s*<[^>]+style="width:29%"/);
    const group = header.match(/role="group" aria-label="Фильтр клипов"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? "";
    const buttons = [...group.matchAll(/<button type="button" data-filter="([^"]+)" aria-pressed="([^"]+)">([^<]+)<\/button>/g)];
    assert.deepEqual(buttons.map(m => m.slice(1)), [
      ["all", "true", "Все · 7"], ["pending", "false", "Без вердикта · 5"],
      ["approve", "false", "Одобрены · 1"], ["reject", "false", "Отклонены · 1"],
    ]);
  });

  for (const [count, label, position] of [
    [7, "Клип 1 из 7", "1 / 7"], [1, "Клип 1 из 1", "1 / 1"], [0, "Нет клипов", "0 / 0"],
  ]) {
    test("телефонная шапка показывает позицию и доступные шаги, клипов " + count, async () => {
      let page = html;
      if (count < 2) {
        const name = "phone-run-" + count;
        const dir = join(OUT, name);
        mkdirSync(dir);
        const clips = count ? [{ start: 1, end: 30, title: "Один клип", score: 77 }] : [];
        writeFileSync(join(dir, "segments.json"), JSON.stringify({ clips }));
        page = await load(name);
      }
      const header = page.match(/<header>([\s\S]*?)<\/header>/)[1];
      const controls = header.match(/<\/nav>\s*((?:<button\b[^>]*>[^<]*<\/button>\s*)+)/)?.[1] ?? "";
      const buttons = [...controls.matchAll(/<button type="button" ([^>]*)>([^<]*)<\/button>/g)];
      assert.deepEqual(buttons.map(button => button[2]), [position, "‹", "›"]);
      const [pos, prev, next] = buttons.map(button => button[1]);
      assert.match(pos, /class="phone-only pos" data-pos aria-expanded="false"/);
      assert.ok(pos.includes('aria-label="' + label + ' · список клипов"'));
      assert.match(prev, /class="phone-only step" data-step="-1"/);
      assert.match(prev, /aria-label="Предыдущий клип"/);
      assert.match(next, /class="phone-only step" data-step="1"/);
      assert.match(next, /aria-label="Следующий клип"/);
      assert.match(prev, /aria-disabled="true"/);
      assert.equal(next.includes('aria-disabled="true"'), count < 2);
      assert.doesNotMatch(controls, /\sdisabled\b/);
    });
  }

  test("тост вердикта расположен после рабочей области и изначально пуст", () => {
    const tail = html.split("</main>")[1].split("<script>")[0].trim();
    assert.match(tail, /^<\/div>\s*<p class="toast" data-toast role="status" aria-live="polite"><\/p>$/);
  });

  test("оболочка телефона скрывает свои кнопки на десктопе и меняет области в виде списка", () => {
    const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
    const [desktop, phone] = css.split("@media(max-width:760px)");
    const hidden = [...desktop.matchAll(/([^{}]+)\{[^{}]*display:\s*none\b[^{}]*\}/g)]
      .flatMap(match => match[1].split(",").map(s => s.trim()));
    assert.ok(hidden.includes(".phone-only"), "кнопки скрыты на десктопе");
    assert.ok(hidden.includes(".toast"), "тост скрыт на десктопе");
    assert.match(phone, /body\s*\{[^}]*height:100vh[^}]*height:100dvh[^}]*overflow:hidden/);
    assert.match(phone, /main\s*\{[^}]*overflow:hidden/);
    assert.match(phone, /html\[data-view=list\] aside\s*\{[^}]*overflow:auto/);
    assert.match(phone, /html\[data-view=list\] \.card\s*\{[^}]*display:none/);
    assert.match(phone, /\.toast\s*\{[^}]*position:fixed/);
    assert.match(phone, /\.toast:empty\s*\{[^}]*display:none/);
    assert.doesNotMatch(css.replace(cssVars(), ""), /#(?!000\b)[0-9a-f]{3,8}\b/i);
  });

  test("клиент связывает виды, шаги, счётчик по фильтру и подтверждение вердикта", () => {
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.equal(scripts.length, 1);
    const script = scripts[0][1].replace(RUN_SUMMARY_CLIENT, "");
    for (const part of ["[data-pos]", "[data-step]", "[data-toast]", "matchMedia('(max-width:760px)')",
      "dataset.view", "addEventListener('change'", "'Escape'", "positionText(", "positionLabel(",
      " · список клипов", "showToast(card.dataset.id + ' · ' + verdictText(state, reason))"]) {
      assert.ok(script.includes(part), part);
    }
    const keys = script.slice(script.indexOf("addEventListener('keydown'"));
    assert.match(keys, /'Escape'[\s\S]*?setView\('player'\)[\s\S]*?\.focus\([\s\S]*?current < 0/);
    assert.match(script, /function setView\b[\s\S]*?dataset\.view = 'list'[\s\S]*?\.focus\(\{preventScroll:true\}\)/);
    assert.match(script, /function showToast\b[\s\S]*?clearTimeout\([\s\S]*?setTimeout\([\s\S]*?3000\)/);
    assert.doesNotMatch(script, /scrollIntoView\(/);
  });

  test("телефон — стрелка возврата отличается от шагов, шаги стоят по краям счётчика", () => {
    const phone = html.match(/<style>([\s\S]*?)<\/style>/)[1].split("@media(max-width:760px)")[1];
    const arrow = phone.match(/header nav a::before\s*\{([^}]*)\}/)[1];
    assert.match(arrow, /content:'←'\s*;\s*content:'←'\s*\/\s*''/);
    assert.doesNotMatch(arrow, /content:'‹'/);
    assert.match(phone, /header\s*\{[^}]*grid-template-columns:minmax\(0,1fr\) 44px auto 44px/);
    for (const [selector, column] of [
      ["header nav", 1], ['.step[data-step="-1"]', 2], [".pos", 3], ['.step[data-step="1"]', 4],
    ]) {
      const rule = phone.split(selector + "{")[1]?.split("}")[0] ?? "";
      assert.match(rule, new RegExp("grid-column:" + column + "(?:;|$)"), selector);
      assert.match(rule, /grid-row:1(?:;|$)/, selector);
    }
  });

  test("телефон — список выделяет место сводке, фильтрам и прокручиваемым листам", () => {
    const phone = html.match(/<style>([\s\S]*?)<\/style>/)[1].split("@media(max-width:760px)")[1];
    assert.match(phone, /html\[data-view=list\] header\{[^}]*grid-template-rows:55px auto auto/);
    assert.match(phone, /html\[data-view=list\] header>div\{(?=[^}]*display:block)(?=[^}]*grid-column:1\/-1)/);
    assert.match(phone, /html\[data-view=list\] \.filters\{[^}]*display:flex/);
    assert.match(phone, /html\[data-view=list\] \.sheets\{(?=[^}]*display:flex)(?=[^}]*max-height:25vh)(?=[^}]*overflow:auto)/);
    assert.match(phone, /html\[data-view=list\] aside\{(?=[^}]*display:grid)(?=[^}]*overflow:auto)/);
    assert.match(phone, /\.phone-only\{(?=[^}]*min-width:44px)(?=[^}]*\bheight:44px)/);
    assert.match(phone, /header nav a\{(?=[^}]*flex:0 0 44px)(?=[^}]*\bheight:44px)/);
  });

  test("телефон — листы уступают место плееру и прокручиваются при нехватке высоты", () => {
    const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
    const phone = css.split("@media(max-width:760px)")[1];
    assert.doesNotMatch(css, /--sheet-space/);
    assert.match(phone, /\.stage\{[^}]*min-height:28dvh/);
    const rules = [...phone.matchAll(/([^{}]+)\{([^{}]+)\}/g)];
    for (const sheet of [".decision>.meta", ".notes", ".versions", ".raw"]) {
      const declarations = rules.filter(([, selectors]) => selectors.trim().split(/\s*,\s*/).includes(sheet))
        .map(([, , body]) => body).join(";");
      assert.match(declarations, /flex:0 1 auto/, sheet);
      assert.match(declarations, /min-height:0/, sheet);
      assert.match(declarations, /overflow:auto/, sheet);
      assert.deepEqual([...declarations.matchAll(/max-height:([^;]+)/g)].map(match => match[1].trim()), ["60dvh"], sheet);
    }
  });

  test("телефон — список блокирует действия скрытой карточки с клавиатуры", () => {
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    const keys = script.split("document.addEventListener('keydown', event => {")[1];
    const beforeActions = keys.split("switch (")[0];
    assert.match(beforeActions, /if \(document\.documentElement\.dataset\.view === 'list' && \['a', 'r', ' '\]\.includes\(key\)\) return;/);
    assert.match(beforeActions, /const key = event\.key\.toLowerCase\(\);/);
    assert.match(keys, /switch \(key\)\s*\{\s*case 'j': move\(1\); break;\s*case 'k': move\(-1\);/);
  });

  test("телефон — когда строк не осталось, фокус со строки переходит на счётчик", () => {
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    assert.ok(script.includes("const position = document.querySelector('[data-pos]')"));
    const select = script.split("function select(")[1].split("function applyFilter(")[0];
    assert.match(select, /if \(focusRow\) \(row \?\? \(phone\.matches \? position : null\)\)\?\.focus\(\{preventScroll:true\}\)/);
  });

  test("телефон — вход в список очищает тост и отменяет его таймер", () => {
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    const setView = script.split("function setView(")[1].split("function refreshPosition(")[0];
    assert.match(setView, /const showList = name === 'list' && phone\.matches;/);
    const [listView, playerView] = setView.split("if (showList) {")[1].split("} else {");
    assert.match(listView, /clearTimeout\(toastTimer\)/);
    assert.match(listView, /toast\.textContent = ''/);
    assert.doesNotMatch(playerView, /clearTimeout|toast\.textContent/);
  });

  test("фрагменты строк не совпадают с id элементов страницы", () => {
    const fragmentIds = [...html.matchAll(/\sid="(clip-\d+)"/g)].map(match => match[1]);
    assert.deepEqual(fragmentIds, []);
  });

  test("панель решения — три закрытые вкладки между фактами и вердиктом, свой счётчик у каждого клипа", () => {
    const cards = [...details.matchAll(/<div class="card [^"]*" data-id="([^"]+)"([^>]*)>([\s\S]*?)<\/section>/g)];
    assert.equal(cards.length, rows.length);
    for (const [, id, attrs, content] of cards) {
      assert.doesNotMatch(attrs, /\bdata-panel\b/);
      const group = content.match(/<div class="dock-tabs" role="group" aria-label="Сведения о клипе">([\s\S]*?)<\/div>/);
      assert.ok(group, id + ": нет группы сведений");
      assert.match(content.slice(0, group.index), /<section class="decision"[^>]*>\s*<div[^>]+>\s*<h2>/);
      assert.match(content.slice(group.index + group[0].length), /^\s*<div class="verdict">[\s\S]*?data-act=reject[\s\S]*?data-verdict-state/);
      const expected = [
        ["notes", "notes-" + id, id === "clip-05" ? "Замечания · 2" : "Замечания"],
        ["versions", "versions-" + id, "Версии"], ["facts", "facts-" + id + " raw-" + id, "Факты"],
      ];
      const buttons = group[1].trim().split(/(?<=<\/button>)\s*(?=<button)/);
      assert.deepEqual(buttons, expected.map(([tab, controls, label]) =>
        `<button type="button" data-tab="${tab}" aria-expanded="false" aria-controls="${controls}">${label}</button>`));
    }
  });

  test("панель решения — адреса листов уникальны и ведут к содержимому своей карточки", () => {
    const ids = [...html.split("<script>")[0].matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
    assert.equal(ids.length, new Set(ids).size);
    assert.ok(ids.every(id => !id.startsWith("clip-")));
    for (const [, id, content] of details.matchAll(/data-id="([^"]+)"[^>]*>([\s\S]*?)<\/section>/g)) {
      for (const [name, cls, tag, child] of [
        ["notes", "notes", "div", "<h3>Замечания"], ["versions", "versions", "div", "<h3>Версии"],
        ["facts", "meta", "div", "<h2>"], ["raw", "raw", "details", "<summary>сырой JSON"],
      ]) {
        const target = name + "-" + id;
        const start = content.match(new RegExp(`<${tag}\\b[^>]*\\sid="${target}"[^>]*>\\s*${child}`));
        assert.ok(start, target);
        assert.match(start[0], new RegExp(`\\sclass="?${cls}"?[\\s>]`));
        assert.doesNotMatch(start[0], /tabindex/i);
      }
    }
  });

  test("панель решения — на десктопе скрыта, на телефоне лист делит высоту с плеером и кнопками", () => {
    const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
    const [desktop, phone] = css.split("@media(max-width:760px)");
    assert.ok(desktop.includes(".dock-tabs{display:none}"), "вид вкладок на десктопе");
    assert.ok(!desktop.includes("[data-panel="));
    assert.match(phone, /\.decision\{display:contents\}/);
    assert.match(phone, /\.stage video\{(?=[^}]*height:100%)(?=[^}]*width:auto)(?=[^}]*max-width:100%)/);
    for (const [panel, sheet] of [["notes", ".notes"], ["versions", ".versions"], ["facts", ".decision>.meta"], ["facts", ".raw"]]) {
      assert.ok(phone.includes("[data-panel=" + panel + "] " + sheet), panel + " → " + sheet);
    }
    assert.match(phone, /\.verdict\{(?=[^}]*max-height:42dvh)(?=[^}]*overflow:auto)/);
    assert.match(phone, /\.acts\{[^}]*flex-direction:row/);
    assert.match(phone, /\.acts button\{[^}]*min-height:52px/);
    assert.match(phone, /\.acts\{(?=[^}]*position:sticky)(?=[^}]*bottom:0)/);
  });

  test("панель решения — переключение листа, фокус и подпись после записи замечания только у клипов", async () => {
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1].replace(RUN_SUMMARY_CLIENT, "");
    for (const part of ["function setPanel(", "[data-tab]", "dataset.panel", "'aria-controls'", ".tabIndex = -1"]) {
      assert.ok(script.includes(part), part);
    }
    const keys = script.slice(script.indexOf("addEventListener('keydown'"));
    assert.match(keys, /'Escape'[\s\S]*?setView\('player'\)[\s\S]*?setPanel\([\s\S]*?\.focus\(\{preventScroll:true\}\)[\s\S]*?closest\('input,textarea'\)/);
    assert.match(script, /function select\([\s\S]*?current !== index[\s\S]*?setPanel\(cards\[current\]/);
    const note = script.slice(script.indexOf("ul.append(li)"));
    assert.match(note, /typeof tabLabel === 'function'/);
    assert.match(note, /tabLabel\('notes', ul\.children\.length\)/);
    const dir = join(OUT, "dock-pack");
    mkdirSync(dir);
    writeFileSync(join(dir, "variations.json"), packManifest("body.mp4"));
    const pack = await load("dock-pack");
    assert.match(pack, /ul\.append\(li\);f\.reset\(\)\}\)\}\);/);
    assert.doesNotMatch(pack, /tabLabel|data-tab\b|dock-tabs|setPanel/);
  });

  test("область деталей содержит экранированное имя открытого прогона", () => {
    const main = html.match(/<main\b[^>]*>/)?.[0] ?? "";
    assert.match(main, /\sdata-run="список &amp; деталь"/);
  });

  test("строка хранит признак сбоя проверки файла или отпечатка", () => {
    const unverified = rows.filter(([, attrs]) => /\sdata-unverified(?=[\s>]|$)/.test(attrs));
    assert.deepEqual(unverified.map(([, , id]) => id), ["clip-04", "clip-07"]);
  });

  test("строка округляет длительность до десятых, деталь сохраняет точные границы", () => {
    assert.match(rows[1][3], /32,3 с · score 77/);
    assert.match(details, /1–33,25 с<\/span>/);
  });

  test("строки показывают номер, факты версии, вердикт, просьбу, пересборку и сбой проверки", () => {
    const badges = ["без вердикта", "одобрен", "отклонён", "НЕ ПРОВЕРЕНО", "открытая просьба", "есть пересборка", "НЕ ПРОВЕРЕНО"];
    const states = ["", "approve", "reject", "", "", "", ""];
    assert.equal(rows.length, badges.length);
    rows.forEach(([, attrs, id, content], i) => {
      const number = String(i + 1).padStart(2, "0");
      assert.equal(id, "clip-" + number);
      assert.ok(attrs.includes('href="#' + id + '"'));
      assert.ok(attrs.includes('data-state="' + states[i] + '"'));
      assert.equal(attrs.includes('aria-current="true"'), i === 0);
      assert.equal(/\bsel\b/.test(attrs), i === 0);
      assert.ok(content.includes(">" + number + "<"));
      assert.ok(content.includes(id + " " + escaped));
      assert.ok(content.includes(badges[i]));
    });
    assert.match(rows[0][3], /29 с · score 77/);
    assert.match(rows[4][3], /26,5 с · score 77 · v2/);
    assert.match(rows[6][3], /score 77 · v2/);
    assert.doesNotMatch(rows[6][3], /\d с ·/);
    assert.ok(rows[2][3].includes(escaped, rows[2][3].indexOf("отклонён")));
    assert.ok(!html.includes(hostile));
  });

  test("у каждой строки одна деталь, до выполнения скрипта видна первая", () => {
    const cards = [...details.matchAll(/class="card ([^"]*)" data-id="([^"]+)" data-version="(\d+)"([^>]*)>/g)];
    assert.equal(cards.length, 7);
    assert.deepEqual(cards.map(m => m[2]), rows.map(m => m[2]));
    cards.forEach(([, , , , attrs], i) => {
      assert.match(attrs, /tabindex="0"/);
      assert.equal(/\bhidden\b/.test(attrs), i > 0);
    });
    assert.doesNotMatch(list, /class="card /);
    assert.match(details, /<a href="[^"]*\/clip-05">Сравнить версии<\/a>/);
  });

  test("решение показывает состояние именно показанной версии и причину", () => {
    const cards = details.split('data-id="clip-').slice(1);
    assert.equal(cards.length, 7);
    const expected = ["Без вердикта", "Одобрен", "Отклонён: " + escaped, ...Array(4).fill("Без вердикта")];
    cards.forEach((card, i) => {
      assert.match(card, /Вердикт привязан к версии и отпечатку файла: перерезанный клип придётся посмотреть заново\./);
      const status = card.match(/<[^>]+(?=\sdata-verdict-state\b)[^>]*>([^<]*)<\//);
      assert.ok(status);
      assert.match(status[0], /role="status"/);
      assert.match(status[0], /aria-live="polite"/);
      assert.equal(status[1], expected[i]);
      assert.match(card, /<form class="?note"?[^>]*aria-label="[^"]+"/);
    });
    assert.match(cards[0], /✓ Одобрить <kbd>A<\/kbd>/);
    assert.match(cards[0], /✗ Отклонить <kbd>R<\/kbd>/);
  });

  test("пустой прогон показывает нулевые счётчики и сообщение в области деталей", async () => {
    const dir = join(OUT, "empty-w19");
    mkdirSync(dir);
    writeFileSync(join(dir, "segments.json"), '{"clips":[]}');
    const empty = await load("empty-w19");
    assert.match(empty, /data-summary[^>]*>нет клипов</);
    assert.doesNotMatch(empty, /aria-label="Решено 0 из 0"/);
    assert.equal([...empty.matchAll(/aria-pressed="(?:true|false)">[^<]+ · 0<\/button>/g)].length, 4);
    const message = empty.match(/<[^>]+data-empty[^>]*>Нет клипов в этом фильтре</)?.[0];
    assert.ok(message);
    assert.match(message, /role="status"/);
    assert.doesNotMatch(message, /\bhidden\b/);
    assert.match(details, /<[^>]+(?=[^>]*data-empty)(?=[^>]*hidden)[^>]*>Нет клипов в этом фильтре</);
  });

  test("страница включает общий клиент сводки и сохраняет нативный Space у элементов управления", () => {
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
    assert.ok(script.includes(RUN_SUMMARY_CLIENT), "общие функции целиком внутри скрипта");
    assert.equal([...script.matchAll(/function summarize\b/g)].length, 1);
    assert.ok(script.includes("closest('button,a,summary')"));
  });

  test("адаптивная страница задаёт язык, viewport, размеры целей и видимый фокус", () => {
    assert.match(html, /<html lang="ru">/);
    assert.match(html, /<meta name="viewport" content="width=device-width,initial-scale=1">/);
    const css = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
    for (const rule of ["min-height:44px", "min-height:52px", ":focus-visible", "@media(max-width:760px)", "var(--stage)"]) {
      assert.ok(css.includes(rule), rule);
    }
  });
});

describe("REVIEW_ALLOWED_HOSTS: имя узла tailnet", () => {
  const NODE = "review.example.com";
  let dir, tail, plain;
  const raw = (s, host, { method = "GET", path = "/", headers = {}, body } = {}) => new Promise((ok, no) => {
    const req = httpRequest({ host: "127.0.0.1", port: s.port, method, path, headers: { host, ...headers }, timeout: 10_000 }, (res) => {
      res.resume(); res.on("end", () => ok(res.statusCode));
    });
    req.on("error", no).on("timeout", () => req.destroy(new Error("таймаут")));
    req.end(body);
  });
  const verdict = (s, host, origin) => raw(s, host, {
    method: "POST", path: "/api/verdict",
    headers: { "content-type": "application/json", "sec-fetch-site": "same-origin", ...(origin ? { origin } : {}) }, body: "{}",
  });
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "vf-review-tail-"));
    mkdirSync(join(dir, "run1", "clips"), { recursive: true });
    writeFileSync(join(dir, "run1", "segments.json"), JSON.stringify({ clips: [{ start: 10, end: 40, title: "t", score: 70 }] }));
    tail = await startServer(dir, { env: { REVIEW_ALLOWED_HOSTS: `${NODE}, second.example.com` } });
    plain = await startServer(dir);
  });
  after(async () => { await stop(tail); await stop(plain); rmSync(dir, { recursive: true, force: true }); });

  test("по умолчанию имя узла tailnet — отказ, как и любой чужой Host", async () => {
    assert.equal(await raw(plain, NODE), 403);
    assert.equal(await raw(plain, "evil.example"), 403);
    assert.equal(await raw(plain, `localhost:${plain.port}`), 200);
  });

  test("с REVIEW_ALLOWED_HOSTS страницу видят только названные имена (порт и регистр не важны)", async () => {
    assert.equal(await raw(tail, NODE), 200);
    assert.equal(await raw(tail, `${NODE}:443`), 200);
    assert.equal(await raw(tail, NODE.toUpperCase()), 200);
    assert.equal(await raw(tail, "second.example.com"), 200);
    for (const bad of ["evil.example", `evil.${NODE}`, `${NODE}.evil.example`, "example.com", "192.0.2.10"]) {
      assert.equal(await raw(tail, bad), 403, bad);
    }
    assert.equal(await raw(tail, `localhost:${tail.port}`), 200, "петля осталась");
  });

  test("вердикт по https с названного имени проходит гейт same-origin, с чужого — нет", async () => {
    assert.equal(await verdict(tail, NODE, `https://${NODE}`), 400, "дошёл до разбора тела: гейт пропустил");
    assert.equal(await verdict(tail, NODE, `http://${NODE}`), 400, "http на то же имя — тоже same-origin");
    for (const origin of ["https://evil.example", `https://evil.${NODE}`, `https://${NODE}:8443`, "null"]) {
      assert.equal(await verdict(tail, NODE, origin), 403, origin);
    }
    assert.equal(await verdict(tail, NODE, undefined), 400, "запрос без Origin (curl) — как прежде");
    assert.equal(await raw(tail, NODE, { method: "POST", path: "/api/verdict", body: "{}", headers: { "content-type": "application/json", "sec-fetch-site": "cross-site", origin: `https://${NODE}` } }), 403);
  });

  test("https-Origin не открывается там, где имя не названо: на петле и без REVIEW_ALLOWED_HOSTS", async () => {
    assert.equal(await verdict(tail, `127.0.0.1:${tail.port}`, `https://127.0.0.1:${tail.port}`), 403);
    assert.equal(await verdict(plain, `127.0.0.1:${plain.port}`, `https://127.0.0.1:${plain.port}`), 403);
    assert.equal(await verdict(plain, `127.0.0.1:${plain.port}`, `http://127.0.0.1:${plain.port}`), 400, "прежний путь не сломан");
  });

  test("негодная запись в REVIEW_ALLOWED_HOSTS — отказ 2 до строки запуска, не молчаливое «никому»", async () => {
    // поднявшийся сервер глушим тут же: красный тест не должен оставлять живой процесс (он держит прогон)
    const refused = async (bad) => {
      let s;
      try { s = await startServer(dir, { env: { REVIEW_ALLOWED_HOSTS: bad } }); } catch (e) { return e.message; }
      await stop(s);
      return "поднялась";
    };
    for (const bad of ["*", "*.example.com", "http://review.example.com", "a b", "review.example.com:443", "a..b", "-x.example"]) {
      const message = await refused(bad);
      assert.match(message, /вышла с 2 до строки запуска/, bad);
      assert.match(message, /REVIEW_ALLOWED_HOSTS/, bad);
    }
  });
});

// Диалог причины отклонения. Раньше отклонение шло через
// window.prompt: «Отмена» возвращала null, а `|| ''` превращал её в вердикт «отклонён» без причины. Страницы не исполняются
// в тестах целиком, поэтому разметку и скрипт проверяем по тексту, а саму askReason — в node:vm на минимальном поддельном DOM.
describe("диалог причины отклонения — «Отмена» не пишет вердикт", () => {
  let runPage, packPage, runScript, packScript;
  const get = async (path) => {
    const response = await fetch(BASE + path, { signal: AbortSignal.timeout(10_000) });
    assert.equal(response.status, 200, path);
    return response.text();
  };
  const scriptOf = (page) => page.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";

  before(async () => {
    const run = join(OUT, "reason-run");
    mkdirSync(join(run, "clips"), { recursive: true });
    writeFileSync(join(run, "segments.json"), JSON.stringify({ clips: [{ start: 1, end: 30, title: "один", score: 70 }] }));
    writeFileSync(join(run, "clips", "clip-01.mp4"), "clip-01");
    const pack = join(OUT, "reason-pack");
    mkdirSync(pack);
    writeFileSync(join(pack, "variations.json"), packManifest("body.mp4"));
    [runPage, packPage] = await Promise.all([get("/run/reason-run"), get("/run/reason-pack")]);
    runScript = scriptOf(runPage);
    packScript = scriptOf(packPage);
  });

  for (const [name, page] of [["прогон клипов", () => runPage], ["пакет вариаций", () => packPage]]) {
    test(name + ": в странице есть <dialog> с кнопками «Отмена» и «Отклонить» и полем причины", () => {
      const html = page();
      const dialog = html.match(/<dialog class="reason-dialog" data-reason-dialog aria-labelledby="reason-title">[\s\S]*?<\/dialog>/)?.[0];
      assert.ok(dialog, "диалога нет");
      assert.match(dialog, /<button type="button" data-reason-cancel>Отмена<\/button>/);
      assert.match(dialog, /<button type="submit" data-reason-ok>Отклонить<\/button>/);
      assert.match(dialog, /<input id="reason-input" name="reason" maxlength="200" autocomplete="off" enterkeyhint="done">/);
      assert.match(dialog, /<label for="reason-input">/);
      assert.match(dialog, /id="reason-title" data-reason-title/);
      assert.doesNotMatch(dialog, /data-act/, "кнопки диалога не должны попадать под обработчик вердиктов карточки");
      assert.equal(html.match(/<dialog\b/g).length, 1);
    });

    test(name + ": в CSS есть правила диалога, поле не меньше 16 px (iOS не приближает), цели ≥ 44 px, без hex", () => {
      const css = page().match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
      const dialogCss = css.slice(css.indexOf(".reason-dialog{"));
      assert.ok(dialogCss.startsWith(".reason-dialog{"), "правил диалога нет");
      for (const rule of [".reason-dialog::backdrop", ".reason-dialog input{width:100%;font-size:16px}", "min-height:44px", "min-height:48px", ":focus-visible"]) {
        assert.ok(dialogCss.includes(rule), rule);
      }
      assert.doesNotMatch(dialogCss, /#[0-9a-fA-F]{3,8}\b/, "цвета — только токены");
      const ownRule = dialogCss.match(/^\.reason-dialog\{[^}]*\}/)?.[0] ?? "";
      assert.ok(ownRule, "правило самого <dialog>");
      assert.doesNotMatch(ownRule, /display:/, "display у закрытого <dialog> не задаём: он перестанет скрываться");
    });
  }

  test("прогон клипов: «Отмена» возвращает null и вердикт не уходит; пересборка без вопроса", () => {
    assert.match(runScript, /reason = await askReason\(card\.dataset\.id\);\s*busy = false;\s*if \(reason === null\) return;/);
    const start = runScript.indexOf("const state = button.dataset.act");
    const end = runScript.indexOf("fetch('/api/verdict'", start);
    assert.ok(start >= 0 && end > start, "обработчик кнопок найден");
    const handler = runScript.slice(start, end);
    assert.ok(handler.indexOf("askReason(") >= 0, "диалог раньше запроса");
    assert.match(handler, /data-repack-reject[\s\S]*?'пересборка: отклонена'/);
    assert.doesNotMatch(runScript, /prompt\([^)]*\)\s*\|\|/, "`prompt(...) || ''` — это и был баг");
  });

  test("пакет вариаций: «Отмена» возвращает null и вердикт не уходит", () => {
    assert.match(packScript, /if\(act==='reject'\)\{reason=await askReason\(id\);if\(reason===null\)return\}/);
    assert.ok(packScript.indexOf("askReason(id)") < packScript.indexOf("fetch('/api/verdict'"), "диалог раньше запроса");
    assert.doesNotMatch(packScript, /prompt\([^)]*\)\s*\|\|/);
  });

  test("единственный prompt остался запасным путём внутри askReason, и null в нём — отмена", () => {
    for (const script of [runScript, packScript]) {
      assert.equal([...script.matchAll(/\bprompt\(/g)].length, 1);
      const fn = script.match(/function askReason[\s\S]*?\n}/)?.[0] ?? "";
      assert.match(fn, /typeof dialog\.showModal !== 'function'[\s\S]*?prompt\([\s\S]*?text === null \? null : text\.trim\(\)/);
    }
  });

  test("на время диалога клавиши страницы молчат, а «r» не попадает в поле причины", () => {
    assert.match(runScript, /addEventListener\('keydown', event => \{\s*if \(document\.querySelector\('dialog\[open\]'\)\) return;/);
    assert.match(runScript, /case 'r':\s*event\.preventDefault\(\);[^\n]*\n\s*if \(!event\.repeat\) card\.querySelector\('\[data-act=reject\]'\)\?\.click\(\);/);
    assert.match(packScript, /e\.target\.tagName==='INPUT'\|\|document\.querySelector\('dialog\[open\]'\)\|\|e\.ctrlKey\|\|e\.metaKey\|\|e\.altKey\)return;/);
    assert.match(packScript, /e\.key==='r'\|\|e\.key==='R'\)\{e\.preventDefault\(\);verdict\(cur,'reject'\)\}/);
  });

  test("пакет вариаций: Ctrl/Cmd/Alt+R остаётся перезагрузкой страницы — preventDefault стоит только после проверки модификаторов", () => {
    const handler = packScript.slice(packScript.lastIndexOf("document.addEventListener('keydown'"));
    assert.ok(handler.indexOf("e.ctrlKey||e.metaKey||e.altKey)return") > 0, "обработчик пакета");
    assert.ok(handler.indexOf("e.ctrlKey||e.metaKey||e.altKey)return") < handler.indexOf("e.preventDefault()"), "защита от модификаторов раньше preventDefault");
    assert.match(runScript, /event\.altKey \|\| event\.ctrlKey \|\| event\.metaKey\) return;/, "на странице прогона защита уже была");
  });

  test("диалог есть только на страницах с вердиктом: индекс и обложки не менялись", async () => {
    for (const path of ["/", "/thumbs"]) assert.doesNotMatch(await get(path), /reason-dialog|data-reason/, path);
  });

  // ---- поведение askReason на поддельном DOM ----
  function harness({ showModal = true, promptResult } = {}) {
    const listeners = [];
    const input = { value: "осталось от прошлого раза", focused: 0, focus() { this.focused++; } };
    const title = { textContent: "" };
    const form = { onsubmit: null };
    const cancel = { onclick: null };
    const dialog = {
      open: false, onclick: null, onpointerdown: null,
      showModal() { this.open = true; },
      close() {
        if (!this.open) return;
        this.open = false;
        for (const fn of listeners.splice(0)) fn();
      },
      addEventListener(type, fn) { assert.equal(type, "close"); listeners.push(fn); },
      querySelector: (selector) => ({ input, "[data-reason-title]": title, form, "[data-reason-cancel]": cancel })[selector],
    };
    if (!showModal) delete dialog.showModal;
    const opener = { focused: 0, focus() { this.focused++; } };
    const prompts = [];
    const context = createContext({
      document: { querySelector: (selector) => (selector === "[data-reason-dialog]" ? dialog : null), activeElement: opener },
      prompt: (text) => { prompts.push(text); return promptResult; },
    });
    runInContext(runScript.match(/function askReason[\s\S]*?\n}/)[0], context);
    return { ask: (label) => context.askReason(label), dialog, input, title, form, cancel, opener, prompts };
  }

  test("askReason: «Отмена» закрывает диалог и отвечает null, фокус возвращается на кнопку", async () => {
    const h = harness();
    const answer = h.ask("clip-02");
    assert.equal(h.dialog.open, true);
    assert.equal(h.title.textContent, "Отклонить · clip-02");
    assert.equal(h.input.value, "", "поле очищено от прошлого ответа");
    assert.equal(h.input.focused, 1);
    h.cancel.onclick();
    assert.equal(await answer, null);
    assert.equal(h.dialog.open, false);
    assert.equal(h.opener.focused, 1);
  });

  test("askReason: Escape (close без ответа) — тоже отмена", async () => {
    const h = harness();
    const answer = h.ask();
    assert.equal(h.title.textContent, "Отклонить");
    h.dialog.close();
    assert.equal(await answer, null);
  });

  test("askReason: «Отклонить» отдаёт причину без пробелов по краям; пустая причина — это строка, не отмена", async () => {
    for (const [typed, expected] of [["  резкий старт ", "резкий старт"], ["", ""], ["   ", ""]]) {
      const h = harness();
      const answer = h.ask("clip-01");
      h.input.value = typed;
      let prevented = false;
      h.form.onsubmit({ preventDefault() { prevented = true; } });
      assert.equal(await answer, expected, JSON.stringify(typed));
      assert.equal(prevented, true, "форму не отправляем в адрес страницы");
      assert.equal(h.dialog.open, false);
    }
  });

  test("askReason: автоповтор Enter и «r», которыми диалог открыли, гасится — иначе уйдёт пустая причина или напечатается «rrr»", async () => {
    const h = harness();
    const answer = h.ask("clip-01");
    const press = (key, repeat) => { let prevented = false; h.dialog.onkeydown({ key, repeat, preventDefault() { prevented = true; } }); return prevented; };
    assert.equal(press("Enter", true), true, "повтор Enter не должен отправлять форму");
    assert.equal(press("r", true), true);
    assert.equal(press("R", true), true);
    assert.equal(press("Enter", false), false, "первое нажатие Enter в поле отправляет форму как обычно");
    assert.equal(press("r", false), false, "осознанно набранная буква печатается");
    assert.equal(press("a", true), false, "повтор других клавиш не трогаем");
    assert.equal(press("Escape", true), false);
    assert.equal(h.dialog.open, true);
    h.cancel.onclick();
    assert.equal(await answer, null);
  });

  test("askReason: тап по затемнению отменяет, но выделение в поле с отпусканием снаружи — нет", async () => {
    const h = harness();
    let answer = h.ask();
    h.dialog.onpointerdown({ target: h.input });
    h.dialog.onclick({ target: h.dialog });
    assert.equal(h.dialog.open, true, "нажали в поле, отпустили на затемнении — диалог живёт");
    h.dialog.onpointerdown({ target: h.dialog });
    h.dialog.onclick({ target: h.dialog });
    assert.equal(await answer, null);
    answer = h.ask();
    h.dialog.onpointerdown({ target: h.dialog });
    h.dialog.onclick({ target: h.input });
    assert.equal(h.dialog.open, true, "клик по самому полю не закрывает");
    h.cancel.onclick();
    assert.equal(await answer, null);
  });

  test("askReason: второй вызов при открытом диалоге не открывает второй и отвечает null", async () => {
    const h = harness();
    const first = h.ask("clip-01");
    assert.equal(await h.ask("clip-02"), null);
    assert.equal(h.dialog.open, true);
    assert.equal(h.title.textContent, "Отклонить · clip-01");
    h.form.onsubmit({ preventDefault() {} });
    assert.equal(await first, "");
  });

  test("askReason без <dialog>: prompt, и его «Отмена» (null) — отмена, а не пустая причина", async () => {
    assert.equal(await harness({ showModal: false, promptResult: null }).ask(), null);
    assert.equal(await harness({ showModal: false, promptResult: " ок " }).ask(), "ок");
    assert.equal(await harness({ showModal: false, promptResult: "" }).ask(), "");
    const h = harness({ showModal: false, promptResult: null });
    await h.ask();
    assert.deepEqual(h.prompts, ["причина (одно слово, копится датасет):"]);
  });
});
