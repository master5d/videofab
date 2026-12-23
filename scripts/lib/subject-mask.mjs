// subject-mask.mjs — хук-титр за субъектом.
// Маска человека в окне хука строится локально: scripts/subject-mask.py (U2-Net human seg через OpenCV DNN) в venv
// детектора лиц (тот же каталог, что у lib/face-local.mjs). Рендер cut кладёт поверх кадра с хуком
// того же человека по маске — хук оказывается между фоном и человеком; субтитры и призыв остаются сверху.
// Шов VF_SUBJECT_MASK_FILE — готовое видео маски вместо сети (стенд e2e, ручная маска); сеть тогда не запускается.
import { spawnSync } from "node:child_process";
import { copyFileSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DETECTOR_HOME_DEFAULT } from "./face-local.mjs";

export const MASK_MODEL_FILE = "u2net_human_seg.onnx";
const worker = fileURLToPath(new URL("../subject-mask.py", import.meta.url));
const checked = new Map();

const fileInfo = (file) => {
  const stat = statSync(file, { throwIfNoEntry: false });
  return stat?.isFile() ? stat : undefined;
};
const oneLine = (text) => String(text ?? "").replace(/\s*[\r\n]+\s*/g, " ").trim().slice(-400);

export class SubjectMaskError extends Error {
  name = "SubjectMaskError";
  code = "SUBJECT_MASK_ERROR";
}

/** Готова ли маска: {ok, python, model} | {ok, substituted, file} | {ok:false, reason}. Проверка cv2.dnn — один раз на python. */
export function subjectMaskStatus({ env = process.env, run = spawnSync } = {}) {
  const unavailable = (reason) => ({ ok: false, reason: oneLine(reason) });
  const file = env.VF_SUBJECT_MASK_FILE;
  if (file !== undefined) {
    return fileInfo(file) ? { ok: true, substituted: true, file } : unavailable(`нет файла подмены маски ${file}`);
  }
  const home = env.VF_FACE_HOME ?? DETECTOR_HOME_DEFAULT;
  const python = env.VF_FACE_PY ?? join(home, "venv", ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]));
  const model = env.VF_MASK_MODEL ?? join(home, MASK_MODEL_FILE);
  if (!fileInfo(python)) return unavailable(`нет файла Python ${python}`);
  const stat = fileInfo(model);
  if (!stat) return unavailable(`нет файла модели маски ${model}`);
  if (stat.size < 1_000_000) {
    const lfs = stat.size <= 1024 && readFileSync(model, "utf8").startsWith("version https://git-lfs.github.com/spec/v1");
    return unavailable(lfs ? `${model}: модель — указатель LFS, не файл` : `${model}: файл модели короче 1 000 000 байт`);
  }
  if (!checked.has(python)) {
    const r = run(python, ["-c", "import cv2, numpy; cv2.dnn.readNetFromONNX; print(cv2.__version__)"], { env, encoding: "utf8", timeout: 30_000 });
    if (r.status !== 0 || r.error || !r.stdout?.trim()) {
      return unavailable(`${python}: cv2.dnn не проверен: ${r.error?.message ?? (oneLine(r.stderr) || `код ${r.status}`)}`);
    }
    checked.set(python, r.stdout.trim());
  }
  return { ok: true, python, model, opencv: checked.get(python), substituted: false };
}

/**
 * Видео маски окна хука → out (ffv1, gray). source/start/end — как у рендера клипа (-ss/-to), vf — цепочка геометрии рендера
 * без титров, size — [w, h] выхода, fps — частота выхода. Возвращает {frames, coverage, substituted}. Ошибка — SubjectMaskError.
 */
export function renderSubjectMask({ source, start, end, vf = [], size, fps, out, timeoutMs = 600_000, env = process.env, run = spawnSync }) {
  const status = subjectMaskStatus({ env, run });
  if (!status.ok) throw new SubjectMaskError(status.reason);
  if (status.substituted) {
    copyFileSync(status.file, out);
    return { frames: null, coverage: null, substituted: true };
  }
  const args = [worker, "--video", source, "--model", status.model, "--out", out, "--size", `${size[0]}x${size[1]}`,
    "--fps", String(fps), "--start", String(start), "--end", String(end), "--vf", vf.join(",")];
  const r = run(status.python, args, { env, encoding: "utf8", timeout: timeoutMs, maxBuffer: 4 << 20 });
  if (r.error?.code === "ETIMEDOUT") throw new SubjectMaskError(`маска: таймаут ${timeoutMs} мс`);
  if (r.error || r.status !== 0) throw new SubjectMaskError(`маска: ${r.error?.message ?? `код ${r.status}`}: ${oneLine(r.stderr)}`);
  let done;
  try { done = JSON.parse(String(r.stdout).trim().split(/\r?\n/).pop()); } catch { done = null; }
  if (done?.done !== true || !Number.isInteger(done.frames) || done.frames < 1) throw new SubjectMaskError(`маска: нет строки done в выводе: ${oneLine(r.stdout)}`);
  return { frames: done.frames, coverage: done.coverage, substituted: false };
}

/**
 * filter_complex рендера с хуком за субъектом: геометрия → [base] с хуком, тот же кадр по маске поверх в окне хука,
 * затем остальные титры (субтитры, призыв). geo и after — списки фильтров; maskInput — номер входа ffmpeg с маской.
 * Выход графа — метка [v].
 */
export function hookBehindGraph({ geo = [], hook, after = [], maskInput, window }) {
  if (!hook) throw new TypeError("hook: нужен фильтр хука");
  if (!Number.isInteger(maskInput) || maskInput < 1) throw new TypeError("maskInput: номер входа маски от 1");
  if (!(window > 0)) throw new TypeError("window: нужна длительность окна хука > 0");
  const chain = (list) => (list.length ? list.join(",") : "null");
  return [
    `[0:v]${chain(geo)},split=2[vfbase][vffg]`,
    `[vfbase]${hook}[vfbg]`,
    `[${maskInput}:v]format=gray[vfmask]`,
    `[vffg]format=yuva420p[vffga]`,
    `[vffga][vfmask]alphamerge[vfsubj]`,
    `[vfbg][vfsubj]overlay=eof_action=pass:enable='lt(t,${window})',format=yuv420p,${chain(after)}[v]`,
  ].join(";");
}
