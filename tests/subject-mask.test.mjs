// subject-mask.test.mjs — хук за субъектом: дверь маски (lib/subject-mask.mjs) и живой worker (scripts/subject-mask.py).
// Сквозной случай cut с подложенной маской — в cut-e2e.test.mjs («хук за субъектом»).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { needTool } from "./helpers/need-tool.mjs";
import { hookBehindGraph, renderSubjectMask, subjectMaskStatus, SubjectMaskError } from "../scripts/lib/subject-mask.mjs";

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "vf-mask-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return dir;
}

/** Дом с python и моделью-болванкой: проверку cv2 и сам worker отвечает подложенный run. */
function fakeHome(dir, { modelBytes = 2_000_000 } = {}) {
  const python = join(dir, "python.exe");
  const model = join(dir, "u2net_human_seg.onnx");
  writeFileSync(python, "");
  writeFileSync(model, Buffer.alloc(modelBytes));
  return { VF_FACE_PY: python, VF_MASK_MODEL: model };
}

test("граф: геометрия → хук на основе → человек по маске поверх в окне хука → остальные титры", () => {
  const g = hookBehindGraph({ geo: ["crop=100:100"], hook: "ass=h.ass", after: ["subtitles=s.srt", "ass=c.ass"], maskInput: 2, window: 2.5 });
  assert.equal(g, [
    "[0:v]crop=100:100,split=2[vfbase][vffg]",
    "[vfbase]ass=h.ass[vfbg]",
    "[2:v]format=gray[vfmask]",
    "[vffg]format=yuva420p[vffga]",
    "[vffga][vfmask]alphamerge[vfsubj]",
    "[vfbg][vfsubj]overlay=eof_action=pass:enable='lt(t,2.5)',format=yuv420p,subtitles=s.srt,ass=c.ass[v]",
  ].join(";"));
  assert.match(hookBehindGraph({ hook: "ass=h.ass", maskInput: 1, window: 1 }), /^\[0:v\]null,split.*format=yuv420p,null\[v\]$/);
  assert.throws(() => hookBehindGraph({ hook: "", maskInput: 1, window: 1 }), TypeError);
  assert.throws(() => hookBehindGraph({ hook: "ass=h.ass", maskInput: 0, window: 1 }), TypeError);
  assert.throws(() => hookBehindGraph({ hook: "ass=h.ass", maskInput: 1, window: 0 }), TypeError);
});

test("готовность: подмена, нет python, нет модели, модель-болванка, cv2 не отвечает", (t) => {
  const dir = scratch(t);
  const okRun = () => ({ status: 0, stdout: "5.1.0\n", stderr: "" });
  assert.deepEqual(subjectMaskStatus({ env: { VF_SUBJECT_MASK_FILE: join(dir, "нет.mkv") } }),
    { ok: false, reason: `нет файла подмены маски ${join(dir, "нет.mkv")}` });
  const sub = join(dir, "m.mkv");
  writeFileSync(sub, "x");
  assert.deepEqual(subjectMaskStatus({ env: { VF_SUBJECT_MASK_FILE: sub } }), { ok: true, substituted: true, file: sub });
  assert.match(subjectMaskStatus({ env: { VF_FACE_PY: join(dir, "нет.exe") }, run: okRun }).reason, /нет файла Python/);
  const home = fakeHome(dir);
  assert.match(subjectMaskStatus({ env: { ...home, VF_MASK_MODEL: join(dir, "нет.onnx") }, run: okRun }).reason, /нет файла модели маски/);
  const small = join(dir, "small.onnx");
  writeFileSync(small, "version https://git-lfs.github.com/spec/v1\n");
  assert.match(subjectMaskStatus({ env: { ...home, VF_MASK_MODEL: small }, run: okRun }).reason, /указатель LFS/);
  const other = join(dir, "py2.exe");
  writeFileSync(other, "");
  const broken = subjectMaskStatus({ env: { ...home, VF_FACE_PY: other }, run: () => ({ status: 1, stdout: "", stderr: "No module named cv2\n" }) });
  assert.equal(broken.ok, false);
  assert.match(broken.reason, /cv2\.dnn не проверен: No module named cv2/);
  const ready = subjectMaskStatus({ env: home, run: okRun });
  assert.deepEqual([ready.ok, ready.model, ready.opencv], [true, home.VF_MASK_MODEL, "5.1.0"]);
});

test("worker: аргументы, строка done, отказ и пустой вывод — SubjectMaskError; подмена копирует файл", (t) => {
  const dir = scratch(t);
  const home = fakeHome(dir);
  const calls = [];
  const run = (cmd, args) => {
    calls.push(args);
    if (args[0] === "-c") return { status: 0, stdout: "5.1.0\n" };
    return { status: 0, stdout: '{"done": true, "frames": 63, "size": [1080, 1920], "coverage": 0.21}\n', stderr: "" };
  };
  const out = join(dir, "mask.mkv");
  const got = renderSubjectMask({ source: "src.mp4", start: 1, end: 3.5, vf: ["decimate=cycle=6", "crop=1:1"], size: [1080, 1920], fps: 24.975, out, env: home, run });
  assert.deepEqual(got, { frames: 63, coverage: 0.21, substituted: false });
  const args = calls.at(-1);
  const at = (flag) => args[args.indexOf(flag) + 1];
  assert.match(args[0], /subject-mask\.py$/);
  assert.deepEqual([at("--video"), at("--out"), at("--size"), at("--fps"), at("--start"), at("--end"), at("--vf")],
    ["src.mp4", out, "1080x1920", "24.975", "1", "3.5", "decimate=cycle=6,crop=1:1"]);
  const fail = (result) => () => renderSubjectMask({ source: "s", start: 0, end: 1, size: [2, 2], fps: 25, out, env: home,
    run: (c, a) => (a[0] === "-c" ? { status: 0, stdout: "5\n" } : result) });
  assert.throws(fail({ status: 3, stdout: "", stderr: "ffmpeg чтения окна: код 1\n" }), (e) => e instanceof SubjectMaskError && /код 3: ffmpeg чтения окна/.test(e.message));
  assert.throws(fail({ status: 0, stdout: "мусор\n" }), /нет строки done/);
  assert.throws(fail({ status: null, error: Object.assign(new Error("t"), { code: "ETIMEDOUT" }) }), /таймаут/);
  const sub = join(dir, "given.mkv");
  writeFileSync(sub, "mask");
  assert.deepEqual(renderSubjectMask({ source: "s", start: 0, end: 1, size: [2, 2], fps: 25, out, env: { VF_SUBJECT_MASK_FILE: sub } }),
    { frames: null, coverage: null, substituted: true });
  assert.equal(existsSync(out), true);
});

test("живой worker: человек-силуэт на lavfi даёт маску кадр в кадр", (t) => {
  const status = subjectMaskStatus({ env: { ...process.env, VF_SUBJECT_MASK_FILE: undefined } });
  const why = needTool("ffmpeg") || (status.ok ? false : `маска субъекта — ${status.reason}`);
  if (why) {
    if (process.env.VF_REQUIRE_TOOLS === "1") throw new Error(`VF_REQUIRE_TOOLS=1: ${why}`);
    console.error(`НЕ ПРОВЕРЕНО: ${why} — живой worker пропущен (VF_REQUIRE_TOOLS=1 превратит это в провал)`);
    t.skip(why);
    return;
  }
  const dir = scratch(t);
  const src = join(dir, "src.mp4");
  // серый фон и тёмная «фигура» (голова + плечи) — сеть даёт хоть какую-то маску; проверяется протокол, не качество
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=gray:s=320x240:r=25:d=2",
    "-vf", "drawbox=x=130:y=40:w=60:h=70:color=0x332211:t=fill,drawbox=x=90:y=110:w=140:h=130:color=0x111111:t=fill",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", src], { encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  const out = join(dir, "mask.mkv");
  const got = renderSubjectMask({ source: src, start: 0, end: 1, size: [160, 120], fps: 25, vf: ["scale=160:120"], out,
    env: { ...process.env, VF_SUBJECT_MASK_FILE: undefined } });
  assert.equal(got.frames, 25);
  assert.ok(got.coverage >= 0 && got.coverage <= 1);
  const p = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries",
    "stream=width,height,pix_fmt,nb_read_frames", "-of", "json", out], { encoding: "utf8", timeout: 30_000 });
  const [s] = JSON.parse(p.stdout).streams;
  assert.deepEqual([s.width, s.height, s.pix_fmt, Number(s.nb_read_frames)], [160, 120, "gray", 25]);
});
