import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { needTool } from "./helpers/need-tool.mjs";
import { CADENCE, CadenceError, analyzeCadence, cadenceWindows, decimateFilter, decimatedFps, findDups, frameDiffs, probeCadence } from "../scripts/lib/cadence.mjs";

// Ряд разниц кадров: движение вокруг 1 (с шумом), повтор каждого period-го кадра — почти ноль.
function series(n, { period = 6, phase = 0, dup = 0.05, motion = 1, breaks = [] } = {}) {
  let shift = 0;
  return Array.from({ length: n }, (_, i) => {
    if (breaks.includes(i)) shift++;
    const noise = 1 + 0.3 * Math.sin(i * 1.7);
    return (i - phase - shift) % period === 0 ? dup : motion * noise;
  });
}

test("повтор находится по сравнению с соседями, а не по порогу", () => {
  const found = findDups(series(60));
  assert.deepEqual(found.map((i) => i % 6), found.map(() => 0));
  assert.ok(found.length >= 8);
  // в покое разница мала у всех кадров — повтор от покоя не отличить, ничего не найдено
  assert.deepEqual(findDups(series(60, { motion: 0.1, dup: 0.01 })), []);
  // движение без повторов
  assert.deepEqual(findDups(Array.from({ length: 60 }, (_, i) => 1 + 0.3 * Math.sin(i))), []);
});

test("ритм «5+1»: повторы через равные интервалы в шесть кадров — да, даже со стыками фазы", () => {
  const clean = analyzeCadence([series(180), series(180), series(180), series(180)]);
  assert.equal(clean.pulldown, true);
  assert.equal(clean.aligned, 1);
  assert.equal(clean.cycle, 6);
  const broken = analyzeCadence([series(180, { breaks: [100] }), series(180, { breaks: [60] }), series(180), series(180, { phase: 2 })]);
  assert.equal(broken.pulldown, true, JSON.stringify(broken));
  assert.ok(broken.aligned >= CADENCE.min_aligned && broken.aligned < 1);
});

test("случайные паузы в движении ритма не дают", () => {
  // интервалы 7, 5, 8, 4, 9, 11 — не кратны шести
  const gaps = [7, 5, 8, 4, 9, 11];
  const w = Array.from({ length: 180 }, () => 1.2);
  let at = 3, k = 0;
  while (at < w.length) { w[at] = 0.04; at += gaps[k++ % gaps.length]; }
  const res = analyzeCadence([w, w, w, w]);
  assert.ok(res.dups >= CADENCE.min_dups, "посылка: повторов достаточно, не хватает периодичности");
  assert.equal(res.pulldown, false, JSON.stringify(res));
  assert.ok(res.aligned < CADENCE.min_aligned);
});

test("мало повторов — судить не по чему", () => {
  const res = analyzeCadence([series(30)]);
  assert.ok(res.dups < CADENCE.min_dups);
  assert.equal(res.pulldown, false);
  assert.equal(analyzeCadence([]).pulldown, false);
  assert.equal(analyzeCadence([[]]).aligned, null);
});

test("окна замера: короткий исходник целиком, длинный — четыре куска в пределах записи", () => {
  assert.deepEqual(cadenceWindows(6), [{ start: 0, seconds: 6 }]);
  assert.deepEqual(cadenceWindows(0), []);
  const w = cadenceWindows(180);
  assert.equal(w.length, CADENCE.windows);
  assert.deepEqual(w.map((x) => x.start), [19.5, 64.5, 109.5, 154.5]);
  for (const { start, seconds } of cadenceWindows(10)) assert.ok(start >= 0 && start + seconds <= 10);
  assert.equal(cadenceWindows(10).length, CADENCE.windows);
});

test("выходной fps и фильтр", () => {
  assert.ok(Math.abs(decimatedFps(30000 / 1001) - 25000 / 1001) < 1e-9);
  assert.equal(decimateFilter(), "decimate=cycle=6");
  assert.equal(decimateFilter(5), "decimate=cycle=5");
});

test("ffmpeg не ответил — CadenceError с причиной, а не тихое «ритма нет»", () => {
  assert.throws(() => frameDiffs("x.mp4", { start: 0, seconds: 1 }, { run: () => ({ status: 1, stderr: "Invalid data found\n" }) }),
    (e) => e instanceof CadenceError && /exit 1 Invalid data found/.test(e.message));
  assert.throws(() => probeCadence("x.mp4", 5, { run: () => ({ error: new Error("spawn ffmpeg ENOENT") }) }),
    (e) => e instanceof CadenceError && /ENOENT/.test(e.message));
  const rows = "frame:0 pts:0\nlavfi.signalstats.YAVG=1.5\nframe:1 pts:1\nlavfi.signalstats.YAVG=0.25\n";
  assert.deepEqual(frameDiffs("x.mp4", { start: 0, seconds: 1 }, { run: () => ({ status: 0, stdout: rows }) }), [1.5, 0.25]);
});

describe("замер настоящим ffmpeg на lavfi-исходниках", { skip: needTool("ffmpeg") }, () => {
  let root;
  before(() => { root = mkdtempSync(join(tmpdir(), "vf-cadence-")); });
  after(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  // testsrc2 живёт непрерывным движением: у честных 29,97 нет ни одного повтора; fps=30000/1001 над 25 к/с даёт «5+1»
  function make(name, rate, vf) {
    const file = join(root, name);
    const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=duration=20:size=640x360:rate=${rate}`,
      ...(vf ? ["-vf", vf] : []), "-c:v", "libx264", "-crf", "20", "-pix_fmt", "yuv420p", file], { encoding: "utf8", timeout: 60000 });
    assert.equal(r.status, 0, r.stderr);
    return file;
  }

  test("25 → 29,97 повтором — «5+1», честные 29,97 — нет, и то и другое на 20 с и на 5 с", () => {
    const pulled = make("pulled.mp4", 25, "fps=30000/1001");
    const plain = make("plain.mp4", "30000/1001");
    const yes = probeCadence(pulled, 20);
    assert.equal(yes.pulldown, true, JSON.stringify(yes));
    assert.ok(yes.aligned >= 0.9, JSON.stringify(yes));
    const no = probeCadence(plain, 20);
    assert.equal(no.pulldown, false, JSON.stringify(no));
    assert.equal(no.dups, 0);
    assert.equal(probeCadence(pulled, 5).pulldown, true, "короткий исходник — одно окно целиком");
  });

  test("после decimate=cycle=6 повторов в файле нет, а fps — 25000/1001", () => {
    const pulled = make("pulled2.mp4", 25, "fps=30000/1001");
    const out = join(root, "decimated.mp4");
    const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-i", pulled, "-vf", decimateFilter(), "-c:v", "libx264", "-crf", "20", "-pix_fmt", "yuv420p", out],
      { encoding: "utf8", timeout: 60000 });
    assert.equal(r.status, 0, r.stderr);
    const before = probeCadence(pulled, 20);
    const after = probeCadence(out, 20);
    assert.equal(after.pulldown, false, JSON.stringify(after));
    // на стыке фазы (29,97 / 25 — не ровно 1,2) в шести кадрах бывает два повтора, decimate убирает один: остаток единицы, не сотня
    assert.ok(before.dups >= 50 && after.dups <= 2, `повторов было ${before.dups}, стало ${after.dups}`);
    const p = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=avg_frame_rate", "-of", "csv=p=0", out], { encoding: "utf8" });
    assert.equal(p.stdout.trim(), "25000/1001");
  });
});
