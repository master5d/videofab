import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { die, SoftError, UsageError } from "./lib/args.mjs";
import { parseStation } from "./lib/contract.mjs";
import { writeJsonAtomic, withLock } from "./lib/atomic-json.mjs";
import { readWords } from "./lib/words.mjs";
import { alignEdl, edlFromDuplicates, keepFromEdl, validateEdl } from "./lib/edl.mjs";
import { buildGraph, graphDuration, SEAMS } from "./lib/jumpcut-graph.mjs";
import { checkSeams, padLadder, SEAM_LIMITS, seamTimes, seamWindows, seamWords } from "./lib/seam-check.mjs";
import { sidecarPath as signalsPath } from "./lib/clip-signals.mjs";
import { rangeSheet } from "./lib/frames.mjs";
import { EXIT } from "./lib/exit-codes.mjs";
import { silentAudioInput, siblingPath } from "./lib/media.mjs";
import { draftPath, durationTolerance, FPS_TOLERANCE, measureFile, measuredRecord, probeMedia, verifyFacts } from "./lib/measure.mjs";
import { AUDIO_CONFIG_PATH, loadAudioConfig } from "./lib/loudnorm.mjs";
import { assertSidecar, buildDerivedSidecar, inheritSynthetic, sidecarPath, syntheticAdvisory, writeSidecar } from "./lib/sidecar.mjs";

const CONTRACT = {
  station: "tighten",
  title: "чистка дублей по пословному транскрипту",
  usage: "usage: node scripts/tighten.mjs <video> --words <words.json> [--edl <edl.json>] [--pad <мс>] [--seam none|xfade|morph] [--seam-check] [--dry-run]",
  kind: "oneshot",
  inputs: [
    { name: "video", kind: "file", required: true, description: "исходная запись" },
    { name: "words", kind: "file", required: true, description: "пословный транскрипт с таймкодами в секундах" },
    { name: "edl", kind: "file", required: false, description: "готовый список вырезов в порядке исходника" },
    { name: "VF_AUDIO_CONFIG", kind: "env", required: false, description: "другой конфиг допуска громкости" },
  ],
  outputs: [
    { name: "ролик", kind: "file", path: "<video>.tighten.<ext>", description: "ролик после удаления дублей" },
    { name: "sidecar", kind: "file", path: "<video>.tighten.json", description: "замер выхода и происхождение synthetic" },
    { name: "EDL", kind: "file", path: "<video>.edl.json", description: "автоматический список вырезов с полем" },
    { name: "швы", kind: "file", path: "<video>.tighten.seams.json", description: "проходы проверки и пути картинок проблемных швов" },
  ],
  flags: [
    { name: "words", type: "string", description: "путь к words.json" },
    { name: "edl", type: "string", description: "путь к готовому EDL" },
    { name: "pad", type: "number", default: 80, description: "поле в мс, 30–200" },
    { name: "seam", type: "enum", default: "none", values: SEAMS, description: "шов между кусками" },
    { name: "seam-check", type: "boolean", description: "проверить швы и расширить поле проблемных вырезов" },
    { name: "dry-run", type: "boolean", description: "показать EDL и итоговую длину без рендера и записи" },
  ],
  exit_codes: [0, 1, 2, EXIT.HUMAN],
  timeout_s: null,
  dry_run: "plan",
  dry_run_example: {
    args: ["{media}", "--words", "{fixture}/words.json", "--dry-run"],
    expect: "duration_s",
  },
};

function readEdl(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new UsageError(`EDL ${file}: ${e.message}`);
  }
}

function render(source, output, keep, facts, options, duration) {
  const audio = loadAudioConfig(process.env.VF_AUDIO_CONFIG || AUDIO_CONFIG_PATH);
  const origin = inheritSynthetic(source);
  const advisory = syntheticAdvisory(origin);
  if (advisory) console.error(advisory);
  const hasAudio = facts.audio_codec != null;
  const input = hasAudio ? measureFile(source, { target: audio }) : facts;
  const stage = mkdtempSync(join(dirname(output), ".tighten-"));
  try {
    const part = join(stage, basename(draftPath(output)));
    const filter = join(stage, "jumpcut.filter");
    writeFileSync(filter, buildGraph(keep, {
      ...options, audioInput: hasAudio ? "0:a" : "1:a", muteMorph: true, trimDigits: 6,
    }));
    const result = spawnSync("ffmpeg", [
      "-v", "error", "-i", source, ...(hasAudio ? [] : silentAudioInput(facts.duration_s)),
      "-/filter_complex", filter, "-map", "[v]", "-map", "[a]",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-c:a", "aac", part,
    ], { encoding: "utf8", maxBuffer: 16 << 20 });
    if (result.status !== 0) {
      throw new SoftError(`ffmpeg: ${result.error?.message ?? result.signal ?? result.status}\n${(result.stderr ?? "").trim().slice(-1200)}`);
    }
    const measured = measureFile(part, { target: audio });
    const expected = {
      duration_s: { target: duration, tolerance: durationTolerance(duration, { fps: facts.fps, frames: keep.length + 2 }) },
      width: facts.width, height: facts.height, fps: { target: facts.fps, tolerance: FPS_TOLERANCE },
      video_codec: "h264", audio_codec: "aac",
      ...(Number.isFinite(input.lufs) ? { lufs: { target: input.lufs, tolerance: audio.tolerance } } : {}),
    };
    const bad = verifyFacts(measured, expected);
    if (bad.length) throw new SoftError(`расхождение с ожидаемым — ${bad.map((item) => item.text).join(", ")}`);
    const sidecar = assertSidecar(buildDerivedSidecar({
      source, ...origin, measured: measuredRecord(measured, expected),
    }));
    renameSync(part, output);
    writeSidecar(sidecarPath(output), sidecar);
    return measured;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

const picturePath = (output, index) => siblingPath(output, `.seam-${String(index).padStart(2, "0")}.png`);
const seamsPath = (output) => siblingPath(output, ".seams.json");

function renderChecked({ source, output, requested, words, pad, facts, options, edl, keep, duration }) {
  const ladder = padLadder(pad);
  let pads = requested.map(() => pad);
  const initial = new Map(edl.map((cut) => [cut.beat, cut]));
  let aligned = requested.map(({ beat }) => initial.get(beat));
  let affected = new Set();
  let times, windows, issues;
  const passes = [];
  for (const [step, nextPad] of ladder.entries()) {
    if (step > 0) {
      const next = pads.map((value, i) => affected.has(i) ? nextPad : value);
      if (next.every((value, i) => value === pads[i])) break;
      aligned = aligned.map((cut, i) => next[i] === pads[i] ? cut :
        alignEdl([requested[i]], words, next[i] / 1000)[0]);
      pads = next;
      edl = aligned.filter(Boolean);
      keep = keepFromEdl(edl, facts.duration_s);
      duration = graphDuration(keep, options);
    }
    const measured = render(source, output, keep, facts, options, duration);
    times = seamTimes(keep, options);
    windows = seamWindows(times, measured.duration_s);
    issues = checkSeams(output, { windows, words, keep, fps: facts.fps });
    passes.push({ pass: step + 1, pads_ms: pads, issues });
    if (!issues.length) break;
    affected = new Set();
    for (const { seam } of issues) {
      const left = keep[seam - 1][1], right = keep[seam][0];
      aligned.forEach((cut, i) => {
        if (cut && cut.start >= left && cut.end <= right) affected.add(i);
      });
    }
  }
  const flagged = new Map();
  for (const issue of issues) {
    if (!flagged.has(issue.seam)) flagged.set(issue.seam, []);
    flagged.get(issue.seam).push(issue);
  }
  const labels = flagged.size ? seamWords(words, keep, times) : [];
  const remaining = windows.filter(({ index }) => flagged.has(index)).map((window) => {
    const { index, t, from, to } = window;
    const picture = picturePath(output, index);
    rangeSheet({ video: output, from, to, words: labels.length ? labels : undefined, out: picture });
    for (const { kind, detail } of flagged.get(index)) {
      console.error(`SEAM: шов ${index} (${t.toFixed(3)} с, окно ${from.toFixed(3)}–${to.toFixed(3)} с): ${kind} — ${detail}; картинка: ${picture}`);
    }
    return { ...window, picture };
  });
  const report = { ladder_ms: ladder, passes, remaining };
  writeJsonAtomic(seamsPath(output), report);
  return { edl, duration, report };
}

function main() {
  const { flags, positionals } = parseStation(CONTRACT);
  const [src] = positionals;
  const pad = Number(flags.pad ?? 80);
  if (!(pad >= 30 && pad <= 200)) throw new UsageError("--pad: допустимый диапазон 30–200 мс");
  if (positionals.length !== 1 || !flags.words) throw new UsageError("нужны один путь к видео и --words");
  const source = resolve(src);
  if (!existsSync(source)) throw new SoftError(`нет файла: ${src}`);
  const words = readWords(flags.words);
  const facts = probeMedia(source);
  if (!(facts.duration_s > 0 && facts.fps > 0)) throw new SoftError(`не удалось прочитать длительность и fps: ${src}`);
  const requested = flags.edl ? readEdl(flags.edl) : edlFromDuplicates(words, { source });
  validateEdl(requested, facts.duration_s);
  const edl = alignEdl(requested, words, pad / 1000);
  const keep = keepFromEdl(edl, facts.duration_s);
  if (!keep.length) throw new UsageError("EDL вырезает весь исходник");
  const options = { seam: flags.seam ?? "none", fps: facts.fps };
  const duration = graphDuration(keep, options);
  const plan = { edl, duration_s: Number(duration.toFixed(6)), seam: options.seam };
  const check = flags["seam-check"];
  if (flags["dry-run"] || !edl.length) {
    if (check) plan.seam_check = { max_passes: SEAM_LIMITS.max_passes, half_s: SEAM_LIMITS.half_s,
      times: seamTimes(keep, options).map((t) => Number(t.toFixed(6))) };
    if (flags.json || flags["dry-run"]) console.log(JSON.stringify(plan, null, 2));
    if (!edl.length && check) console[flags.json || flags["dry-run"] ? "error" : "log"]("швов нет");
    else if (!flags.json && !edl.length) console.log("дублей нет");
    return;
  }

  const output = siblingPath(source, `.tighten${extname(source) || ".mp4"}`);
  const edlPath = siblingPath(source, ".edl.json");
  const outputs = [output, sidecarPath(output), ...(!flags.edl ? [edlPath] : [])];
  if (check) outputs.push(seamsPath(output), signalsPath(output), ...requested.map((_, i) => picturePath(output, i + 1)));
  const key = (file) => process.platform === "win32" ? resolve(file).toLowerCase() : resolve(file);
  const paths = [...outputs, source, flags.words, flags.edl].filter(Boolean).map(key);
  if (outputs.some((file) => paths.indexOf(key(file)) !== paths.lastIndexOf(key(file)))) {
    throw new UsageError("пути входов и выходов EDL, видео и sidecar должны различаться");
  }
  const checked = withLock(sidecarPath(output), () => {
    const result = check ? renderChecked({ source, output, requested, words, pad, facts, options, edl, keep, duration }) : null;
    if (!check) render(source, output, keep, facts, options, duration);
    if (!flags.edl) writeJsonAtomic(edlPath, result?.edl ?? edl);
    return result;
  });
  if (checked) {
    plan.edl = checked.edl;
    plan.duration_s = Number(checked.duration.toFixed(6));
    plan.seam_check = checked.report;
    if (checked.report.remaining.length) process.exitCode = EXIT.HUMAN;
    else if (!flags.json) console.log(`швы чистые за ${checked.report.passes.length} прох.`);
  }
  if (flags.json) console.log(JSON.stringify({ ...plan, output }));
  else if (!checked?.report.remaining.length) console.log(`OK ${output} · ${plan.duration_s} с`);
}

try { main(); }
catch (e) { die(e, CONTRACT.usage); }
