import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { needTool } from "./helpers/need-tool.mjs";
import { accentTimes, envelope, zoomExpr } from "../scripts/lib/punch-in.mjs";

test("огибающая lavfi даёт три акцента, отсекает край и подавляет близкий тон", { skip: needTool("ffmpeg") }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vf-punch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "tone.wav");
  const gates = [[0.1, 0.9], [2, 0.8], [3, 0.7], [6, 0.6], [10, 0.5], [11.7, 0.9]]
    .map(([s, amplitude]) => `${amplitude}*between(t,${s},${s + 0.1})`).join("+");
  const result = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    `aevalsrc='sin(2*PI*440*t)*(${gates})':s=48000:d=12`, file],
  { encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
  const accents = accentTimes(envelope(file, { start: 0, end: 12 }), { duration: 12 });
  assert.equal(accents.length, 3);
  for (const [i, expected] of [2, 6, 10].entries()) assert.ok(Math.abs(accents[i] - expected) <= 0.101, accents.join(","));
});

test("акценты проходят порог 85-го процентиля и лимит по длительности", () => {
  const samples = Array.from({ length: 100 }, (_, i) => ({ t: i / 10, value: i < 88 ? 1 : 0.5 }));
  samples[90].value = 0.8;
  samples[10].value = 3;
  assert.deepEqual(accentTimes(samples), [1]);

  samples[50].value = 4;
  samples[80].value = 2;
  assert.deepEqual(accentTimes(samples, { maxPerClip: 3 }), [1, 5]);
});

test("выражение наезда вычисляется на сетке и детерминировано", () => {
  const expr = zoomExpr([2]);
  assert.equal(expr, zoomExpr([2]));
  const evaluate = Function("t", "min", "max", `return ${expr}`);
  for (const [time, expected] of [[0, 1], [2, 1], [2.075, 1.06], [2.15, 1.12], [2.5, 1.12], [2.8, 1]]) {
    assert.ok(Math.abs(evaluate(time, Math.min, Math.max) - expected) < 1e-8, String(time));
  }
});
