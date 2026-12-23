import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { needTool } from "./helpers/need-tool.mjs";
import { checkLayers, checkSource, requireClean } from "../scripts/lib/precheck.mjs";
import { SoftError } from "../scripts/lib/args.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const fixture = join(root, "tests", "fixtures", "contract", "precheck", "props.json");
const noProbe = needTool("ffprobe");
const noFfmpeg = needTool("ffmpeg");

function run(station, args, env = {}) {
  return spawnSync(process.execPath, [join(root, "scripts", `${station}.mjs`), ...args], {
    cwd: root, env: { ...process.env, ...env }, encoding: "utf8", timeout: 60_000,
  });
}

test("precheck объявляет план, который не требует доступного видео", () => {
  const contract = run("precheck", ["--contract", "--json"]);
  assert.equal(contract.status, 0, contract.stderr);
  assert.equal(JSON.parse(contract.stdout).dry_run, "plan");
  const plan = run("precheck", ["cut", "segments.json", "missing.mp4", "--dry-run"]);
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /missing\.mp4/);
  assert.equal(run("precheck", ["promo", "--sheet", "out.png"]).status, 2);
});

test("precheck cut называет отсутствующий и битый источники", { skip: noProbe }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vf-precheck-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const segments = join(dir, "segments.json");
  writeFileSync(segments, JSON.stringify({ clips: [{ start: 0, end: 1 }] }));
  const broken = join(dir, "broken.mp4");
  writeFileSync(broken, "битый файл");
  for (const video of [join(dir, "missing.mp4"), broken]) {
    const result = run("precheck", ["cut", segments, video]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /PRECHECK SOURCE:/);
    assert.ok(result.stderr.includes(video), result.stderr);
  }
  const unverified = run("precheck", ["cut", segments, broken], { PATH: dir });
  assert.equal(unverified.status, 3, unverified.stderr);
  assert.match(unverified.stderr, /НЕ ПРОВЕРЕНО.*ffprobe/);
});

test("пустая мысль блокирует make-promo до Remotion, чистые props проходят precheck", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vf-precheck-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const props = JSON.parse(readFileSync(fixture, "utf8"));
  assert.equal(run("precheck", ["promo", "--props", fixture]).status, 0);
  props.thoughts[1] = { text: "   " };
  const path = join(dir, "empty.json");
  writeFileSync(path, JSON.stringify(props));
  const out = join(dir, "out", "promo.mp4");
  for (const [station, args] of [["precheck", ["promo"]], ["make-promo", ["--out", out]]]) {
    const result = run(station, [...args, "--props", path]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /PRECHECK EMPTY_LAYER:.*thoughts\[1\]/);
  }
  assert.equal(existsSync(join(dir, "out")), false);
  const bypass = run("make-promo", ["--props", path, "--out", out, "--no-precheck", "--dry-run"]);
  assert.equal(bypass.status, 0, bypass.stderr);
  assert.match(bypass.stderr, /PRECHECK.*--no-precheck/);
  assert.equal(existsSync(join(dir, "out")), false);
});

test("слой вне композиции или с нулевой непрозрачностью ни разу не виден", async () => {
  const { checkLayers } = await import("../scripts/lib/precheck.mjs");
  const visible = { where: "hook", start: 0, end: 4, content: "текст", maxOpacity: 1 };
  assert.equal(checkLayers([visible], 20).length, 0);
  for (const layer of [{ ...visible, start: 20, end: 24 }, { ...visible, maxOpacity: 0 }]) {
    assert.deepEqual(checkLayers([layer], 20).map(({ code, where }) => [code, where]), [["INVISIBLE_LAYER", "hook"]]);
  }
  assert.equal(checkLayers([{ ...visible, end: 0 }], 20)[0].code, "EMPTY_LAYER");
});

test("precheck promo --still передаёт команду и props подмене Remotion", { skip: noFfmpeg }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vf-precheck-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, "preview.png");
  const log = join(dir, "remotion.jsonl");
  const result = run("precheck", ["promo", "--props", fixture, "--still", "--out", out], {
    VF_REMOTION_CLI: join(root, "tests", "fixtures", "fake-remotion.mjs"), FAKE_REMOTION_LOG: log,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /рендер подменён/);
  const call = JSON.parse(readFileSync(log, "utf8"));
  assert.deepEqual(call.args, ["still", "Promo", out, `--props=${fixture}`, "--frame=60"]);
  assert.ok(existsSync(out));
});

for (const [name, defect] of [
  ["без видеокодека", { video_codec: undefined }],
  ["с нулевым fps", { fps: 0 }],
  ["с нулевой длительностью", { duration_s: 0 }],
]) {
  test(`checkSource: источник ${name}`, () => {
    const facts = { video_codec: "h264", fps: 25, duration_s: 1 };
    assert.deepEqual(checkSource(facts, "source.mp4"), []);
    assert.deepEqual(checkSource({ ...facts, ...defect }, "source.mp4").map(({ code, where }) => [code, where]),
      [["SOURCE", "source.mp4"]]);
  });
}

for (const [name, clips, diagnostic] of [
  ["конец за исходником", [{ start: 0, end: 3 }], /clip-01/],
  ["начало после конца", [{ start: 1, end: 0 }], /clip-01/],
  ["начало равно концу", [{ start: 1, end: 1 }], /clip-01/],
  ["отрицательное начало", [{ start: -1, end: 1 }], /clip-01/],
  ["пустой список", [], /нет отрезков — .*segments\.json/],
]) {
  test(`precheck cut: GAP — ${name}`, { skip: noFfmpeg || noProbe }, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "vf-precheck-gap-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const video = join(dir, "source.mp4");
    const source = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
      "color=size=64x64:duration=2", "-c:v", "mpeg4", video], { encoding: "utf8", timeout: 30_000 });
    assert.equal(source.status, 0, source.stderr);
    const segments = join(dir, "segments.json");
    writeFileSync(segments, JSON.stringify({ clips }));
    const result = run("precheck", ["cut", segments, video]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /PRECHECK GAP:/);
    assert.match(result.stderr, diagnostic);
    if (clips.length) {
      writeFileSync(segments, JSON.stringify({ clips: [...clips, { start: 0, end: 1 }] }));
      const selected = run("precheck", ["cut", segments, video, "--only", "02"]);
      assert.equal(selected.status, 0, selected.stderr);
    }
  });
}

for (const [name, broken, diagnostic] of [
  ["отсутствует", false, /PRECHECK SOURCE: props не читаются \(ENOENT\) — /],
  ["битый JSON", true, /PRECHECK SOURCE: props не JSON \(.+\) — /],
]) {
  test(`precheck promo и make-promo: props ${name}`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "vf-precheck-props-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const props = join(dir, "props.json");
    const outDir = join(dir, "out");
    const out = join(outDir, "promo.mp4");
    if (broken) writeFileSync(props, "{ invalid }");
    const messages = [];
    for (const [station, args] of [["precheck", ["promo"]], ["make-promo", ["--out", out]]]) {
      const result = run(station, [...args, "--props", props]);
      assert.equal(result.status, 1, result.stderr);
      const message = result.stderr.split(/\r?\n/).find((line) => line.includes("PRECHECK SOURCE:"));
      assert.match(message ?? "", diagnostic, result.stderr);
      assert.ok(message.endsWith(props), result.stderr);
      assert.equal(existsSync(outDir), false);
      messages.push(message);
    }
    assert.equal(messages[0], messages[1]);
    const bypass = run("make-promo", ["--props", props, "--out", out, "--no-precheck"]);
    assert.equal(bypass.status, 1, bypass.stderr);
    assert.match(bypass.stderr, /PRECHECK.*--no-precheck/);
    assert.match(bypass.stderr, broken ? /SyntaxError/ : /ENOENT/);
    assert.doesNotMatch(bypass.stderr, /PRECHECK SOURCE:/);
    assert.equal(existsSync(outDir), false);
  });
}

test("requireClean сообщает причину и место для пустого и невидимого слоёв", () => {
  const visible = { where: "hook", start: 0, end: 4, content: "текст", maxOpacity: 1 };
  for (const [layer, message] of [
    [{ ...visible, end: 0 }, "PRECHECK EMPTY_LAYER: пустой слой — hook"],
    [{ ...visible, start: 20, end: 24 }, "PRECHECK INVISIBLE_LAYER: слой ни разу не виден — hook"],
    [{ ...visible, maxOpacity: 0 }, "PRECHECK INVISIBLE_LAYER: слой ни разу не виден — hook"],
  ]) {
    assert.throws(() => requireClean(checkLayers([layer], 20)), (error) =>
      error instanceof SoftError && error.exitCode === 1 && error.message === message);
  }
});

