import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { parseArgs, num, UsageError } from "../scripts/lib/args.mjs";
import { assTime, srtTime, tightPath, siblingPath } from "../scripts/lib/media.mjs";
import { findPublished } from "../scripts/lib/ledger.mjs";
import { resolve, join, dirname } from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("п.4 — значение флага не должно становиться позиционным аргументом", () => {
  test('query "X" --k 8 → scope пустой, k=8 (раньше scope становился "8")', () => {
    const { flags, positionals } = parseArgs(["query", "про деньги", "--k", "8"], { booleans: ["all"] });
    assert.deepEqual(positionals, ["query", "про деньги"]);
    assert.equal(num(flags, "k", 0), 8);
  });

  test("порядок флагов не меняет разбор", () => {
    const a = parseArgs(["query", "X", "--all", "--k", "8"], { booleans: ["all"] });
    const b = parseArgs(["query", "X", "--k", "8", "--all"], { booleans: ["all"] });
    assert.deepEqual(a.positionals, b.positionals);
    assert.equal(a.flags.all, true);
    assert.equal(b.flags.all, true);
  });

  test("явный scope остаётся позиционным", () => {
    const { positionals } = parseArgs(["query", "X", "out/smoke", "--k", "3"], { booleans: ["all"] });
    assert.deepEqual(positionals, ["query", "X", "out/smoke"]);
  });

  test("отрицательное число — значение, а не следующий флаг", () => {
    const { flags } = parseArgs(["video.mp4", "--noise", "-45"], { booleans: ["dry-run"] });
    assert.equal(num(flags, "noise"), -45);
  });

  test("флаг без значения падает внятно, а не даёт undefined вниз по трубе", () => {
    assert.throws(() => parseArgs(["--max"]), UsageError);
  });

  test("--max abc — не NaN", () => {
    const { flags } = parseArgs(["--max", "abc"]);
    assert.throws(() => num(flags, "max", 8), /число/);
  });

  test("форма --flag=value тоже понимается", () => {
    const { flags, positionals } = parseArgs(["--props=a.json", "b"]);
    assert.equal(flags.props, "a.json");
    assert.deepEqual(positionals, ["b"]);
  });
});

describe("п.3 — путь джамп-катов не смеет совпасть с исходником", () => {
  for (const src of ["a.m4v", "b.avi", "c.MTS", "d.mp4", "e.MOV", "f.mkv", "no-ext"]) {
    test(`${src} → отдельный файл`, () => {
      const out = tightPath(src);
      assert.notEqual(resolve(out), resolve(src), "перезапись исходника недопустима");
      assert.match(out, /\.tight\./);
    });
  }

  test("расширение сохраняется, каталог не теряется", () => {
    assert.equal(tightPath("out/smoke/source.mkv").replaceAll("\\", "/"), "out/smoke/source.tight.mkv");
  });

  test("отчёт кладётся рядом с исходником", () => {
    assert.equal(siblingPath("out/smoke/source.avi", ".jumpcut.json").replaceAll("\\", "/"),
      "out/smoke/source.jumpcut.json");
  });
});

describe("п.9 — таймкоды форматируются, а не склеиваются строкой", () => {
  test("ASS: сотые, час без ведущего нуля", () => {
    assert.equal(assTime(2.5), "0:00:02.50");
  });

  test("ASS: значение ≥10с остаётся валидным (раньше выходило 0:00:012.00)", () => {
    assert.equal(assTime(12), "0:00:12.00");
    assert.equal(assTime(75.25), "0:01:15.25");
    assert.equal(assTime(3671.5), "1:01:11.50");
  });

  test("SRT: HH:MM:SS,mmm", () => {
    assert.equal(srtTime(0), "00:00:00,000");
    assert.equal(srtTime(61.234), "00:01:01,234");
    assert.equal(srtTime(3600), "01:00:00,000");
  });

  test("отрицательный вход не рождает мусорный таймкод", () => {
    assert.equal(assTime(-5), "0:00:00.00");
    assert.equal(srtTime(-5), "00:00:00,000");
  });
});

describe("п.5 — леджер узнаёт уже залитый файл", () => {
  const ledger = [{ file: "out/smoke/clips/clip-01.mp4", videoId: "abc" }];

  test("тот же файл через другой вид пути опознаётся", () => {
    assert.ok(findPublished(ledger, "./out/smoke/clips/clip-01.mp4"));
    assert.ok(findPublished(ledger, resolve("out/smoke/clips/clip-01.mp4")));
  });

  test("другой файл — не дубль", () => {
    assert.equal(findPublished(ledger, "out/smoke/clips/clip-02.mp4"), null);
  });
});

describe("леджер хранит абсолютный путь", () => {
  test("appendLedger резолвит file до абсолютного", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join: j, isAbsolute } = await import("node:path");
    const { appendLedger, readLedger } = await import("../scripts/lib/ledger.mjs");
    const dir = mkdtempSync(j(tmpdir(), "vf-ledger-"));
    try {
      appendLedger(j(dir, "l.json"), { file: "out/x/clip.mp4", videoId: "v" });
      const [e] = readLedger(j(dir, "l.json"));
      assert.ok(isAbsolute(e.file), `ожидался абсолютный путь, получено ${e.file}`);
      assert.match(e.file.replaceAll("\\", "/"), /out\/x\/clip\.mp4$/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

// Сбой диска по заказу — preload FS_FAULTS (`node --import`), строкой здесь. Пишется во временный каталог теста. Подменяет
// node:fs ДО загрузки модуля под тестом; syncBuiltinESMExports дотягивает подмену до именованных
// импортов (`import { readFileSync } from "node:fs"`).
//   VF_FAULT_SLOW_READ=<имя файла>   чтение файла с этим именем держится VF_FAULT_SLOW_MS ПОСЛЕ
//     чтения: окно «прочитал → записал» шире разброса двух процессов — гонка без замка видна на
//     каждом прогоне, а не по везению.
//   VF_FAULT_CRASH_WRITE=<имя файла> первая запись JSON в файл, чьё имя с него начинается (и во
//     временный рядом), пишет половину и убивает процесс: finally и обработчики выхода не
//     выполняются. Не-JSON (владелец в файле замка) не трогается. Не сработала — тест видит, что
//     процесс жив, и падает.
const FS_FAULTS = String.raw`
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
const SLOW = process.env.VF_FAULT_SLOW_READ, SLOW_MS = Number(process.env.VF_FAULT_SLOW_MS || 400);
const CRASH = process.env.VF_FAULT_CRASH_WRITE;
const nameOf = (p) => basename(p instanceof URL ? fileURLToPath(p) : String(p));
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const head = (d) => (typeof d === "string" ? d.slice(0, 64) : Buffer.from(d.buffer, d.byteOffset, Math.min(64, d.byteLength)).toString("utf8"));
const half = (d) => (typeof d === "string" ? d.slice(0, d.length >> 1) : d.subarray(0, d.byteLength >> 1));
const die = () => { process.kill(process.pid, "SIGKILL"); process.exit(137); };
const { readFileSync, writeFileSync, writeSync, openSync, closeSync } = fs;
if (SLOW) fs.readFileSync = function (p, ...rest) {
  const out = readFileSync.call(this, p, ...rest);
  if (typeof p !== "number" && nameOf(p) === SLOW) sleep(SLOW_MS);
  return out;
};
if (CRASH) {
  const fdPath = new Map();
  const hit = (t, d) => t != null && typeof t !== "number" && nameOf(t).startsWith(CRASH) && /^\s*[[{]/.test(head(d));
  fs.openSync = function (p, ...rest) { const fd = openSync.call(this, p, ...rest); fdPath.set(fd, p); return fd; };
  fs.closeSync = function (fd) { fdPath.delete(fd); return closeSync.call(this, fd); };
  fs.writeFileSync = function (p, d, ...rest) {
    if (hit(typeof p === "number" ? fdPath.get(p) : p, d)) { writeFileSync.call(this, p, half(d), ...rest); die(); }
    return writeFileSync.call(this, p, d, ...rest);
  };
  fs.writeSync = function (fd, d, ...rest) {
    if (hit(fdPath.get(fd), d)) { writeSync.call(this, fd, half(d)); die(); }
    return writeSync.call(this, fd, d, ...rest);
  };
}
syncBuiltinESMExports();
`;

describe("вердикт и леджер из двух процессов, обрыв записи", () => {
  const LEDGER_LIB = pathToFileURL(join(ROOT, "scripts", "lib", "ledger.mjs")).href;
  const SERVER = join(ROOT, "scripts", "review-server.mjs");
  const LAUNCH = /смотровая: http:\/\/localhost:(\d+)/;

  /** Временный каталог с preload сбоев: { dir, faults } — faults готов для `--import`. */
  const scratch = (prefix) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    const faults = join(dir, "fs-faults.mjs");
    writeFileSync(faults, FS_FAULTS);
    return { dir, faults: pathToFileURL(faults).href };
  };
  const runNode = (args, env = {}) => new Promise((ok) => {
    const c = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    c.stderr.on("data", (d) => (err += d));
    const t = setTimeout(() => c.kill(), 30_000);
    c.on("exit", (code, signal) => { clearTimeout(t); ok({ code, signal, err }); });
  });

  // Смотровая на порту от ОС (REVIEW_PORT=0), адрес — из строки запуска, как в review-server.test.mjs.
  const startServer = (out, { env = {}, faults } = {}) => new Promise((ok, no) => {
    const child = spawn(process.execPath, [...(faults ? ["--import", faults] : []), SERVER], {
      env: { ...process.env, REVIEW_PORT: "0", REVIEW_OUT: out, ...env }, stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = new Promise((r) => child.once("exit", (code, signal) => r({ code, signal })));
    let stdout = "", stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => no(new Error(`смотровая не поднялась за 10 с:\n${stdout}${stderr}`)), 10_000);
    child.stdout.on("data", (d) => {
      stdout += d;
      const m = stdout.match(LAUNCH);
      if (m) { clearTimeout(timer); ok({ child, exited, base: `http://127.0.0.1:${m[1]}`, stderr: () => stderr }); }
    });
    exited.then(({ code }) => { clearTimeout(timer); no(new Error(`смотровая вышла с ${code} до строки запуска:\n${stderr}`)); });
  });
  const stop = async (s) => {
    if (!s) return;
    if (s.child.exitCode === null && s.child.signalCode === null) s.child.kill();
    await s.exited;
  };
  /** Ждать выхода не дольше ms: процесс, до которого запрос не дошёл, не вешает прогон. */
  const exitedWithin = (s, ms) => Promise.race([
    s.exited, new Promise((ok) => setTimeout(() => ok({ code: null, signal: null, timedOut: true }), ms).unref()),
  ]);
  /** Следы записи в каталоге: полуфайлы *.tmp, замки *.lock, забранные замки *.lock.stale.*. */
  const leftovers = (d) => readdirSync(d).filter((n) => /\.tmp$|\.lock(\.stale\.|$)/.test(n)).sort();
  const verdict = (base, clip, v = "approve") => fetch(`${base}/api/verdict`, {
    method: "POST", body: JSON.stringify({ run: "run1", clip, verdict: v }),
    headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" }, signal: AbortSignal.timeout(15_000),
  });

  const seedLedger = () => {
    const { dir, faults } = scratch("vf-ledger-w1-");
    const ledger = join(dir, "publish-ledger.json");
    const child = join(dir, "append.mjs");
    writeFileSync(child, `import { appendLedger } from ${JSON.stringify(LEDGER_LIB)};
const [path, id, goAt, n = "1"] = process.argv.slice(2);
const wait = Number(goAt) - Date.now();
if (wait > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
for (let i = 0; i < Number(n); i++) appendLedger(path, { file: id + i + ".mp4", videoId: id + i });
`);
    writeFileSync(ledger, JSON.stringify([{ file: resolve("seed.mp4"), videoId: "seed" }]));
    return { dir, faults, ledger, child, ids: () => JSON.parse(readFileSync(ledger, "utf8")).map((e) => e.videoId) };
  };
  const seedRun = (n) => {
    const { dir, faults } = scratch("vf-review-w1-");
    const out = join(dir, "out");
    mkdirSync(join(out, "run1", "clips"), { recursive: true });
    const clips = Array.from({ length: n }, (_, i) => ({ start: i * 10, end: i * 10 + 5, title: `t${i + 1}`, score: 70 }));
    writeFileSync(join(out, "run1", "segments.json"), JSON.stringify({ clips }));
    for (let i = 1; i <= n; i++) writeFileSync(join(out, "run1", "clips", `clip-0${i}.mp4`), Buffer.alloc(100, i));
    writeFileSync(join(out, "run1", "verdicts.json"), JSON.stringify({ clips: { [`clip-0${n}`]: { verdict: "reject", reason: "seed" } } }));
    return { dir, faults, out, read: () => JSON.parse(readFileSync(join(out, "run1", "verdicts.json"), "utf8")).clips };
  };

  test("два процесса дописывают леджер разом, по 3 строки — все записи на месте", async () => {
    const { dir, faults, ledger, child, ids } = seedLedger();
    try {
      const goAt = String(Date.now() + 1500); // старт по часам: разброс запуска node не решает исход
      const env = { VF_FAULT_SLOW_READ: "publish-ledger.json", VF_FAULT_SLOW_MS: "300" };
      const rs = await Promise.all(["A", "B"].map((id) => runNode(["--import", faults, child, ledger, id, goAt, "3"], env)));
      for (const r of rs) assert.equal(r.code, 0, r.err);
      assert.deepEqual(ids().sort(), ["A0", "A1", "A2", "B0", "B1", "B2", "seed"], "запись второго процесса потеряна");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("обрыв посреди записи леджера — читается с прежними записями, следующая дописка проходит", async () => {
    const { dir, faults, ledger, child, ids } = seedLedger();
    try {
      const r = await runNode(["--import", faults, child, ledger, "A", "0"], { VF_FAULT_CRASH_WRITE: "publish-ledger.json" });
      assert.ok(r.code !== 0 || r.signal, `процесс обязан был умереть посреди записи:\n${r.err}`);
      const raw = readFileSync(ledger, "utf8");
      assert.doesNotThrow(() => JSON.parse(raw), `битый JSON после обрыва: ${raw.slice(0, 80)}`);
      assert.deepEqual(ids(), ["seed"]);
      assert.ok(leftovers(dir).length > 0, "обрыв не оставил полуфайла — тест уборки ниже ничего не проверяет");
      const r2 = await runNode([child, ledger, "C", "0"]); // замок умершего не вечный
      assert.equal(r2.code, 0, r2.err);
      assert.deepEqual(ids(), ["seed", "C0"]);
      // полуфайл и замок умершего у файла под git (data/) убирает следующий писатель
      assert.deepEqual(leftovers(dir), [], "после следующей записи у леджера остался мусор умершего писателя");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("две смотровые на одном REVIEW_OUT: вердикты по разным клипам оба на месте", async () => {
    const { dir, faults, out, read } = seedRun(3);
    // чтение verdicts.json затянуто: оба процесса гарантированно читают до чужой записи
    const env = { VF_FAULT_SLOW_READ: "verdicts.json", VF_FAULT_SLOW_MS: "500" };
    let servers = [];
    try {
      // allSettled: если поднялась одна из двух, её всё равно снимет finally
      const started = await Promise.allSettled([startServer(out, { env, faults }), startServer(out, { env, faults })]);
      servers = started.filter((x) => x.status === "fulfilled").map((x) => x.value);
      for (const x of started) if (x.status === "rejected") throw x.reason;
      const rs = await Promise.all([verdict(servers[0].base, "clip-01"), verdict(servers[1].base, "clip-02")]);
      assert.deepEqual(rs.map((r) => r.status), [200, 200], servers.map((s) => s.stderr()).join("\n"));
      const v = read();
      assert.deepEqual(Object.keys(v).sort(), ["clip-01", "clip-02", "clip-03"], "вердикт второго процесса потерян");
      assert.equal(v["clip-03"].reason, "seed");
    } finally {
      await Promise.all(servers.map(stop));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("обрыв записи посреди verdicts.json: файл читается, прежний вердикт цел, следующая смотровая пишет", async () => {
    const { dir, faults, out, read } = seedRun(1);
    let s, s2;
    try {
      s = await startServer(out, { env: { VF_FAULT_CRASH_WRITE: "verdicts.json" }, faults });
      await verdict(s.base, "clip-01").catch(() => null); // процесс умирает посреди записи — ответа нет
      const { code, signal, timedOut } = await exitedWithin(s, 10_000);
      assert.ok(!timedOut && (code !== 0 || signal), "смотровая обязана была умереть посреди записи");
      const raw = readFileSync(join(out, "run1", "verdicts.json"), "utf8");
      assert.doesNotThrow(() => JSON.parse(raw), `битый JSON после обрыва: ${raw.slice(0, 80)}`);
      assert.equal(read()["clip-01"].reason, "seed", "прежний вердикт потерян");
      assert.ok(leftovers(join(out, "run1")).length > 0, "обрыв не оставил полуфайла — тест уборки ниже ничего не проверяет");
      // замок умершего процесса не вечный: следующая смотровая записывает
      s2 = await startServer(out);
      const r = await verdict(s2.base, "clip-01");
      assert.equal(r.status, 200, s2.stderr());
      assert.equal(read()["clip-01"].verdict, "approve");
      assert.deepEqual(leftovers(join(out, "run1")), [], "после следующей записи у verdicts.json остался мусор умершего писателя");
    } finally {
      await Promise.all([stop(s), stop(s2)]);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("отпечаток sha256: клип перерезан в тот же размер — selectApproved отказывает, нетронутый проходит", async () => {
    const { selectApproved } = await import("../scripts/lib/select.mjs");
    const runDir = mkdtempSync(join(tmpdir(), "vf-sha-w1-"));
    try {
      mkdirSync(join(runDir, "clips"));
      const mp4 = join(runDir, "clips", "clip-01.mp4");
      writeFileSync(mp4, Buffer.alloc(100, 1));
      const sha256 = createHash("sha256").update(Buffer.alloc(100, 1)).digest("hex");
      const args = { verdicts: { "clip-01": { verdict: "approve", sha256, start: 0, end: 5 } }, clips: [{ score: 90, start: 0, end: 5 }], runDir };
      assert.deepEqual(selectApproved(args).publish.map((p) => p.id), ["clip-01"]);
      writeFileSync(mp4, Buffer.alloc(100, 2)); // тот же размер, другое содержимое: отпечаток «размер» его пропускал
      const { publish, skipped } = selectApproved(args);
      assert.deepEqual(publish, []);
      assert.match(skipped[0].why, /изменился.*sha256/);
    } finally { rmSync(runDir, { recursive: true, force: true }); }
  });
});

test("jumpcut сохраняет keep в секундах исходника, включая ограниченный поиск пауз", {
  skip: (await import("./helpers/need-tool.mjs")).needTool("ffmpeg") ||
    (await import("./helpers/need-tool.mjs")).needTool("ffprobe"),
}, async (t) => {
  const { spawnSync } = await import("node:child_process");
  const { readWords } = await import("../scripts/lib/words.mjs");
  const dir = mkdtempSync(join(tmpdir(), "vf-jumpcut-anchor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (exe, args) => {
    const r = spawnSync(exe, args, { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
    assert.equal(r.status, 0, r.error?.message ?? r.stdout + r.stderr);
    return r.stderr;
  };
  const starts = [0.25, 3, 5.75];
  const wordsPath = join(dir, "words.json");
  writeFileSync(wordsPath, JSON.stringify({ words: starts.map((start, i) => ({ word: `тон${i}`, start, end: start + 1.5 })) }));
  const words = readWords(wordsPath);
  const src = join(dir, "tones.mp4");
  run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=s=96x64:r=40:d=7.5",
    "-f", "lavfi", "-i", "aevalsrc='0.25*sin(2*PI*440*t)*(between(t,0.25,1.75)+between(t,3,4.5)+between(t,5.75,7.25))':s=48000:d=7.5",
    "-c:v", "libx264", "-c:a", "aac", src]);

  for (const scope of [[], ["--from", "2.65", "--to", "5.5"]]) {
    run(process.execPath, ["scripts/jumpcut.mjs", src, "--noise", "-45", ...scope]);
    const report = JSON.parse(readFileSync(siblingPath(src, ".jumpcut.json"), "utf8"));
    assert.equal(report.cuts, scope.length ? 1 : 2);
    assert.equal(report.keep.length, report.cuts + 1);
    assert.equal(report.keep[0][0], 0);
    assert.equal(report.keep.at(-1)[1], 7.5);
    assert.equal(report.source, src);
    assert.equal(report.output, tightPath(src));
    assert.equal(report.seam, "none");
    assert.equal(report.fps, 40);
    const diagnostics = run("ffmpeg", ["-i", report.output, "-af", "silencedetect=n=-40dB:d=0.06", "-vn", "-f", "null", "-"]);
    const actual = [...diagnostics.matchAll(/silence_end: ([\d.]+)/g)].map((m) => Number(m[1])).slice(0, starts.length);
    assert.equal(actual.length, starts.length, diagnostics);
    const { anchorTime } = await import("../scripts/lib/word-time.mjs");
    for (const [wordIndex, { word }] of words.entries()) {
      const expected = anchorTime(words, { wordIndex, word }, { report });
      assert.ok(Math.abs(actual[wordIndex] - expected) <= 0.06, `тон ${wordIndex}: ${actual[wordIndex]} против ${expected}`);
    }
  }
});
