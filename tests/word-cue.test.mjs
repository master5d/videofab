import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError } from "../scripts/lib/args.mjs";
import { readWords } from "../scripts/lib/words.mjs";
import { circleInputs, cueStart, findWord, lineCueTime, planWindows, sourceToTight, wordRefIds } from "../scripts/lib/word-cue.mjs";

const words = readWords(new URL("./fixtures/words/six-words.json", import.meta.url));
const report = { keep: [[0, 2], [4, 6], [7, 10]] };

test("поиск без регистра и пунктуации, нулевая метка берётся у ближайшего соседа", () => {
  assert.equal(findWord(words, "«W5!»"), words[4]);
  assert.equal(findWord(words, "w3"), words[1]);
  assert.equal(findWord(words, "w4"), words[4]);
  assert.throws(() => findWord(words, "w3", { nearest: false }), /w3/);
  assert.throws(() => findWord([words[2]], "w3"), /w3/);
});

test("старт с упреждением ограничен нулём, отсутствие слова видно в ошибке", () => {
  assert.equal(cueStart(words, "w5", { appear: 0.6 }), 1);
  assert.equal(cueStart(words, "w2", { appear: 1 }), 0);
  assert.throws(() => cueStart(words, "развязка"), /развязка/);
});

test("старт без appear совпадает с меткой слова и с явным нулём", () => {
  assert.equal(cueStart(words, "w5"), 1.6);
  assert.equal(cueStart(words, "w5", {}), 1.6);
  assert.equal(cueStart(words, "w5", { appear: 0 }), 1.6);
});

test("перенос через два выреза и постоянный множитель, без отчёта действует только множитель", () => {
  assert.equal(sourceToTight(9, report), 6);
  assert.equal(sourceToTight(9, report, { factor: 1.5 }), 4);
  assert.equal(sourceToTight(9), 9);
  assert.equal(sourceToTight(9, undefined, { factor: 1.5 }), 6);
  assert.equal(sourceToTight(9, { cuts: 0 }), 9);
  assert.throws(() => sourceToTight(3, report), /3.*вырез/);
  assert.throws(() => sourceToTight(9, { cuts: 2, removed_s: 3 }), /keep/);
});

test("числовые окна таблицы сохраняют прежние границы", () => {
  const fractions = [
    ["L04", "ledger.mp4", 0.12, 0.56], ["L04", "receipt.mp4", 0.56, 1.0],
    ["L07", "room.mp4", 0.22, 1.0], ["L08", "consent.mp4", 0.0, 0.62],
    ["L08", "phone.mp4", 0.62, 1.0], ["L09", "ticket.mp4", 0.0, 0.58],
  ];
  const timeline = [
    { id: "L04", start: 17, dur: 13 }, { id: "L07", start: 50, dur: 11 },
    { id: "L08", start: 61, dur: 15 }, { id: "L09", start: 76, dur: 9 },
  ];
  const plan = fractions.map(([id, clip, from, until]) => ({ id, clip, from, until }));
  const windows = planWindows(plan, timeline, { factor: 1.5, inputs: () => assert.fail("доля не читает слова") });
  assert.deepEqual(windows, plan.map((row) => {
    const line = timeline.find(({ id }) => id === row.id);
    const start = line.start + line.dur * row.from;
    const end = line.start + line.dur * row.until;
    return { ...row, start, end, win: end - start };
  }));
});

test("словесные окна читают данные реплики и учитывают режим сборки", (t) => {
  const circlesDir = mkdtempSync(join(tmpdir(), "vf-word-cue-"));
  t.after(() => rmSync(circlesDir, { recursive: true, force: true }));
  mkdirSync(join(circlesDir, "L02"));
  writeFileSync(join(circlesDir, "L02", "words.json"), JSON.stringify({ words: [
    { word: "начало", start: 5, end: 5.5 },
    { word: "развязка", start: 8, end: 8.5 },
  ] }));
  const reportPath = join(circlesDir, "L02.jumpcut.json");
  writeFileSync(reportPath, JSON.stringify(report));
  const timeline = [{ id: "L01", start: 0, dur: 10 }, { id: "L02", start: 10, dur: 10 }];
  const row = {
    id: "L01", clip: "ledger.mp4", ss: 1, to: 11,
    from: { id: "L02", word: "начало", appear: 0.5 },
    until: { id: "L02", word: "развязка" },
  };
  const windows = (raw, shot = row) =>
    planWindows([shot], timeline, { factor: 2, inputs: circleInputs({ circlesDir, raw }) });
  assert.deepEqual(windows(false), [{ ...row, start: 11, end: 12.5, win: 1.5 }]);
  assert.deepEqual(windows(false, { ...row, until: { ...row.until, appear: 0 } }), [
    { ...row, until: { ...row.until, appear: 0 }, start: 11, end: 12.5, win: 1.5 },
  ]);
  assert.deepEqual(windows(true), [{ ...row, start: 12, end: 14, win: 2 }]);
  rmSync(reportPath);
  assert.deepEqual(windows(false), windows(true));
  assert.throws(() => windows(false, { ...row, from: { word: "начало" } }), (error) => {
    assert.ok(error instanceof UsageError);
    assert.match(error.message, /L01.*начало.*words\.json/);
    return true;
  });
});

test("неположительное окно отклоняется с именем B-roll клипа", () => {
  const timeline = [{ id: "L04", start: 0, dur: 4 }];
  for (const until of [0.5, 0.25]) {
    assert.throws(() => planWindows([{ id: "L04", clip: "receipt.mp4", from: 0.5, until }], timeline, {}), (error) => {
      assert.ok(error instanceof UsageError);
      assert.match(error.message, /receipt\.mp4/);
      return true;
    });
  }
});

test("входы по словам включают только нужные реплики, без повторов", () => {
  assert.deepEqual(wordRefIds([
    { id: "L01", from: 0, until: 1 },
    { id: "L04", from: { word: "начало" }, until: { id: "L07", word: "конец" } },
    { id: "L08", from: null, until: { id: "L04", word: "конец" } },
  ]), new Set(["L04", "L07"]));
});

test("границы окна принимают долю и ссылку на слово другой реплики", () => {
  const lines = [{ id: "L01", start: 0, dur: 5 }, { id: "L02", start: 5, dur: 5 }];
  const inputs = (id) => {
    assert.equal(id, "L02");
    return { words: [{ word: "развязка", start: 7.5, end: 8 }], report };
  };
  assert.equal(lineCueTime(lines, "L01", 0.5, { factor: 1.5, inputs }), 2.5);
  assert.equal(lineCueTime(lines, "L01", { id: "L02", word: "развязка", appear: 0.5 }, { factor: 1.5, inputs }), 7.5);
  assert.throws(() => lineCueTime(lines, "L01", { id: "L02", word: "развязка" }, {
    inputs: () => ({ words: [{ word: "развязка", start: 3, end: 3.5 }], report }),
  }), /развязка.*вырез/);
});

test("отчёты с keep переносят границу после шва xfade или morph", () => {
  const keep = [[0, 2], [4, 6]];
  const fps = 25;
  assert.ok(Math.abs(sourceToTight(4, { keep, fps, seam: "xfade" }) - 1.9) < 1e-9);
  assert.ok(Math.abs(sourceToTight(4, { keep, fps, seam: "morph" }) - 2.16) < 1e-9);
});
