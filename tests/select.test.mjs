import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { clipFingerprint, selectApproved } from "../scripts/lib/select.mjs";

describe("human-gate: публикуется только approved", () => {
  const clips = [{ score: 90 }, { score: 80 }, { score: 70 }, { score: 20 }];
  const runDir = "/run";
  const exists = () => true;

  test("reject и отсутствие вердикта не проходят", () => {
    const { publish, skipped } = selectApproved({
      verdicts: { "clip-01": { verdict: "reject" }, "clip-02": { verdict: "" }, "clip-03": { verdict: "approve" } },
      clips, runDir, exists, minScore: 0,
    });
    assert.deepEqual(publish.map((p) => p.id), ["clip-03"]);
    assert.equal(skipped.length, 2);
  });

  test("пустые вердикты = пустая очередь (никаких «по умолчанию»)", () => {
    assert.deepEqual(selectApproved({ verdicts: {}, clips, runDir, exists }).publish, []);
  });

  test("порядок — по score, лучшие первыми", () => {
    const { publish } = selectApproved({
      verdicts: { "clip-02": { verdict: "approve" }, "clip-01": { verdict: "approve" } },
      clips, runDir, exists, minScore: 0,
    });
    assert.deepEqual(publish.map((p) => p.id), ["clip-01", "clip-02"]);
  });

  test("клип, изменившийся после вердикта, не публикуется", () => {
    const { publish, skipped } = selectApproved({
      verdicts: { "clip-01": { verdict: "approve", size: 100, start: 10, end: 40 } },
      clips: [{ score: 90, start: 10, end: 40 }], runDir, exists, sizeOf: () => 101, minScore: 0,
    });
    assert.deepEqual(publish, []);
    assert.match(skipped[0].why, /изменился/);
  });

  test("сдвинутые границы сегмента под старым approve — отказ", () => {
    const { publish, skipped } = selectApproved({
      verdicts: { "clip-01": { verdict: "approve", size: 100, start: 10, end: 40 } },
      clips: [{ score: 90, start: 12, end: 40 }], runDir, exists, sizeOf: () => 100, minScore: 0,
    });
    assert.deepEqual(publish, []);
    assert.match(skipped[0].why, /изменился/);
  });

  test("совпавший отпечаток проходит", () => {
    const { publish } = selectApproved({
      verdicts: { "clip-01": { verdict: "approve", size: 100, start: 10, end: 40 } },
      clips: [{ score: 90, start: 10, end: 40 }], runDir, exists, sizeOf: () => 100, minScore: 0,
    });
    assert.deepEqual(publish.map((p) => p.id), ["clip-01"]);
  });

  const A = "a".repeat(64), B = "b".repeat(64);

  test("sha256 не совпал при том же размере — отказ", () => {
    const { publish, skipped } = selectApproved({
      verdicts: { "clip-01": { verdict: "approve", sha256: A, start: 10, end: 40 } },
      clips: [{ score: 90, start: 10, end: 40 }], runDir, exists, sizeOf: () => 100, hashOf: () => B, minScore: 0,
    });
    assert.deepEqual(publish, []);
    assert.match(skipped[0].why, /изменился.*sha256/);
  });

  test("sha256 совпал, но границы сдвинуты — отказ", () => {
    const { publish, skipped } = selectApproved({
      verdicts: { "clip-01": { verdict: "approve", sha256: A, start: 10, end: 40 } },
      clips: [{ score: 90, start: 12, end: 40 }], runDir, exists, hashOf: () => A, minScore: 0,
    });
    assert.deepEqual(publish, []);
    assert.match(skipped[0].why, /изменился/);
  });

  test("sha256 и границы совпали — проходит", () => {
    const { publish } = selectApproved({
      verdicts: { "clip-01": { verdict: "approve", sha256: A, start: 10, end: 40 } },
      clips: [{ score: 90, start: 10, end: 40 }], runDir, exists, hashOf: () => A, minScore: 0,
    });
    assert.deepEqual(publish.map((p) => p.id), ["clip-01"]);
  });

  test("вердикт старого формата (size + start/end) сверяется по размеру, хэш не считается", () => {
    const hashOf = () => { throw new Error("старый вердикт не несёт sha256 — хэш считать не с чем"); };
    const ok = selectApproved({
      verdicts: { "clip-01": { verdict: "approve", size: 100, start: 10, end: 40 } },
      clips: [{ score: 90, start: 10, end: 40 }], runDir, exists, sizeOf: () => 100, hashOf, minScore: 0,
    });
    assert.deepEqual(ok.publish.map((p) => p.id), ["clip-01"]);
    const drift = selectApproved({
      verdicts: { "clip-01": { verdict: "approve", size: 100, start: 10, end: 40 } },
      clips: [{ score: 90, start: 10, end: 40 }], runDir, exists, sizeOf: () => 99, hashOf, minScore: 0,
    });
    assert.deepEqual(drift.publish, []);
    assert.match(drift.skipped[0].why, /изменился.*размер/);
  });

  test("нет mp4 — нет публикации", () => {
    const { publish } = selectApproved({
      verdicts: { "clip-01": { verdict: "approve" } },
      clips, runDir, exists: () => false,
    });
    assert.equal(publish.length, 0);
  });
});

describe("anti-slop и защита от дублей", () => {
  const clips = [{ score: 90 }, { score: 30 }];
  const runDir = "/run";
  const exists = () => true;

  test("клип ниже порога не публикуется даже с approve", () => {
    const { publish, skipped } = selectApproved({
      verdicts: { "clip-01": { verdict: "approve" }, "clip-02": { verdict: "approve" } },
      clips, runDir, exists, minScore: 55,
    });
    assert.deepEqual(publish.map((p) => p.id), ["clip-01"]);
    assert.match(skipped[0].why, /score 30 < порога 55/);
  });

  test("клип без score при включённом пороге не публикуется", () => {
    const { publish, skipped } = selectApproved({
      verdicts: { "clip-05": { verdict: "approve" } },
      clips, runDir, exists, minScore: 55,
    });
    assert.deepEqual(publish, []);
    assert.match(skipped[0].why, /score отсутствует/);
  });

  test("minScore 0 отключает порог", () => {
    const { publish } = selectApproved({
      verdicts: { "clip-02": { verdict: "approve" } }, clips, runDir, exists, minScore: 0,
    });
    assert.equal(publish.length, 1);
  });

  test("уже опубликованный файл повторно не уходит", () => {
    const { publish, skipped } = selectApproved({
      verdicts: { "clip-01": { verdict: "approve" } },
      clips, runDir, exists, minScore: 0,
      ledger: [{ file: "/run/clips/clip-01.mp4", videoId: "abc", uploadedAt: "2026-08-01T00:00:00Z" }],
    });
    assert.equal(publish.length, 0);
    assert.match(skipped[0].why, /уже опубликован/);
  });
});

