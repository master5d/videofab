import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { firstTool, needTool, needFaceDetector } from "./helpers/need-tool.mjs";
import { FaceDetectorError, FaceDetectorUnavailable, faceDetectorStatus, faceCenterX, largestFace, parseTrackOutput, probeFaces, trackFaces } from "../scripts/lib/face-local.mjs";
import { FACE_FIXTURE_TRUTH, stillFaceVideo, movingFaceVideo } from "./helpers/face-video.mjs";

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "vf-face-"));
  // Windows: ffmpeg и Python отпускают каталог не мгновенно (EPERM после теста про таймаут), поэтому повторы
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return dir;
}
const box = { x1: 0, y1: 0, x2: 0.25, y2: 0.25, score: 0.7 };
const meta = { meta: { detector: "yunet-2023mar", size: [640, 480], mode: "fps", fps: 5 } };
const frame = { t: 0, faces: [box] };
const done = { done: true, frames: 1 };
const lines = (...rows) => rows.map((row) => JSON.stringify(row)).join("\n");

test("протокол кадров", () => {
  assert.deepEqual(parseTrackOutput(lines(meta, frame, done)).samples, [frame]);
  assert.deepEqual(parseTrackOutput(lines(meta, { t: 0, faces: [] }, done)).samples, [{ t: 0, faces: [] }]);
  for (const input of ["", lines(meta) + "\n{", lines(frame, done), lines(meta, frame),
    lines(meta, frame, { ...done, frames: 2 }),
    ...[{ x1: 0.5 }, { x2: 1.1 }, { score: "0.9" }].map((patch) =>
      lines(meta, { t: 0, faces: [{ ...box, ...patch }] }, done))]) {
    assert.throws(() => parseTrackOutput(input), { code: "FACE_DETECTOR_ERROR", message: /строк/ });
  }
  assert.throws(() => parseTrackOutput(lines(meta, frame, done), { expectedFrames: 2 }), FaceDetectorError);
});

test("выбор лица: площадь, оценка, левый край", () => {
  const right = { ...box, x1: 0.5, x2: 0.75 };
  const better = { ...right, score: 0.9 };
  const bigger = { ...box, y2: 0.5, score: 0.6 };
  assert.equal(largestFace([better, bigger]), bigger);
  assert.equal(largestFace([box, better]), better);
  assert.equal(largestFace([right, box]), box);
  assert.equal(largestFace([]), null);
  assert.equal(faceCenterX(box), 0.125);
});

const python = firstTool(["python", "python3"]);
const skipPython = needTool(python ?? "python", ["--version"]);
const env = { ...process.env };
delete env.VF_FACE_TRACK_FILE;

function fakeDetector(t) {
  const dir = scratch(t);
  const pythonPath = join(dir, "py");
  const model = join(dir, "model.onnx");
  writeFileSync(pythonPath, "");
  writeFileSync(model, Buffer.alloc(100_000));
  return { VF_FACE_PY: pythonPath, VF_FACE_MODEL: model };
}

test("FaceDetectorError принимает отсутствующий stderr", () => {
  for (const stderr of [null, undefined]) {
    assert.equal(new FaceDetectorError("причина", stderr).message, "причина");
  }
  assert.equal(new FaceDetectorError("причина", Buffer.from("сбой")).message, "причина: сбой");
});

test("недоступность cv2 сохраняет код выхода при stderr null", (t) => {
  const status = faceDetectorStatus({
    env: fakeDetector(t),
    run: () => ({ status: 1, stdout: "", stderr: null }),
  });
  assert.equal(status.ok, false);
  assert.match(status.reason, /не удалось проверить cv2.*код 1/);
  assert.doesNotMatch(status.reason, /Cannot read/);
});

test("FaceDetectorError удаляет предупреждения OpenCV", () => {
  const warning = "[ WARN:0@0.012] global loader.cpp (xxx) cv::wrongThing";
  assert.equal(new FaceDetectorError("причина", `первая строка\n${warning}\r\nнастоящая ошибка`).message,
    "причина: первая строка\nнастоящая ошибка");
  assert.equal(new FaceDetectorError("причина", `${warning}\r\n${warning}`).message, "причина");
});

test("FaceDetectorError сохраняет последние 400 знаков stderr", () => {
  const tail = "b".repeat(400);
  assert.equal(new FaceDetectorError("причина", "a".repeat(600) + tail).message, `причина: ${tail}`);
});

test("успешная проверка cv2 кэшируется по пути Python", (t) => {
  let calls = 0;
  const options = {
    env: fakeDetector(t),
    run: () => {
      calls++;
      return { status: 0, stdout: "4.10.0\n", stderr: "" };
    },
  };
  for (let i = 0; i < 2; i++) {
    const status = faceDetectorStatus(options);
    assert.equal(status.ok, true);
    assert.equal(status.opencv, "4.10.0");
  }
  assert.equal(calls, 1);
});

test("неуспешная проверка cv2 повторяется", (t) => {
  let calls = 0;
  const options = {
    env: fakeDetector(t),
    run: () => ++calls === 1
      ? { status: 1, stdout: "", stderr: "" }
      : { status: 0, stdout: "4.10.0\n", stderr: "" },
  };
  assert.equal(faceDetectorStatus(options).ok, false);
  const status = faceDetectorStatus(options);
  assert.equal(status.ok, true);
  assert.equal(status.opencv, "4.10.0");
  assert.equal(calls, 2);
});

test("короткая модель без заголовка LFS отклоняется до запуска Python", (t) => {
  const env = fakeDetector(t);
  for (const content of [Buffer.alloc(50_000), "привет"]) {
    writeFileSync(env.VF_FACE_MODEL, content);
    const status = faceDetectorStatus({ env, run: () => assert.fail("Python запущен") });
    assert.equal(status.ok, false);
    assert.match(status.reason, /короче 100 000 байт/);
    assert.doesNotMatch(status.reason, /LFS/);
  }
});

test("причины недоступности", (t) => {
  const dir = scratch(t);
  const model = join(dir, "model.onnx");
  const env = { VF_FACE_HOME: dir, VF_FACE_MODEL: model };
  assert.match(faceDetectorStatus({ env }).reason, /python/i);
  assert.match(faceDetectorStatus({ env: { ...env, VF_FACE_PY: "python" } }).reason, /не путь к файлу/);
  env.VF_FACE_PY = process.execPath;
  assert.ok(faceDetectorStatus({ env }).reason.includes(model));
  writeFileSync(model, "version https://git-lfs.github.com/spec/v1".padEnd(130));
  assert.match(faceDetectorStatus({ env }).reason, /указатель LFS/);
  assert.throws(() => trackFaces("absent", { start: 0, end: 1, env }), FaceDetectorUnavailable);
});

test("системный Python без cv2", { skip: skipPython }, (t) => {
  const result = spawnSync(python, ["-c", "import sys; print(sys.executable)"], { encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
  const model = join(scratch(t), "model.onnx");
  writeFileSync(model, Buffer.alloc(100_000));
  const status = faceDetectorStatus({ env: { ...env, VF_FACE_PY: result.stdout.trim(), VF_FACE_MODEL: model } });
  assert.equal(status.ok, false);
  assert.match(status.reason, /cv2/);
});

test("файл подмены и приоритет аргументов", (t) => {
  const file = join(scratch(t), "track.json");
  const env = { VF_FACE_TRACK_FILE: file };
  const run = () => assert.fail("процесс при подмене");
  const messages = [];
  const options = { env, run, log: (message) => messages.push(message) };
  for (const range of [{ start: 1, end: 1 }, { start: 0, end: 1, fps: 0 }, { start: 0, end: 1, fps: 31 }]) {
    assert.throws(() => trackFaces("unused", { ...options, ...range }), TypeError);
  }
  assert.throws(() => probeFaces("unused", [], options), TypeError);
  assert.equal(faceDetectorStatus({ env, run }).ok, false);
  writeFileSync(file, JSON.stringify({ fps: 5, size: [640, 480], samples: [frame, { t: 2, faces: [] }] }));
  assert.deepEqual(faceDetectorStatus({ env, run }), { ok: true, substituted: true, file });
  assert.deepEqual(trackFaces("unused", { ...options, start: 0, end: 2 }), {
    detector: "file", fps: 5, size: [640, 480], samples: [frame, { t: 2, faces: [] }],
  });
  assert.equal(messages[0], `FACE_TRACK: подмена — трек из ${file}, детектор не запускался`);
  assert.deepEqual(probeFaces("unused", [2.2, 0.3], options).samples, [{ t: 2.2, faces: [] }, { ...frame, t: 0.3 }]);
  assert.throws(() => probeFaces("unused", [4], options), /нет отсчёта у t=4/);
  assert.throws(() => trackFaces("unused", { ...options, start: 3, end: 4 }), FaceDetectorError);
  for (const bad of ["{", lines({ samples: [{ t: 0, faces: [{ ...box, y2: 0 }] }] })]) {
    writeFileSync(file, bad);
    assert.throws(() => probeFaces("unused", [0], options), FaceDetectorError);
  }
  writeFileSync(file, lines({ samples: [{ t: 0, faces: [{ x1: 0, y1: 0, x2: 1, y2: 1 }] }] }));
  assert.equal(probeFaces("unused", [0], options).samples[0].faces[0].score, 1);
});

const skipReal = [needFaceDetector(), needTool("ffmpeg"), needTool("ffprobe")].find(Boolean) ?? false;
function near(actual, expected, tolerance) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} вне ${expected} ± ${tolerance}`);
}
function pattern(dir, seconds) {
  const file = join(dir, "pattern.mp4");
  const result = spawnSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i",
    "testsrc2=s=640x480:r=25", "-t", String(seconds), "-c:v", "libx264", "-preset", "ultrafast", file],
  { encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return file;
}

test("YuNet: неподвижное лицо, дробное окно и пустой кадр", { skip: skipReal }, (t) => {
  const dir = scratch(t);
  const file = stillFaceVideo(dir, { seconds: 3 });
  for (const width of [960, 320]) {
    const track = trackFaces(file, { env, start: 0.3, end: 1.9, fps: 5, width });
    assert.deepEqual(track.size, width === 320 ? [320, 240] : [640, 480]);
    assert.ok(track.samples.length > 0);
    track.samples.forEach(({ t, faces }, k) => {
      near(t, 0.3 + k / 5, 1e-9);
      assert.equal(faces.length, 1);
      for (const key of ["x1", "y1", "x2", "y2", "score"]) {
        near(faces[0][key], FACE_FIXTURE_TRUTH[key], FACE_FIXTURE_TRUTH[key === "score" ? "score_tol" : "tol"]);
      }
    });
  }
  const empty = trackFaces(pattern(dir, 2), { env, start: 0, end: 2 });
  assert.ok(empty.samples.length > 0);
  assert.ok(empty.samples.every(({ faces }) => faces.length === 0));
});

test("YuNet: движение и выборочные времена", { skip: skipReal }, (t) => {
  const { file, truth } = movingFaceVideo(scratch(t));
  const { samples } = trackFaces(file, { env, start: 0, end: 6 });
  assert.ok(samples.length > 0);
  const found = samples.filter(({ faces }) => faces.length === 1);
  assert.ok(found.length >= samples.length * 0.8);
  let previous = 0;
  for (const { t, faces } of found) {
    const cx = faceCenterX(faces[0]);
    near(cx, truth(t).cx, 0.04);
    assert.ok(cx >= previous - 0.03);
    previous = cx;
  }
  const times = [4.4, 0.2, 5.4, 2.2];
  const probed = probeFaces(file, times, { env });
  assert.deepEqual(probed.samples.map(({ t }) => t), times);
  for (const { t, faces } of probed.samples) {
    assert.equal(faces.length, 1);
    near(faceCenterX(faces[0]), truth(t).cx, 0.04);
  }
});

test("YuNet: коды рабочего процесса и ошибки обёртки", { skip: skipReal }, (t) => {
  const dir = scratch(t);
  const file = stillFaceVideo(dir);
  const absent = join(dir, "absent.mp4");
  const invalid = join(dir, "invalid.txt");
  writeFileSync(invalid, "не видео");
  const options = { env, start: 0, end: 1 };
  for (const input of [absent, invalid]) {
    assert.throws(() => trackFaces(input, options), { name: "FaceDetectorError", message: /ffprobe/ });
  }
  assert.throws(() => trackFaces(file, { ...options, timeoutMs: 1 }), { name: "FaceDetectorError", message: /таймаут/ });
  const { python, model } = faceDetectorStatus({ env });
  const script = fileURLToPath(new URL("../scripts/face-detect.py", import.meta.url));
  const args = (video, weights, time) => ["--video", video, "--model", weights, "--size", "640x480", "--times", time];
  for (const [argv, code, reason] of [
    [[], 2, /--video/], [args(file, absent, "0"), 4, /модел/i], [args(absent, model, "0"), 3, /t=0/],
    [args(file, model, "9"), 3, /t=9/],
  ]) {
    const result = spawnSync(python, [script, ...argv], { encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, code, result.stderr);
    assert.match(result.stderr, reason);
    assert.doesNotMatch(result.stdout, /"done"/);
  }
  const run = (command, argv, options) => {
    const result = spawnSync(command, argv, options);
    if (argv[0] === script) result.stderr += "\n[ WARN:0] OpenCV: setPreferableTarget\n";
    return result;
  };
  assert.ok(trackFaces(file, { ...options, run }).samples.length > 0);
});

test("YuNet: ffmpeg выходит после таймаута Python", { skip: skipReal }, async (t) => {
  const file = pattern(scratch(t), 120);
  let stdout;
  const run = (command, argv, options) => {
    const result = spawnSync(command, argv, options);
    if (argv.includes("--fps")) stdout = result.stdout;
    return result;
  };
  assert.throws(() => trackFaces(file, { env, run, start: 0, end: 120, fps: 25, timeoutMs: 5000 }),
    { name: "FaceDetectorError", message: /таймаут/ });
  const pid = JSON.parse(stdout.split("\n")[0]).meta.ffmpeg_pid;
  assert.ok(Number.isInteger(pid) && pid > 0);
  const deadline = Date.now() + 10_000;
  do {
    try { process.kill(pid, 0); }
    catch (error) {
      assert.equal(error.code, "ESRCH");
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(`ffmpeg PID ${pid} жив после таймаута`);
});
