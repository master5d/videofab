import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SoftError, UsageError } from "./args.mjs";
import { EXIT } from "./exit-codes.mjs";
import { chooseLayout, cropCenter, layoutFilter, parseAspect } from "./clip-layout.mjs";
import { heightAboveBand } from "./hook-place.mjs";
import { probeMedia, rotationOf } from "./measure.mjs";

export const PRECHECK_BYPASS = "PRECHECK: проверка отключена (--no-precheck)";
export const PROMO_SCENE_S = 4; // Как HOOK_DUR, THOUGHT_DUR и OUTRO_DUR в promo/src/Composition.tsx.

const finding = (code, what, where) => ({ code, what, where });
export const formatFinding = ({ code, what, where }) => `PRECHECK ${code}: ${what} — ${where}`;

export function requireClean(findings) {
  if (findings.length) throw new SoftError(findings.map(formatFinding).join("\n"));
}

export function readPromoProps(path) {
  const source = resolve(path);
  let raw;
  try { raw = readFileSync(source, "utf8"); }
  catch (error) {
    requireClean([finding("SOURCE", `props не читаются (${error.code})`, source)]);
  }
  try { return JSON.parse(raw); }
  catch (error) {
    requireClean([finding("SOURCE", `props не JSON (${error.message})`, source)]);
  }
}

export function checkSource(facts, source) {
  return facts?.video_codec && facts.fps > 0 && facts.duration_s > 0 ? []
    : [finding("SOURCE", "нет читаемого видеопотока положительной длительности", source)];
}

export function probeCutSource(source, { run = spawnSync } = {}) {
  let unavailable = false;
  try {
    return probeMedia(resolve(source), { run(command, args, options) {
      const result = run(command, args, options);
      unavailable = Boolean(result.error || result.signal);
      return result;
    } });
  } catch (error) {
    if (unavailable || error.code === "NO_PROBE") {
      throw new SoftError(formatFinding(finding("UNVERIFIED", `НЕ ПРОВЕРЕНО: ${error.message}`, source)),
        { exitCode: EXIT.UNVERIFIED });
    }
    throw new SoftError(formatFinding(finding("SOURCE", `исходник не читается: ${error.message}`, source)));
  }
}

export function checkClip({ start, end }, duration, where) {
  if (start < 0 || end > duration || !(start < end)) {
    return [finding("GAP", `дыра: отрезок ${start}–${end} с вне допустимого окна 0–${duration} с или пуст`, where)];
  }
  return [];
}

export function checkLayers(layers, duration) {
  const findings = [];
  for (const { start, end, content, maxOpacity, where } of layers) {
    if (!(end > start) || !content.trim()) {
      findings.push(finding("EMPTY_LAYER", "пустой слой", where));
    } else if (Math.max(start, 0) >= Math.min(end, duration) || maxOpacity === 0) {
      findings.push(finding("INVISIBLE_LAYER", "слой ни разу не виден", where));
    }
  }
  return findings;
}

export function checkPromo(props, source) {
  if (!Array.isArray(props?.thoughts) || props.thoughts.length !== 3) {
    return [finding("EMPTY_LAYER", "thoughts должно быть ровно 3", source)];
  }
  const text = (value) => typeof value === "string" ? value : "";
  const scenes = [
    ["hook", [props.hookLine1, props.hookLine2].map(text).join(" ")],
    ...props.thoughts.map((thought, i) => [`thoughts[${i}]`, text(thought?.text)]),
    ["outro", [props.outroTitle, props.outroSubtitle, props.outroUrl].map(text).join(" ")],
  ];
  // У каждой сцены фиксированное окно и анимация достигает ненулевой непрозрачности.
  const layers = scenes.map(([name, content], i) => ({
    start: i * PROMO_SCENE_S, end: (i + 1) * PROMO_SCENE_S, content, maxOpacity: 1, where: `${source} · ${name}`,
  }));
  return checkLayers(layers, scenes.length * PROMO_SCENE_S);
}

export function probeCutAspect(source) {
  const p = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries",
    "stream=width,height,sample_aspect_ratio:stream_side_data=rotation", "-of", "json", resolve(source)],
  { encoding: "utf8", timeout: 30_000 });
  const video = JSON.parse(p.stdout).streams[0];
  const aspect = parseAspect([video.width, video.height, video.sample_aspect_ratio].join(","));
  const rotation = rotationOf(video);
  return Math.abs(rotation - 90) < 1 || Math.abs(rotation - 270) < 1 ? 1 / aspect : aspect;
}

// Первая часть графа cut. Титры добавляет станция после раскладки.
export function cutLayout(clip, facts, { mode = "auto", aspect = null, trimBand = false, cropX, inheritedCrop } = {}) {
  const vf = [];
  const { width, height } = facts;
  const marks = clip.frames;
  const markedBand = marks?.source_subtitle_band;
  const band = trimBand && !marks?.subtitle_band_error && markedBand > 0.75 && markedBand < 1 ? markedBand : null;
  const chromaX = /420|422|p010|p016|nv12|nv21/.test(facts.pix_fmt ?? "") ? 2 : 1;
  const chromaY = /420|p010|p016|nv12|nv21/.test(facts.pix_fmt ?? "") ? 2 : 1;
  const keptHeight = band == null ? height : heightAboveBand(height, band, chromaY);
  if (band != null) vf.push(`crop=iw:${keptHeight}:0:0`);
  const keptAspect = aspect == null ? null : aspect * height / keptHeight;
  const withoutSpeaker = marks ? { ...clip, frames: { ...marks, speaker_x: undefined } } : clip;
  const layout = aspect == null ? chooseLayout(withoutSpeaker, mode)
    : chooseLayout(clip, mode, { aspect: aspect < 1 && mode === "auto" ? aspect : keptAspect });
  const halfWindow = keptHeight * 9 / (32 * width);
  if (cropX !== undefined && (cropX < halfWindow || cropX > 1 - halfWindow)) {
    throw new UsageError("--crop-x: окно 9:16 выходит за кадр");
  }
  const cx = layout !== "crop" ? null
    : cropX !== undefined ? Number(cropX.toFixed(3))
    : inheritedCrop !== undefined ? inheritedCrop
    : keptAspect != null ? cropCenter(clip, keptAspect) : null;
  const lf = layoutFilter(layout, { cx });
  if (lf) vf.push(lf);
  return { vf, band, geometry: { layout, cx, width, height, keptHeight, chromaX, chromaY } };
}
