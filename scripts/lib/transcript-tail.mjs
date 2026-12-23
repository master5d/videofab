// transcript-tail.mjs — длина записи по файлу и хвост транскрипта за концом звука.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";

export const PROBE_TIMEOUT_MS = 60_000;
export const TAIL_TOL_S = 2;
// Дальше допуска решает доля: строка, у которой за концом звука лежит больше половины заявленной длины, — галлюцинация
// (0,5 с звука из 30 у живого случая); меньше половины — речь, оборванная концом файла, конец подрезается.
export const TAIL_KEEP_FRACTION = 0.5;
export const SOURCE_EXTS = [".mp4", ".mov", ".mkv", ".webm", ".m4v", ".avi", ".m4a", ".mp3", ".wav", ".aac", ".ogg", ".opus", ".flac"];

/**
 * Длительность файла по ffprobe (format=duration). Не бросает: {seconds} или {error} — вызыватель решает, что делать с
 * непроверенной длиной. run — подмена запуска для тестов.
 */
export function probeDuration(path, { run = spawnSync } = {}) {
  const r = run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
    { encoding: "utf8", timeout: PROBE_TIMEOUT_MS, windowsHide: true });
  if (r.error) {
    if (r.error.code === "ENOENT") return { error: "ffprobe не найден в PATH" };
    if (r.error.code === "ETIMEDOUT") return { error: `ffprobe не ответил за ${PROBE_TIMEOUT_MS / 1000} с` };
    return { error: `ffprobe не запустился: ${r.error.message}` };
  }
  if (r.status !== 0) {
    const last = String(r.stderr ?? "").trim().split(/\r?\n/).at(-1) || `код ${r.status}`;
    return { error: `ffprobe не прочитал файл: ${last.slice(0, 160)}` };
  }
  const first = String(r.stdout ?? "").trim().split(/\r?\n/)[0];
  const seconds = Number(first);
  if (!first || !Number.isFinite(seconds) || seconds <= 0) return { error: `ffprobe не дал длительность («${first.slice(0, 40)}»)` };
  return { seconds };
}

/** Исходник рядом с транскриптом: файл source.<расширение> в его каталоге (source.jumpcut.json и прочее не в счёт). */
export function findSourceNear(transcriptPath) {
  const dir = dirname(transcriptPath);
  let names;
  try { names = readdirSync(dir); } catch { return null; }
  for (const ext of SOURCE_EXTS) {
    const hit = names.find((n) => n.toLowerCase() === `source${ext}`);
    if (hit) return join(dir, hit);
  }
  return null;
}

/**
 * Строки транскрипта за концом звука отбрасываются, а выходящие за него в допуск — подрезаются по звуку.
 * Длина звука неизвестна (не число, ≤ 0) — строки как были. Вход не мутируется.
 * @returns {{segments: object[], dropped: object[], clamped: number}}
 */
export function trimTail(segments, audioS) {
  if (!(Number.isFinite(audioS) && audioS > 0)) return { segments: segments.slice(), dropped: [], clamped: 0 };
  const kept = [], dropped = [];
  let clamped = 0;
  for (const s of segments) {
    if (!(s.start < audioS)) { dropped.push(s); continue; }       // целиком после конца звука
    if (s.end <= audioS) { kept.push(s); continue; }
    const overhang = s.end - audioS, span = s.end - s.start;
    if (overhang > TAIL_TOL_S && (audioS - s.start) / span < TAIL_KEEP_FRACTION) { dropped.push(s); continue; }
    kept.push({ ...s, end: audioS });
    clamped++;
  }
  return { segments: kept, dropped, clamped };
}

/**
 * Откуда взять длину записи. Порядок: --video, затем исходник рядом с транскриптом; первый, что ответил ffprobe.
 * @returns {{seconds: number, audio: number|null, via: "ffprobe"|"transcript", file: string|null, how?: string, warn?: string}}
 *   seconds — длина для промпта и проверок; audio — длина звука для обрезки хвоста (null — не проверено);
 *   warn — строка для stderr, когда файл не помог (длина взята из транскрипта).
 */
export function resolveRecordLength({ transcript, video = "", segments, probe = probeDuration, near = findSourceNear }) {
  const candidates = [];
  if (video) candidates.push({ file: video, how: "--video" });
  const src = near(transcript);
  if (src && src !== video) candidates.push({ file: src, how: "исходник рядом с транскриптом" });
  const tried = [];
  for (const c of candidates) {
    const r = probe(c.file);
    if (r.seconds) return { seconds: r.seconds, audio: r.seconds, via: "ffprobe", file: c.file, how: c.how };
    tried.push(`${c.file}: ${r.error}`);
  }
  const reason = candidates.length ? tried.join("; ") : "нет --video и нет source.* рядом с транскриптом";
  return {
    seconds: segments.reduce((m, s) => Math.max(m, s.end), 0), audio: null, via: "transcript", file: null,
    warn: `длина записи не проверена по файлу (${reason}): взята из конца транскрипта — строки-галлюцинации за концом звука не отсекаются. ` +
      "Проверить: --video <исходник> или source.<расширение> рядом с транскриптом",
  };
}
