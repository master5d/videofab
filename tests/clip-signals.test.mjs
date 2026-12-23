// clip-signals.test.mjs — сигналы готового клипа: один проход ffmpeg —
// blackdetect + freezedetect + scdet, sidecar `<name>.signals.json` с отпечатком «размер + mtime».
// Разбор — на подложенном выводе ffmpeg 9.1 (снят с ролика ниже), кэш — с подменённым ffmpeg и счётчиком вызовов,
// сквозной блок — с настоящим ffmpeg на ролике из lavfi (без ffmpeg — пропуск с причиной, под VF_REQUIRE_TOOLS=1 провал).
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, statSync, utimesSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { UsageError, SoftError } from "../scripts/lib/args.mjs";
import { EXIT } from "../scripts/lib/exit-codes.mjs";
import {
  DEFAULTS, SCHEMA, signalsArgs, parseSignals, fingerprint, sidecarPath, paramsFromFlags, clipSignals, runFfmpeg,
} from "../scripts/lib/clip-signals.mjs";
import { needTool } from "./helpers/need-tool.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const STATION = join(ROOT, "scripts", "clip-signals.mjs");
const tmp = () => mkdtempSync(join(tmpdir(), "vf-signals-"));

const STDERR_9_1 = `Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'sig.mp4':
  Metadata:
    major_brand     : isom
    minor_version   : 512
    compatible_brands: isomiso2avc1mp41
    encoder         : Lavf63.16.100
  Duration: 00:00:10.00, start: 0.000000, bitrate: 106 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 320x240 [SAR 1:1 DAR 4:3], 103 kb/s, 25 fps, 25 tbr, 12800 tbn (default)
Stream mapping:
  Stream #0:0 -> #0:0 (h264 (native) -> wrapped_avframe (native))
Press [q] to stop, [?] for help
Output #0, null, to 'pipe:':
  Stream #0:0(und): Video: wrapped_avframe, yuv420p(progressive), 320x240 [SAR 1:1 DAR 4:3], q=2-31, 200 kb/s, 25 fps, 25 tbn (default)
[Parsed_scdet_2 @ 000000f8bf9462c0] lavfi.scd.score: 32.854, lavfi.scd.time: 2
[Parsed_scdet_2 @ 000000f8bf9462c0] lavfi.scd.score: 40.996, lavfi.scd.time: 4
[Parsed_blackdetect_0 @ 000000f8bf945bc0] black_start:4 black_end:5 black_duration:1
[Parsed_scdet_2 @ 000000f8bf9462c0] lavfi.scd.score: 41.723, lavfi.scd.time: 5
[Parsed_freezedetect_1 @ 000000f8bf9464c0] lavfi.freezedetect.freeze_start: 5.96
[Parsed_freezedetect_1 @ 000000f8bf9464c0] lavfi.freezedetect.freeze_duration: 3.04
[Parsed_freezedetect_1 @ 000000f8bf9464c0] lavfi.freezedetect.freeze_end: 9
[Parsed_scdet_2 @ 000000f8bf9462c0] lavfi.scd.score: 33.678, lavfi.scd.time: 9
[out#0/null @ 000000f8bf9d3b00] video:104KiB audio:0KiB subtitle:0KiB other streams:0KiB global headers:0KiB muxing overhead: unknown
frame=  250 fps=0.0 q=-0.0 Lsize=N/A time=00:00:10.00 bitrate=N/A speed= 124x elapsed=0:00:00.08
`;

// Тот же ffmpeg 9.1 на ролике, который кончается чёрным и замершим кадром: blackdetect закрывает отрезок на конце
// файла сам, freezedetect печатает только начало — конец приходится брать из Duration.
const STDERR_OPEN_TAIL = `  Duration: 00:00:05.00, start: 0.000000, bitrate: 114 kb/s
[Parsed_scdet_2 @ 000000cdfc6c3140] lavfi.scd.score: 40.737, lavfi.scd.time: 2
[Parsed_freezedetect_1 @ 000000cdfc6c1840] lavfi.freezedetect.freeze_start: 2
[Parsed_blackdetect_0 @ 000000cdfc6c2d40] black_start:2 black_end:4.96 black_duration:2.96
`;

describe("parseSignals — разбор вывода ffmpeg на подложенном тексте", () => {
  test("один вывод — все три сигнала: чёрное, замерший кадр, смены сцены", () => {
    const s = parseSignals(STDERR_9_1);
    assert.equal(s.duration_s, 10);
    assert.deepEqual(s.black, [{ start: 4, end: 5, duration: 1 }]);
    assert.deepEqual(s.freeze, [{ start: 5.96, end: 9, duration: 3.04, to_end: false }]);
    assert.deepEqual(s.scenes, [
      { time: 2, score: 32.854 }, { time: 4, score: 40.996 }, { time: 5, score: 41.723 }, { time: 9, score: 33.678 },
    ]);
  });

  test("замерший кадр до конца файла: конца нет в выводе — берётся Duration, отметка to_end", () => {
    const s = parseSignals(STDERR_OPEN_TAIL);
    assert.deepEqual(s.freeze, [{ start: 2, end: 5, duration: 3, to_end: true }]);
    assert.deepEqual(s.black, [{ start: 2, end: 4.96, duration: 2.96 }]);
  });

  test("Duration: N/A и открытый замерший кадр — конец null, а не выдуманное число", () => {
    const s = parseSignals("  Duration: N/A, start: 0.000000\n[freezedetect @ 0x1] lavfi.freezedetect.freeze_start: 1.5\n");
    assert.equal(s.duration_s, null);
    assert.deepEqual(s.freeze, [{ start: 1.5, end: null, duration: null, to_end: true }]);
  });

  test("чистый клип — пустые списки, не undefined", () => {
    const s = parseSignals("  Duration: 00:01:02.50, start: 0.000000\nframe=  10 fps=0.0\n");
    assert.equal(s.duration_s, 62.5);
    assert.deepEqual([s.black, s.freeze, s.scenes], [[], [], []]);
  });
});

describe("signalsArgs — один проход ffmpeg", () => {
  test("один -vf с тремя фильтрами по параметрам, вывод в null, звук и субтитры отброшены", () => {
    const a = signalsArgs("in.mp4", { ...DEFAULTS, black_min_s: 0.7, freeze_min_s: 3, scene_threshold: 12 });
    assert.equal(a.filter((x) => x === "-vf").length, 1);
    const vf = a[a.indexOf("-vf") + 1];
    assert.match(vf, /^blackdetect=d=0\.7:pix_th=0\.1,freezedetect=n=-60dB:d=3,scdet=t=12$/);
    assert.equal(a[a.indexOf("-i") + 1], "in.mp4");
    for (const x of ["-an", "-sn", "-dn", "-nostats"]) assert.ok(a.includes(x), `нет ${x}`);
    assert.deepEqual(a.slice(-3), ["-f", "null", "-"]);
  });
});

describe("paramsFromFlags — пороги из флагов станции", () => {
  test("без флагов — значения по умолчанию", () => {
    assert.deepEqual(paramsFromFlags({}), { ...DEFAULTS });
  });
  test("флаги переводятся в параметры", () => {
    const p = paramsFromFlags({ black: "1", "pix-th": "0.2", freeze: "3", noise: "-50", scene: "20" });
    assert.deepEqual(p, { black_min_s: 1, black_pix_th: 0.2, freeze_min_s: 3, freeze_noise_db: -50, scene_threshold: 20 });
  });
  test("порог вне диапазона или не число — UsageError", () => {
    for (const f of [{ scene: "101" }, { "pix-th": "1.5" }, { freeze: "0" }, { black: "-1" }, { noise: "5" }, { scene: "abc" }]) {
      assert.throws(() => paramsFromFlags(f), UsageError, JSON.stringify(f));
    }
  });
});

describe("clipSignals — sidecar с отпечатком «размер + mtime», повторно не считается", () => {
  let dir, src, calls;
  const fakeRun = (stderr = STDERR_9_1, status = 0) => (args) => { calls.push(args); return { status, stderr }; };
  before(() => { dir = tmp(); });
  after(() => rmSync(dir, { recursive: true, force: true }));

  const fresh = (name) => {
    calls = [];
    src = join(dir, name);
    writeFileSync(src, "не видео: ffmpeg подменён");
    return src;
  };

  test("первый вызов — один проход ffmpeg и sidecar рядом с отпечатком", () => {
    fresh("a.mp4");
    const r = clipSignals(src, { run: fakeRun() });
    assert.equal(calls.length, 1);
    assert.equal(r.cached, false);
    assert.equal(r.path, join(dir, "a.signals.json"));
    assert.equal(sidecarPath(src), r.path);
    const side = JSON.parse(readFileSync(r.path, "utf8"));
    const st = statSync(src);
    assert.equal(side.schema, SCHEMA);
    assert.deepEqual(side.fingerprint, { size: st.size, mtime_ms: st.mtimeMs });
    assert.deepEqual(side.fingerprint, fingerprint(st));
    assert.deepEqual(side.params, { ...DEFAULTS });
    assert.equal(side.black.length, 1);
    assert.equal(side.freeze.length, 1);
    assert.equal(side.scenes.length, 4);
  });

  test("неизменённый файл — ffmpeg не зовётся, ответ из sidecar", () => {
    fresh("b.mp4");
    const first = clipSignals(src, { run: fakeRun() });
    const again = clipSignals(src, { run: fakeRun() });
    assert.equal(calls.length, 1, "второй вызов не должен запускать ffmpeg");
    assert.equal(again.cached, true);
    assert.deepEqual(again.signals, first.signals);
  });

  test("другой mtime при том же размере — пересчёт", () => {
    fresh("c.mp4");
    clipSignals(src, { run: fakeRun() });
    const st = statSync(src);
    utimesSync(src, st.atime, new Date(st.mtimeMs + 10_000));
    const r = clipSignals(src, { run: fakeRun() });
    assert.equal(calls.length, 2);
    assert.equal(r.cached, false);
  });

  test("другой размер при том же mtime — пересчёт", () => {
    fresh("d.mp4");
    // целые секунды: Date в utimes теряет доли миллисекунды, и mtime «возвращался» не тем же числом
    const t = Math.floor(Date.now() / 1000) - 60;
    utimesSync(src, t, t);
    clipSignals(src, { run: fakeRun() });
    const st = statSync(src);
    appendFileSync(src, "x");
    utimesSync(src, t, t);
    assert.equal(statSync(src).mtimeMs, st.mtimeMs, "mtime возвращён — меняется только размер");
    assert.notEqual(statSync(src).size, st.size);
    clipSignals(src, { run: fakeRun() });
    assert.equal(calls.length, 2);
  });

  test("другие пороги — пересчёт (sidecar с чужими порогами — не ответ); --force — пересчёт", () => {
    fresh("e.mp4");
    clipSignals(src, { run: fakeRun() });
    clipSignals(src, { run: fakeRun(), params: { ...DEFAULTS, freeze_min_s: 3 } });
    assert.equal(calls.length, 2);
    clipSignals(src, { run: fakeRun(), params: { ...DEFAULTS, freeze_min_s: 3 } });
    assert.equal(calls.length, 2, "те же новые пороги — из sidecar");
    clipSignals(src, { run: fakeRun(), params: { ...DEFAULTS, freeze_min_s: 3 }, force: true });
    assert.equal(calls.length, 3);
  });

  test("битый sidecar — пересчёт, а не падение", () => {
    fresh("f.mp4");
    writeFileSync(sidecarPath(src), "{не json");
    const r = clipSignals(src, { run: fakeRun() });
    assert.equal(calls.length, 1);
    assert.equal(JSON.parse(readFileSync(r.path, "utf8")).schema, SCHEMA);
  });

  test("ffmpeg упал — SoftError с хвостом вывода, sidecar не пишется", () => {
    fresh("g.mp4");
    assert.throws(() => clipSignals(src, { run: fakeRun("g.mp4: Invalid data found when processing input\n", 1) }),
      (e) => e instanceof SoftError && /Invalid data/.test(e.message));
    assert.ok(!existsSync(sidecarPath(src)));
  });
});

describe("станция clip-signals.mjs — отказы", () => {
  const run = (...args) => spawnSync(process.execPath, [STATION, ...args], { cwd: ROOT, encoding: "utf8", timeout: 30_000 });

  test("без аргументов — UsageError через die(): rc 2, причина и usage, без стека", () => {
    const r = run();
    assert.equal(r.status, EXIT.USAGE);
    assert.match(r.stderr, /нужен путь к видео\nusage: node scripts\/clip-signals\.mjs/);
    assert.doesNotMatch(r.stderr, /^\s+at /m);
  });

  test("незнакомый флаг — отказ, а не тихий порог по умолчанию", () => {
    const r = run("x.mp4", "--treshold", "5");
    assert.equal(r.status, EXIT.USAGE);
    assert.match(r.stderr, /--treshold/);
    assert.match(r.stderr, /usage:/);
  });

  test("нет файла — rc 1 одной строкой", () => {
    const r = run(join(tmpdir(), "vf-signals-нет-такого.mp4"));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /нет файла/);
    assert.doesNotMatch(r.stderr, /^\s+at /m);
  });
});

// Ролик из lavfi: 0–2 testsrc → 2–4 testsrc2 (резкая смена сцены на 2 с, без чёрного и стопа) → 4–5 чёрное →
// 5–6 testsrc2 → 6–9 замерший кадр (tpad clone) → 9–10 testsrc. Чёрное (1 с) короче порога стопа (2 с) —
// стоп-кадром не считается.
const noFfmpeg = needTool("ffmpeg");

function makeSource(path) {
  const v = "s=320x240:r=25";
  return spawnSync("ffmpeg", [
    "-v", "error", "-y", "-filter_complex",
    `testsrc=d=2:${v}[a];testsrc2=d=2:${v}[b];color=c=black:d=1:${v}[c];` +
    `testsrc2=d=1:${v},tpad=stop_mode=clone:stop_duration=3[d];testsrc=d=1:${v}[e];` +
    "[a][b][c][d][e]concat=n=5:v=1:a=0,format=yuv420p[v]",
    "-map", "[v]", "-c:v", "libx264", path,
  ], { encoding: "utf8", timeout: 120_000 });
}

describe("сигналы живьём (ffmpeg, ролик из lavfi 10 с)", { skip: noFfmpeg }, () => {
  let dir, src;
  before(() => {
    dir = tmp();
    src = join(dir, "sig.mp4");
    const r = makeSource(src);
    assert.equal(r.status, 0, r.stderr);
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  const near = (a, b, tol = 0.15) => a !== null && Math.abs(a - b) <= tol;

  test("один проход находит все три: чёрное 4–5, замерший кадр 6–9, смену сцены на 2", () => {
    let passes = 0;
    const r = clipSignals(src, { run: (args) => { passes++; return runFfmpeg(args); } });
    assert.equal(passes, 1, "ровно один проход ffmpeg");
    const s = r.signals;
    assert.ok(s.black.some((b) => near(b.start, 4) && near(b.end, 5)), `чёрное: ${JSON.stringify(s.black)}`);
    assert.ok(s.freeze.some((f) => near(f.start, 6) && near(f.end, 9)), `стоп: ${JSON.stringify(s.freeze)}`);
    assert.ok(s.scenes.some((c) => near(c.time, 2)), `смены сцены: ${JSON.stringify(s.scenes)}`);
    assert.ok(!s.freeze.some((f) => near(f.start, 4)), "чёрная секунда не стоп-кадр при пороге 2 с");
    assert.ok(near(s.duration_s, 10, 0.05));
  });

  test("станция: sidecar рядом, повторный запуск — из sidecar, ffmpeg не зовётся", () => {
    rmSync(sidecarPath(src), { force: true });
    const first = spawnSync(process.execPath, [STATION, src], { cwd: ROOT, encoding: "utf8", timeout: 120_000 });
    assert.equal(first.status, 0, `${first.stdout}${first.stderr}`);
    const side = readFileSync(sidecarPath(src), "utf8");
    assert.match(first.stdout, /чёрное 1/);
    // второй запуск без ffmpeg в PATH: если бы станция пересчитывала, она бы упала
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== "PATH"));
    env.PATH = dirname(process.execPath);
    const second = spawnSync(process.execPath, [STATION, src], { cwd: ROOT, encoding: "utf8", timeout: 30_000, env });
    assert.equal(second.status, 0, `${second.stdout}${second.stderr}`);
    assert.match(second.stdout, /из sidecar/);
    assert.equal(readFileSync(sidecarPath(src), "utf8"), side, "sidecar не переписан");
  });
});
