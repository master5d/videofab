import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clip, runCurate, startGateway } from "./fixtures/contract/curate/fake-gateway.mjs";
import { needTool } from "./helpers/need-tool.mjs";

const noMediaTools = needTool("ffmpeg") || needTool("ffprobe");

test("curate ограничивает пословный конец клипа длительностью звука", { skip: noMediaTools }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vf-curate-words-tail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gateway = await startGateway(() => ({ clips: [clip(38, 58)] }));
  t.after(() => gateway.close());
  const transcript = join(dir, "transcript.json");
  const source = join(dir, "source.m4a");
  const text = "Мы нашли старую карту и решили идти прямо к самой реке";
  const words = text.split(" ").map((word, i) => ({ word, start: 30 + 2 * i, end: 31 + 2 * i }));
  words.push({ word: "Хвост.", start: 60.5, end: 62 });
  writeFileSync(transcript, JSON.stringify({ segments: [{ start: 30, end: 60, text }] }));
  writeFileSync(join(dir, "words.json"), JSON.stringify({ words }));
  const ffmpeg = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=60",
    "-c:a", "aac", source], { encoding: "utf8", timeout: 30_000 });
  assert.ifError(ffmpeg.error);
  assert.equal(ffmpeg.status, 0, ffmpeg.stderr);

  for (const hasSource of [true, false]) {
    if (!hasSource) rmSync(source);
    const result = await runCurate([transcript], { gatewayUrl: gateway.url });
    assert.equal(result.status, 0, result.out);
    const { clips: [selected] } = JSON.parse(readFileSync(join(dir, "segments.json"), "utf8"));
    assert.equal(selected.end, hasSource ? 58 : 62);
    assert.equal(selected.end_curated, hasSource ? undefined : 58);
  }
  assert.equal(gateway.requests.length, 2);
});

test("curate объявляет необязательный words.json в контракте", async () => {
  const result = await runCurate(["--contract", "--json"]);
  assert.equal(result.status, 0, result.out);
  const input = JSON.parse(result.stdout).inputs.find(({ name }) => name === "words.json");
  assert.equal(input?.required, false);
  assert.equal(input.kind, "file");
});

for (const mode of ["valid", "missing", "invalid", "dry-valid", "dry-missing", "dry-invalid"]) {
  test(`curate и words.json рядом с транскриптом: ${mode}`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "vf-curate-words-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const gateway = await startGateway(() => ({ clips: [clip(38, 60)] }));
    t.after(() => gateway.close());
    const text = "Мы нашли старую карту и решили идти прямо. Утром нас встретил проводник и показал дорогу до самой реки";
    const transcript = join(dir, "transcript.json");
    const output = join(dir, "segments.json");
    const wordsPath = join(dir, "words.json");
    writeFileSync(transcript, JSON.stringify({ segments: [
      { start: 30, end: 41, text },
      { start: 41, end: 60, text: "И вот чем всё закончилось" },
    ] }));
    const fixture = mode.replace("dry-", "");
    if (fixture === "valid") {
      const words = text.split(" ").map((word, i) => ({ word, start: 30 + i * 0.6, end: 30.5 + i * 0.6 }));
      words.push({ word: "закончилось.", start: 58, end: 59 });
      writeFileSync(wordsPath, JSON.stringify({ words }));
    }
    if (fixture === "invalid") writeFileSync(wordsPath, '{"segments":[]}');
    const dry = mode.startsWith("dry-");
    const result = await runCurate([transcript, ...(dry ? ["--dry-run"] : [])], { gatewayUrl: gateway.url });

    if (fixture === "invalid") {
      assert.equal(result.status, 2, result.out);
      assert.ok(result.stderr.includes(wordsPath), result.out);
      assert.equal(gateway.requests.length, 0);
      assert.ok(!existsSync(output));
      return;
    }
    assert.equal(result.status, 0, result.out);
    if (!dry) {
      const { clips: [selected] } = JSON.parse(readFileSync(output, "utf8"));
      const { start, end, start_curated, end_curated, mid_start, mid_end } = selected;
      assert.deepEqual({ start, end, start_curated, end_curated, mid_start, mid_end }, fixture === "valid"
        ? { start: 34.8, end: 59, start_curated: 38, end_curated: 60, mid_start: false, mid_end: false }
        : { start: 30, end: 60, start_curated: 38, end_curated: undefined, mid_start: false, mid_end: null });
    } else {
      assert.match(result.stdout, /запросов 0/);
      assert.ok(!existsSync(output));
    }
    assert.equal(gateway.requests.length, dry ? 0 : 1);
    assert.ok(result.stdout.split(/\r?\n/).includes(fixture === "valid"
      ? "words: 19 слов — границы внутри строк по словам"
      : "words: words.json нет — границы по строкам"), result.out);
  });
}
