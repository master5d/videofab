import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { needTool } from "./helpers/need-tool.mjs";
import { readWords } from "../scripts/lib/words.mjs";
import { probeMedia } from "../scripts/lib/measure.mjs";
import { alignEdl, edlFromDuplicates, keepFromEdl, validateEdl } from "../scripts/lib/edl.mjs";
import { buildGraph } from "../scripts/lib/jumpcut-graph.mjs";

const station = fileURLToPath(new URL("../scripts/tighten.mjs", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/contract/tighten/words.json", import.meta.url));
const run = (src, ...args) => spawnSync(process.execPath, [station, src, "--words", fixture, ...args], {
  encoding: "utf8", timeout: 60_000,
});
const media = needTool("ffmpeg") || needTool("ffprobe");

function syntheticVideo(t, { audio = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "vf-edl-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const src = join(dir, "source.mp4");
  const result = spawnSync("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x96:r=25:d=3",
    ...(audio ? ["-f", "lavfi", "-i", "sine=f=440:d=3", "-c:a", "aac"] : []),
    "-c:v", "libx264", src,
  ], { encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
  return { dir, src };
}

test("EDL нормализует слова, продлевает совпадение и оставляет последний из трёх дублей", () => {
  const words = readWords(fixture);
  const last = words.slice(6).map((w) => ({
    ...w, start: Number((w.start + 1).toFixed(2)), end: Number((w.end + 1).toFixed(2)),
  }));
  const edl = edlFromDuplicates([...words, ...last]);
  assert.equal(edl.length, 1);
  assert.equal(edl[0].start, 0.64);
  assert.equal(edl[0].end, 2.36);
  assert.match(edl[0].quote, /^One, two three four five/);
  assert.deepEqual(edlFromDuplicates(words.slice(0, 6)), []);
  assert.deepEqual(edlFromDuplicates([...words.slice(0, 6), ...last.map((w) => ({
    ...w, start: w.start + 20, end: w.end + 20,
  }))]), []);
});

test("EDL пропускает повтор из трёх слов и вырезает повтор ровно из четырёх", () => {
  const timedWords = (phrase) => phrase.split(" ").map((word, i) => ({
    word, start: i, end: i + 0.5,
  }));
  assert.deepEqual(edlFromDuplicates(timedWords("a b c x a b c y")), []);
  const cuts = edlFromDuplicates(timedWords("a b c d x a b c d y"));
  assert.deepEqual(cuts.map(({ start, end, quote }) => ({ start, end, quote })), [
    { start: 0, end: 5, quote: "a b c d" },
  ]);
});

test("alignEdl сужает ручной вырез, когда обе границы попали внутрь слов", () => {
  const words = readWords(fixture);
  const requested = { source: "source.mp4", start: 0.68, end: 1.40, beat: 1, quote: "two three", reason: "дубль" };
  const cuts = alignEdl([requested], words, 0.08);
  assert.deepEqual(cuts, [{ ...requested, start: 0.72, end: 1.28 }]);
  const [{ start, end }] = cuts;
  assert.ok(start >= requested.start && end <= requested.end);
  for (const word of words.filter(({ zero_length }) => !zero_length)) {
    assert.ok(!(word.start < start && start < word.end), word.word);
    assert.ok(!(word.start < end && end < word.end), word.word);
  }
  assert.deepEqual(alignEdl([{ ...requested, start: 0.66, end: 0.70 }], words, 0.08), []);
});

test("buildGraph приглушает звуковую вставку morph по запросу", () => {
  const keep = [[0, 1], [2, 3]];
  const insertion = /\[0:a\]atrim=start=1\.000:end=1\.160,asetpts=PTS-STARTPTS/;
  assert.match(buildGraph(keep, { seam: "morph", muteMorph: true }),
    new RegExp(insertion.source + String.raw`,volume=0\[ma0\];`));
  assert.match(buildGraph(keep, { seam: "morph" }),
    new RegExp(insertion.source + String.raw`\[ma0\];`));
});

test("buildGraph применяет точность trimDigits к видео и звуку", () => {
  const keep = [[0.1234567, 1.2345678]];
  const precise = buildGraph(keep, { trimDigits: 6 });
  assert.match(precise, /\[0:v\]trim=start=0\.123457:end=1\.234568,/);
  assert.match(precise, /\[0:a\]atrim=start=0\.123457:end=1\.234568,/);
  const standard = buildGraph(keep);
  assert.match(standard, /\[0:v\]trim=start=0\.123:end=1\.235,/);
  assert.match(standard, /\[0:a\]atrim=start=0\.123:end=1\.235,/);
});

test("поле вне диапазона 30–200 мс даёт usage до чтения видео", () => {
  for (const pad of ["29", "201"]) {
    const result = run("absent.mp4", "--pad", pad, "--json");
    assert.equal(result.status, 2, result.stderr);
    assert.match(JSON.parse(result.stdout).error.message, /30.*200/);
  }
});

test("dry-run показывает границы реза между словами, поле и итоговую длину без записи", { skip: media }, (t) => {
  const { dir, src } = syntheticVideo(t);
  const result = run(src, "--dry-run", "--json");
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.deepEqual(plan.edl.map(({ start, end }) => [start, end]), [[0.64, 1.28]]);
  assert.equal(plan.duration_s, 2.36);
  for (const { start, end } of plan.edl) {
    for (const word of readWords(fixture)) {
      assert.ok(!(word.start < start && start < word.end));
      assert.ok(!(word.start < end && end < word.end));
    }
  }
  assert.deepEqual(readdirSync(dir), ["source.mp4"]);
  const changedPad = run(src, "--dry-run", "--json", "--pad", "200");
  assert.equal(changedPad.status, 0, changedPad.stderr);
  assert.equal(JSON.parse(changedPad.stdout).edl[0].end, 1.16);
});

test("готовый EDL даёт два куска, тихий AAC и проверенный sidecar с провенансом", { skip: media }, (t) => {
  const { dir, src } = syntheticVideo(t);
  const edl = join(dir, "manual.json");
  writeFileSync(edl, JSON.stringify([{ source: src, start: 0.64, end: 1.36, beat: 1, quote: "two three", reason: "дубль" }]));
  writeFileSync(join(dir, "source.json"), JSON.stringify({ synthetic: false, synthetic_assumed: true, synthetic_basis: "assumed" }));
  const result = run(src, "--edl", edl);
  assert.equal(result.status, 0, result.stderr);
  const facts = probeMedia(join(dir, "source.tighten.mp4"));
  assert.ok(Math.abs(facts.duration_s - (0.64 + 3 - 1.28)) <= 1 / 25, facts.duration_s);
  assert.equal(facts.audio_codec, "aac");
  assert.ok(!existsSync(join(dir, "source.tighten.part.mp4")));
  const sidecar = JSON.parse(readFileSync(join(dir, "source.tighten.json"), "utf8"));
  assert.equal(sidecar.synthetic, false);
  assert.equal(sidecar.synthetic_assumed, true);
  assert.equal(sidecar.source, src);
  assert.equal(sidecar.measured.verified, true);
});

test("автоматический монтаж записывает EDL рядом, пустой EDL не создаёт выходов", { skip: media }, (t) => {
  const { dir, src } = syntheticVideo(t, { audio: true });
  const edl = join(dir, "empty.json");
  writeFileSync(edl, "[]");
  const empty = run(src, "--edl", edl);
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /дублей нет/);
  assert.deepEqual(readdirSync(dir), ["empty.json", "source.mp4"]);
  const result = run(src);
  assert.equal(result.status, 0, result.stderr);
  const [cut] = JSON.parse(readFileSync(join(dir, "source.edl.json"), "utf8"));
  assert.deepEqual(Object.keys(cut).sort(), ["beat", "end", "quote", "reason", "source", "start"]);
  assert.equal(cut.source, src);
  assert.equal(cut.end, 1.28);
});

test("ошибка рендера очищает черновик и не публикует результат", { skip: media }, (t) => {
  const { dir, src } = syntheticVideo(t);
  // ffprobe распознаёт исходник, но ffmpeg не может выбрать контейнер выхода.
  const fakeExt = join(dir, "source.unknown");
  renameSync(src, fakeExt);
  const result = run(fakeExt);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /ffmpeg/);
  assert.deepEqual(readdirSync(dir), ["source.unknown"]);
});

test("готовый EDL с пересечениями или выходом за длительность отклоняется", () => {
  const first = { source: "source.mp4", start: 1, end: 2, beat: 1, quote: "", reason: "дубль" };
  assert.throws(() => validateEdl([first, { ...first, start: 1.9, end: 2.5, beat: 2 }]), /№2/);
  assert.throws(() => keepFromEdl([first], 1.9), /№1/);
  assert.deepEqual(keepFromEdl([first], 3), [[0, 1], [2, 3]]);
});

test("план и рендер учитывают нахлёст xfade и вставку morph", { skip: media }, (t) => {
  const { dir, src } = syntheticVideo(t, { audio: true });
  for (const [seam, duration] of [["xfade", 2.26], ["morph", 2.52]]) {
    const plan = run(src, "--seam", seam, "--dry-run", "--json");
    assert.equal(plan.status, 0, plan.stderr);
    assert.equal(JSON.parse(plan.stdout).duration_s, duration);
    const result = run(src, "--seam", seam);
    assert.equal(result.status, 0, result.stderr);
    const facts = probeMedia(join(dir, "source.tighten.mp4"));
    assert.ok(Math.abs(facts.duration_s - duration) <= 1 / 25, `${seam}: ${facts.duration_s}`);
  }
});
