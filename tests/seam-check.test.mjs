import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { needTool } from "./helpers/need-tool.mjs";
import { graphDuration } from "../scripts/lib/jumpcut-graph.mjs";
import { rangeLayout } from "../scripts/lib/frames.mjs";
import { findSeamIssues, padLadder, seamTimes, seamWindows } from "../scripts/lib/seam-check.mjs";

const station = fileURLToPath(new URL("../scripts/tighten.mjs", import.meta.url));
const media = needTool("ffmpeg") || needTool("ffprobe");
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test("швы учитывают фактический нахлёст и вставки, окна обрезаются по длине", () => {
  const keep = [[0, 0.15], [1, 2], [3, 5]];
  for (const [seam, first, last] of [["none", 0.15, 1.15], ["xfade", 0.09, 0.99], ["morph", 0.31, 1.47]]) {
    const options = { seam, fps: 25 };
    const times = seamTimes(keep, options);
    assert.equal(times.length, 2);
    close(times[0], first);
    close(times[1], last);
    close(times[1] + 2, graphDuration(keep, options));
  }
  assert.deepEqual(seamWindows([0.5, 4.5], 5), [
    { index: 1, t: 0.5, from: 0, to: 2 },
    { index: 2, t: 4.5, from: 3, to: 5 },
  ]);
  assert.deepEqual(padLadder(80), [80, 140, 200]);
  assert.deepEqual(padLadder(200), [200, 200, 200]);
});

test("RMS сравнивается на пороге, тишина ограничивается снизу, слово и чёрное проверяются вокруг шва", () => {
  const windows = seamWindows([1], 2);
  const keep = [[0, 1], [2, 3]];
  const issueKinds = (args) => findSeamIssues({ windows, keep, ...args }).map(({ kind }) => kind);
  const levels = (before, after) => [{ from: 0.95, to: 1, db: before }, { from: 1, to: 1.05, db: after }];
  assert.deepEqual(issueKinds({ levels: levels(-70, -58) }), ["loudness_jump"]);
  assert.deepEqual(issueKinds({ levels: levels(-70, -58.01) }), []);
  assert.deepEqual(issueKinds({ levels: levels(-Infinity, -90) }), []);
  assert.deepEqual(issueKinds({ words: [{ word: "слово", start: 0.9, end: 2.1 }] }), ["word_cut"]);
  assert.deepEqual(issueKinds({ words: [{ word: "слово", start: 0.5, end: 1 }] }), []);
  assert.deepEqual(issueKinds({ signals: { black: [
    { start: 0.80, end: 0.88, duration: 0.08 },
    { start: 0.96, end: 1, duration: 0.04 },
    { start: 1.16, end: 1.24, duration: 0.08 },
  ] }, fps: 25 }), ["frame_flash"]);
});

function videoWithTail(t, tail) {
  const dir = mkdtempSync(join(tmpdir(), "vf-seams-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const video = join(dir, "source.mp4");
  const result = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x96:r=25:d=6",
    "-f", "lavfi", "-i", `aevalsrc=if(lt(t\\,${1 + tail})+gte(t\\,4)\\,0.5*sin(2*PI*440*t)\\,0):s=48000:d=6`,
    "-c:v", "libx264", "-c:a", "aac", video], { encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
  const words = join(dir, "words.json"), edl = join(dir, "edl.json"), trace = join(dir, "calls.txt");
  writeFileSync(words, JSON.stringify({ words: [{ word: "тон", start: 0, end: 1 }] }));
  writeFileSync(edl, JSON.stringify([{ source: video, start: 1, end: 3, beat: 1, quote: "", reason: "дубль" }]));
  const preload = join(dir, "count.cjs");
  writeFileSync(preload, `
    const cp = require("node:child_process");
    const { appendFileSync } = require("node:fs");
    const original = cp.spawnSync;
    cp.spawnSync = (tool, args, options) => {
      if (tool === "ffmpeg") appendFileSync(${JSON.stringify(trace)},
        (args.includes("-/filter_complex") ? "render" : "ffmpeg") + "\\n");
      return original(tool, args, options);
    };
    require("node:module").syncBuiltinESMExports();
  `);
  const run = (...flags) => {
    rmSync(trace, { force: true });
    const result = spawnSync(process.execPath, ["--require", preload, station, video, "--words", words, "--edl", edl, ...flags],
      { encoding: "utf8", timeout: 90_000 });
    assert.ifError(result.error);
    return { ...result, calls: existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n") : [] };
  };
  return { dir, edl, run };
}

test("tighten уводит рез с хвоста тона в тишину", { skip: media }, (t) => {
  // Поле 200 мс ставит рез на 1.2 с, замер RMS берёт 50 мс до него. Тон кончается на 1.11 с, а не на 1.15: AAC размазывает
  // конец тона до 30 мс, и на границе окна уровень решал кодировщик (−65 дБ у ffmpeg 9.1, −55.9 дБ у 8.0.1 — порог −58).
  const { dir, run } = videoWithTail(t, 0.11);
  const result = run("--seam-check", "--json");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout).seam_check;
  assert.equal(JSON.parse(result.stdout).edl[0].start, 1.2);
  assert.ok(report.passes[0].issues.some(({ kind }) => kind === "loudness_jump"));
  assert.deepEqual(report.passes.at(-1).issues, []);
  assert.deepEqual(report.remaining, []);
  assert.ok(report.passes.length >= 2 && report.passes.length <= 3);
  assert.equal(result.calls.filter((call) => call === "render").length, report.passes.length);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "source.tighten.seams.json"), "utf8")), report);
  assert.ok(existsSync(join(dir, "source.tighten.signals.json")));
});

test("длинный хвост оставляет владельцу PNG и код 4 после ровно трёх рендеров", { skip: media }, (t) => {
  const { dir, run } = videoWithTail(t, 0.4);
  const result = run("--seam-check", "--json");
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(result.stderr, /SEAM: шов 1 .*loudness_jump.*source\.tighten\.seam-01\.png/);
  const report = JSON.parse(result.stdout).seam_check;
  assert.deepEqual(report.passes.map(({ pads_ms }) => pads_ms), [[80], [140], [200]]);
  assert.equal(result.calls.filter((call) => call === "render").length, 3);
  assert.equal(report.remaining.length, 1);
  assert.equal(report.remaining[0].index, 1);
  const png = join(dir, "source.tighten.seam-01.png");
  assert.equal(report.remaining[0].picture, png);
  const header = readFileSync(png);
  const { width, height } = rangeLayout({ aspect: 160 / 96 });
  assert.equal(header.toString("ascii", 1, 4), "PNG");
  assert.equal(header.readUInt32BE(16), width);
  assert.equal(header.readUInt32BE(20), height);
  assert.ok(existsSync(join(dir, "source.tighten.mp4")));
  assert.equal(JSON.parse(readFileSync(join(dir, "source.tighten.json"), "utf8")).seam_check, undefined);
  const capped = run("--seam-check", "--pad", "200");
  assert.equal(capped.status, 4, capped.stderr);
  assert.equal(capped.calls.filter((call) => call === "render").length, 1);
});

test("у составного шва растут поля обоих вырезов, у чистого шва поле остаётся прежним", { skip: media }, (t) => {
  const { dir, edl, run } = videoWithTail(t, 0.4);
  const [cut] = JSON.parse(readFileSync(edl, "utf8"));
  writeFileSync(edl, JSON.stringify([
    { ...cut, end: 2 },
    { ...cut, start: 2, beat: 2 },
    { ...cut, start: 4.8, end: 5.2, beat: 3 },
  ]));
  const result = run("--seam-check", "--json");
  assert.equal(result.status, 4, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout).seam_check;
  assert.deepEqual(report.passes.map(({ pads_ms }) => pads_ms), [[80, 80, 80], [140, 140, 80], [200, 200, 80]]);
  assert.deepEqual(report.remaining.map(({ index }) => index), [1]);
  assert.ok(!existsSync(join(dir, "source.tighten.seam-02.png")));
});

test("план не зовёт ffmpeg, пустой EDL не рендерится, без флага прежний вывод", { skip: media }, (t) => {
  const { dir, edl, run } = videoWithTail(t, 0.4);
  const before = readdirSync(dir);
  const dry = run("--seam-check", "--dry-run", "--json");
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.deepEqual(dry.calls, []);
  assert.deepEqual(readdirSync(dir), before);
  assert.deepEqual(JSON.parse(dry.stdout).seam_check, { max_passes: 3, half_s: 1.5, times: [1.08] });
  const normal = run();
  assert.equal(normal.status, 0, normal.stderr);
  assert.equal(normal.stdout.trim(), `OK ${join(dir, "source.tighten.mp4")} · 4.08 с`);
  assert.equal(normal.calls.filter((call) => call === "render").length, 1);
  assert.ok(!existsSync(join(dir, "source.tighten.seams.json")));
  writeFileSync(edl, "[]");
  const empty = run("--seam-check");
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /швов нет/);
  assert.deepEqual(empty.calls, []);
});
