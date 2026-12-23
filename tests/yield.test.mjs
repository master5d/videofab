import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isWeak, clipYield, yieldLine } from "../scripts/lib/yield.mjs";
import { check } from "../scripts/lib/schema.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// те же segments.json, что станция cut получает как пример --dry-run в своём контракте: оценки 90, 55 (на пороге), 30, без оценки
const FIXTURE = JSON.parse(readFileSync(join(ROOT, "tests", "fixtures", "contract", "cut", "segments.json"), "utf8"));
const HOUR = 3600;

describe("isWeak — правило отсева cut, одно на станцию и на счёт выхода", () => {
  test("ниже порога — слабый; ровно на пороге, выше и без оценки — нет; порог 0 не режет ничего", () => {
    assert.equal(isWeak({ score: 54.9 }, 55), true);
    assert.equal(isWeak({ score: 55 }, 55), false);
    assert.equal(isWeak({ score: 90 }, 55), false);
    assert.equal(isWeak({ score: null }, 55), false);
    assert.equal(isWeak({}, 55), false);
    assert.equal(isWeak({ score: 0 }, 0), false);
    assert.equal(isWeak({ score: 10 }, 0), false);
  });
});

describe("clipYield — клипы не ниже порога на час исходника", () => {
  test("фикстура segments.json: из четырёх клипов выше порога 55 — два, час исходника даёт 2 в час, полтора часа — 1.33", () => {
    assert.deepEqual(check("segments", FIXTURE), [], "фикстура сама проходит схему segments");
    const y = clipYield({ clips: FIXTURE.clips, minScore: 55, sourceSeconds: HOUR });
    assert.deepEqual([y.total, y.above, y.unscored, y.min_score], [4, 2, 1, 55]);
    assert.equal(y.source_s, HOUR);
    assert.equal(y.hours, 1);
    assert.equal(y.per_hour, 2);
    const long = clipYield({ clips: FIXTURE.clips, minScore: 55, sourceSeconds: 1.5 * HOUR });
    assert.ok(Math.abs(long.per_hour - 2 / 1.5) < 1e-9, `per_hour ${long.per_hour}`);
    const short = clipYield({ clips: FIXTURE.clips, minScore: 55, sourceSeconds: 20 * 60 });
    assert.ok(Math.abs(short.per_hour - 6) < 1e-9, `двадцать минут: ${short.per_hour} в час`);
  });

  test("клип без оценки в число не входит (его cut рендерит, но «выше порога» про него неизвестно) — он назван отдельно", () => {
    const y = clipYield({ clips: [{ score: 80 }, { score: null }, {}, { score: 20 }], minScore: 55, sourceSeconds: HOUR });
    assert.deepEqual([y.above, y.unscored, y.total], [1, 2, 4]);
    assert.equal(y.per_hour, 1);
  });

  test("порог 0: выше порога все клипы с оценкой, в том числе слабые", () => {
    const y = clipYield({ clips: FIXTURE.clips, minScore: 0, sourceSeconds: HOUR });
    assert.deepEqual([y.above, y.unscored], [3, 1]);
  });

  test("все клипы ниже порога — 0 в час, а не пустота: по этому числу и видно, что материала мало", () => {
    const y = clipYield({ clips: [{ score: 10 }, { score: 20 }], minScore: 55, sourceSeconds: HOUR });
    assert.deepEqual([y.above, y.per_hour], [0, 0]);
  });

  test("длина исходника неизвестна или не положительна — per_hour null, а не NaN и не Infinity", () => {
    for (const s of [null, undefined, 0, -5, NaN, Infinity, "час"]) {
      const y = clipYield({ clips: FIXTURE.clips, minScore: 55, sourceSeconds: s });
      assert.equal(y.per_hour, null, `sourceSeconds ${String(s)}`);
      assert.equal(y.hours, null);
      assert.equal(y.above, 2, "число клипов от длины не зависит");
    }
  });
});

describe("yieldLine — строка отчёта станции", () => {
  test("несёт число клипов, порог, число на час и длину исходника; без оценки — отдельно", () => {
    const line = yieldLine(clipYield({ clips: FIXTURE.clips, minScore: 55, sourceSeconds: 1.5 * HOUR }));
    assert.match(line, /^выход: /);
    assert.match(line, /клипов не ниже --min-score 55: 2 из 4/);
    assert.match(line, /1\.3 в час/);
    assert.match(line, /исходник 1\.50 ч/);
    assert.match(line, /без оценки: 1/);
  });

  test("длина неизвестна — строка это говорит и числа на час не выдумывает", () => {
    const line = yieldLine(clipYield({ clips: FIXTURE.clips, minScore: 55, sourceSeconds: null }));
    assert.match(line, /длина исходника неизвестна/);
    assert.doesNotMatch(line, /в час|NaN|Infinity/);
  });
});
