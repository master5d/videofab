import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import { die, num, SoftError, UsageError } from "./lib/args.mjs";
import { withLock } from "./lib/atomic-json.mjs";
import { parseStation } from "./lib/contract.mjs";
import { chooseLoopStart, FADE_FRAMES, gifGraph, layoutLoopCaption, LOOP_FPS, loopGraph, SAMPLE_SIZE, SEARCH_FRAMES } from "./lib/loop-graph.mjs";
import { measuredRecord, probeMedia, verifyFacts } from "./lib/measure.mjs";
import { assertSidecar, buildDerivedSidecar, inheritSynthetic, sidecarPath, syntheticAdvisory, writeSidecar } from "./lib/sidecar.mjs";

const CONTRACT = {
  station: "loop",
  title: "немая петля из клипа",
  usage: "usage: node scripts/loop.mjs <video> [--start <sec>] [--duration <2–6>] [--seam match|dissolve] [--caption-export <caption.json>] [--dry-run]",
  kind: "oneshot",
  inputs: [
    { name: "video", kind: "file", required: true, description: "одобренный клип или запись; synthetic наследуется из соседнего sidecar" },
    { name: "caption.json", kind: "file", required: false, description: "файл подписи с текстовым полем caption" },
  ],
  outputs: [
    { name: "gif", kind: "file", path: "<video>.loop.gif", description: "зацикленный GIF с палитрой, до 5 МБ" },
    { name: "mp4", kind: "file", path: "<video>.loop.mp4", description: "петля H.264 без аудио" },
    { name: "webm", kind: "file", path: "<video>.loop.webm", description: "петля VP9 без аудио" },
    { name: "poster", kind: "file", path: "<video>.loop.png", description: "первый кадр петли" },
    { name: "sidecar", kind: "file", path: "<video>.loop.json", description: "источник, унаследованный synthetic и замер MP4" },
  ],
  flags: [
    { name: "start", type: "number", default: 0, description: "начало исходного отрезка, с" },
    { name: "duration", type: "number", default: 3, description: "длина петли от 2 до 6 с, округляется до кадра" },
    { name: "seam", type: "enum", values: ["match", "dissolve"], default: "match", description: "поиск близких кадров в пределах 0,5 с или растворение с запасом 0,25 с исходника" },
    { name: "caption-export", type: "path", description: "вжечь поле caption файла подписи с переносом строк по кадру" },
    { name: "dry-run", type: "boolean", description: "показать план без чтения видео, рендера, записи и сети" },
  ],
  exit_codes: [0, 1, 2],
  timeout_s: null,
  dry_run: "plan",
  dry_run_example: { args: ["{fixture}/clip.mp4", "--dry-run"], touch: ["clip.mp4"], expect: "План петли" },
};

const GIF_MAX_BYTES = 5_000_000;

function readCaption(file) {
  if (file === undefined) return null;
  if (!file.trim()) throw new UsageError("--caption-export: нужен путь к файлу");
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) throw new SoftError(`нет файла подписи: ${file}`);
  let data;
  try { data = JSON.parse(readFileSync(file, "utf8")); }
  catch (error) { throw new UsageError(`файл подписи ${file}: ${error.message}`); }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new UsageError("файл подписи должен содержать объект JSON");
  if (data.caption != null && typeof data.caption !== "string") throw new UsageError("поле caption файла подписи должно быть строкой");
  return data.caption?.trim() ? layoutLoopCaption(data.caption) : null;
}

function ffmpeg(args, cwd) {
  const result = spawnSync("ffmpeg", ["-nostdin", "-v", "error", "-y", "-filter_complex_threads", "1", ...args], {
    cwd, timeout: 120_000, maxBuffer: 8 << 20,
  });
  if (result.status !== 0) {
    const why = result.error?.message ?? (result.signal ? `сигнал ${result.signal}` : `код ${result.status}`);
    const detail = result.stderr?.toString().trim();
    throw new SoftError(`ffmpeg: ${why}${detail ? `: ${detail}` : ""}`);
  }
  return result.stdout;
}

function render(source, start, frames, seam, caption, outputs) {
  const origin = inheritSynthetic(source);
  const advisory = syntheticAdvisory(origin);
  if (advisory) console.error(advisory);
  const fadeFrames = seam === "dissolve" ? FADE_FRAMES : 0;
  const extraFrames = fadeFrames || SEARCH_FRAMES;
  const input = ["-ss", String(start), "-i", source];
  const samples = ffmpeg([...input, "-map", "0:v:0", "-an", "-vf",
    `fps=${LOOP_FPS},scale=${SAMPLE_SIZE}:${SAMPLE_SIZE},format=gray`,
    "-frames:v", String(frames + extraFrames), "-c:v", "rawvideo", "-threads:v", "1", "-f", "rawvideo", "pipe:1"]);
  const frameBytes = SAMPLE_SIZE ** 2;
  if (samples.length < (frames + fadeFrames) * frameBytes) throw new SoftError("в отрезке недостаточно видеокадров для заданной длины и шва");
  const startFrame = fadeFrames ? 0 : chooseLoopStart(samples, frameBytes, frames, SEARCH_FRAMES);
  const dir = mkdtempSync(join(dirname(outputs.mp4), ".vf-loop-"));
  try {
    if (caption) writeFileSync(join(dir, "caption.txt"), caption.text, "utf8");
    const stagedFont = Boolean(caption) && process.platform === "win32";
    if (stagedFont) copyFileSync(join(process.env.WINDIR ?? "C:/Windows", "Fonts", "arial.ttf"), join(dir, "caption.ttf"));
    ffmpeg([...input, "-filter_complex", loopGraph({ startFrame, frames, fadeFrames, caption, stagedFont }),
      "-map", "[v]", "-an", "-frames:v", String(frames), "-c:v", "libx264", "-crf", "18", "-movflags", "+faststart", "loop.mp4"], dir);
    const master = ["-i", "loop.mp4"];
    ffmpeg([...master, "-map", "0:v:0", "-an", "-c:v", "libvpx-vp9", "-crf", "30", "-b:v", "0", "loop.webm"], dir);
    ffmpeg([...master, "-map", "0:v:0", "-frames:v", "1", "-update", "1", "loop.png"], dir);
    const requestedLimit = Number(process.env.VF_LOOP_GIF_MAX_BYTES);
    const gifLimit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, GIF_MAX_BYTES) : GIF_MAX_BYTES;
    const gif = join(dir, "loop.gif");
    for (const size of [480, 320, 240, 160]) {
      ffmpeg([...master, "-filter_complex", gifGraph(size), "-map", "[v]", "-an", "-loop", "0", "loop.gif"], dir);
      if (statSync(gif).size <= gifLimit) break;
    }
    if (statSync(gif).size > gifLimit) throw new SoftError(`GIF превышает лимит ${gifLimit} байт`);

    const expected = { duration_s: { target: frames / LOOP_FPS, tolerance: 1 / LOOP_FPS }, audio_codec: null };
    let measured;
    for (const [format, codec] of [["mp4", "h264"], ["webm", "vp9"], ["gif", "gif"]]) {
      const facts = probeMedia(join(dir, `loop.${format}`));
      const checks = { ...expected, video_codec: codec };
      const errors = verifyFacts(facts, checks);
      if (errors.length) throw new SoftError(`${format}: ${errors.map((item) => item.text).join(", ")}`);
      if (format === "mp4") measured = measuredRecord(facts, checks);
    }
    const sidecar = assertSidecar(buildDerivedSidecar({ source, ...origin, measured }));
    writeSidecar(join(dir, "loop.json"), sidecar);
    withLock(outputs.mp4, () => {
      for (const [key, extension] of [["mp4", "mp4"], ["webm", "webm"], ["gif", "gif"], ["poster", "png"], ["sidecar", "json"]]) {
        renameSync(join(dir, `loop.${extension}`), outputs[key]);
      }
    });
    return start + startFrame / LOOP_FPS;
  } finally {
    for (const file of readdirSync(dir)) rmSync(join(dir, file), { force: true });
    rmdirSync(dir);
  }
}

try {
  const { flags, positionals } = parseStation(CONTRACT);
  if (positionals.length !== 1 || !positionals[0].trim()) throw new UsageError("нужен один путь к видео");
  const start = num(flags, "start", 0);
  const duration = num(flags, "duration", 3);
  if (start < 0) throw new UsageError("--start должен быть неотрицательным");
  if (duration < 2 || duration > 6) throw new UsageError("--duration должен быть от 2 до 6 с");
  const frames = Math.round(duration * LOOP_FPS);
  const seam = flags.seam ?? "match";
  const source = resolve(positionals[0]);
  if (!statSync(source, { throwIfNoEntry: false })?.isFile()) throw new SoftError(`нет файла: ${source}`);
  const { dir, name } = parse(source);
  const base = join(dir, `${name}.loop`);
  const mp4 = `${base}.mp4`;
  const outputs = { mp4, webm: `${base}.webm`, gif: `${base}.gif`, poster: `${base}.png`, sidecar: sidecarPath(mp4) };
  const caption = readCaption(flags["caption-export"]);
  const report = { source, start_s: start, duration_s: frames / LOOP_FPS, seam, caption: Boolean(caption), outputs };
  if (!flags["dry-run"]) {
    report.start_s = render(source, start, frames, seam, caption, outputs);
  }
  if (flags.json) console.log(JSON.stringify(report));
  else {
    console.log(`${flags["dry-run"] ? "План петли" : "Петля"}: ${report.duration_s} с, шов ${seam}, ${caption ? "с подписью" : "без подписи"}`);
    for (const file of Object.values(outputs)) console.log(`→ ${file}`);
  }
} catch (error) {
  die(error, CONTRACT.usage);
}
