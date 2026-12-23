import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { die, num, SoftError, UsageError } from "./lib/args.mjs";
import { clipIdOf, listClipVersions, planClipVersion, withClipVersionStage, writeClipVersion } from "./lib/clip-versions.mjs";
import { parseStation } from "./lib/contract.mjs";
import { DEFAULT_HOOK_WINDOW_S } from "./lib/frames.mjs";
import { graphDuration } from "./lib/jumpcut-graph.mjs";
import { draftPath, durationTolerance, measureFile, measuredRecord, verifyFacts } from "./lib/measure.mjs";
import { buildRepackGraph, keywordAss, pickKeywords, planKeep, repackEligibility, REPACK_BASE_ZOOM,
  REPACK_SEAM_AMOUNT } from "./lib/repack-graph.mjs";
import { sha256File } from "./lib/select.mjs";
import { readSidecar, sidecarPath, updateSidecar } from "./lib/sidecar.mjs";
import { CTA_DUR_S, ctaWindow } from "./lib/titles.mjs";
import { sourceToTight } from "./lib/word-cue.mjs";
import { readWords } from "./lib/words.mjs";

const CONTRACT = {
  station: "repack",
  title: "предлагает пересборку говорящей головы",
  usage: "usage: node scripts/repack.mjs <clip-NN.mp4|clip-NN-vK.mp4> [--words <words.json>] [--segments <segments.json>] [--hook-dur 2.5] [--cta-dur 3] [--dry-run] [--json]",
  kind: "oneshot",
  inputs: [
    { name: "клип", kind: "file", required: true, description: "последняя версия клипа в каталоге clips" },
    { name: "words.json", kind: "file", required: true, description: "пословные отметки исходника" },
    { name: "segments.json", kind: "file", required: true, description: "пробы лиц по клипам" },
  ],
  outputs: [
    { name: "версия", kind: "file", description: "clip-NN-vK.mp4 и sidecar с repacked" },
    { name: "предложение", kind: "file", description: "pro_suggested в sidecar основы" },
  ],
  flags: [
    { name: "words", type: "string", description: "путь к словам вместо words.json в прогоне" },
    { name: "segments", type: "string", description: "путь к пробам вместо segments.json в прогоне" },
    { name: "hook-dur", type: "number", default: DEFAULT_HOOK_WINDOW_S, description: "длительность хука, с" },
    { name: "cta-dur", type: "number", default: CTA_DUR_S, description: "длительность призыва, с" },
    { name: "dry-run", type: "boolean", description: "план без рендера и записи файлов" },
  ],
  exit_codes: [0, 1, 2, 3],
  timeout_s: 300,
  dry_run: "plan",
  dry_run_example: { args: ["{fixture}/clips/clip-01.mp4", "--dry-run"], expect: "clip-01-v2.mp4" },
};

const CLIP = { kind: "clip" };

// planClipVersion вычисляет SHA-256 основы. План без рендера выводит имя только по каталогу.
function dryVersionName(dir, id, version) {
  const prefix = id + "-v";
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const { name } = entry;
    if (!entry.isFile() || !name.startsWith(prefix)) continue;
    const match = /^([1-9]\d*)[.-]/.exec(name.slice(prefix.length));
    if (match) version = Math.max(version, Number(match[1]));
  }
  if (!Number.isSafeInteger(version + 1)) throw new UsageError(`номер следующей версии ${id} вне диапазона`);
  return `${prefix}${version + 1}`;
}

function render(version, stage, side, plan) {
  const part = draftPath(join(stage, plan.file));
  writeFileSync(join(stage, "graph.txt"), plan.graph);
  if (plan.titles.length) writeFileSync(join(stage, "key.ass"), keywordAss(plan.titles));
  const result = spawnSync("ffmpeg", ["-nostdin", "-v", "error", "-i", version.base.path,
    "-/filter_complex", "graph.txt", "-map", "[v]", "-map", "[a]",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", part],
  { cwd: stage, encoding: "utf8", timeout: CONTRACT.timeout_s * 1000 });
  if (result.status !== 0) throw new SoftError(`рендер ffmpeg: ${result.error?.message ?? result.stderr?.trim().slice(-1200)}`);

  let facts;
  try { facts = measureFile(part); }
  catch (e) { throw new SoftError(`замер пересборки: ${e.message}`); }
  const expected = {
    // trim округляет конец каждого куска до кадра, поэтому допуск растёт с числом кусков — как у jumpcut и tighten, но без их пола 0,25 с.
    duration_s: { target: plan.duration_s, tolerance: durationTolerance(plan.duration_s,
      { fps: side.measured.fps || 30, frames: plan.cuts + 2, floor: 0, rel: 0 }) },
    width: 1080, height: 1920, video_codec: "h264", audio_codec: "aac",
  };
  const bad = verifyFacts(facts, expected);
  if (bad.length) throw new SoftError(`замер пересборки: ${bad.map(item => item.text).join(", ")}`);

  const repacked = {
    removed_s: plan.removed_s, seams: plan.cuts, zoom: { base: REPACK_BASE_ZOOM, seam: REPACK_SEAM_AMOUNT },
    vignette: true, titles: plan.titles,
  };
  const proposal = { ...repacked, file: plan.file, sha256: sha256File(part), at: new Date().toISOString() };
  const { pro_suggested: previous, ...original } = side;
  const output = writeClipVersion(version, { part, sidecar: { ...original, measured: measuredRecord(facts, expected), repacked },
    kind: CLIP.kind, stage });
  try {
    updateSidecar(sidecarPath(version.base.path), { pro_suggested: proposal }, CLIP);
  } catch (e) {
    unlinkSync(output);
    unlinkSync(sidecarPath(output));
    throw new SoftError(`предложение пересборки не записано: ${e.message}`);
  }
}

function main() {
  const { flags, positionals } = parseStation(CONTRACT);
  const [arg] = positionals;
  const file = arg && resolve(arg);
  const clipId = file && clipIdOf(basename(file));
  if (!clipId || positionals.length !== 1 || basename(dirname(file)) !== "clips") throw new UsageError("нужен один путь clips/clip-NN[-vK].mp4");
  const hookS = num(flags, "hook-dur", DEFAULT_HOOK_WINDOW_S);
  const ctaS = num(flags, "cta-dur", CTA_DUR_S);
  if (hookS < 0 || ctaS <= 0) throw new UsageError("длительность хука должна быть неотрицательной, призыва — положительной");
  if (!existsSync(file)) throw new SoftError(`нет файла: ${file}`);
  const dir = dirname(file);
  const versions = listClipVersions(dir, clipId);
  const latest = versions.at(-1);
  if (latest?.path !== file) throw new UsageError(`основа ${clipId} — последняя версия ${latest?.file ?? "не найдена"}`);
  if (!existsSync(sidecarPath(file))) throw new UsageError(`нет sidecar: ${sidecarPath(file)}`);
  const side = readSidecar(sidecarPath(file), CLIP);
  const skip = (reasons, unverified = false) => {
    if (flags.json) console.log(JSON.stringify({ applicable: false, reasons }));
    else console.log(`${unverified ? "НЕ ПРОВЕРЕНО" : "не применяется"}: ${reasons.join(", ")}`);
    if (unverified) {
      if (flags.json) console.error(`НЕ ПРОВЕРЕНО: ${reasons.join(", ")}`);
      process.exitCode = 3;
    }
  };
  const prior = versions.at(-2);
  if (side.repacked || (prior && existsSync(sidecarPath(prior.path)) &&
      readSidecar(sidecarPath(prior.path)).pro_suggested?.file === latest.file)) {
    return skip(["пересборка уже предложена"]);
  }
  const wordsFile = resolve(flags.words ?? join(dir, "..", "words.json"));
  const words = existsSync(wordsFile) ? readWords(wordsFile) : undefined;
  const segmentsFile = resolve(flags.segments ?? join(dir, "..", "segments.json"));
  let segments;
  if (existsSync(segmentsFile)) {
    try { segments = JSON.parse(readFileSync(segmentsFile, "utf8")); }
    catch (e) { throw new UsageError(`segments.json не читается: ${e.message}`); }
    if (!Array.isArray(segments?.clips)) throw new UsageError("segments.json: нужен массив clips");
  }
  const eligibility = repackEligibility(side, segments?.clips[Number(clipId.slice(5)) - 1], { words });
  if (!eligibility.ok) return skip(eligibility.reasons, eligibility.unverified);

  const opts = { startS: side.start, endS: side.end };
  const { keep, removed_s } = planKeep(words, opts);
  const duration_s = graphDuration(keep);
  let cta;
  if (side.cta) {
    const { start } = ctaWindow(side.end - side.start, ctaS);
    const first = keep.find(([, end]) => end > start);
    cta = { start: first ? sourceToTight(Math.max(start, first[0]), { keep }) : duration_s };
  }
  const titles = pickKeywords(words, { ...opts, keep, hookS, ctaWindow: cta ?? { start: duration_s } });
  if (!titles.length) console.error("ключевых слов меньше трёх: титры не предлагаются");
  const version = flags["dry-run"] ? null : planClipVersion(dir, clipId, { expectedFile: basename(file) });
  const name = version?.name ?? dryVersionName(dir, clipId, latest.version);
  const plan = {
    applicable: true, reasons: [], file: `${name}.mp4`, keep, removed_s, cuts: keep.length - 1, duration_s, titles,
    ...buildRepackGraph(keep, side.head_bbox, { assFile: titles.length ? "key.ass" : undefined }),
  };
  if (version) withClipVersionStage(version, stage => render(version, stage, side, plan));
  if (flags.json || flags["dry-run"]) console.log(JSON.stringify(plan));
  else console.log(`предложена пересборка: ${plan.file}`);
}

try { main(); }
catch (e) { die(e, CONTRACT.usage); }

