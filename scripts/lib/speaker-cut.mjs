import { spawnSync } from "node:child_process";

// Оба замера печатают только выбранный ключ metadata в stdout.
export function sampleMetadata(file, { start = 0, end, filters }) {
  const result = spawnSync("ffmpeg", ["-v", "error", "-ss", String(start),
    ...(end == null ? [] : ["-t", String(end - start)]), "-i", file, ...filters, "-f", "null", "-"],
  { encoding: "utf8", windowsHide: true, timeout: 120_000, maxBuffer: 16 << 20 });
  if (result.status !== 0) {
    throw new Error(result.error?.message ?? (result.stderr.trim() || `ffmpeg exit ${result.status}`));
  }
  return Array.from(result.stdout.matchAll(/^frame:[^\r\n]*pts_time:\s*([^\s]+)[^\r\n]*\r?\n[^=\r\n]+=([^\s]+)/gm),
    ([, time, value]) => ({ t: Number(time), value: Number(value) }));
}

export function mouthActivity(file, { start, end, faces }) {
  return faces.map(({ bbox: [x1, y1, x2, y2], crop_x }, i) => {
    const mouthY = y1 + (y2 - y1) * 2 / 3;
    const crop = `crop='max(1,iw*${x2 - x1})':'max(1,ih*${y2 - mouthY})':iw*${x1}:ih*${mouthY}:exact=1`;
    const samples = sampleMetadata(file, { start, end, filters: ["-an", "-vf",
      `fps=5,format=yuv444p,${crop},signalstats,metadata=print:key=lavfi.signalstats.YDIF:file=-`] });
    return { speaker: i === 0 ? "left" : "right", crop_x, samples };
  });
}

export function normalizeBySpeaker(series) {
  return series.map(({ samples, ...speaker }) => {
    const values = samples.map(({ value }) => value).sort((a, b) => a - b);
    const level = values[Math.ceil(values.length * 0.9) - 1] || values.at(-1) || 1;
    return { ...speaker, samples: samples.map(({ t, value }) => ({ t, value: Math.min(2, value / level) })) };
  });
}

function activityIn(samples, from, to) {
  let lo = 0, hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid].t < from) lo = mid + 1;
    else hi = mid;
  }
  let sum = 0, count = 0;
  for (let i = lo; i < samples.length && samples[i].t < to; i++) {
    sum += samples[i].value;
    count++;
  }
  return count ? sum / count : 0;
}

/** Привязка ID диаризации к сторонам кадра по разнице движения во время речи. */
export function labelSpeakers(activity, words) {
  const labels = new Map();
  for (const word of words) {
    if (!word.speaker || word.zero_length || word.speaker_inferred || word.end <= word.start) continue;
    const record = labels.get(word.speaker) ?? { seconds: 0, difference: 0 };
    const span = word.end - word.start;
    record.seconds += span;
    record.difference += span * (activityIn(activity[0].samples, word.start, word.end) -
      activityIn(activity[1].samples, word.start, word.end));
    labels.set(word.speaker, record);
  }
  const speakers = [...labels].sort((a, b) => b[1].seconds - a[1].seconds).slice(0, 2);
  if (!speakers.length) return activity;
  const bias = ([, row]) => row.difference / row.seconds;
  if (bias(speakers[0]) < (speakers[1] ? bias(speakers[1]) : 0)) speakers.reverse();
  const ids = speakers.length === 1 && bias(speakers[0]) < 0 ? [null, speakers[0][0]] : speakers.map(([id]) => id);
  return activity.map((row, i) => ({ ...row, speaker: ids[i] ?? row.speaker }));
}

/** Время на входе и выходе отсчитано от начала клипа. activity уже нормирован. */
export function planSpeakerCuts({ activity, words, duration, minShotS = 1.2, hysteresis = 0.15 }) {
  const cues = words.filter((w) => !w.zero_length && w.end > w.start)
    .sort((a, b) => a.start - b.start);
  duration ??= cues.reduce((end, word) => Math.max(end, word.end), 0);
  if (!activity.length || !cues.length || !(duration > 0)) return [];
  const shots = [];
  let from = 0, occupiedUntil = 0, current;
  for (const [i, cue] of cues.entries()) {
    occupiedUntil = Math.max(occupiedUntil, cue.end);
    const next = cues[i + 1];
    if (next && next.start < occupiedUntil) continue;
    const to = next ? Math.min(duration, (occupiedUntil + next.start) / 2) : duration;
    if (to <= from) continue;
    const scores = activity.map(({ samples, speaker }) =>
      activityIn(samples, from, to) + (cue.speaker === speaker ? (cue.speaker_inferred ? 1 : 3) : 0));
    const best = scores.indexOf(Math.max(...scores));
    if (current === undefined || scores[best] > scores[current] + hysteresis) current = best;
    const { speaker, crop_x } = activity[current];
    const last = shots.at(-1);
    if (last?.speaker === speaker) last.to = to;
    else shots.push({ from, to, speaker, crop_x });
    from = to;
  }
  for (let i = 0; shots.length > 1 && i < shots.length;) {
    const shot = shots[i];
    if (shot.to - shot.from >= minShotS) {
      i++;
      continue;
    }
    shots.splice(i, 1);
    if (i === 0) shots[0].from = shot.from;
    else {
      const prev = shots[i - 1];
      prev.to = shot.to;
      if (shots[i]?.speaker === prev.speaker) prev.to = shots.splice(i, 1)[0].to;
    }
  }
  return shots;
}
