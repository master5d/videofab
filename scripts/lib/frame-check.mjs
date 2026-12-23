import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";
import { UsageError } from "./args.mjs";
import { DEFAULTS, parseSignals, signalsArgs } from "./clip-signals.mjs";
import { loadAudioConfig } from "./loudnorm.mjs";
import { scaledPx } from "./legibility.mjs";
import { measureLoudness, probeMedia, verifyFacts } from "./measure.mjs";
import { readSidecar, sidecarPath } from "./sidecar.mjs";

const CONFIG = new URL("../../config/frame-check.json", import.meta.url);
const SRT_FONT = 14;
const SRT_STYLE = "FontSize=" + SRT_FONT + ",Outline=1,MarginV=40";
const WHITE = "&H00FFFFFF";
const BLACK = "&H00000000";
const STILL = ".png";
const REMOTION = new Set(["promo", "showcase", "thumbnail"]);

function loadConfig(path) {
  let cfg;
  let defaults;
  try {
    cfg = JSON.parse(readFileSync(path, "utf8"));
    defaults = path === CONFIG ? cfg : JSON.parse(readFileSync(CONFIG, "utf8"));
  } catch (error) {
    throw new UsageError("конфиг frame-check: " + error.message);
  }
  const positive = (field, value, limit = Infinity) => {
    if (!Number.isFinite(value) || value <= 0 || value >= limit) {
      throw new UsageError("конфиг frame-check: " + field + " — нужно положительное число" +
        (Number.isFinite(limit) ? " меньше " + limit : ""));
    }
  };
  for (const field of ["contrast_min", "sample_step_s", "freeze_min_s"]) positive(field, cfg?.[field]);
  for (const side of ["left", "right", "top", "bottom"]) {
    positive("safe_9_16." + side, cfg?.safe_9_16?.[side], 0.5);
  }
  cfg = { ...defaults, ...cfg };
  for (const field of ["contrast_min_large", "large_font_px_at_390", "large_bold_font_px_at_390", "font_min_px_at_1080",
    "font_recommended_px_at_1080", "flash_max_per_s", "reading_s_per_word", "reading_min_s"]) {
    positive(field, cfg[field]);
  }
  for (const field of ["flash_luma_delta", "face_overlap_max"]) positive(field, cfg[field], 1);
  positive("face_iou_min", cfg.face_iou_min);
  if (cfg.face_iou_min > 1) throw new UsageError("конфиг frame-check: face_iou_min больше 1");
  if (!cfg.safe_zones || typeof cfg.safe_zones !== "object" || Array.isArray(cfg.safe_zones)) {
    throw new UsageError("конфиг frame-check: safe_zones — нужен объект");
  }
  for (const [key, zone] of Object.entries(cfg.safe_zones)) {
    for (const side of ["left", "right", "top", "bottom"]) {
      if (zone?.[side] !== 0) positive("safe_zones." + key + "." + side, zone?.[side], 0.5);
    }
  }
  if (cfg.platform != null && (typeof cfg.platform !== "string" || !Object.hasOwn(cfg.safe_zones, cfg.platform))) {
    throw new UsageError("конфиг frame-check: неизвестная площадка platform");
  }
  return cfg;
}

export function framePlan(file) {
  const still = parse(file).ext.toLowerCase() === STILL;
  return {
    file,
    checks: still ? ["метаданные обложки", "доступность данных о тексте"] :
      ["край кадра", "контраст", "безопасная зона", "кегль", "замерший кадр", "LUFS",
        "вспышки", "время чтения", "перекрытие лица текстом"],
    inputs: still ? ["метаданные ffprobe", sidecarPath(file)] :
      ["метаданные ffprobe", sidecarPath(file), "ASS/SRT клипа и пиксели в интервалах титров"],
  };
}

function ffmpeg(args, options) {
  const result = spawnSync("ffmpeg", ["-hide_banner", "-nostdin", ...args], {
    timeout: 120_000, maxBuffer: 128 << 20, windowsHide: true, ...options,
  });
  if (result.status !== 0) {
    const detail = String(result.stderr).trim().split(/\r?\n/).at(-1);
    const reason = result.signal ? "сигнал " + result.signal : result.error?.message || detail || "код " + result.status;
    throw new Error("ffmpeg: " + reason);
  }
  return result;
}

function textFiles(file, metadata) {
  const { dir, name } = parse(file);
  const srt = resolve(dir, metadata.srt ?? name + ".srt");
  const ass = metadata.ass == null
    ? [[name + "-hook.ass", Boolean(metadata.hook)], [name + "-cta.ass", Boolean(metadata.cta)]]
    : [metadata.ass].flat().map((path) => [path, true]);
  const sources = ass.map(([path, required]) => [resolve(dir, path), "ass", required]);
  sources.push([srt, "srt", metadata.srt != null]);
  const present = sources.filter(([path, , required]) => required || existsSync(path));
  if (!present.length) throw new Error("нет ASS/SRT клипа");
  return present;
}

const STAMP = String.raw`\d+:\d{2}:\d{2}[.,]\d{2,3}`;
const ASS_TIMES = new RegExp("^Dialogue:\\s*[^,]*,(" + STAMP + "),(" + STAMP + "),([^,]*),(?:[^,]*,){5}(.*)$", "gim");
const SRT_TIMES = new RegExp("^[ \\t]*(" + STAMP + ")[ \\t]*-->[ \\t]*(" + STAMP + ")[^\\r\\n]*", "gm");
const seconds = (stamp) => stamp.replace(",", ".").split(":").reduce((t, part) => t * 60 + Number(part), 0);

function videoTiming(file, facts) {
  // probeMedia возвращает длительность контейнера, включая более длинное аудио.
  const result = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0",
    "-show_entries", "stream=duration", "-of", "default=nw=1:nk=1", file], {
    encoding: "utf8", timeout: 120_000, windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error("ffprobe не прочитал длительность видеопотока: " +
      (result.signal || result.error?.message || result.stderr.trim() || result.status));
  }
  const streamDuration = Number(result.stdout.trim());
  const duration = streamDuration > 0 ? streamDuration : facts.duration_s;
  if (!(facts.fps > 0)) throw new Error("ffprobe не определил частоту кадров");
  // -ss выбирает первый кадр не раньше запроса. Округляем границу вниз до микросекунды.
  const last = Math.max(0, Math.floor((duration - 1 / facts.fps + 1e-9) * 1e6) / 1e6);
  return { duration, last };
}

function subtitleEvents(raw, type, { duration, last }, step) {
  const timings = type === "ass" ? ASS_TIMES : SRT_TIMES;
  const events = [...raw.matchAll(timings)];
  if (!events.length && raw.trim()) throw new Error("в " + type.toUpperCase() + " нет читаемых таймкодов");
  const cues = [];
  const late = [];
  for (const [index, event] of events.entries()) {
    const [, from, to, style, assText] = event;
    const start = seconds(from);
    const cueEnd = seconds(to);
    if (cueEnd <= start) continue;
    if (start > last) {
      late.push([start, cueEnd]);
      continue;
    }
    const end = Math.min(cueEnd, duration);
    if (end <= start) continue;
    const count = Math.ceil((end - start) / step);
    const slice = (end - start) / count;
    const samples = [];
    for (let i = 0; i < count; i++) {
      const midpoint = start + (i + 0.5) * slice;
      const time = Math.floor(midpoint * 1e6) / 1e6;
      samples.push(Math.min(last, Math.max(start, time)));
    }
    const text = type === "ass" ? assText :
      raw.slice(event.index + event[0].length, events[index + 1]?.index).split(/\r?\n\s*\r?\n/, 1)[0];
    cues.push({ start, end, slice, samples, style, text });
  }
  return { cues, late };
}

export function sampleTimes(raw, type, timing, step) {
  const { cues, late } = subtitleEvents(raw, type, timing, step);
  return { samples: [...new Set(cues.flatMap((cue) => cue.samples))].sort((a, b) => a - b), late };
}

function assStyles(raw, height) {
  const playHeight = Number(/^PlayResY:\s*(\d+)/im.exec(raw)?.[1]) || 288;
  let fields = [];
  const styles = new Map();
  const section = /^\[V4\+? Styles\]\s*([^[]*)/im.exec(raw)?.[1] ?? "";
  for (const line of section.split(/\r?\n/)) {
    if (/^Format:/i.test(line)) fields = line.slice(7).split(",").map((field) => field.trim().toLowerCase());
    if (!/^Style:/i.test(line)) continue;
    const values = line.slice(6).split(",").map((field) => field.trim());
    const bold = Number(values[fields.indexOf("bold")]);
    styles.set(values[fields.indexOf("name")], {
      px: Number(values[fields.indexOf("fontsize")]) * height / playHeight,
      bold: Number.isFinite(bold) && bold !== 0,
    });
  }
  return styles;
}

function pixels(file, cwd, layer, time, { width, height }, others) {
  const mask = ({ name, type }, outline) => {
    const style = [type === "srt" ? SRT_STYLE : "", "PrimaryColour=" + WHITE, "SecondaryColour=" + WHITE,
      "OutlineColour=" + outline, "BackColour=" + BLACK].filter(Boolean).join(",");
    return "lutrgb=r=0:g=0:b=0,subtitles=" + name + ":force_style='" + style + "'";
  };
  const branches = others.map((_, i) => "[layer" + i + "]");
  const graph = ["[0:v]format=rgb24,split=" + (3 + others.length) + "[actual][a][b]" + branches.join(""),
    "[a]" + mask(layer, WHITE) + (others.length ? ",split[ink][union0]" : "[ink]"),
    "[b]" + mask(layer, BLACK) + "[fill]"];
  for (const [i, other] of others.entries()) {
    graph.push(branches[i] + mask(other, WHITE) + "[other" + i + "]",
      "[union" + i + "][other" + i + "]blend=all_mode=lighten[union" + (i + 1) + "]");
  }
  const panels = others.length ? 4 : 3;
  graph.push("[actual][ink][fill]" + (others.length ? "[union" + others.length + "]" : "") + "hstack=inputs=" + panels + "[out]");
  const result = ffmpeg(["-v", "error", "-copyts", "-start_at_zero", "-ss", String(time), "-i", file, "-filter_complex_threads", "1",
    "-filter_complex", graph.join(";"), "-map", "[out]", "-frames:v", "1", "-threads:v", "1",
    "-pix_fmt", "rgb24", "-f", "rawvideo", "-"], { cwd });
  if (result.stdout.length !== width * height * 3 * panels) throw new Error("не удалось прочитать пиксели кадра на " + time + " с");
  return { data: result.stdout, panels };
}

const linear = Array.from({ length: 256 }, (_, n) => n / 255).map((v) =>
  v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const directions = [[-1, 0], [1, 0], [0, -1], [0, 1]];

function inspectPixels({ data, panels }, { width, height }, { contrast, zone, face }) {
  const stride = width * 3 * panels;
  const ink = (i) => data[i + width * 3];
  const fill = (i) => data[i + width * 6];
  const luminance = (i) => 0.2126 * linear[data[i]] + 0.7152 * linear[data[i + 1]] + 0.0722 * linear[data[i + 2]];
  const edge = { left: width, right: -1, top: height, bottom: -1 };
  const radius = Math.max(2, Math.ceil(height / 160));
  let low = 0;
  let compared = 0;
  let covered = 0;
  const unionOffset = width * 3 * (panels === 4 ? 3 : 1);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * stride + x * 3;
      if (face && data[i + unionOffset] >= 64) {
        const [left, top, right, bottom] = face;
        const dx = Math.min(right, x + 1) - Math.max(left, x);
        const dy = Math.min(bottom, y + 1) - Math.max(top, y);
        if (dx > 0 && dy > 0) covered += dx * dy;
      }
      if (ink(i) < 64) continue;
      edge.left = Math.min(edge.left, x);
      edge.right = Math.max(edge.right, x);
      edge.top = Math.min(edge.top, y);
      edge.bottom = Math.max(edge.bottom, y);
      if (fill(i) < 192) continue;
      const text = luminance(i);
      let best = 0;
      for (const [dx, dy] of directions) {
        // Берём ближайший фон или обводку за границей ядра глифа.
        for (let d = 1; d <= radius; d++) {
          const nx = x + dx * d;
          const ny = y + dy * d;
          if (nx < 0 || nx >= width || ny < 0 || ny >= height) break;
          const j = ny * stride + nx * 3;
          if (fill(j) > 32) continue;
          const background = luminance(j);
          best = Math.max(best, (Math.max(text, background) + 0.05) / (Math.min(text, background) + 0.05));
          break;
        }
      }
      if (best) {
        compared++;
        if (best < contrast) low++;
      }
    }
  }
  const clipped = edge.right < 0 || edge.left === 0 || edge.right === width - 1 ||
    edge.top === 0 || edge.bottom === height - 1;
  const unsafe = zone && !clipped &&
    (edge.left < width * zone.left || edge.right >= width * (1 - zone.right) ||
     edge.top < height * zone.top || edge.bottom >= height * (1 - zone.bottom));
  const overlap = face ? covered / ((face[2] - face[0]) * (face[3] - face[1])) : 0;
  return { clipped, unsafe, lowContrast: low > compared / 2, compared, overlap };
}

const words = new Intl.Segmenter(undefined, { granularity: "word" });

function checkText(file, sources, facts, cfg, face, report) {
  const timing = videoTiming(file, facts);
  const zone = cfg.platform ? cfg.safe_zones[cfg.platform] :
    Math.abs(facts.width - facts.height * 9 / 16) <= 1 ? cfg.safe_9_16 : null;
  const cwd = mkdtempSync(join(tmpdir(), "vf-frame-check-"));
  try {
    let sampled = false;
    const layers = [];
    for (const [path, type] of sources) {
      try {
        const raw = readFileSync(path, "utf8");
        const { cues, late } = subtitleEvents(raw, type, timing, cfg.sample_step_s);
        const styles = type === "ass" ? assStyles(raw, facts.height) : null;
        const name = "titles" + layers.length + "." + type;
        writeFileSync(join(cwd, name), raw, "utf8");
        for (const [start, end] of late) {
          report.warnings.push("реплика " + start + "–" + end + " с вне последнего кадра, не проверена (" + parse(path).base + ")");
        }
        layers.push({ path, name, type, styles, cues });
      } catch (error) {
        report.unchecked.push(error.code === "ENOENT" ? "нет " + type.toUpperCase() + " " + path :
          parse(path).base + " — " + error.message);
      }
    }
    const faceTimes = new Set();
    for (const layer of layers) {
      const { path, type, styles, cues } = layer;
      for (const cue of cues) {
        const label = " (" + parse(path).base + ")";
        const span = " в реплике " + cue.start + "–" + cue.end + " с" + label;
        const override = type === "ass" && /\{[^}]*\\(?:fs(?:cx|cy)?|b)(?![a-z])[^}]*\}/i.test(cue.text);
        if (override) report.unchecked.push("кегль, контраст и время чтения" + span + " — переопределение размера или жирности ASS");
        const font = styles ? styles.get(cue.style.trim()) : { px: SRT_FONT * facts.height / 288, bold: false };
        const size390 = scaledPx(font?.px, facts.width);
        const large = size390 >= (font?.bold ? cfg.large_bold_font_px_at_390 : cfg.large_font_px_at_390);
        const contrast = large ? cfg.contrast_min_large : cfg.contrast_min;
        const size = scaledPx(font?.px, facts.width, 1080);
        const small = size < cfg.font_min_px_at_1080;
        if (!override && small) report.findings.push("кегль ниже " + cfg.font_min_px_at_1080 + " px на ширине 1080" + span);
        else if (!override && size < cfg.font_recommended_px_at_1080) {
          report.warnings.push("кегль ниже рекомендуемых " + cfg.font_recommended_px_at_1080 + " px на ширине 1080" + span);
        }
        if (!override && (!Number.isFinite(size) || size <= 0)) report.unchecked.push("кегль текста" + span + " — нет стиля");
        const visibleText = cue.text.replace(/\{[^}]*\}|<[^>]*>/g, "").replace(/\\[Nnh]/g, " ");
        const count = [...words.segment(visibleText)].filter(({ isWordLike }) => isWordLike).length;
        let readable = 0;
        for (const time of cue.samples) {
          sampled = true;
          const sampleFace = face && !faceTimes.has(time) ? face : null;
          // libass сам выбирает активные реплики по PTS декодированного кадра (он может быть чуть позже time).
          const others = sampleFace ? layers.filter((other) => other !== layer && other.cues.length) : [];
          const frame = inspectPixels(pixels(file, cwd, layer, time, facts, others), facts, { contrast, zone, face: sampleFace });
          const where = " на кадре ≈ " + time.toFixed(3) + " с" + label;
          if (frame.clipped) report.findings.push("текст обрезан краем" + where);
          if (frame.unsafe) report.findings.push("текст вне безопасной зоны " + (cfg.platform ?? "9:16") + where);
          if (frame.overlap > cfg.face_overlap_max) {
            report.findings.push("текст перекрывает " + (100 * frame.overlap).toFixed(1) + "% площади лица на кадре ≈ " + time.toFixed(3) + " с");
          }
          if (sampleFace) faceTimes.add(time);
          if (override) continue;
          if (frame.lowContrast) report.findings.push("контраст текста ниже " + contrast + where);
          if (!frame.compared && !frame.clipped && !small) {
            report.unchecked.push("контраст текста" + where + " — нет пары пикселей");
          }
          if (!frame.clipped && !frame.unsafe && !frame.lowContrast && frame.compared && !small) readable += cue.slice;
        }
        const needed = Math.max(cfg.reading_min_s, count * cfg.reading_s_per_word);
        if (count && readable > 0 && readable + 1e-9 < needed) {
          report.findings.push("время чтения " + readable.toFixed(2) + " с, нужно " + needed.toFixed(2) + " с" + span);
        }
      }
    }
    if (!sampled && layers.length) throw new Error("нет активных реплик в ASS/SRT");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function faceForClip(boxes, cfg, facts, report) {
  const valid = boxes?.filter(([l, t, r, b]) => r > l && b > t) ?? [];
  if (!valid.length) {
    report.unchecked.push("перекрытие лица текстом — нет рамки head_bbox");
    return null;
  }
  const area = ([l, t, r, b]) => Math.max(0, r - l) * Math.max(0, b - t);
  const bounds = [...valid[0]];
  for (const [i, a] of valid.entries()) {
    for (const b of valid.slice(0, i)) {
      const intersection = area([Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])]);
      if (intersection / (area(a) + area(b) - intersection) < cfg.face_iou_min) {
        report.unchecked.push("рамки головы из разных моментов без времени: привязать к кадру нельзя");
        return null;
      }
    }
    bounds[0] = Math.min(bounds[0], a[0]);
    bounds[1] = Math.min(bounds[1], a[1]);
    bounds[2] = Math.max(bounds[2], a[2]);
    bounds[3] = Math.max(bounds[3], a[3]);
  }
  return bounds.map((v, i) => v * (i % 2 ? facts.height : facts.width));
}

const regions = ["full", "q0", "q1", "q2", "q3"];
function flashGraph() {
  const branches = regions.map((r) => "[" + r + "]").join("");
  const graph = ["scale=64:64:flags=area:out_range=tv,format=yuv420p,split=5" + branches];
  for (const [i, region] of regions.entries()) {
    const crop = i ? "crop=32:32:" + ((i - 1) % 2 * 32) + ":" + (i > 2 ? 32 : 0) + "," : "";
    graph.push("[" + region + "]" + crop + "signalstats,metadata@" + region +
      "=mode=print:key=lavfi.signalstats.YAVG[out" + i + "]");
  }
  graph.push("[out0][out1][out2][out3][out4]xstack=inputs=5:layout=0_0|64_0|96_0|64_32|96_32");
  return graph.join(";");
}

function* lumaSamples(log, region) {
  const prefix = "\\[metadata@" + region + " @ [^\\]]+\\] ";
  const rows = log.matchAll(new RegExp(prefix + "frame:[^\\r\\n]*pts_time:\\s*([\\d.e+-]+)[^\\r\\n]*\\r?\\n" +
    prefix + "lavfi\\.signalstats\\.YAVG=([\\d.]+)", "gi"));
  for (const [, stamp, average] of rows) yield [Math.round(Number(stamp) * 1e6), Number(average)];
}

function firstFlashExcess(log, region, cfg, report) {
  let previous;
  let pending;
  let checked = false;
  const ends = [];
  for (const [time, luma] of lumaSamples(log, region)) {
    checked = true;
    const change = luma - previous;
    previous = luma;
    if (!(Math.abs(change) >= cfg.flash_luma_delta * 219)) continue;
    const direction = Math.sign(change);
    // Вспышка — пара противоположных скачков, завершившаяся в пределах секунды.
    if (pending?.direction !== -direction || time - pending.time >= 1e6) {
      pending = { direction, time };
      continue;
    }
    pending = undefined;
    while (ends.length && time - ends[0] >= 1e6) ends.shift();
    ends.push(time);
    if (ends.length > cfg.flash_max_per_s) return time;
  }
  if (!checked) report.unchecked.push("вспышки — нет ряда яркости кадров (" + region + ")");
  return Infinity;
}

function checkFlashes(log, cfg, report) {
  const time = Math.min(...regions.map((region) => firstFlashExcess(log, region, cfg, report)));
  if (Number.isFinite(time)) {
    report.findings.push("больше " + cfg.flash_max_per_s + " вспышек за секунду к кадру " + time / 1e6 + " с");
  }
}

export function checkFrame(file, { config = CONFIG } = {}) {
  const cfg = loadConfig(config);
  const audio = loadAudioConfig();
  const report = { findings: [], unchecked: [], notes: [], warnings: [] };
  const attempt = (label, run) => {
    try { return run(); }
    catch (error) { report.unchecked.push(label + " — " + error.message); }
  };
  const facts = attempt("метаданные ffprobe", () => probeMedia(file));
  if (!facts) return report;
  if (!facts.width || !facts.height) {
    report.unchecked.push("нет видеопотока с читаемым размером кадра");
    return report;
  }
  const still = parse(file).ext.toLowerCase() === STILL;
  attempt("текст", () => {
    const metadata = readSidecar(sidecarPath(file));
    if (metadata.engine === "remotion" || REMOTION.has(metadata.kind)) {
      throw new Error("Remotion: положение текста в готовом кадре недоступно");
    }
    if (still) throw new Error("PNG: положение текста в готовом кадре недоступно");
    if (!(facts.duration_s > 0)) throw new Error("ffprobe не определил длительность клипа");
    const face = faceForClip(metadata.head_bbox, cfg, facts, report);
    checkText(file, textFiles(file, metadata), facts, cfg, face, report);
  });
  if (still) {
    report.notes.push("PNG: проверки движения и громкости не применимы");
    return report;
  }
  attempt("замерший кадр и вспышки", () => {
    const args = signalsArgs(file, { ...DEFAULTS, freeze_min_s: cfg.freeze_min_s });
    args[args.indexOf("-vf") + 1] += "," + flashGraph();
    args.unshift("-filter_threads", "1");
    const log = ffmpeg(args, { encoding: "utf8" }).stderr;
    const { freeze } = parseSignals(log);
    for (const f of freeze) report.findings.push("замерший кадр с " + f.start + " с" + (f.end == null ? "" : " до " + f.end + " с"));
    checkFlashes(log, cfg, report);
  });
  attempt("громкость", () => {
    if (!facts.audio_codec) {
      report.findings.push("LUFS: нет звуковой дорожки, начиная с кадра 0");
      return;
    }
    const measured = measureLoudness(file, { target: audio });
    const bad = verifyFacts({ lufs: measured.i }, { lufs: { target: audio.I, tolerance: audio.tolerance } });
    for (const issue of bad) {
      report.findings.push("LUFS: " + issue.text + " — весь клип, начиная с кадра 0");
    }
  });
  return report;
}
