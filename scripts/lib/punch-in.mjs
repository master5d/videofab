import { sampleMetadata } from "./speaker-cut.mjs";

export const PUNCH_AMOUNT = 0.12;

export function envelope(file, { start = 0, end } = {}) {
  // После ресемплинга 4800 отсчётов дают ровно 0,1 с, RMS общий для всех каналов.
  return sampleMetadata(file, { start, end, filters: ["-vn", "-af",
    "aresample=48000,asetnsamples=n=4800:p=0,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-"] })
    .map(({ t, value }) => ({ t, value: Number.isFinite(value) ? 10 ** (value / 20) : 0 }));
}

export function accentTimes(samples, {
  duration = (samples.at(-1)?.t ?? 0) + 0.1, minGapS = 2.5, maxPerClip = Math.floor(duration / 4), percentile = 0.85,
} = {}) {
  const values = samples.map(({ value }) => value).sort((a, b) => a - b);
  const threshold = values[Math.max(0, Math.ceil(percentile * values.length) - 1)];
  const peaks = samples.filter(({ t, value }, i) => t >= 0.5 && t <= duration - 0.5 && value > threshold &&
    value > (samples[i - 1]?.value ?? -Infinity) && value >= (samples[i + 1]?.value ?? -Infinity));
  const times = [];
  const limit = Math.min(maxPerClip, Math.floor(duration / 4));
  for (const { t } of peaks.sort((a, b) => b.value - a.value || a.t - b.t)) {
    if (times.length >= limit) break;
    if (times.every((other) => Math.abs(other - t) >= minGapS)) times.push(t);
  }
  return times.sort((a, b) => a - b);
}

/** Наезд начинается в момент акцента. При перекрытии берём больший масштаб. */
export function zoomExpr(times, { amount = PUNCH_AMOUNT, inS = 0.15, holdS = 0.4, outS = 0.25 } = {}) {
  if (!times.length) return "1";
  const ramps = [...times].sort((a, b) => a - b).map((t) =>
    `max(0,min(1,min((t-${t})/${inS},(${Number((t + inS + holdS + outS).toFixed(9))}-t)/${outS})))`);
  // В av_expr max принимает ровно два аргумента.
  const gain = ramps.reduceRight((rest, ramp) => `max(${ramp},${rest})`);
  return `1+${amount}*(${gain})`;
}
