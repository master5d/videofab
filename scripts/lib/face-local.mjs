import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MeasureError, probeMedia } from "./measure.mjs";

export const DETECTOR_HOME_DEFAULT = join(homedir(), ".video-fab", "face");
const worker = fileURLToPath(new URL("../face-detect.py", import.meta.url));
const versions = new Map();

function diagnostic(stderr) {
  return String(stderr ?? "").split(/\r?\n/).filter((line) => !/\[\s*WARN\b/.test(line)).join("\n").trim().slice(-400);
}

export class FaceDetectorUnavailable extends Error {
  name = "FaceDetectorUnavailable";
  code = "FACE_DETECTOR_UNAVAILABLE";
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

export class FaceDetectorError extends Error {
  name = "FaceDetectorError";
  code = "FACE_DETECTOR_ERROR";
  constructor(reason, stderr) {
    const detail = diagnostic(stderr);
    super(detail ? `${reason}: ${detail}` : reason);
  }
}

function fileInfo(file) {
  const stat = statSync(file, { throwIfNoEntry: false });
  return stat?.isFile() ? stat : undefined;
}

export function faceDetectorStatus({ env = process.env, run = spawnSync } = {}) {
  const unavailable = (reason) => ({ ok: false, reason: reason.replace(/\s*[\r\n]+\s*/g, " ") });
  try {
    const file = env.VF_FACE_TRACK_FILE;
    if (file !== undefined) {
      return fileInfo(file) ? { ok: true, substituted: true, file } : unavailable(`нет файла подмены ${file}`);
    }
    const home = env.VF_FACE_HOME ?? DETECTOR_HOME_DEFAULT;
    const python = env.VF_FACE_PY ?? join(home, "venv", ...(process.platform === "win32"
      ? ["Scripts", "python.exe"] : ["bin", "python"]));
    const model = env.VF_FACE_MODEL ?? join(home, "face_detection_yunet_2023mar.onnx");
    if (env.VF_FACE_PY !== undefined && !/[/\\]/.test(python)) {
      return unavailable(`VF_FACE_PY — не путь к файлу: ${python}`);
    }
    if (!fileInfo(python)) return unavailable(`нет файла Python ${python}`);
    const stat = fileInfo(model);
    if (!stat) return unavailable(`нет файла модели ${model}`);
    if (stat.size < 100_000) {
      const lfs = stat.size <= 1024 && readFileSync(model, "utf8").startsWith("version https://git-lfs.github.com/spec/v1");
      return unavailable(lfs ? `${model}: модель — указатель LFS, не файл` : `${model}: файл модели короче 100 000 байт`);
    }
    if (!versions.has(python)) {
      const result = run(python, ["-c", "import cv2, sys; cv2.FaceDetectorYN; print(cv2.__version__)"],
        { env, encoding: "utf8", timeout: 30_000 });
      const opencv = result.stdout?.trim();
      if (result.status !== 0 || result.error || !opencv) {
        return unavailable(`${python}: не удалось проверить cv2: ${result.error?.message ?? (diagnostic(result.stderr) || `код ${result.status}`)}`);
      }
      versions.set(python, opencv);
    }
    return { ok: true, python, model, opencv: versions.get(python), substituted: false };
  } catch (error) {
    return unavailable(error.message);
  }
}

const finite = Number.isFinite;
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const unit = (value) => finite(value) && value >= 0 && value <= 1;
const validSize = (size) => Array.isArray(size) && size.length === 2 && size.every((n) => Number.isInteger(n) && n > 0);
const validFps = (fps) => finite(fps) && fps > 0 && fps <= 30;

function sampleOf(row, fail, substituted = false) {
  if (!object(row) || !finite(row.t) || row.t < 0 || !Array.isArray(row.faces)) fail("неверный отсчёт");
  const faces = row.faces.map((face) => {
    if (!object(face)) fail("неверная рамка лица");
    const { x1, y1, x2, y2 } = face;
    const score = substituted && face.score === undefined ? 1 : face.score;
    if (![x1, y1, x2, y2, score].every(unit) || x1 >= x2 || y1 >= y2) fail("неверная рамка лица или score");
    return { x1, y1, x2, y2, score };
  });
  return { t: row.t, faces };
}

export function parseTrackOutput(text, { expectedFrames } = {}) {
  const fail = (index, message) => { throw new FaceDetectorError(`строка ${index + 1}: ${message}`); };
  const rows = (text ?? "").replace(/\r?\n$/, "").split(/\r?\n/).map((line, index) => {
    try { return JSON.parse(line); }
    catch { return fail(index, "ожидалась строка JSON"); }
  });
  const meta = rows[0]?.meta;
  if (!object(meta) || typeof meta.detector !== "string" || !meta.detector || !validSize(meta.size)
      || !["fps", "times"].includes(meta.mode) || (meta.mode === "fps" && !validFps(meta.fps))) {
    fail(0, "нет корректной meta");
  }
  const last = rows.length - 1;
  const done = rows[last];
  if (done?.done !== true) fail(rows.length, "нет done");
  const samples = rows.slice(1, last).map((row, index) => sampleOf(row, (reason) => fail(index + 1, reason)));
  if (!samples.length || done.frames !== samples.length || (expectedFrames !== undefined && samples.length !== expectedFrames)) {
    fail(last, `неверное число кадров: получено ${samples.length}, done ${done.frames}`);
  }
  return { detector: meta.detector, ...(meta.mode === "fps" ? { fps: meta.fps } : {}), size: meta.size, samples };
}

export function faceCenterX(face) {
  return (face.x1 + face.x2) / 2;
}

function area(face) {
  return (face.x2 - face.x1) * (face.y2 - face.y1);
}

export function largestFace(faces) {
  return faces.reduce((best, face) => {
    if (!best) return face;
    const order = area(face) - area(best) || face.score - best.score || best.x1 - face.x1;
    return order > 0 ? face : best;
  }, null);
}

function readTrack(file, log) {
  log(`FACE_TRACK: подмена — трек из ${file}, детектор не запускался`);
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (!object(data) || !Array.isArray(data.samples)
        || (data.fps !== undefined && !validFps(data.fps)) || (data.size !== undefined && !validSize(data.size))) {
      throw new Error("ожидался объект трека с samples и необязательными fps, size");
    }
    const samples = data.samples.map((row, index) => sampleOf(row, (reason) => {
      throw new Error(`samples[${index}]: ${reason}`);
    }, true));
    return { detector: "file", fps: data.fps, size: data.size, samples };
  } catch (error) {
    throw new FaceDetectorError(`подложенный трек ${file}: ${error.message}`);
  }
}

function validateOptions(video, width, timeoutMs) {
  if (typeof video !== "string" || !video.trim()) throw new TypeError("video: нужен путь к видео");
  if (!finite(width) || width < 2) throw new TypeError("width: нужна ширина не меньше 2");
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)) {
    throw new TypeError("timeoutMs: нужно положительное целое число");
  }
}

function runDetector(video, args, { width, timeoutMs, env, run, expectedFrames }) {
  const status = faceDetectorStatus({ env, run });
  if (!status.ok) throw new FaceDetectorUnavailable(status.reason);
  let source;
  try {
    source = probeMedia(video, { run: (command, argv, options) => run(command, argv, { ...options, env }) });
  } catch (error) {
    if (!(error instanceof MeasureError)) throw error;
    throw new FaceDetectorError(error.message);
  }
  if (!source.width || !source.height) throw new FaceDetectorError(`ffprobe ${video}: нет видеопотока с размерами`);
  const w = Math.floor(Math.min(width, source.width) / 2) * 2;
  if (!w) throw new FaceDetectorError(`ffprobe ${video}: ширина меньше 2`);
  const h = Math.max(2, Math.round(w * source.height / source.width / 2) * 2);
  let result;
  try {
    result = run(status.python, [worker, "--video", video, "--model", status.model, "--size", `${w}x${h}`, ...args],
      { env, encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 << 20 });
  } catch (error) {
    throw new FaceDetectorError(`детектор лиц: ${error.message}`);
  }
  if (result.error?.code === "ETIMEDOUT") {
    throw new FaceDetectorError(`детектор лиц: таймаут (${timeoutMs} мс)`, result.stderr);
  }
  if (result.error || result.status !== 0) {
    throw new FaceDetectorError(`детектор лиц: ${result.error?.message ?? `код ${result.status}`}`, result.stderr);
  }
  try {
    return parseTrackOutput(result.stdout, { expectedFrames });
  } catch (error) {
    throw new FaceDetectorError(error.message, result.stderr);
  }
}

export function trackFaces(video, {
  start, end, fps = 5, width = 960, timeoutMs, env = process.env, run = spawnSync, log = console.error,
} = {}) {
  validateOptions(video, width, timeoutMs);
  if (!finite(start) || !finite(end) || start < 0 || end <= start) throw new TypeError("нужны 0 <= start < end");
  if (!validFps(fps)) throw new TypeError("fps: нужно 0 < fps <= 30");
  if (env.VF_FACE_TRACK_FILE !== undefined) {
    const track = readTrack(env.VF_FACE_TRACK_FILE, log);
    const samples = track.samples.filter(({ t }) => t >= start && t <= end);
    if (!samples.length) throw new FaceDetectorError(`в подложенном треке нет отсчётов в [${start}, ${end}]`);
    return { ...track, fps: track.fps ?? fps, samples };
  }
  return runDetector(video, ["--fps", String(fps), "--start", String(start), "--end", String(end)], {
    width, timeoutMs: timeoutMs ?? 60_000 + 150 * Math.ceil((end - start) * fps) + 150, env, run,
  });
}

export function probeFaces(video, times, {
  width = 960, timeoutMs, env = process.env, run = spawnSync, log = console.error,
} = {}) {
  validateOptions(video, width, timeoutMs);
  if (!Array.isArray(times) || !times.length || !Array.from(times).every((t) => finite(t) && t >= 0)) {
    throw new TypeError("times: нужен непустой массив неотрицательных времён");
  }
  if (env.VF_FACE_TRACK_FILE !== undefined) {
    const { detector, size, samples } = readTrack(env.VF_FACE_TRACK_FILE, log);
    const selected = times.map((t) => {
      const closest = samples.reduce((best, sample) => (
        !best || Math.abs(sample.t - t) < Math.abs(best.t - t) ? sample : best
      ), null);
      if (!closest || Math.abs(closest.t - t) > 1) {
        throw new FaceDetectorError(`в подложенном треке нет отсчёта у t=${t}`);
      }
      return { t, faces: closest.faces };
    });
    return { detector, size, samples: selected };
  }
  const { detector, size, samples } = runDetector(video, ["--times", times.join(",")], {
    width, timeoutMs: timeoutMs ?? 60_000 + 5_000 * times.length, env, run, expectedFrames: times.length,
  });
  // В протоколе время округлено до миллисекунд, API возвращает исходный запрос.
  return { detector, size, samples: samples.map(({ t, faces }, index) => {
    if (Math.abs(t - times[index]) > 0.000501) {
      throw new FaceDetectorError(`строка ${index + 2}: неверное время отсчёта t=${t}`);
    }
    return { t: times[index], faces };
  }) };
}
