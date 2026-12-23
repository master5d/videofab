import { buildGraph } from "./jumpcut-graph.mjs";
import { assTime } from "./media.mjs";
import { zoomExpr } from "./punch-in.mjs";
import { CTA_MARGIN_V } from "./titles.mjs";
import { assColor, COLORS } from "./tokens.mjs";
import { sourceToTight } from "./word-cue.mjs";

export const REPACK_BASE_ZOOM = 1.06;
export const REPACK_SEAM_AMOUNT = 0.04;
export const REPACK_TITLE_S = 1.2;
export const MIN_PAUSE_S = 0.35;
export const AIR_S = 0.12;
const WIDTH = 1080, HEIGHT = 1920;
const HOOK_TOP = 200; // hookAss в titles.mjs.
const SUBTITLE_BOTTOM = HEIGHT * (1 - 40 / 288); // MarginV=40 в cut, PlayResY=288 у SRT.
const STOP = new Set("который которая которые потому поэтому просто вообще именно сейчас всегда ничего никогда значит например действительно получается конечно сначала только дальше своего этого также something anything everything nothing because really always should could would another before between during without themselves however".split(" "));

const timeline = (words, start, end) => words.filter(w => w.start >= start && w.end <= end && w.start < end);
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

export function repackEligibility(side, clipEntry, { words } = {}) {
  const reasons = [], unknown = [];
  const { frames } = clipEntry ?? {};
  const duration = side.end - side.start;
  const split = (side.split_ranges ?? []).reduce((sum, { from, to }) => sum + to - from, 0);
  if (side.layout !== "crop" || !Number.isFinite(side.crop_x) || !(duration > 0 && split / duration <= 0.1 + Number.EPSILON)) {
    reasons.push("кроп за спикером занимает меньше 90 % клипа");
  }
  if (side.speaker_cuts) reasons.push("основа уже склеена на говорящих");
  if (side.punch_in) reasons.push("основа уже содержит наезды");
  if (side.tightened) reasons.push("основа укорочена: карта времени до исходника неизвестна");
  if (side.repacked) reasons.push("пересборка уже предложена");
  if (side.measured?.width !== WIDTH || side.measured?.height !== HEIGHT) reasons.push("выход не 1080×1920");
  if (frames?.no_face === true) reasons.push("запись экрана или сцена без лица");
  else if (!Array.isArray(frames?.faces) || !frames.faces.length) unknown.push("нет списка рамок лиц в пробах");
  else if (frames.faces.filter(probe => Array.isArray(probe) && probe.length === 1).length * 10 < frames.faces.length * 7) {
    reasons.push("одно лицо менее чем в 70 % проб");
  }
  if (!side.head_bbox?.length) unknown.push("нет head_bbox");
  if (!words || !timeline(words, side.start, side.end).some(w => w.end > w.start)) unknown.push("нет слов в окне клипа");
  return { ok: !reasons.length && !unknown.length, reasons: [...reasons, ...unknown],
    unverified: !reasons.length && !!unknown.length };
}

export function planKeep(words, { startS, endS, minPauseS = MIN_PAUSE_S, airS = AIR_S }) {
  const keep = [];
  let retained = 0, removed_s = 0, previousEnd, firstPoint = Infinity;
  for (const word of [...words].sort((a, b) => a.start - b.start)) {
    if (word.start >= endS) break;
    if (word.end <= word.start) {
      if (word.start >= previousEnd + airS) firstPoint = Math.min(firstPoint, word.start);
      continue;
    }
    if (word.end <= startS) continue;
    const from = previousEnd + airS, to = word.start - airS;
    if (previousEnd >= startS && word.start - previousEnd >= minPauseS - 1e-9 && to > from &&
        firstPoint >= to) {
      keep.push([retained, from - startS]);
      retained = to - startS;
      removed_s += to - from;
    }
    previousEnd = Math.max(previousEnd ?? startS, word.end);
    firstPoint = Infinity;
  }
  keep.push([retained, endS - startS]);
  return { keep, removed_s };
}

export function pickKeywords(words, { startS, endS, keep, hookS, ctaWindow }) {
  const byWord = new Map();
  for (const [word_index, entry] of words.entries()) {
    if (entry.start < startS || entry.end > endS || entry.end <= entry.start) continue;
    const word = entry.word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    const key = word.toLowerCase(), length = [...word].length;
    if (length < 6 || !/^[\p{L}\p{N}]+$/u.test(word) || STOP.has(key)) continue;
    const previous = byWord.get(key);
    const first = !previous || entry.start < previous.start ? { word, word_index, length, start: entry.start, end: entry.end } : previous;
    byWord.set(key, { ...first, count: (previous?.count ?? 0) + 1 });
  }
  const score = ({ count, length }) => count * 10 + Math.min(length, 12);
  const titles = [];
  for (const { word, word_index, start, end } of [...byWord.values()].sort((a, b) =>
    score(b) - score(a) || a.start - b.start || (a.word < b.word ? -1 : Number(a.word > b.word)))) {
    if (!keep.some(([from, to]) => start - startS >= from && end - startS <= to)) continue;
    const t = sourceToTight(start - startS, { keep });
    if (t < hookS || t + REPACK_TITLE_S > (ctaWindow?.start ?? Infinity)) continue;
    if (titles.some(title => Math.abs(title.t - t) < 2.5)) continue;
    titles.push({ word, word_index, t });
    if (titles.length === 5) break;
  }
  return titles.length < 3 ? [] : titles.sort((a, b) => a.t - b.t);
}

export function overlaySafe(zoom, windowTop) {
  return windowTop >= 0 && windowTop + HEIGHT / zoom <= HEIGHT &&
    windowTop <= Math.min(HOOK_TOP, CTA_MARGIN_V) && windowTop + HEIGHT / zoom >= SUBTITLE_BOTTOM;
}

function median(values) {
  values.sort((a, b) => a - b);
  return (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2;
}

export function buildRepackGraph(keep, boxes, { assFile } = {}) {
  const seamTimes = keep.slice(1).map(([start]) => sourceToTight(start, { keep }));
  const zoom = `${REPACK_BASE_ZOOM}*(${zoomExpr(seamTimes, { amount: REPACK_SEAM_AMOUNT })})`;
  const cx = median(boxes.map(([left, , right]) => (left + right) / 2));
  const cy = median(boxes.map(([, top, , bottom]) => (top + bottom) / 2));
  const x = `clip(iw*${cx}-ow/2,0,iw-ow)`;
  const y = `clip(ih*${cy}-oh/2,max(0,ih*${SUBTITLE_BOTTOM / HEIGHT}-oh),min(ih-oh,ih*${Math.min(HOOK_TOP, CTA_MARGIN_V) / HEIGHT}))`;
  const baseW = Math.trunc(WIDTH * REPACK_BASE_ZOOM / 2) * 2;
  const baseH = Math.trunc(HEIGHT * REPACK_BASE_ZOOM / 2) * 2;
  const centerX = Math.round(clamp(baseW * cx - clamp(baseW * cx - WIDTH / 2, 0, baseW - WIDTH), 0, WIDTH - 1));
  const centerY = Math.round(clamp(baseH * cy - clamp(baseH * cy - HEIGHT / 2,
    Math.max(0, baseH * SUBTITLE_BOTTOM / HEIGHT - HEIGHT), Math.min(baseH - HEIGHT, baseH * HOOK_TOP / HEIGHT)), 0, HEIGHT - 1));
  const trimmed = buildGraph(keep, { seam: "none", videoLabel: "vj" });
  const graph = `${trimmed};[vj]scale=w='trunc(iw*(${zoom})/2)*2':h='trunc(ih*(${zoom})/2)*2':eval=frame,` +
    `crop=${WIDTH}:${HEIGHT}:x='${x}':y='${y}':exact=1,setsar=1,` +
    `vignette=angle=PI/5:x0=${centerX}:y0=${centerY}${assFile ? `,ass=${assFile}` : ""}[v]`;
  return { graph, seamTimes };
}

export function keywordAss(titles) {
  const events = titles.map(({ t, word }) => {
    // Округляем до разбиения на секунды, чтобы перенос сотых не дал суффикс .100.
    const start = Math.round(t * 100);
    const end = start + Math.round(REPACK_TITLE_S * 100);
    const text = word.replace(/[{}]/g, "").replace(/[\r\n]+/g, " ");
    return `Dialogue: 0,${assTime(start / 100)},${assTime(end / 100)},Key,,0,0,0,,${text}`;
  });
  return `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Key,Georgia,66,${assColor(COLORS.text)},&H00000000,&H00000000,1,1,4,0,8,70,70,600,204

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join("\n")}
`;
}

