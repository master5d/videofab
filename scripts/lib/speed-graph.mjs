// speed-graph.mjs — чистая арифметика ускорения («как в Reels»): фильтр ffmpeg для темпа,
// бюджет «сколько слов влезает в целевое окно внимания», нарезка титров на короткие куски.
// Без ffmpeg и без диска — проверяется тестами (tests/speed-graph.test.mjs).

import { shape } from "./subs.mjs";

export const MAX_SPEECH_FACTOR = 1.5;
export const MIN_FACTOR = 1.0;
const f3 = (n) => n.toFixed(3);

/**
 * atempo принимает 0.5–100 (в старых сборках 0.5–2.0): цепочка множителей, чтобы любой factor
 * раскладывался на допустимые звенья и произведение совпадало с исходным.
 * @param {number} factor
 * @returns {number[]}
 */
export function atempoChain(factor) {
  if (!Number.isFinite(factor) || factor <= 0) throw new Error(`atempo: factor должен быть > 0, получено «${factor}»`);
  const chain = [];
  let rest = factor;
  while (rest > 2) { chain.push(2); rest /= 2; }
  while (rest < 0.5) { chain.push(0.5); rest /= 0.5; }
  chain.push(rest);
  return chain;
}

/**
 * filter_complex: видео быстрее через setpts, звук — цепочкой atempo (высота голоса сохраняется).
 * @param {number} factor  1.25 = на четверть быстрее
 * @returns {string} граф с выходами [v] и [a]
 */
export function speedGraph(factor, { audioInput = "0:a", silent = false } = {}) {
  if (!Number.isFinite(factor) || factor < MIN_FACTOR) {
    throw new Error(`factor ≥ ${MIN_FACTOR} (замедление — не эта станция), получено «${factor}»`);
  }
  const a = atempoChain(factor).map((k) => `atempo=${f3(k)}`).join(",");
  return `[0:v]setpts=PTS/${f3(factor)}[v];[${audioInput}]${silent ? "anull" : a}[a]`;
}

const decimal = "(\\d+(?:\\.\\d+)?|\\.\\d+)";
const rampPattern = new RegExp(`^${decimal}-${decimal}:${decimal}$`);
const freezePattern = new RegExp(`^${decimal}:${decimal}$`);

export function speechCeilingMessage(factor, max) {
  return `--factor ${factor} выше потолка речи ${max} (поднять --max осознанно)`;
}

/** Расписание монтажа в координатах исходника, включая участки со скоростью 1. */
export function planTiming(duration, ramp, freeze, maxFactor = MAX_SPEECH_FACTOR) {
  let hold;
  if (freeze !== undefined) {
    const [, t, n] = freeze.match(freezePattern) ?? [];
    const at = Number(t), seconds = Number(n);
    if (!(at >= 0 && at < duration && seconds > 0 && seconds <= 10)) {
      throw new Error(`--freeze «${freeze}»: ожидается t:N, 0 ≤ t < ${duration}, 0 < N ≤ 10`);
    }
    hold = { at, duration: seconds };
  }
  const pieces = [];
  let cursor = 0;
  const append = (start, end, factor) => {
    if (end > start) pieces.push({ start, end, factor, duration: (end - start) / factor });
  };
  const add = (end, factor) => {
    if (hold && hold.at <= end) {
      append(cursor, hold.at, factor);
      pieces.push(hold);
      cursor = hold.at;
      hold = undefined;
    }
    append(cursor, end, factor);
    cursor = end;
  };
  for (const piece of ramp === undefined ? [] : ramp.split(",")) {
    const [, from, to, speed] = piece.match(rampPattern) ?? [];
    const start = Number(from), end = Number(to), factor = Number(speed);
    if (!(start >= cursor && end > start && end <= duration && Number.isFinite(factor) && factor >= 0.25)) {
      throw new Error(`--ramp «${piece}»: ожидается упорядоченный от-до:множитель, без перекрытия, в пределах 0–${duration} с, множитель ≥ 0.25`);
    }
    if (factor > maxFactor) {
      const error = new Error(speechCeilingMessage(factor, maxFactor));
      error.code = "SPEECH_CEILING";
      throw error;
    }
    add(start, 1);
    add(end, factor);
  }
  add(duration, 1);
  return { pieces, duration: pieces.reduce((sum, piece) => sum + piece.duration, 0) };
}

export const TIMING_STREAM_LABELS = { video: "видео", audio: "звук" };

/** Для сверки с планом и между собой нужны длительности обоих потоков. */
export function streamDurationFindings(streams, expected, fps) {
  const tolerance = 1 / fps + 1e-9;
  const findings = [];
  const durations = {};
  for (const [type, label] of Object.entries(TIMING_STREAM_LABELS)) {
    const stream = streams.find((s) => s.codec_type === type);
    if (!stream) {
      findings.push(`${label}: потока нет (расчёт ${expected} с)`);
      continue;
    }
    const raw = stream.duration;
    const duration = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
    if (!Number.isFinite(duration)) {
      findings.push(`${label}: длительность потока не определена контейнером — синхронность не проверена`);
      continue;
    }
    durations[type] = duration;
    if (Math.abs(duration - expected) > tolerance) {
      findings.push(`${label}: длительность ${stream.duration} с, расчёт ${expected} с`);
    }
  }
  if (Math.abs(durations.video - durations.audio) > tolerance) {
    findings.push(`видео ${durations.video} с и звук ${durations.audio} с расходятся больше чем на кадр (расчёт ${expected} с)`);
  }
  return findings;
}

// FFmpeg принимает длительности с точностью до микросекунды; не отдаём экспоненциальную запись.
const secondsArg = (n) => n.toFixed(6).replace(/\.?0+$/, "");

/** Trim + concat с общей длительностью каждого куска. Хвост atempo дополняется тишиной. */
export function timingGraph(plan, { fps, audioInput = "0:a", silent = false }) {
  const frame = secondsArg(1 / fps);
  const pad = "tpad=stop_mode=clone:stop_duration=";
  const normalize = `[0:v]setpts=PTS-STARTPTS,${pad}${frame},fps=${fps}`;
  const videoInputs = plan.pieces.map((_, i) => plan.pieces.length === 1 ? "[srcv]" : `[srcv${i}]`);
  const branches = plan.pieces.length === 1 ? "" : `split=${plan.pieces.length}`;
  const chains = [`${normalize}${branches ? `,${branches}` : ""}${videoInputs.join("")}`];
  const frameAt = (t) => Math.floor(t * fps + 1e-9);
  const silence = "anullsrc=r=48000:cl=stereo";
  for (const [i, piece] of plan.pieces.entries()) {
    const d = secondsArg(piece.duration);
    const freeze = piece.at !== undefined;
    const first = frameAt(freeze ? piece.at : piece.start);
    const end = freeze ? first + 1 : Math.max(first + 1, Math.ceil(piece.end * fps - 1e-9));
    const scale = freeze ? "" : `/${piece.factor}`;
    // Полные кадры не удлиняют стык concat. Дробный хвост задаёт звук,
    // а заключительный fps держит последний кадр до следующего стыка.
    const frames = Math.max(1, frameAt(piece.duration));
    chains.push(`${videoInputs[i]}trim=start_frame=${first}:end_frame=${end},settb=AVTB,setpts=(PTS-STARTPTS)${scale},${pad}${d},fps=${fps},trim=end_frame=${frames}[v${i}]`);
    const tempo = freeze || piece.factor === 1 ? "" : atempoChain(piece.factor).map((f) => `,atempo=${f}`).join("");
    const audio = freeze ? silence : silent ? `[${audioInput}]anull` :
      `[${audioInput}]asetpts=PTS-STARTPTS,atrim=start=${secondsArg(piece.start)}:end=${secondsArg(piece.end)},asetpts=PTS-STARTPTS${tempo},apad`;
    chains.push(`${audio},atrim=duration=${d}[a${i}]`);
  }
  const labels = plan.pieces.map((_, i) => `[v${i}][a${i}]`).join("");
  const frames = Math.max(1, Math.round(plan.duration * fps));
  chains.push(`${labels}concat=n=${plan.pieces.length}:v=1:a=1[editv][a]`,
    `[editv]fps=${fps},${pad}${secondsArg(3 / fps)},trim=end_frame=${frames}[v]`);
  return chains.join(";");
}

/**
 * Какой множитель нужен, чтобы `srcSec` (уже после jumpcut) + `fixedSec` (титульный/финальный
 * кадр, B-roll без ускорения) влезли в `targetSec`. Возвращает factor и диагноз:
 * ok — влезает в потолок речи; over — нужно резать текст, а не крутить темп (need = сколько
 * секунд исходной речи лишние даже на потолке).
 */
export function factorForTarget({ srcSec, targetSec, fixedSec = 0, maxFactor = MAX_SPEECH_FACTOR }) {
  for (const [k, v] of Object.entries({ srcSec, targetSec, fixedSec })) {
    if (!Number.isFinite(v) || v < 0) throw new Error(`${k}: ожидается число ≥ 0, получено «${v}»`);
  }
  const room = targetSec - fixedSec;
  if (room <= 0) return { factor: null, status: "over", need: srcSec, room };
  const raw = srcSec / room;
  if (raw <= MIN_FACTOR) return { factor: MIN_FACTOR, status: "ok", need: 0, room };
  if (raw > maxFactor) return { factor: maxFactor, status: "over", need: srcSec - room * maxFactor, room };
  return { factor: Math.ceil(raw * 100) / 100, status: "ok", need: 0, room };
}

/**
 * Бюджет слов под окно внимания: сколько слов A-roll влезает в targetSec при темпе чтения
 * wpm, доле вырезанной тишины silenceRatio, множителе factor и фиксированных fixedSec.
 */
export function wordBudget({ targetSec, wpm = 150, silenceRatio = 0.1, factor = 1.25, fixedSec = 0 }) {
  const speechOut = targetSec - fixedSec;
  if (speechOut <= 0) return 0;
  const rawSec = speechOut * factor / (1 - silenceRatio);
  return Math.floor(rawSec * wpm / 60);
}

/**
 * Титры «как в Reels»: общие пороги нарезки и читаемости. Возвращает
 * cue-ы {start,end,text} для ASS/SRT. Пустой текст или нулевая длительность → [].
 */
export function captionChunks(text, durSec, options) {
  return durSec > 0 ? shape(text, durSec, options) : [];
}
