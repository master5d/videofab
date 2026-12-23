import assert from "node:assert/strict";
import { test } from "node:test";
import { repackEligibility, planKeep, pickKeywords, buildRepackGraph, overlaySafe, keywordAss,
  AIR_S, MIN_PAUSE_S, REPACK_BASE_ZOOM, REPACK_SEAM_AMOUNT } from "../scripts/lib/repack-graph.mjs";
import { sourceToTight } from "../scripts/lib/word-cue.mjs";

const side = { start: 10, end: 22, layout: "crop", crop_x: 0.5,
  measured: { width: 1080, height: 1920 }, head_bbox: [[0.4, 0.2, 0.6, 0.4]] };
const frame = [{ bbox: side.head_bbox[0], cx: 0.5 }];
const clip = { frames: { faces: Array(10).fill(frame) } };
const words = [{ word: "первое", start: 11, end: 12 }, { word: "второе", start: 13, end: 14 }];

test("пересборка проверяет геометрию, монтаж, лица и доступность отметок", () => {
  const check = (patch = {}, entry = clip, input = words) => repackEligibility({ ...side, ...patch }, entry, { words: input });
  assert.equal(check().ok, true);
  for (const measured of [
    { width: 1920, height: 1080 }, { width: 1080, height: 1080 },
    { width: 1920, height: 1920 }, undefined,
  ]) {
    const result = check({ measured });
    assert.equal(result.ok, false);
    assert.equal(result.unverified, false);
    assert.match(result.reasons.join("\n"), /1080×1920/);
  }
  for (const layout of ["fit", "split", "none"]) assert.equal(check({ layout }).ok, false);
  for (const key of ["speaker_cuts", "punch_in", "tightened", "repacked"]) assert.equal(check({ [key]: {} }).ok, false);
  assert.equal(check({ crop_x: undefined }).ok, false);
  for (const [length, ok] of [[1.32, false], [1.2, true]]) {
    assert.equal(check({ split_ranges: [{ from: 0, to: length }] }).ok, ok);
  }
  for (const [n, ok] of [[6, false], [7, true]]) {
    assert.equal(check({}, { frames: { faces: [...Array(n).fill(frame), ...Array(10 - n).fill([...frame, ...frame])] } }).ok, ok);
  }
  const screen = check({}, { frames: { no_face: true, onscreen_text: true } });
  assert.equal(screen.unverified, false);
  assert.equal(screen.ok, false);
  assert.ok(screen.reasons.length > 0);
  for (const result of [check({}, {}), check({ head_bbox: [] }), check({}, clip, [])]) {
    assert.equal(result.ok, false);
    assert.equal(result.unverified, true);
    assert.ok(result.reasons.length > 0);
  }
});

test("паузы внутри окна оставляют воздух и сохраняют нулевую метку", () => {
  assert.ok(MIN_PAUSE_S >= 2 * AIR_S + 0.1);
  const input = [...words, { word: "метка", start: 14.25, end: 14.25 },
    { word: "конец", start: 14.5, end: 15 }, { word: "рядом", start: 15.2, end: 16 }];
  const { keep, removed_s } = planKeep(input, { startS: 10, endS: 22 });
  assert.deepEqual(keep.map(interval => interval.map(t => Number(t.toFixed(9)))), [[0, 2.12], [2.88, 12]]);
  assert.ok(Math.abs(removed_s - 0.76) < 1e-9);
});

test("слова выбираются по выходной линии с границами хука и призыва", () => {
  const input = ["лишнее", "alphabet", "brilliant", "creative", "different", "elephant", "floating", "grateful",
    "hardware", "internet", "language", "something", "outside"].map((word, i) => ({ word, start: i * 3, end: i * 3 + 0.2 }));
  const opts = { startS: 0, endS: 39, keep: [[0, 7], [8.5, 39]], hookS: 2.5, ctaWindow: { start: 34 } };
  const picked = pickKeywords(input, opts);
  assert.equal(picked.length, 5);
  assert.deepEqual(picked, pickKeywords(input, opts));
  assert.deepEqual(picked.map(x => x.word), pickKeywords([...input].reverse(), opts).map(x => x.word));
  for (const [i, title] of picked.entries()) {
    assert.equal(title.word, input[title.word_index].word);
    assert.equal(title.t, sourceToTight(input[title.word_index].start, opts));
    assert.ok(title.t >= 2.5 && title.t + 1.2 <= 34);
    assert.ok(i === 0 || title.t - picked[i - 1].t >= 2.5);
    assert.notEqual(title.word, "something");
  }
  assert.deepEqual(pickKeywords(input.slice(0, 2), opts), []);
  const candidates = input.slice(8);
  const selection = pickKeywords(candidates, { ...opts, ctaWindow: undefined });
  assert.deepEqual(selection.map(x => x.word), ["hardware", "internet", "language", "outside"]);
});

const cue = (word, start, end = start + 0.4) => ({ word, start, end });

test("нулевая метка не становится границей паузы между словами", () => {
  const input = [cue("начало", 0, 1), cue("метка", 1.05, 1.05)];
  const opts = { startS: 0, endS: 3 };
  const pause = planKeep([...input, cue("конец", 2)], opts);
  assert.deepEqual(pause.keep, [[0, 1.12], [1.88, 3]]);
  assert.ok(Math.abs(pause.removed_s - 0.76) < 1e-9);
  assert.deepEqual(planKeep([...input, cue("конец", 1.3)], opts), {
    keep: [[0, 3]], removed_s: 0,
  });
});
const keywordOptions = { startS: 0, endS: 40, keep: [[0, 40]], hookS: 0 };
const keywordNames = (input, options) =>
  pickKeywords(input, { ...keywordOptions, ...options }).map(title => title.word);

test("титры исключают слово до конца хука и допускают слово на границе", () => {
  const input = [cue("configuration", 0), cue("network", 3), cue("hardware", 6), cue("language", 9)];
  assert.deepEqual(keywordNames(input, { hookS: 3 }), ["network", "hardware", "language"]);
  assert.deepEqual(keywordNames(input, { hookS: 0 }), ["configuration", "network", "hardware", "language"]);
});

test("титры исключают пересечение с призывом и допускают окончание на границе", () => {
  const input = [cue("network", 0), cue("hardware", 4), cue("language", 18.8),
    cue("configuration", 19.5), cue("documentation", 23)];
  assert.deepEqual(keywordNames(input, { ctaWindow: { start: 20 } }), ["network", "hardware", "language"]);
  assert.deepEqual(keywordNames(input, { ctaWindow: undefined }), ["network", "hardware", "configuration", "documentation"]);
});

test("титры исключают слова внутри выреза и поперёк его границы", () => {
  const input = [cue("network", 0), cue("hardware", 3), cue("configuration", 7.2, 7.6),
    cue("documentation", 6.8, 7.2), cue("language", 8.5), cue("internet", 13)];
  assert.deepEqual(keywordNames(input, { keep: [[0, 7], [8.5, 39]] }),
    ["network", "hardware", "language", "internet"]);
});

test("граф ставит масштаб на выходных склейках и сохраняет полосы текста", () => {
  const keep = [[0, 2.12], [2.88, 12]];
  const { graph, seamTimes } = buildRepackGraph(keep, side.head_bbox, { assFile: "key.ass" });
  assert.deepEqual(seamTimes, [sourceToTight(2.88, { keep })]);
  assert.match(graph, /scale=.*eval=frame,crop=1080:1920:.*vignette=.*ass=key\.ass/);
  assert.match(keywordAss([{ word: "Словарь", t: 3.999 }]), /0:00:04\.00,0:00:05\.20,Key/);
  assert.ok(overlaySafe(REPACK_BASE_ZOOM * (1 + REPACK_SEAM_AMOUNT), 1920 * 0.04));
  assert.equal(overlaySafe(2, 300), false);
});

import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { needTool } from "./helpers/need-tool.mjs";
import { readSidecar, sidecarPath } from "../scripts/lib/sidecar.mjs";
import { sha256File } from "../scripts/lib/select.mjs";
import { probeMedia } from "../scripts/lib/measure.mjs";

const fixture = fileURLToPath(new URL("./fixtures/contract/repack/", import.meta.url));
const station = fileURLToPath(new URL("../scripts/repack.mjs", import.meta.url));
const run = (file, ...args) => spawnSync(process.execPath, [station, file, "--json", ...args], { encoding: "utf8", timeout: 120_000 });

function fixtureCopy(t) {
  const dir = mkdtempSync(join(tmpdir(), "vf-repack-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(fixture, dir, { recursive: true });
  return { dir, file: join(dir, "clips", "clip-01.mp4") };
}

test("станция выдаёт план без записи, проверяет вход и причины отказа", t => {
  const { dir, file } = fixtureCopy(t);
  const sideFile = sidecarPath(file);
  const baseHash = sha256File(sideFile);
  const orig = readdirSync(join(dir, "clips"));
  const dry = run(file, "--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  const plan = JSON.parse(dry.stdout);
  assert.equal(plan.applicable, true);
  assert.equal(plan.keep.length, 3);
  assert.equal(plan.titles.length, 3);
  assert.match(plan.graph, /ass=key\.ass/);
  const shorterHook = run(file, "--dry-run", "--hook-dur", "0", "--cta-dur", "1");
  assert.equal(shorterHook.status, 0, shorterHook.stderr);
  for (const flag of ["--hook-dur", "--cta-dur"]) assert.equal(run(file, "--dry-run", flag, "abc").status, 2);
  assert.deepEqual(readdirSync(join(dir, "clips")), orig);
  assert.equal(sha256File(sideFile), baseHash);
  assert.equal(run(join(dir, "clips", "clip-99.mp4"), "--dry-run").status, 1);
  const broken = run(file);
  assert.equal(broken.status, 1, broken.stderr);
  assert.equal(JSON.parse(broken.stdout).error.code, 1);
  assert.deepEqual(readdirSync(join(dir, "clips")), orig);
  assert.equal(sha256File(sideFile), baseHash);
  const seg = join(dir, "segments.json");
  writeFileSync(seg, JSON.stringify({ clips: [{}] }));
  assert.equal(run(file).status, 3);
  writeFileSync(seg, readFileSync(join(fixture, "segments.json")));
  rmSync(join(dir, "words.json"));
  assert.equal(run(file).status, 3);
  const side = JSON.parse(readFileSync(sideFile, "utf8"));
  writeFileSync(sideFile, JSON.stringify({ ...side, layout: "fit" }));
  const skipped = run(file);
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.equal(JSON.parse(skipped.stdout).applicable, false);
  assert.deepEqual(readdirSync(join(dir, "clips")), orig);
});

test("станция переносит начало призыва из выреза и учитывает длительности наложений", t => {
  const { dir, file } = fixtureCopy(t);
  const sideFile = sidecarPath(file);
  const base = readSidecar(sideFile, { kind: "clip" });
  const input = [cue("architecture", 10, 12.5), cue("network", 12.5, 15),
    cue("hardware", 15, 17.5), cue("language", 17.5, 18.7), cue("configuration", 19.6, 22)];
  writeFileSync(join(dir, "words.json"), JSON.stringify({ words: input }));
  const dryPlan = (...args) => {
    const dry = run(file, "--dry-run", ...args);
    assert.equal(dry.status, 0, dry.stderr);
    const plan = JSON.parse(dry.stdout);
    assert.equal(plan.applicable, true);
    return plan;
  };
  const names = plan => plan.titles.map(title => title.word);
  const withoutCta = dryPlan();
  const [[, cutStart], [cutEnd]] = withoutCta.keep;
  assert.equal(withoutCta.keep.length, 2);
  assert.ok(cutStart < 9 && 9 < cutEnd);
  assert.deepEqual(names(withoutCta), ["network", "hardware", "configuration"]);
  assert.ok(names(dryPlan("--hook-dur", "0")).includes("architecture"));

  writeFileSync(sideFile, JSON.stringify({ ...base, cta: "ссылка в профиле" }));
  assert.deepEqual(names(dryPlan()), ["network", "hardware", "language"]);
  assert.deepEqual(names(dryPlan("--cta-dur", "1")), names(withoutCta));
});

test("станция учитывает ранний вырез при переносе окна призыва", t => {
  const { dir, file } = fixtureCopy(t);
  const sideFile = sidecarPath(file);
  const base = readSidecar(sideFile, { kind: "clip" });
  const input = [cue("architecture", 10, 10.38), cue("там", 12.62, 14.5),
    cue("network", 14.5, 17), cue("hardware", 17, 19.5), cue("configuration", 19.5, 22)];
  writeFileSync(join(dir, "words.json"), JSON.stringify({ words: input }));
  const dryPlan = () => {
    const dry = run(file, "--dry-run", "--hook-dur", "0");
    assert.equal(dry.status, 0, dry.stderr);
    return JSON.parse(dry.stdout);
  };
  const withoutCta = dryPlan();
  assert.deepEqual(withoutCta.keep.map(interval => interval.map(t => Number(t.toFixed(9)))), [[0, 0.5], [2.5, 12]]);
  // В плане вырез [0.5, 2.5] переносит начало призыва с 9 на 7 с.
  // Титр configuration занимает [7.5, 8.7] с и проходит только при сырой границе 9 с.
  assert.deepEqual(withoutCta.titles.map(({ word }) => word), ["architecture", "network", "hardware", "configuration"]);
  writeFileSync(sideFile, JSON.stringify({ ...base, cta: "ссылка в профиле" }));
  assert.deepEqual(dryPlan().titles.map(({ word }) => word), ["architecture", "network", "hardware"]);
});

test("станция продолжает пересборку без титров при двух кандидатах", t => {
  const { dir, file } = fixtureCopy(t);
  const wordsFile = join(dir, "words.json");
  const input = JSON.parse(readFileSync(wordsFile, "utf8"));
  const full = run(file, "--dry-run");
  assert.equal(full.status, 0, full.stderr);
  const fullPlan = JSON.parse(full.stdout);
  assert.equal(fullPlan.titles.length, 3);
  // buildRepackGraph добавляет ass=key.ass в поле graph при заданном assFile.
  assert.match(fullPlan.graph, /ass=key\.ass/);
  input.words.at(-1).word = "там";
  writeFileSync(wordsFile, JSON.stringify(input));
  const reduced = run(file, "--dry-run");
  assert.equal(reduced.status, 0, reduced.stderr);
  const plan = JSON.parse(reduced.stdout);
  assert.equal(plan.applicable, true);
  assert.deepEqual(plan.keep, fullPlan.keep);
  assert.deepEqual(plan.titles, []);
  assert.match(reduced.stderr, /ключевых слов меньше трёх/);
  assert.doesNotMatch(plan.graph, /ass=key\.ass/);
});

test("станция сообщает путь отсутствующего sidecar как ошибку вызова", t => {
  const { file } = fixtureCopy(t);
  const sideFile = sidecarPath(file);
  rmSync(sideFile);
  const result = spawnSync(process.execPath, [station, file, "--dry-run"], { encoding: "utf8", timeout: 120_000 });
  assert.equal(result.status, 2, result.stderr);
  assert.ok(result.stderr.includes(sideFile), result.stderr);
  assert.doesNotMatch(result.stderr, /ENOENT|\n\s+at /);
});

test("пересборка при 29,97 к/с с вырезами не падает на замере: допуск растёт с числом кусков",
  { skip: needTool("ffmpeg") || needTool("ffprobe") }, t => {
    const { dir, file } = fixtureCopy(t);
    const words = Array.from({ length: 9 }, (_, i) => cue(`слово${i}`, 10 + i, 11 + i));
    words.push(cue("конец", 19, 10 + 9.893337), cue("хвост", 10 + 11.928463, 21.99));
    writeFileSync(join(dir, "words.json"), JSON.stringify({ words }));
    const made = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=gray:s=1080x1920:r=30000/1001:d=12",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=12", "-c:v", "libx264",
      "-threads", "2", "-preset", "ultrafast", "-c:a", "aac", "-y", file], { encoding: "utf8", timeout: 120_000 });
    assert.equal(made.status, 0, made.stderr);
    const rendered = run(file);
    assert.equal(rendered.status, 0, rendered.stderr);
    const facts = probeMedia(join(dirname(file), "clip-01-v2.mp4"));
    // убрано 1,795126 с (шов один, два куска); допуск станции — (швов + 2) кадров
    assert.ok(Math.abs(facts.duration_s - (12 - 1.795126)) <= 3 * 1001 / 30000, String(facts.duration_s));
  });

test("пересборка lavfi сохраняет основу и сокращает ровно запланированные паузы",
  { skip: needTool("ffmpeg") || needTool("ffprobe") }, t => {
    const { file } = fixtureCopy(t);
    const made = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=gray:s=1080x1920:r=30:d=12",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=12", "-c:v", "libx264",
      "-threads", "2", "-preset", "ultrafast", "-c:a", "aac", "-y", file], { encoding: "utf8", timeout: 120_000 });
    assert.equal(made.status, 0, made.stderr);
    const baseHash = sha256File(file);
    const { pro_suggested: prior, ...base } = readSidecar(sidecarPath(file), { kind: "clip" });
    assert.equal(prior, undefined);
    const rendered = run(file);
    assert.equal(rendered.status, 0, rendered.stderr);
    const output = join(dirname(file), "clip-01-v2.mp4");
    const facts = probeMedia(output);
    assert.ok(Math.abs(facts.duration_s - (12 - 1.2)) <= 1 / 30, String(facts.duration_s));
    assert.equal(facts.width, 1080);
    assert.equal(facts.height, 1920);
    assert.equal(facts.audio_codec, "aac");
    assert.equal(sha256File(file), baseHash);
    const result = readSidecar(sidecarPath(output), { kind: "clip" });
    assert.equal(result.measured.verified, true);
    assert.deepEqual(result.replaces, { file: "clip-01.mp4", sha256: baseHash });
    assert.equal(result.repacked.seams, 2);
    const { pro_suggested, ...after } = readSidecar(sidecarPath(file), { kind: "clip" });
    assert.deepEqual(after, base);
    assert.equal(pro_suggested.sha256, sha256File(output));
    assert.equal(run(file).status, 2);
    assert.equal(JSON.parse(run(output).stdout).applicable, false);
  });
