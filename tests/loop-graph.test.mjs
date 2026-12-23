import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { needTool } from "./helpers/need-tool.mjs";

const station = join(import.meta.dirname, "..", "scripts", "loop.mjs");
const fixture = join(import.meta.dirname, "fixtures", "contract", "loop", "lf.json");
const mediaSkip = needTool("ffmpeg") || needTool("ffprobe");

function run(tool, args) {
  const result = spawnSync(tool, args, { encoding: "utf8", timeout: 90_000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return result.stdout;
}

function stand(t) {
  const dir = mkdtempSync(join(tmpdir(), "vf-loop-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("выбор возврата сравнивает первый кадр с последним при фиксированной длине", async () => {
  const { chooseLoopStart } = await import("../scripts/lib/loop-graph.mjs");
  assert.equal(chooseLoopStart(Uint8Array.of(0, 90, 100, 90, 99), 1, 3, 2), 1);
  assert.equal(chooseLoopStart(Uint8Array.of(1, 1, 1, 1), 1, 3, 1), 0);
});

test("граф обрезает кадры, умеет растворение и собирает GIF через палитру", async () => {
  const { loopGraph, gifGraph, layoutLoopCaption } = await import("../scripts/lib/loop-graph.mjs");
  assert.match(loopGraph({ startFrame: 2, frames: 24 }), /trim=start_frame=2:end_frame=26/);
  assert.doesNotMatch(loopGraph({ startFrame: 2, frames: 24 }), /xfade|drawtext/);
  const caption = layoutLoopCaption("Слово ".repeat(8) + "\r\nПоследняя строка");
  assert.ok(caption.text.split("\n").length > 2);
  assert.equal(caption.text.replaceAll("\n", ""), "Слово ".repeat(8) + "Последняя строка");
  assert.match(loopGraph({ startFrame: 0, frames: 24, fadeFrames: 4, caption }), /xfade.*drawtext=.*textfile=caption.txt.*expansion=none/);
  assert.match(gifGraph(320), /palettegen.*paletteuse/);
});

function callLoop(args, overrides = {}, nodeArgs = []) {
  return spawnSync(process.execPath, [...nodeArgs, station, ...args, "--json"], {
    encoding: "utf8", timeout: 120_000, env: { ...process.env, ...overrides },
  });
}

function expectError(result, code, message) {
  assert.equal(result.status, code, result.error?.message ?? (result.stderr || result.stdout));
  const error = JSON.parse(result.stdout).error;
  assert.equal(error.code, code);
  assert.match(error.message, message);
}

test("dry-run требует файл и печатает план без декодирования и записи", (t) => {
  const dir = stand(t);
  const src = join(dir, "clip.mp4");
  const contract = JSON.parse(run(process.execPath, [station, "--contract", "--json"]));
  assert.equal(contract.dry_run, "plan");
  expectError(callLoop([src, "--dry-run"]), 1, /нет файла.*clip\.mp4/);
  expectError(callLoop([dir, "--dry-run"]), 1, /нет файла/);
  expectError(callLoop(["", "--dry-run"]), 2, /путь к видео/);
  writeFileSync(src, "");
  const plan = JSON.parse(run(process.execPath, [station, src, "--dry-run", "--json"]));
  assert.equal(plan.duration_s, 3);
  assert.equal(plan.seam, "match");
  assert.equal(plan.caption, false);
  assert.deepEqual(Object.keys(plan.outputs).sort(), ["gif", "mp4", "poster", "sidecar", "webm"]);
  assert.deepEqual(readdirSync(dir), ["clip.mp4"]);
  assert.equal(statSync(src).size, 0);
  for (const duration of ["1.99", "6.01"]) {
    const result = spawnSync(process.execPath, [station, "clip.mp4", "--duration", duration, "--dry-run", "--json"], { encoding: "utf8" });
    assert.equal(result.status, 2, result.stderr);
    assert.equal(JSON.parse(result.stdout).error.code, 2);
  }
});

test("контракт объявляет путь к файлу подписи", () => {
  const contract = JSON.parse(run(process.execPath, [station, "--contract", "--json"]));
  assert.equal(contract.flags.find((flag) => flag.name === "caption-export").type, "path");
});

test("файл подписи различает отсутствие файла, ошибки формата и пустую подпись", (t) => {
  const dir = stand(t);
  const src = join(dir, "clip.mp4");
  const lf = join(dir, "lf.json");
  writeFileSync(src, "");
  const plan = (path) => callLoop([src, "--dry-run", "--caption-export", path]);
  expectError(plan(lf), 1, /нет файла подписи/);
  expectError(plan(""), 2, /caption-export/);
  writeFileSync(lf, "{");
  expectError(plan(lf), 2, /файл подписи/);
  for (const data of [null, [], 42, "текст", true]) {
    writeFileSync(lf, JSON.stringify(data));
    expectError(plan(lf), 2, /файл подписи.*объект/);
  }
  for (const data of [{}, { caption: "   \r\n " }]) {
    writeFileSync(lf, JSON.stringify(data));
    const result = plan(lf);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).caption, false);
  }
  expectError(callLoop([src, "--dry-run", "--start", "-1"]), 2, /--start/);
});

test("lavfi со звуком → немые GIF, MP4, WebM, PNG-постер и sidecar", { skip: mediaSkip }, (t) => {
  const dir = stand(t);
  const src = join(dir, "клип с пробелом.mp4");
  run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=384x216:r=24:d=7",
    "-f", "lavfi", "-i", "sine=d=7", "-c:v", "libx264", "-c:a", "aac", src]);
  writeFileSync(join(dir, "клип с пробелом.json"), JSON.stringify({
    synthetic: true, synthetic_assumed: true, synthetic_basis: "решение входной станции",
  }));
  const caption = join(dir, "lf.json");
  writeFileSync(caption, JSON.stringify({ caption: "подпись: 100% [кадр], 'цитата'" }));
  const render = (...args) => JSON.parse(run(process.execPath, [station, src, "--json", ...args]));
  const probe = (file) => JSON.parse(run("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file]));
  const firstFrame = (file) => run("ffmpeg", ["-v", "error", "-i", file, "-map", "0:v:0", "-frames:v", "1", "-f", "hash", "-"]);

  for (const [seam, duration] of [["match", 6], ["dissolve", 2]]) {
    const plain = render("--seam", seam, "--duration", String(duration));
    for (const [format, codec] of [["gif", "gif"], ["mp4", "h264"], ["webm", "vp9"]]) {
      const file = plain.outputs[format];
      const facts = probe(file);
      assert.deepEqual(facts.streams.map((s) => [s.codec_type, s.codec_name]), [["video", codec]]);
      assert.ok(Math.abs(Number(facts.format.duration) - duration) <= 0.06, facts.format.duration);
      if (format === "gif") assert.deepEqual([facts.streams[0].width, facts.streams[0].height], [384, 216]);
    }
    // Справка X для мобильной загрузки GIF.
    assert.ok(statSync(plain.outputs.gif).size <= 5_000_000);
    assert.ok(readFileSync(plain.outputs.gif).includes("NETSCAPE2.0"), "GIF повторяется");
    assert.equal(probe(plain.outputs.poster).streams[0].codec_name, "png");
    // Сравниваем декодированные пиксели постера и первого кадра MP4 в одном формате.
    const pixels = (file) => run("ffmpeg", ["-v", "error", "-i", file, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "hash", "-"]);
    assert.equal(pixels(plain.outputs.poster), pixels(plain.outputs.mp4));
    const sidecar = JSON.parse(readFileSync(plain.outputs.sidecar, "utf8"));
    assert.equal(sidecar.synthetic, true);
    assert.equal(sidecar.synthetic_assumed, true);
    assert.match(sidecar.synthetic_basis, /решение входной станции/);
    assert.equal(sidecar.source, src);
    assert.equal(sidecar.measured.audio_codec, null);
    assert.equal(sidecar.measured.verified, true);

    const before = firstFrame(plain.outputs.mp4);
    const captioned = render("--seam", seam, "--duration", String(duration), "--caption-export", caption);
    assert.equal(plain.caption, false);
    assert.equal(captioned.caption, true);
    assert.notEqual(firstFrame(captioned.outputs.mp4), before);
  }
});

test("длинная подпись целиком видна на вертикальном кадре", { skip: mediaSkip }, (t) => {
  const dir = stand(t);
  const src = join(dir, "vertical.mp4");
  const lf = join(dir, "crlf.json");
  const { caption } = JSON.parse(readFileSync(fixture, "utf8"));
  writeFileSync(lf, JSON.stringify({ caption: caption.replaceAll("\n", "\r\n") }));
  run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=black:s=1080x1920:r=24:d=2",
    "-c:v", "libx264", src]);
  function pixels(args) {
    const output = JSON.parse(run(process.execPath, [station, src, "--duration", "2", "--json", ...args]));
    const result = spawnSync("ffmpeg", ["-v", "error", "-i", output.outputs.poster, "-pix_fmt", "gray",
      "-c:v", "rawvideo", "-threads:v", "1", "-f", "rawvideo", "pipe:1"], { timeout: 30_000 });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr.toString());
    return result.stdout;
  }
  const plain = pixels([]);
  const withCaption = pixels(["--caption-export", lf]);
  const width = plain.length / 720;
  assert.ok(Number.isInteger(width) && width > 0);
  assert.ok(plain.every((value) => value < 200));
  const white = withCaption.reduce((count, value, index) => {
    if (value < 200) return count;
    const column = index % width;
    assert.ok(column >= 8 && column < width - 8, `белый пиксель у края: ${column}`);
    return count + 1;
  }, 0);
  assert.ok(white > 0, "подпись видна");
  assert.ok(withCaption.equals(pixels(["--caption-export", fixture])), "CRLF и LF дают один кадр");
});

test("match сдвигается к известному повтору, dissolve учитывает запас и --start", { skip: mediaSkip }, (t) => {
  const dir = stand(t);
  const src = join(dir, "repeat.mp4");
  run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "nullsrc=s=96x96:r=24:d=2.5,geq=lum='if(eq(N,48),24,min(235,20+4*N))':cb=128:cr=128",
    "-c:v", "libx264", "-crf", "0", src]);
  const render = (...args) => JSON.parse(run(process.execPath, [station, src, "--duration", "2", "--json", ...args]));
  const hash = (file) => run("ffmpeg", ["-v", "error", "-i", file, "-f", "hash", "-"]);
  function firstLuma(file) {
    const result = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-frames:v", "1",
      "-pix_fmt", "yuv420p", "-threads:v", "1", "-f", "rawvideo", "-"], { timeout: 30_000 });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr.toString());
    return result.stdout[0];
  }
  const match = render("--seam", "match");
  assert.equal(match.start_s, 1 / 24);
  assert.ok(Math.abs(firstLuma(match.outputs.mp4) - 24) <= 2, "match начинает с кадра 1");
  const matchHash = hash(match.outputs.mp4);
  const dissolve = render("--seam", "dissolve");
  assert.equal(dissolve.start_s, 0);
  assert.ok(Math.abs(firstLuma(dissolve.outputs.mp4) - 44) <= 2, "dissolve начинает тело после первых шести кадров");
  const dissolveHash = hash(dissolve.outputs.mp4);
  assert.notEqual(dissolveHash, matchHash);
  assert.equal(render("--seam", "dissolve", "--start", "0.25").start_s, 0.25);
  assert.notEqual(hash(dissolve.outputs.mp4), dissolveHash, "--start меняет отрезок, а не только план");
  expectError(callLoop([src, "--duration", "2", "--seam", "dissolve", "--start", "0.375"]), 1, /недостаточно видеокадров/);
});

test("GIF уменьшает размер при превышении лимита и отказывает без частичного комплекта", { skip: mediaSkip }, (t) => {
  const dir = stand(t);
  const src = join(dir, "gif.mp4");
  run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=480x480:r=24:d=2", "-c:v", "libx264", src]);
  const args = [src, "--duration", "2"];
  const baseline = JSON.parse(run(process.execPath, [station, ...args, "--json"]));
  const size = statSync(baseline.outputs.gif).size;
  const limit = Math.floor(size * 0.75);
  const reduced = callLoop(args, { VF_LOOP_GIF_MAX_BYTES: String(limit) });
  assert.equal(reduced.status, 0, reduced.stderr || reduced.stdout);
  assert.ok(statSync(baseline.outputs.gif).size <= limit);
  for (const path of Object.values(baseline.outputs)) rmSync(path);
  expectError(callLoop(args, { VF_LOOP_GIF_MAX_BYTES: "1" }), 1, /GIF превышает лимит/);
  assert.deepEqual(readdirSync(dir), ["gif.mp4"]);
});

test("аварийное завершение ffmpeg сообщает сигнал", (t) => {
  const dir = stand(t);
  const src = join(dir, "clip.mp4");
  const preload = join(dir, "signal.mjs");
  writeFileSync(src, "");
  writeFileSync(preload, `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    childProcess.spawnSync = () => ({ status: null, signal: "SIGTERM", stderr: Buffer.alloc(0) });
    syncBuiltinESMExports();
  `);
  expectError(callLoop([src], {}, ["--import", pathToFileURL(preload).href]), 1, /ffmpeg.*SIGTERM/);
});
