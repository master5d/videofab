import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { needTool } from "./helpers/need-tool.mjs";
import { rangeLayout } from "../scripts/lib/frames.mjs";
import { probeMedia } from "../scripts/lib/measure.mjs";

const station = fileURLToPath(new URL("../scripts/range-sheet.mjs", import.meta.url));
const run = (command, args) => spawnSync(command, args, { encoding: "utf8", timeout: 120_000 });
const cli = (...args) => run(process.execPath, [station, ...args]);
const skip = needTool("ffmpeg") || needTool("ffprobe");
function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "vf-range-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function cropPixels(file, width, height, x, y) {
  const crop = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-vf",
    `format=gray,crop=${width}:${height}:${x}:${y}`,
    "-frames:v", "1", "-f", "rawvideo", "-"], { timeout: 20_000 });
  assert.equal(crop.status, 0, String(crop.stderr));
  assert.equal(crop.stdout.length, width * height);
  return crop.stdout;
}

function brightRows(pixels, width) {
  const rows = [];
  for (let offset = 0; offset < pixels.length; offset += width) {
    if (pixels.subarray(offset, offset + width).some((pixel) => pixel > 180)) rows.push(offset / width);
  }
  return rows;
}

test("станция планирует без чтения видео, отвергает неверные границы и явный негодный вход слов", (t) => {
  const dir = workspace(t);
  const video = join(dir, "вход.mp4");
  const words = join(dir, "words.json");
  writeFileSync(video, "");
  const base = [video, "--from", "0.5", "--to", "6.5", "--dry-run"];
  assert.equal(cli(...base, "--words", words).status, 2);
  writeFileSync(words, '{"segments":[]}');
  assert.equal(cli(...base, "--words", words).status, 2);
  for (const args of [
    [video, "--to", "2"], [video, "--from", "-1", "--to", "2"],
    [video, "--from", "2", "--to", "2"], [video, "--from", "0", "--to", "121"],
    [...base, "--frames", "25"], [...base, "--frames", "1"],
  ]) assert.equal(cli(...args).status, 2, args.join(" "));
  const result = cli(...base, "--json");
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.duration_s, null);
  assert.equal(plan.times.length, 8);
  assert.equal(plan.out, join(dir, "вход.range-0p5-6p5.png"));
  assert.deepEqual(readdirSync(dir).sort(), ["words.json", "вход.mp4"]);
});

test("станция собирает PNG ожидаемого размера с волной, со словами и без них", { skip }, (t) => {
  const dir = workspace(t);
  const video = join(dir, "вход.mp4");
  const words = join(dir, "слова.json");
  const out = join(dir, "лист % со словами.png");
  const generated = run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=12:d=7",
    "-f", "lavfi", "-i", "sine=d=7", "-c:v", "libx264", "-c:a", "aac", video]);
  assert.equal(generated.status, 0, generated.stderr);
  writeFileSync(words, JSON.stringify({ words: [{ word: "слово", start: 2, end: 2 }] }));
  const frames = 3;
  // Равная ширина позволяет сравнить хэши без влияния разного размера плиток.
  const width = 639;
  const base = [video, "--from", "1", "--to", "6", "--frames", String(frames), "--width", String(width), "--json"];
  const withWords = cli(...base, "--words", words, "--out", out);
  assert.equal(withWords.status, 0, withWords.stderr);
  const rendered = JSON.parse(withWords.stdout);
  assert.equal(rendered.word_count, 1);
  assert.equal(rendered.times.length, frames);
  const layout = rangeLayout({ width, frames, aspect: 16 / 9 });
  assert.deepEqual(rendered.layout, layout);
  const size = (file) => {
    const { width, height, video_codec } = probeMedia(file);
    return [width, height, video_codec];
  };
  const pngSize = size(out);
  assert.deepEqual(pngSize, [layout.width, layout.height, "png"]);
  let x = 0;
  const hashes = layout.tile_widths.map((width, i) => {
    const pixels = cropPixels(out, width, layout.tile_h, x, 0);
    x += width;
    assert.ok(pixels.some((pixel) => pixel !== pixels[0]), `плитка ${i} содержит изображение`);
    return createHash("sha256").update(pixels).digest("hex");
  });
  assert.equal(hashes.length, frames);
  assert.equal(x, pngSize[0]);
  assert.equal(new Set(hashes).size, hashes.length, "плитки содержат разные кадры");

  const wave = cropPixels(out, layout.width, layout.wave_h, 0, layout.tile_h);
  assert.ok(wave.some((pixel) => pixel < 32), "у волны есть тёмный фон");
  assert.ok(brightRows(wave, layout.width).length > 1, "волна синуса занимает больше одной светлой строки");
  const band = cropPixels(out, layout.width, layout.words_h, 0, layout.tile_h + layout.wave_h);
  assert.ok(band.some((pixel) => pixel > 180), "белые буквы видны на тёмной полосе");
  const without = cli(...base, "--out", out);
  assert.equal(without.status, 0, without.stderr);
  assert.match(without.stderr, /подписей слов нет: --words не задан/);
  assert.deepEqual(size(out), [layout.width, layout.height - layout.words_h, "png"]);
  const pastEnd = cli(video, "--from", "1", "--to", "8");
  assert.equal(pastEnd.status, 2, pastEnd.stderr);
  assert.match(pastEnd.stderr, /длин.*7/);
});

test("немой ролик даёт плоскую полосу, пустой диапазон слов даёт пустую полосу подписей", { skip }, (t) => {
  const dir = workspace(t);
  const video = join(dir, "silent.mp4");
  const words = join(dir, "words.json");
  const generated = run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=12:d=7",
    "-c:v", "libx264", video]);
  assert.equal(generated.status, 0, generated.stderr);
  writeFileSync(words, '{"words":[{"word":"вне","start":0,"end":0}]}');
  const result = cli(video, "--from", "1", "--to", "7", "--words", words, "--frames", "3", "--json");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /звука нет/);
  assert.match(result.stderr, /слов в диапазоне нет/);
  const report = JSON.parse(result.stdout);
  assert.equal(report.word_count, 0);
  assert.ok(report.layout.words_h > 0);
  assert.equal(probeMedia(report.out).height, report.layout.height);
  const { width, tile_h, wave_h, words_h } = report.layout;
  const wave = cropPixels(report.out, width, wave_h, 0, tile_h);
  const rows = brightRows(wave, width);
  assert.ok(rows.length <= 3 && rows.every((row) => Math.abs(row - wave_h / 2) <= 1),
    "на немом видео светлые пиксели волны остаются у центра");
  const band = cropPixels(report.out, width, words_h, 0, tile_h + wave_h);
  assert.ok(band.every((pixel) => pixel === band[0]), "полоса без слов однотонная");
  const tail = cli(video, "--from", "6.9", "--to", "7", "--frames", "3", "--width", "641", "--words", words, "--json");
  assert.equal(tail.status, 0, tail.stderr);
  const tailReport = JSON.parse(tail.stdout);
  assert.equal(probeMedia(tailReport.out).width, 641);
});
