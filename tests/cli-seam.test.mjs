import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "../scripts/lib/args.mjs";
import { readJsonChecked } from "../scripts/lib/schema.mjs";
import { needTool } from "./helpers/need-tool.mjs";
import { makeStand, runStation, FIXTURES } from "./fixtures/contract/_support/mirror.mjs";
import { startGateway, runCurate, clip } from "./fixtures/contract/curate/fake-gateway.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let TMP, LEDGER;
const RUN = `zz-cli-seam-${process.pid}`;
const RUN_DIR = join(ROOT, "out", RUN);

const run = (script, args, env = {}) => {
  const r = spawnSync(process.execPath, [join("scripts", script), ...args], {
    cwd: ROOT, encoding: "utf8", timeout: 60_000,
    env: { ...process.env, GATEWAY_API_KEY: "", VF_LEDGER: LEDGER, ...env },
  });
  return { ...r, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
};

before(() => {
  TMP = mkdtempSync(join(tmpdir(), "vf-seam-"));
  LEDGER = join(TMP, "ledger.json");
  writeFileSync(LEDGER, "[]");
  writeFileSync(join(TMP, "a.mp4"), Buffer.alloc(64, 1));
  writeFileSync(join(TMP, "a.json"), JSON.stringify({ title: "клип A", synthetic: false }));
  mkdirSync(join(RUN_DIR, "clips"), { recursive: true });
  writeFileSync(join(RUN_DIR, "segments.json"), JSON.stringify({ clips: [
    { start: 0, end: 20, title: "сильный", score: 90 }, { start: 30, end: 50, title: "слабый", score: 30 },
  ] }));
  for (const id of ["clip-01", "clip-02", "clip-03"]) {
    writeFileSync(join(RUN_DIR, "clips", `${id}.mp4`), Buffer.alloc(64, 2));
    writeFileSync(join(RUN_DIR, "clips", `${id}.json`), JSON.stringify({ title: id, synthetic: false }));
  }
  writeFileSync(join(RUN_DIR, "verdicts.json"), JSON.stringify({ clips: {
    "clip-01": { verdict: "approve" }, "clip-02": { verdict: "approve" }, "clip-03": { verdict: "approve" },
  } }));
});
after(() => { rmSync(TMP, { recursive: true, force: true }); rmSync(RUN_DIR, { recursive: true, force: true }); });

describe("порог через CLI", () => {

  test("cut.mjs: дефолтный порог 55 отсеивает ДО рендера", () => {
    const r = run("cut.mjs", [join(RUN_DIR, "segments.json"), join(TMP, "a.mp4")]);
    assert.match(r.out, /anti-slop: 1 клип\(ов\) ниже порога 55/);
    assert.match(r.out, /skip score 30 · слабый/);
  });

});

describe("curate --frames-only — перемаркировать кадры без переотбора", () => {
  test("без --video — usage (rc 2) до всякой сети", () => {
    const r = run("curate.mjs", [join(RUN_DIR, "transcript.json"), "--frames-only"]);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /--frames-only требует --video/);
  });
  test("нет segments.json рядом с транскриптом — отказ, а не новый отбор", () => {
    const dir = join(TMP, "no-seg");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "transcript.json"), JSON.stringify({ segments: [{ start: 0, end: 5, text: "x" }] }));
    const r = run("curate.mjs", [join(dir, "transcript.json"), "--frames-only", "--video", join(TMP, "a.mp4")]);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /нечего перемаркировать/);
  });
});

describe("curate --reprompt: прежние отборы лежат в segments.v<N>.json, проверка той же схемой segments", () => {
  let gw, answer;
  const dirOf = (name) => join(TMP, `reprompt-${name}`);
  const seg = (d) => join(d, "segments.json");
  const ver = (d, n) => join(d, `segments.v${n}.json`);
  const titles = (path) => readJsonChecked(path, "segments").clips.map((c) => c.title);
  const prepare = (name) => {
    const d = dirOf(name);
    mkdirSync(d, { recursive: true });
    // 60 с речи, точка в конце каждой из десяти строк: хватает и порогу речи, и границам фразы
    const lines = Array.from({ length: 10 }, (_, i) => ({ start: i * 6, end: (i + 1) * 6, text: `Строка ${i + 1} про тему записи и ещё несколько слов для объёма.` }));
    writeFileSync(join(d, "transcript.json"), JSON.stringify({ segments: lines }));
    return d;
  };
  const curate = (d, args = []) => runCurate([join(d, "transcript.json"), ...args], { gatewayUrl: gw.url });

  before(async () => {
    gw = await startGateway(() => answer);
  });
  after(async () => { await gw.close(); });

  test("лестница: каждый --reprompt откладывает прежний segments.json в следующую версию; v1 не затирается", async () => {
    const d = prepare("ladder");
    answer = { clips: [clip(0, 30, 80, { title: "первый" })] };
    const r0 = await curate(d);
    assert.equal(r0.status, 0, r0.out);
    assert.ok(!existsSync(ver(d, 1)) && !existsSync(join(d, "segments.prev.json")), "обычный прогон версий не пишет");

    answer = { clips: [clip(0, 30, 80, { title: "второй" })] };
    const r1 = await curate(d, ["--reprompt", "про деньги"]);
    assert.equal(r1.status, 0, r1.out);
    assert.deepEqual(titles(ver(d, 1)), ["первый"], "v1 — выдача до перекурации");
    assert.deepEqual(titles(seg(d)), ["второй"]);
    assert.deepEqual(titles(join(d, "segments.prev.json")), ["первый"], "откат на один шаг, как раньше");

    answer = { clips: [clip(0, 30, 80, { title: "третий" })] };
    const r2 = await curate(d, ["--reprompt", "короче"]);
    assert.equal(r2.status, 0, r2.out);
    assert.deepEqual(titles(ver(d, 1)), ["первый"], "v1 на месте");
    assert.deepEqual(titles(ver(d, 2)), ["второй"], "v2 — выдача первой перекурации");
    assert.deepEqual(titles(seg(d)), ["третий"]);
    assert.deepEqual(titles(join(d, "segments.prev.json")), ["второй"]);
    assert.ok(!existsSync(ver(d, 3)), "версия 3 появится только у следующей перекурации");
    assert.equal(readJsonChecked(seg(d), "segments").reprompt, "короче", "директива пишется в выдачу, как раньше");
  });

  test("номер версии — максимум существующих плюс один: пробел в нумерации не ведёт к перезаписи", async () => {
    const d = prepare("gap");
    answer = { clips: [clip(0, 30, 80, { title: "а" })] };
    assert.equal((await curate(d)).status, 0);
    writeFileSync(ver(d, 1), JSON.stringify({ clips: [{ start: 0, end: 20, title: "старая v1" }] }));
    writeFileSync(ver(d, 3), JSON.stringify({ clips: [{ start: 0, end: 20, title: "старая v3" }] }));
    answer = { clips: [clip(0, 30, 80, { title: "б" })] };
    assert.equal((await curate(d, ["--reprompt", "x"])).status, 0);
    assert.deepEqual(titles(ver(d, 1)), ["старая v1"]);
    assert.deepEqual(titles(ver(d, 3)), ["старая v3"]);
    assert.deepEqual(titles(ver(d, 4)), ["а"]);
    assert.ok(!existsSync(ver(d, 2)) && !existsSync(ver(d, 5)));
  });

  test("негодный ответ куратора: версия не появляется (раньше годной записи откатывать нечего)", async () => {
    const d = prepare("bad");
    answer = { clips: [clip(0, 30, 80, { title: "хороший" })] };
    assert.equal((await curate(d)).status, 0);
    const before = readFileSync(seg(d), "utf8");
    answer = { clips: [clip(0, 30, 80, { hook_score: "много" })] };
    const r = await curate(d, ["--reprompt", "x"]);
    assert.equal(r.status, 2, r.out);
    assert.equal(readFileSync(seg(d), "utf8"), before, "прежний segments.json не тронут");
    assert.ok(!existsSync(ver(d, 1)), "версия не должна лечь раньше годной записи");
  });

  test("прежний segments.json не по схеме: версия не пишется (все segments.v<N> годны по схеме), причина — громкая, откат .prev остаётся", async () => {
    const d = prepare("legacy");
    const legacy = JSON.stringify({ clips: [{ start: "0", end: 20, title: "до схем" }] });
    writeFileSync(seg(d), legacy);
    answer = { clips: [clip(0, 30, 80, { title: "новый" })] };
    const r = await curate(d, ["--reprompt", "x"]);
    assert.equal(r.status, 0, r.out);
    assert.ok(!existsSync(ver(d, 1)), "негодный файл версией не называется");
    assert.match(r.stderr, /segments\.v1\.json не записан/);
    assert.equal(readFileSync(join(d, "segments.prev.json"), "utf8"), legacy, "прежний файл всё равно сохранён как откат");
    assert.deepEqual(titles(seg(d)), ["новый"]);
  });

  test("--dry-run --reprompt: версия не пишется, план называет, куда ляжет прежний отбор", async () => {
    const d = prepare("dry");
    answer = { clips: [clip(0, 30, 80, { title: "первый" })] };
    assert.equal((await curate(d)).status, 0);
    const r = await curate(d, ["--reprompt", "x", "--dry-run"]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /segments\.v1\.json/);
    assert.ok(!existsSync(ver(d, 1)) && !existsSync(join(d, "segments.prev.json")));
  });
});

describe("булевы флаги со значением", () => {

  test("--dry-run=false — это НЕ dry-run", () => {
    const { flags } = parseArgs(["--dry-run=false", "--force=true"], { booleans: ["dry-run", "force"] });
    assert.equal(flags["dry-run"], false);
    assert.equal(flags.force, true);
  });
});
