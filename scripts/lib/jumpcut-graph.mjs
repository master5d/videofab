// jumpcut-graph.mjs — filter_complex для джамп-катов: посегментный trim/atrim + шов между
// сегментами. Чистая функция — граф проверяется тестом без ffmpeg.

export const SEAMS = ["none", "xfade", "morph"];
/** Фейд звука на входе и выходе каждого сегмента при шве none, секунд */
export const NONE_FADE_S = 0.03;
const f3 = (n) => n.toFixed(3);
const fadeDuration = (a, b, limit) => Math.min(limit, 0.4 * Math.min(a, b));

// afade на входе и выходе сегмента: рез по тишине + pad всё равно может прийтись на произвольную фазу
// звука — встык это щелчок. Фейд не длиннее половины сегмента (вход и выход не наезжают); короче
// миллисекунды — без фейда: граф округляет до 1 мс, а afade d=0.000 ffmpeg не принимает.
// Длительность afade не меняет — A/V-сцепка trim+concat остаётся прежней.
function fadeEdges(len) {
  const d = Math.min(NONE_FADE_S, len / 2);
  if (!(d >= 0.001)) return "";
  return `,afade=t=in:st=${f3(0)}:d=${f3(d)},afade=t=out:st=${f3(len - d)}:d=${f3(d)}`;
}

/**
 * @param {Array<[number, number]>} keep  сегменты-источники [start, end] в секундах исходника
 * @param {{seam?: string, fps?: number, xfadeDur?: number, morphFrames?: number, audioInput?: string, muteMorph?: boolean, trimDigits?: number, videoLabel?: string}} opts
 * @returns {string} filter_complex с именуемым видеовыходом и выходом [a]
 */
export function buildGraph(keep, {
  seam = "none", fps = 25, xfadeDur = 0.1, morphFrames = 4, audioInput = "0:a", muteMorph = false, trimDigits = 3, videoLabel = "v",
} = {}) {
  if (!SEAMS.includes(seam)) throw new Error(`seam: ${SEAMS.join("|")}, получено «${seam}»`);
  const trimTime = (time) => time.toFixed(trimDigits);
  const segs = keep.map(([s, e], i) =>
    `[0:v]trim=start=${trimTime(s)}:end=${trimTime(e)},setpts=PTS-STARTPTS[v${i}];` +
    `[${audioInput}]atrim=start=${trimTime(s)}:end=${trimTime(e)},asetpts=PTS-STARTPTS${seam === "none" ? fadeEdges(e - s) : ""}[a${i}];`
  ).join("");
  const n = keep.length;
  if (n < 2 || seam === "none") {
    const labels = keep.map((_, i) => `[v${i}][a${i}]`).join("");
    return `${segs}${labels}concat=n=${n}:v=1:a=1[${videoLabel}][a]`;
  }

  if (seam === "xfade") {
    // диссолв не длиннее 40% короткого из соседей — acrossfade требует вход длиннее d
    const lens = keep.map(([s, e]) => e - s);
    let v = "[v0]", a = "[a0]", chain = "", merged = lens[0];
    for (let i = 1; i < n; i++) {
      const d = fadeDuration(lens[i - 1], lens[i], xfadeDur);
      const offset = merged - d;
      const vo = i === n - 1 ? `[${videoLabel}]` : `[x${i}]`, ao = i === n - 1 ? "[a]" : `[y${i}]`;
      chain += `${v}[v${i}]xfade=transition=fade:duration=${f3(d)}:offset=${f3(offset)}${vo};`;
      chain += `${a}[a${i}]acrossfade=d=${f3(d)}${ao};`;
      v = vo; a = ao; merged += lens[i] - d;
    }
    return `${segs}${chain.replace(/;$/, "")}`;
  }

  // morph: между сегментами i и i+1 — вставка m_i из morphFrames кадров
  const frame = 1 / fps, insert = morphFrames / fps;
  let morphs = "", labels = "";
  for (let i = 0; i < n; i++) {
    labels += `[v${i}][a${i}]`;
    if (i === n - 1) break;
    const [, e] = keep[i], [s2] = keep[i + 1];
    // Кадр берём ОКНОМ в 3 кадра + select, а не trim на 1/fps: при дробных границах сегмента
    // trim в один кадр давал 0 кадров, вставка выходила пустой, а звук — нет. Каждый кадр держим
    // дважды (loop): minterpolate на 2 кадрах отдаёт 0, на 4 — 11 при ×5; кадры между
    // вторым A и первым B — с индекса (k+1)+1 по 2(k+1)-1, их ровно k. pts — явно.
    const win = 3 * frame, step = morphFrames + 1;
    morphs +=
      `[0:v]trim=start=${f3(Math.max(0, e - win))}:end=${f3(e)},reverse,select='eq(n\,0)',loop=loop=1:size=1,setpts=PTS-STARTPTS[pa${i}];` +
      `[0:v]trim=start=${f3(s2)}:end=${f3(s2 + win)},select='eq(n\,0)',loop=loop=1:size=1,setpts=PTS-STARTPTS[pb${i}];` +
      `[pa${i}][pb${i}]concat=n=2:v=1:a=0,setpts=N/(${fps}*TB),minterpolate=fps=${fps * step}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir,` +
      `trim=start_frame=${step + 1}:end_frame=${2 * step},setpts=N/(${fps}*TB)[m${i}];` +
      `[${audioInput}]atrim=start=${f3(e)}:end=${f3(e + insert)},asetpts=PTS-STARTPTS${muteMorph ? ",volume=0" : ""}[ma${i}];`;
    labels += `[m${i}][ma${i}]`;
  }
  return `${segs}${morphs}${labels}concat=n=${2 * n - 1}:v=1:a=1[${videoLabel}][a]`;
}

/** Секунд на один шов при данном режиме (для отчёта и проверки длительности) */
export function seamSeconds({ seam = "none", fps = 25, xfadeDur = 0.1, morphFrames = 4 } = {}) {
  if (seam === "xfade") return xfadeDur;
  if (seam === "morph") return morphFrames / fps;
  return 0;
}

/** Плановая длина с учётом вставок morph и фактических нахлёстов xfade. */
export function graphDuration(keep, opts = {}) {
  const lengths = keep.map(([start, end]) => end - start);
  let total = lengths.reduce((sum, length) => sum + length, 0);
  if (opts.seam === "morph") total += Math.max(0, keep.length - 1) * seamSeconds(opts);
  if (opts.seam === "xfade") {
    for (let i = 1; i < lengths.length; i++) {
      total -= fadeDuration(lengths[i - 1], lengths[i], seamSeconds(opts));
    }
  }
  return total;
}
