import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { test } from "node:test";
import { assertBytesEqual } from "./helpers/bytes.mjs";
import { REPO, FIXTURE_TRANSCRIPT, startGateway, runCurate, clip } from "./fixtures/contract/curate/fake-gateway.mjs";

const fixture = join(import.meta.dirname, "fixtures", "contract", "pack-transcript", "transcript.json");
const segments = JSON.parse(readFileSync(fixture, "utf8")).segments;
const phrase = "[0.0-22.0] S0 Сначала мы проверили исходную запись и нашли интересный эпизод. Он начинается с вопроса и заканчивается ответом.";
const packedText = [
  phrase,
  "[22.5-28.0] S0 Затем следует пауза.",
  "[28.0-32.0] S1 Тут отвечает второй участник.",
  "[32.0-37.0] S0 Первый участник возвращается к разговору.",
].join("\n");
const map = [[0, 2], [3, 3], [4, 4], [5, 5]];

function workspace(t, source = fixture) {
  const dir = mkdtempSync(join(tmpdir(), "vf-pack-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "transcript.json");
  copyFileSync(source, file);
  return { dir, file };
}

function runPack(...args) {
  const result = spawnSync(process.execPath, [join(REPO, "scripts", "pack-transcript.mjs"), ...args], {
    encoding: "utf8", timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test("фразы: пауза от 0,5 с, смена и возвращение спикера, карта строк", async () => {
  const { packTranscript } = await import("../scripts/lib/pack-transcript.mjs");
  const packed = packTranscript(segments);
  assert.equal(packed.text, packedText);
  assert.deepEqual(packed.map, map);
  assert.equal(packTranscript([{ start: 0, end: 1, text: "Слово" }]).text, "[0.0-1.0] Слово");
});

test("станция объявляет контракт, планирует без записи и пишет текст, карту и оценку токенов", (t) => {
  const { dir, file } = workspace(t);
  const contract = JSON.parse(runPack("--contract", "--json"));
  assert.equal(contract.station, "pack-transcript");
  assert.equal(contract.dry_run, "plan");
  const plan = runPack(file, "--dry-run");
  assert.match(plan, /план упаковки/);
  assert.match(plan, /transcript\.packed\.txt/);
  assert.match(plan, /transcript\.packed\.map\.json/);
  assert.deepEqual(readdirSync(dir), ["transcript.json"]);
  const stats = runPack(file).match(/токены: сырой (\d+) → упакованный (\d+) \(−(\d+) %\)/);
  assert.ok(stats);
  assert.ok(Number(stats[2]) < Number(stats[1]));
  assert.equal(Number(stats[3]), Math.round((1 - Number(stats[2]) / Number(stats[1])) * 100));
  assert.equal(readFileSync(join(dir, "transcript.packed.txt"), "utf8"), packedText + "\n");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "transcript.packed.map.json"), "utf8")), map);
});

test("карта восстанавливает точные границы строк при округлении и внутри фразы", async () => {
  const { restorePackedBounds } = await import("../scripts/lib/clip-bounds.mjs");
  assert.deepEqual(restorePackedBounds({ start: 0, end: 22 }, segments, map), { start: 0.04, end: 22.04 });
  assert.deepEqual(restorePackedBounds({ start: 0.5, end: 20 }, segments, map), { start: 0.04, end: 22.04 });
});

test("на стыке фраз точное попадание важнее допуска", async () => {
  const { restorePackedBounds } = await import("../scripts/lib/clip-bounds.mjs");
  const rows = [{ start: 0, end: 10 }, { start: 10, end: 22.04 }, { start: 22.04, end: 35 }];
  const phraseMap = [[0, 1], [2, 2]];
  const restore = (start, end) => restorePackedBounds({ start, end }, rows, phraseMap);
  assert.deepEqual(restore(22.07, 22.07), { start: 22.04, end: 35 });
  assert.equal(restore(22.04, 35).start, 22.04);
  assert.equal(restore(0, 22.04).end, 22.04);
  assert.equal(restore(0, 40).end, NaN);
  assert.deepEqual(restore(22, 35.03), { start: 22.04, end: 35 });
});

test("без --packed оба прежних промпта совпадают с золотом по байтам", async (t) => {
  const { file } = workspace(t, FIXTURE_TRANSCRIPT);
  const gateway = await startGateway();
  t.after(gateway.close);
  for (const [args, golden] of [
    [[], "legacy-prompt.txt"],
    [["--reprompt", "фокус на деньгах и клипы короче 30с"], "legacy-prompt-reprompt.txt"],
  ]) {
    const result = await runCurate([file, ...args], { gatewayUrl: gateway.url });
    assert.equal(result.status, 0, result.out);
    const expected = readFileSync(join(dirname(FIXTURE_TRANSCRIPT), golden), "utf8").replace(/\r\n/g, "\n");
    assertBytesEqual(Buffer.from(gateway.requests.at(-1).prompt), Buffer.from(expected));
  }
  assert.equal(gateway.requests.length, 2);
});

for (const args of [[], ["--windows"]]) {
  test(`curate --packed ${args.join(" ")} передаёт фразы и привязывает клип к исходным строкам`, async (t) => {
    const { dir, file } = workspace(t);
    const gateway = await startGateway(({ prompt }) => prompt.includes("ОЦЕНКА ОКОН")
      ? { windows: [{ id: 1, score: 80 }] }
      : { clips: [clip(14, 20)] });
    t.after(gateway.close);
    const result = await runCurate([file, "--packed", ...args], { gatewayUrl: gateway.url });
    assert.equal(result.status, 0, result.out);
    assert.equal(gateway.requests.length, args.length ? 2 : 1);
    for (const { prompt } of gateway.requests) {
      assert.ok(prompt.includes(phrase));
      assert.doesNotMatch(prompt, /SPEAKER_09/);
    }
    const { clips: [selected] } = JSON.parse(readFileSync(join(dir, "segments.json"), "utf8"));
    assert.ok(selected, "карта восстанавливает длину клипа до проверки минимума");
    assert.equal(selected.start, 0.04);
    assert.equal(selected.end, 22.04);
    assert.equal(Object.hasOwn(selected, "start_curated"), false);
    assert.equal(Object.hasOwn(selected, "end_curated"), false);
  });
}
