// frames.mjs — кадры по запросу после отбора по транскрипту
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { SoftError, UsageError } from "./args.mjs";
import { probeMedia } from "./measure.mjs";
import { silentAudioInput } from "./media.mjs";
import { FaceDetectorError, FaceDetectorUnavailable, faceCenterX, largestFace, probeFaces } from "./face-local.mjs";

// Ширина кадра, который видит модель (grabFrame: scale=640:-2); рамка головы приходит в этих пикселях.
export const FRAME_W = 640;

export const LOOK_PROMPT = `You see one frame from a video; the image is ${FRAME_W} pixels wide. Answer ONLY with JSON, no prose:
{"face": true|false, "slide_or_screen_text": true|false, "kind": "talking_head"|"slide"|"screen"|"scene"|"other", "head_bbox": [x1, y1, x2, y2] or null, "face_bboxes": [[x1, y1, x2, y2], ...], "note": "<max 12 words>"}
face = a human face is clearly visible. slide_or_screen_text = the frame is mostly a slide, document or screen with readable text.
head_bbox = pixel box of the HEAD only (not the body) of the main person who is speaking; null if there is no face.
face_bboxes = pixel boxes of every visible face, including people who are not speaking. Use [] if no face is visible.`;

const r1 = (x) => Math.round(x * 10) / 10;
const r3 = (x) => Math.round(x * 1000) / 1000;

/**
 * Центр рамки головы в долях ширины кадра или null. Рамка за пределами кадра (+5 % на сетку модели) значит,
 * что модель ответила в другой шкале (Qwen2-VL — 0–1000): такую не угадываем, позиции просто нет.
 */
function headCenter(b) {
  if (!Array.isArray(b) || b.length !== 4 || !b.every((v) => Number.isFinite(v))) return null;
  const [x1, , x2] = b;
  if (x1 < 0 || x2 <= x1 || x2 > FRAME_W * 1.05) return null;
  return r3(Math.min(1, ((x1 + x2) / 2) / FRAME_W));
}

/** Таймкоды кадров кандидата: начало +2 с, середина, конец −2 с (у коротких — 15 % длины). */
export function frameTimes(clip) {
  const dur = clip.end - clip.start;
  const pad = dur >= 8 ? 2 : dur * 0.15;
  return [r1(clip.start + pad), r1((clip.start + clip.end) / 2), r1(clip.end - pad)];
}

export const LOCAL_PROBES = 9;

export function probeTimes(clip, n = LOCAL_PROBES) {
  const [first, , last] = frameTimes(clip);
  if (n === 1) return [first];
  return Array.from({ length: n }, (_, k) => r1(first + (last - first) * k / (n - 1)));
}

const faceBox = ({ x1, y1, x2, y2 }) => [x1, y1, x2, y2];

export function localMarks(samples) {
  const faces = samples.map((sample) => sample.faces.map((face) => ({
    bbox: faceBox(face), cx: faceCenterX(face),
  })));
  const largest = samples.map((sample) => largestFace(sample.faces)).filter(Boolean);
  const found = largest.length;
  if (!found) return { faces, found };
  return { faces, speaker_x: largest.map((face) => r3(faceCenterX(face))), head_bbox: largest.map(faceBox), found };
}

/** Заменить геометрию лиц после успешных отметок vision-pool. */
export function applyLocalFaces(clip, video, { probe = probeFaces, log = console.error } = {}) {
  const frames = clip.frames;
  const title = clip.title ?? "";
  const times = probeTimes(clip);
  let samples;
  try {
    ({ samples } = probe(video, times));
  } catch (error) {
    if (!(error instanceof FaceDetectorError || error instanceof FaceDetectorUnavailable)) throw error;
    log(`FACES: ${title} — ${error.message.replace(/\s*[\r\n]+\s*/g, " ")} — лица от vision-pool`);
    return frames.faces_source = "vision";
  }
  const { faces, speaker_x, head_bbox, found } = localMarks(samples);
  if (!found) {
    log(`FACES: ${title} — локальный детектор не нашёл лица ни в одной из ${times.length} проб — оставлены значения vision-pool`);
    return frames.faces_source = "vision";
  }
  frames.faces = faces;
  if (speaker_x) frames.speaker_x = speaker_x;
  else delete frames.speaker_x;
  if (head_bbox) frames.head_bbox = head_bbox;
  else delete frames.head_bbox;
  if (frames.no_face === true && found * 2 >= times.length) {
    log(`FACES_CONFLICT: ${title} — vision-pool: лиц нет, локальный детектор: лицо в ${found} из ${times.length} проб; no_face остаётся от vision-pool`);
  }
  return frames.faces_source = "local";
}

/**
 * Ответ модели → {face, onscreenText, headX?}. Нет JSON или булевых полей — ошибка, не догадка.
 * Негодная рамка головы ошибкой не считается: отметки остаются, позиции спикера нет.
 */
export function parseLook(text, imageHeight) {
  const m = String(text).match(/\{[\s\S]*\}/);
  if (!m) throw new Error(`в ответе vision нет JSON: ${String(text).slice(0, 80)}`);
  const j = JSON.parse(m[0]);
  if (typeof j.face !== "boolean" || typeof j.slide_or_screen_text !== "boolean") {
    throw new Error("в ответе vision нет булевых face / slide_or_screen_text");
  }
  const look = { face: j.face, onscreenText: j.slide_or_screen_text };
  if (Array.isArray(j.face_bboxes)) {
    look.faces = j.face ? j.face_bboxes.flatMap((box) => {
      if (!imageHeight || !Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) return [];
      const [x1, y1, x2, y2] = box;
      // Допуск +5 % на сетку модели — тот же, что у head_bbox и headCenter: рамка, чуть вылезшая за край, зажимается в кадр, а не считается «лица нет»; дальше допуска —
      // другая шкала (Qwen2-VL, 0–1000), такую не угадываем.
      if (x1 < 0 || y1 < 0 || x2 > FRAME_W * 1.05 || y2 > imageHeight * 1.05 || x1 >= x2 || y1 >= y2) return [];
      const cx2 = Math.min(x2, FRAME_W), cy2 = Math.min(y2, imageHeight);
      if (x1 >= cx2 || y1 >= cy2) return [];
      return [{ bbox: [x1 / FRAME_W, y1 / imageHeight, cx2 / FRAME_W, cy2 / imageHeight], cx: (x1 + cx2) / (2 * FRAME_W) }];
    }) : [];
  }
  const x = j.face ? headCenter(j.head_bbox) : null;
  if (x != null) {
    look.headX = x;
    const [x1, y1, x2, y2] = j.head_bbox;
    if (imageHeight && y1 >= 0 && y2 > y1 && y2 <= imageHeight * 1.05) {
      look.headBox = [x1 / FRAME_W, y1 / imageHeight, x2 / FRAME_W, y2 / imageHeight]
        .map((v) => Math.min(1, v));
    }
  }
  return look;
}

/**
 * Отметки клипа по ответившим кадрам. Упавший кадр не голосует; не ответил никто — null
 * (раскладка остаётся прежней, а не «лица нет»).
 */
export function marksOf(looks) {
  const ok = looks.filter((l) => !l.error);
  if (!ok.length) return null;
  const textVotes = ok.filter((l) => l.onscreenText).length;
  const marks = {
    no_face: ok.every((l) => !l.face),
    onscreen_text: textVotes * 2 > ok.length,
    looked: ok.length,
    of: looks.length,
  };
  // центры головы по кадрам с лицом — по ним cut ставит окно 9:16 (lib/clip-layout.mjs: speakerCenter)
  const xs = ok.filter((l) => l.face && Number.isFinite(l.headX)).map((l) => l.headX);
  if (xs.length) marks.speaker_x = xs;
  const boxes = ok.flatMap((l) => l.headBox ? [l.headBox] : []);
  if (boxes.length) marks.head_bbox = boxes;
  // Индексы соответствуют frameTimes. null — проба без пригодного ответа, [] — ответ без рамок.
  if (ok.some((l) => l.faces)) marks.faces = looks.map((l) => l.faces ?? null);
  return marks;
}

/** Кадр исходника в JPEG (FRAME_W px по ширине). */
export function grabFrame(video, t) {
  return execFileSync("ffmpeg", ["-v", "error", "-ss", String(t), "-i", video, "-frames:v", "1",
    "-vf", `scale=${FRAME_W}:-2`, "-f", "image2pipe", "-vcodec", "mjpeg", "-q:v", "4", "-"],
  { maxBuffer: 8 << 20, timeout: 60_000 });
}

/**
 * Посмотреть кадры одного клипа. grab(video, t) → Buffer, see(jpeg) → текст ответа модели.
 * @returns {Promise<{no_face:boolean, onscreen_text:boolean, looked:number, of:number, speaker_x?:number[]} | {error:string}>}
 */
export async function lookClip(clip, video, opts) {
  const looks = await lookFrames(frameTimes(clip), video, opts);
  const marks = marksOf(looks);
  if (marks) return marks;
  return { error: `ни один из ${looks.length} кадров не разобран: ${looks[0].error}` };
}

// Размер JPEG из маркера SOF, который пишет grabFrame. APP/DQT/DHT пропускаются по длине.
function jpegHeight(jpg) {
  if (jpg.length < 4 || jpg.readUInt16BE(0) !== 0xffd8) return null;
  for (let i = 2; i + 4 <= jpg.length;) {
    if (jpg[i] !== 0xff) return null;
    const marker = jpg[i + 1];
    if (marker === 0xff) { i++; continue; }
    if (marker === 0xda || marker === 0xd9) return null;
    const length = jpg.readUInt16BE(i + 2);
    if (length < 2 || i + 2 + length > jpg.length) return null;
    if ([0xc0, 0xc1, 0xc2].includes(marker) && length >= 8) return jpg.readUInt16BE(i + 5);
    i += 2 + length;
  }
  return null;
}

async function lookFrames(times, video, { grab = grabFrame, see }) {
  const looks = [];
  for (const t of times) {
    try {
      const jpg = grab(video, t);
      looks.push(parseLook(await see(jpg), jpegHeight(jpg)));
    } catch (e) { looks.push({ error: String(e?.message ?? e) }); }
  }
  return looks;
}

export const DEFAULT_HOOK_WINDOW_S = 2.5;
export const hookWindow = (clip, duration) => Math.min(duration, clip.end - clip.start);

export async function lookHook(clip, video, duration, opts) {
  const window = hookWindow(clip, duration);
  const times = Array.from({ length: 6 }, (_, i) => clip.start + window * (i + 0.5) / 6);
  const looks = await lookFrames(times, video, opts);
  if (looks.every((l) => l.error)) {
    throw new Error(`ни один из ${looks.length} кадров хука не разобран: ${looks[0].error}`);
  }
  return looks.flatMap((l) => l.headBox ? [l.headBox] : []);
}

export const SUBTITLE_BAND_PROMPT = `Is there a burned-in dialogue subtitle or caption in this frame? Ignore slides,
logos, watermarks and titles. Reply with JSON only: {"top": number or null}. Use null if absent.
Otherwise give the top edge of the caption as a fraction of image height, from 0 (top) to 1 (bottom).`;

export async function lookSubtitleBand(times, video, { grab = grabFrame, see }) {
  const tops = [];
  for (const t of times) {
    const text = await see(SUBTITLE_BAND_PROMPT, grab(video, t));
    const json = String(text).match(/\{[\s\S]*\}/);
    const top = json ? JSON.parse(json[0])?.top : undefined;
    if (top === null) continue;
    if (!Number.isFinite(top) || top < 0 || top >= 1) {
      throw new Error("vision: верх полосы субтитров должен быть долей высоты или null");
    }
    if (top > 0.75) tops.push(top);
  }
  return times.length && tops.length * 5 >= times.length * 2 ? Math.min(...tops) : null;
}

export const RANGE_SHEET = Object.freeze({ frames: 8, width: 1280, aspect: 16 / 9, wave_h: 96, words_h: 96 });
const RANGE_FONT = 14;
const RANGE_ROW = 20;

export function rangeLayout({ width = RANGE_SHEET.width, frames = RANGE_SHEET.frames, aspect = RANGE_SHEET.aspect,
  wave_h = RANGE_SHEET.wave_h, words_h = RANGE_SHEET.words_h } = {}) {
  const tile_h = Math.max(1, Math.round(width / frames / aspect));
  const tile_widths = Array.from({ length: frames }, (_, i) =>
    Math.floor((i + 1) * width / frames) - Math.floor(i * width / frames));
  return { width, height: tile_h + wave_h + words_h, frames, tile_widths, tile_h, wave_h, words_h };
}

export function rangeFrameTimes(from, to, n = RANGE_SHEET.frames) {
  return Array.from({ length: n }, (_, i) => from + (to - from) * (i + 0.5) / n);
}

function rangeLabels(words, from, to, width) {
  const rows = [];
  const labels = words.map(({ word, start }) => {
    const text = word.replace(/\s+/g, " ");
    const half = Math.min(Math.floor(width / 2), Math.ceil((Array.from(text).length * RANGE_FONT + 6) / 2));
    const x = Math.max(half, Math.min(width - half, Math.round(width * (start - from) / (to - from))));
    const left = x - half;
    const right = x + half;
    let row = rows.findIndex((intervals) => intervals.every((interval) => right <= interval.left || left >= interval.right));
    if (row < 0) {
      row = rows.length;
      rows.push([]);
    }
    rows[row].push({ left, right });
    return { text, x, y: 4 + row * RANGE_ROW };
  });
  return { labels, height: Math.max(RANGE_SHEET.words_h, 8 + rows.length * RANGE_ROW) };
}

function rangeAss(labels, { width, words_h }) {
  const events = labels.map(({ text, x, y }) => {
    // Разрываем управляющие последовательности ASS, сохраняя отображаемые символы.
    const literal = text.replaceAll("\\", "\\\u200b").replaceAll("{", "\\{").replaceAll("}", "\\}");
    return `Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\an8\\pos(${x},${y})}${literal}`;
  });
  return [
    "[Script Info]", "ScriptType: v4.00+", `PlayResX: ${width}`, `PlayResY: ${words_h}`, "WrapStyle: 2",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Default,sans-serif,${RANGE_FONT},&H00FFFFFF,&H000000FF,&H00101010,&H00000000,0,0,0,0,100,100,0,0,1,1,0,8,0,0,0,1`,
    "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ...events, "",
  ].join("\n");
}

/** План использует 16:9, при сборке пропорции и длительность берутся из ffprobe. */
export function rangeSheet({ video, from, to, words, frames = RANGE_SHEET.frames, width = RANGE_SHEET.width,
  out, ffmpeg = "ffmpeg", ffprobe = "ffprobe", run = spawnSync, dryRun = false }) {
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || from >= to) {
    throw new UsageError("нужны --from и --to, предел: 0 ≤ from < to");
  }
  if (to - from > 120) throw new UsageError("длина диапазона не должна превышать 120 с");
  if (!Number.isInteger(frames) || frames < 2 || frames > 24) throw new UsageError("--frames: целое число от 2 до 24");
  if (!Number.isInteger(width) || width < frames * 2 || width > 8192) {
    throw new UsageError(`--width: целое число от ${frames * 2} до 8192`);
  }
  const selected = (words ?? []).filter(({ start, end }) => start >= from && start < to && start + (end - start) / 2 < to);
  const { labels, height } = rangeLabels(selected, from, to, width);
  video = resolve(video);
  out = resolve(out);
  const times = rangeFrameTimes(from, to, frames);
  let facts;
  if (!dryRun) {
    try {
      facts = probeMedia(video, { ffprobe, run: (tool, args, options) =>
        run(tool, ["-protocol_whitelist", "file", ...args], options) });
    } catch (error) {
      throw new SoftError(error.message);
    }
    if (!(facts.duration_s > 0 && facts.width > 0 && facts.height > 0)) {
      throw new SoftError("ffprobe не нашёл видео положительной длины");
    }
    if (to > facts.duration_s) throw new UsageError(`--to не должен превышать длину видео (${facts.duration_s} с)`);
  }
  const layout = rangeLayout({ width, frames, aspect: facts ? facts.width / facts.height : undefined,
    words_h: words === undefined ? 0 : height });
  const report = { out, times, layout, word_count: labels.length, duration_s: facts?.duration_s ?? null,
    has_audio: facts ? facts.audio_codec !== null : null };
  if (dryRun) return report;

  const duration = to - from;
  const durationArg = Math.max(duration, 0.000001).toFixed(6);
  const input = (at) => ["-protocol_whitelist", "file", "-threads", "1", "-ss", at.toFixed(6), "-i", video];
  // После последнего кадра до конца контейнера ещё может оставаться доля кадра.
  const last = Math.max(0, facts.duration_s - 1 / (facts.fps || 25) - 0.000001);
  const args = ["-v", "error", "-nostdin", "-filter_complex_threads", "1",
    ...times.flatMap((time) => input(Math.min(time, last)))];
  args.push(...(report.has_audio ? input(from) : silentAudioInput(duration)));
  const tiles = layout.tile_widths.map((w, i) =>
    `[${i}:v:0]scale=${w}:${layout.tile_h},setsar=1,format=rgb24[t${i}]`);
  const strip = tiles.map((_, i) => `[t${i}]`).join("") + `hstack=inputs=${frames}[strip]`;
  const wave = `[${frames}:a:0]apad=pad_dur=${durationArg},atrim=duration=${durationArg},showwavespic=s=${width}x${layout.wave_h}:colors=white,format=rgb24[wave]`;
  const graph = [...tiles, strip, wave];
  if (layout.words_h) {
    const subs = labels.length ? ",subtitles=words.ass" : "";
    graph.push(`color=c=0x181818:s=${width}x${layout.words_h},format=rgb24${subs}[words]`);
  }
  graph.push(layout.words_h ? "[strip][wave][words]vstack=inputs=3[sheet]" : "[strip][wave]vstack=inputs=2[sheet]");

  // Фиксированные относительные имена избегают экранирования путей в фильтре libass.
  const dir = mkdtempSync(join(dirname(out), ".range-sheet-"));
  const ass = join(dir, "words.ass");
  const png = join(dir, "sheet.png");
  try {
    if (labels.length) writeFileSync(ass, rangeAss(labels, layout), "utf8");
    const result = run(ffmpeg, [...args, "-filter_complex", graph.join(";"),
      "-map", "[sheet]", "-frames:v", "1", "-threads", "1", "-update", "1", "sheet.png"],
    { cwd: dir, encoding: "utf8", timeout: 120_000, maxBuffer: 4 << 20 });
    if (result.error || result.status !== 0) {
      const tail = String(result.stderr ?? "").trim().split(/\r?\n/).slice(-4).join(" | ").slice(-1500);
      throw new SoftError(`ffmpeg: ${result.error?.message ?? `код ${result.status ?? result.signal}`}${tail ? `: ${tail}` : ""}`);
    }
    if (!statSync(png, { throwIfNoEntry: false })?.size) throw new SoftError("ffmpeg не записал PNG");
    renameSync(png, out);
  } finally {
    rmSync(ass, { force: true });
    rmSync(png, { force: true });
    rmdirSync(dir);
  }
  return report;
}
