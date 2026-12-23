// Ритм повторов кадров в исходнике: запись 25 к/с, разложенная на 29,97 повтором каждого шестого кадра
// («5+1»), на экране идёт рывками с частотой 5 Гц — заметнее всего там, где в кадре движение. Лечение — выбросить из каждых
// шести кадров самый повторный (`decimate=cycle=6`, выход 25000/1001 ≈ 24,975 к/с). Здесь — только распознавание ритма:
// ложное срабатывание на настоящих 30 к/с выбросило бы живой кадр из шести, поэтому решает не порог, а периодичность.
import { spawnSync } from "node:child_process";

export const CADENCE = Object.freeze({
  cycle: 6,            // период повтора, кадров: 25 → 30 даёт «5+1»; 24 → 30 («4+1», период 5) станция не лечит
  scale: 320,          // ширина копии кадра для замера разницы соседних кадров
  windows: 4,          // окон замера на исходник, равномерно по длине
  window_s: 6,         // длина окна, с
  dup_ratio: 0.2,      // кадр — повтор, если его разница с предыдущим < dup_ratio × средней разницы у четырёх соседних
  motion_floor: 0.25,  // средняя разница соседей ниже — в кадре почти ничего не движется, повтор от покоя не отличить
  min_dups: 12,        // повторов во всех окнах меньше — судить не по чему
  min_aligned: 0.7,    // доля интервалов между повторами, кратных периоду, не ниже
});

/** Выходной fps после выброса повторов: источник × (период−1)/период. */
export const decimatedFps = (fps, cycle = CADENCE.cycle) => fps * (cycle - 1) / cycle;

/** Фильтр ffmpeg: ставится в начало цепочки, до раскладки и титров. */
export const decimateFilter = (cycle = CADENCE.cycle) => `decimate=cycle=${cycle}`;

/**
 * Номера кадров-повторов в ряду разниц с предыдущим кадром. Повтор — кадр, чья разница мала в сравнении с соседями, при этом
 * сами соседи двигаются: в неподвижной сцене разница мала у всех кадров, и там повтор ничего не портит.
 */
export function findDups(diffs, F = CADENCE) {
  const out = [];
  for (let i = 2; i < diffs.length - 2; i++) {
    const near = (diffs[i - 2] + diffs[i - 1] + diffs[i + 1] + diffs[i + 2]) / 4;
    if (near >= F.motion_floor && diffs[i] < F.dup_ratio * near) out.push(i);
  }
  return out;
}

/**
 * Решение по окнам замера (каждое — ряд разниц кадров). Ритм «5+1» — это повторы через равные интервалы в шесть кадров,
 * иногда через двенадцать или восемнадцать (пропущенный в покое повтор); случайные паузы в движении такой периодичности
 * не дают. Сдвиг фазы на стыке ритма (интервал 5 или 7) в долю не входит, но на решение не влияет, пока он редок.
 */
export function analyzeCadence(windows, F = CADENCE) {
  let dups = 0, gaps = 0, aligned = 0;
  for (const diffs of windows) {
    const found = findDups(diffs, F);
    dups += found.length;
    for (let k = 1; k < found.length; k++) {
      gaps++;
      if ((found[k] - found[k - 1]) % F.cycle === 0) aligned++;
    }
  }
  const share = gaps ? aligned / gaps : null;
  return { pulldown: dups >= F.min_dups && share !== null && share >= F.min_aligned, dups, aligned: share, cycle: F.cycle, windows: windows.length };
}

/** Окна замера: короткий исходник — целиком, длинный — равномерно разложенные куски по window_s секунд. */
export function cadenceWindows(duration, F = CADENCE) {
  if (!(duration > 0)) return [];
  if (duration <= F.window_s * 1.5) return [{ start: 0, seconds: duration }];
  return Array.from({ length: F.windows }, (_, k) => {
    const mid = duration * (k + 0.5) / F.windows;
    const start = Math.min(Math.max(0, mid - F.window_s / 2), duration - F.window_s);
    return { start: Number(start.toFixed(3)), seconds: F.window_s };
  });
}

export class CadenceError extends Error {}

/** Ряд разниц кадров куска исходника: средняя яркость |кадр − предыдущий| на серой копии. */
export function frameDiffs(source, { start, seconds }, { F = CADENCE, run = spawnSync } = {}) {
  const vf = `scale=${F.scale}:-2:flags=area,format=gray,tblend=all_mode=difference,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-`;
  const r = run("ffmpeg", ["-v", "error", "-nostdin", "-ss", String(start), "-t", String(seconds), "-i", source, "-an", "-vf", vf, "-f", "null", "-"],
    { encoding: "utf8", maxBuffer: 64 << 20, timeout: 180000 });
  if (r.error || r.status !== 0) {
    throw new CadenceError(`ffmpeg: ${r.error ? r.error.message : `exit ${r.status} ${String(r.stderr ?? "").trim().split(/\r?\n/).slice(-1)[0]}`}`);
  }
  return String(r.stdout).split(/\r?\n/).filter((l) => l.startsWith("lavfi.signalstats.YAVG=")).map((l) => Number(l.split("=")[1])).filter(Number.isFinite);
}

/** Замер исходника: окна → разницы кадров → решение. CadenceError, если ffmpeg не ответил. */
export function probeCadence(source, duration, opts = {}) {
  const F = opts.F ?? CADENCE;
  const windows = cadenceWindows(duration, F).map((w) => frameDiffs(source, w, opts));
  return analyzeCadence(windows, F);
}
