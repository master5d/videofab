import { spawnSync } from "node:child_process";
import { mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SoftError } from "./args.mjs";
import { clipSignals, DEFAULTS } from "./clip-signals.mjs";
import { sourceToTight } from "./word-cue.mjs";

export const SEAM_LIMITS = Object.freeze({
  half_s: 1.5, jump_db: 12, floor_db: -70, probe_ms: 50,
  word_eps_s: 0.01, flash_reach_s: 0.15, max_passes: 3,
});
const BLOCK_S = 0.01;
const SAMPLE_RATE = 48_000;

export function seamTimes(keep, { seam, fps } = {}) {
  const timeline = { keep, seam, fps };
  return keep.slice(1).map(([start]) => sourceToTight(start, timeline));
}

export function seamWindows(times, duration) {
  return times.map((t, i) => ({
    index: i + 1, t, from: Math.max(0, t - SEAM_LIMITS.half_s), to: Math.min(duration, t + SEAM_LIMITS.half_s),
  }));
}

export function padLadder(pad) {
  return [pad, Math.min(200, Math.round((pad + 200) / 2)), 200];
}

/** Переносим только слова, целиком оставленные в одном куске. */
export function seamWords(words, keep, times) {
  let i = 0;
  const mapped = [];
  for (const word of words) {
    while (i < keep.length && word.start >= keep[i][1]) i++;
    if (i === keep.length) break;
    const [start, end] = keep[i];
    if (word.start < start || word.end > end || word.end <= word.start) continue;
    // times уже перенесены через sourceToTight, внутри куска скорость не меняется.
    const offset = (i ? times[i - 1] : 0) - start;
    mapped.push({ ...word, start: word.start + offset, end: word.end + offset });
  }
  return mapped;
}

function rmsDb(levels, from, to) {
  let first = 0, high = levels.length;
  while (first < high) {
    const mid = Math.floor((first + high) / 2);
    if (levels[mid].to <= from) first = mid + 1;
    else high = mid;
  }
  let power = 0, seconds = 0;
  for (let i = first; i < levels.length && levels[i].from < to; i++) {
    const level = levels[i];
    const overlap = Math.min(level.to, to) - Math.max(level.from, from);
    if (overlap <= 0) continue;
    power += 10 ** (level.db / 10) * overlap;
    seconds += overlap;
  }
  return seconds ? Math.max(SEAM_LIMITS.floor_db, 10 * Math.log10(power / seconds)) : null;
}

export function findSeamIssues({ windows, levels = [], signals = {}, words = [], keep, fps = 25 }) {
  const { word_eps_s: eps, probe_ms, jump_db, flash_reach_s: reach } = SEAM_LIMITS;
  const probe = probe_ms / 1000;
  const mapped = seamWords(words, keep, windows.map(({ t }) => t));
  const issues = [];
  for (const { index, t, from, to } of windows) {
    const add = (kind, detail, measured) => issues.push({ seam: index, t, kind, detail, measured });
    const leftEnd = keep[index - 1][1];
    const rightStart = keep[index][0];
    for (const word of mapped) {
      if (word.start < t - eps && word.end > t + eps) {
        add("word_cut", `слово «${word.word}» пересекает шов`, { start: word.start, end: word.end });
      }
    }
    // Если часть слова удалена, его метки целиком перенести невозможно. Проверяем границы выреза.
    for (const word of words) {
      if ([leftEnd, rightStart].some((edge) => word.start < edge - eps && word.end > edge + eps)) {
        add("word_cut", `вырез делит слово «${word.word}»`, { source_start: word.start, source_end: word.end });
      }
    }
    const before = rmsDb(levels, Math.max(from, t - probe), t);
    const after = rmsDb(levels, t, Math.min(to, t + probe));
    if (before !== null && after !== null && Math.abs(before - after) >= jump_db) {
      add("loudness_jump", `RMS ${before.toFixed(1)} → ${after.toFixed(1)} дБ`,
        { before_db: before, after_db: after, jump_db: Math.abs(before - after) });
    }
    for (const black of signals.black ?? []) {
      if (black.duration > 1 / fps && black.start <= t + reach && black.end >= t - reach) {
        add("frame_flash", `чёрный отрезок ${black.start}–${black.end} с`, black);
      }
    }
  }
  return issues;
}

function runFfmpeg(args) {
  return spawnSync("ffmpeg", args, { encoding: "utf8", maxBuffer: 64 << 20, windowsHide: true });
}

function readLevels(video, windows, run) {
  // Объединяем окна, чтобы перекрывающиеся швы делили один ряд измерений.
  const ranges = [];
  for (const { from, to } of windows) {
    const last = ranges.at(-1);
    if (last && from <= last.to) last.to = Math.max(last.to, to);
    else ranges.push({ from, to });
  }
  const select = ranges.map(({ from, to }) => `between(t,${from - BLOCK_S},${to})`).join("+");
  const dir = mkdtempSync(join(tmpdir(), "vf-seam-rms-"));
  const filter = join(dir, "rms.filter");
  try {
    writeFileSync(filter, `aresample=${SAMPLE_RATE},asettb=1/${SAMPLE_RATE},` +
      `asetnsamples=n=${SAMPLE_RATE * BLOCK_S}:p=0,aselect='${select}',` +
      "astats=reset=1:metadata=1:measure_perchannel=none:measure_overall=RMS_level," +
      "ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-");
    const result = run(["-v", "error", "-nostdin", "-i", video, "-map", "0:a:0",
      "-/af", filter, "-f", "null", "-"]);
    if (result.error || result.status !== 0) {
      throw new SoftError(`ffmpeg RMS: ${result.error?.message ?? result.status} ${(result.stderr ?? "").trim().slice(-1200)}`);
    }
    const levels = Array.from(result.stdout.matchAll(/pts:\s*(-?\d+)\s+pts_time:\S+\s+lavfi\.astats\.Overall\.RMS_level=(\S+)/g),
      ([, pts, rms]) => {
        const from = Number(pts) / SAMPLE_RATE;
        return { from, to: from + BLOCK_S, db: rms === "-inf" ? -Infinity : Number(rms) };
      });
    if (!levels.length || levels.some(({ from, db }) => !Number.isFinite(from) || Number.isNaN(db))) {
      throw new SoftError("ffmpeg не вернул уровни RMS для окон швов");
    }
    return levels;
  } finally {
    rmSync(filter, { force: true });
    rmdirSync(dir);
  }
}

export function checkSeams(video, { windows, words, keep, fps, run = runFfmpeg }) {
  if (!windows.length) return [];
  const levels = readLevels(video, windows, run);
  const { signals } = clipSignals(video, { params: { ...DEFAULTS, black_min_s: 1 / fps }, run });
  return findSeamIssues({ windows, levels, signals, words, keep, fps });
}
