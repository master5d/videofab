// media.mjs — форматтеры таймкодов и имён файлов. Чистые функции: их проверяют тесты,
// потому что ошибка здесь не падает, а тихо портит артефакт.
import { parse, join } from "node:path";

/** SRT: HH:MM:SS,mmm */
export function srtTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = String(Math.floor(s / 3600)).padStart(2, "0");
  const m = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(Math.floor(s % 60)).padStart(2, "0");
  const ms = String(Math.round((s % 1) * 1000)).padStart(3, "0");
  return `${h}:${m}:${ss},${ms}`;
}

export function assTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600);
  const m = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(Math.floor(s % 60)).padStart(2, "0");
  const cs = String(Math.round((s % 1) * 100)).padStart(2, "0");
  return `${h}:${m}:${ss}.${cs}`;
}

export function tightPath(src) {
  const { dir, name, ext } = parse(src);
  return join(dir, `${name}.tight${ext || ".mp4"}`);
}

/** Соседний файл того же клипа: <name>.<newExt> */
export function siblingPath(src, newExt) {
  const { dir, name } = parse(src);
  return join(dir, `${name}${newExt}`);
}

/** Дополнительный вход ffmpeg с цифровой тишиной. */
export function silentAudioInput(durationS) {
  return ["-f", "lavfi", "-t", String(durationS), "-i", "anullsrc=r=48000:cl=stereo"];
}
