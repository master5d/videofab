import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { needTool } from "./helpers/need-tool.mjs";
import { labelSpeakers, mouthActivity, normalizeBySpeaker, planSpeakerCuts } from "../scripts/lib/speaker-cut.mjs";

const series = (speaker, crop_x, values) => ({
  speaker, crop_x, samples: values.map((value, i) => ({ t: i + 0.5, value })),
});
const words = Array.from({ length: 4 }, (_, i) => ({ start: i, end: i + 1 }));

test("собственный уровень контраста возвращает обоим спикерам равное время", () => {
  const activity = [series("left", 0.25, [90, 90, 30, 30]), series("right", 0.75, [1, 1, 3, 3])];
  const plan = (rows) => planSpeakerCuts({ activity: rows, words });
  assert.deepEqual(plan(activity).map((shot) => shot.speaker), ["left"]);
  assert.deepEqual(plan(normalizeBySpeaker(activity)), [
    { from: 0, to: 2, speaker: "left", crop_x: 0.25 },
    { from: 2, to: 4, speaker: "right", crop_x: 0.75 },
  ]);
});

test("разность кадров нижней трети связывает ID с лицами по движению, а не порядку речи", { skip: needTool("ffmpeg") }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vf-mouth-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "mouths.mkv");
  const source = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "color=black:s=160x96:r=5:d=4," +
    "drawbox=x=90:y=56:w=60:h=24:c=white:t=fill:enable='lt(t,2)*mod(n,2)'," +
    "drawbox=x=10:y=56:w=60:h=24:c=gray:t=fill:enable='gte(t,2)*mod(n,2)'", "-c:v", "ffv1", file],
  { encoding: "utf8", timeout: 30_000 });
  assert.equal(source.status, 0, source.stderr);
  const cues = words.map((word, i) => ({ ...word, speaker: i < 2 ? "first" : "second" }));
  const faces = [{ bbox: [0, 0, 0.5, 0.875], crop_x: 0.25 }, { bbox: [0.5, 0, 1, 0.875], crop_x: 0.75 }];
  const motion = mouthActivity(file, { start: 0, end: 4, faces });
  assert.ok(motion.every(({ samples }) => samples.length === 20 && samples.some(({ value }) => value > 0)));
  const activity = labelSpeakers(normalizeBySpeaker(motion), cues);
  assert.deepEqual(planSpeakerCuts({ activity, words: cues, duration: 4 }), [
    { from: 0, to: 2, speaker: "first", crop_x: 0.75 },
    { from: 2, to: 4, speaker: "second", crop_x: 0.25 },
  ]);
});

test("диаризация перевешивает слабое движение, нулевая метка и короткий план не дают шва", () => {
  const activity = [series("a", 0.25, [1, 1, 1, 1]), series("b", 0.75, [0.95, 0.95, 0.95, 0.95])];
  const cues = [...words.map((word, i) => ({ ...word, speaker: i < 2 ? "a" : "b" })),
    { start: 1.5, end: 1.5, speaker: "b", zero_length: true }];
  const plan = (input) => planSpeakerCuts({ activity, words: input, duration: 4 });
  assert.deepEqual(plan(cues).map(({ from, to, speaker }) => [from, to, speaker]), [[0, 2, "a"], [2, 4, "b"]]);
  assert.deepEqual(plan(cues.map((word) => word.start === 3 ? { ...word, speaker: "a" } : word))
    .map(({ from, to, speaker }) => [from, to, speaker]), [[0, 4, "a"]]);
});
