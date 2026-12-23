import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WINDOW_S, BATCH_WINDOWS, GROUP_WINDOWS, LONG_RECORD_S, CLIP_EVERY_S, DEFAULT_MAX,
  buildWindows, equalBatches, clipTargets, shortlistSize, clipsInRuns,
} from "../scripts/lib/curate-windows.mjs";
import { check } from "../scripts/lib/schema.mjs";
import { startGateway, runCurate, clip, FIXTURE_TRANSCRIPT } from "./fixtures/contract/curate/fake-gateway.mjs";

const GOLDEN = join(FIXTURE_TRANSCRIPT, "..", "legacy-prompt.txt");
const GOLDEN_REPROMPT = join(FIXTURE_TRANSCRIPT, "..", "legacy-prompt-reprompt.txt");

/** Запись из строк по lineS секунд: по двенадцать слов, точка в конце. */
const recording = (seconds, lineS = 6) => Array.from({ length: Math.round(seconds / lineS) }, (_, i) => ({
  start: i * lineS, end: (i + 1) * lineS, text: `Фраза номер ${i + 1} про тему записи и ещё несколько слов для объёма.`,
}));

// ── чистые части ────────────────────────────────────────────────────────────────────────────────────
describe("константы плана: окно ~90 с, пачка оценки — три окна, до получаса — один проход, клип на 5 минут", () => {
  test("значения по умолчанию", () => {
    assert.equal(WINDOW_S, 90);
    assert.equal(BATCH_WINDOWS, 3);
    assert.equal(GROUP_WINDOWS, 3);
    assert.equal(LONG_RECORD_S, 1800);
    assert.equal(CLIP_EVERY_S, 300);
    assert.equal(DEFAULT_MAX, 8);
  });
});

describe("buildWindows: окна оценки около 90 с по границам строк", () => {
  test("строки по 6 с на 240 с — окна 90 / 90 / 60: каждая строка ровно в одном окне, ids с 1", () => {
    const segs = recording(240);
    const w = buildWindows(segs);
    assert.deepEqual(w.map((x) => [x.id, x.start, x.end]), [[1, 0, 90], [2, 90, 180], [3, 180, 240]]);
    assert.equal(w.flatMap((x) => x.lines).length, segs.length);
    assert.deepEqual(w.flatMap((x) => x.lines), segs);
  });

  test("хвостовое окно короче 45 с приклеивается к предыдущему (одиночный хвост вернул бы себя при любом балле)", () => {
    const w = buildWindows(recording(204));
    assert.deepEqual(w.map((x) => [x.start, x.end]), [[0, 90], [90, 204]]);
  });

  test("одна строка длиннее окна — окно из одной строки; запись короче окна — одно окно", () => {
    assert.equal(buildWindows([{ start: 0, end: 130, text: "длинная." }, { start: 130, end: 200, text: "ещё." }]).length, 2);
    assert.equal(buildWindows(recording(30)).length, 1);
  });

  test("пустой транскрипт — пустой список", () => {
    assert.deepEqual(buildWindows([]), []);
  });
});

describe("equalBatches: пачки равные, одиночной хвостовой пачки нет", () => {
  const sizes = (n, cap) => equalBatches(Array.from({ length: n }, (_, i) => i), cap).map((b) => b.length);
  test("размеры различаются не больше чем на 1", () => {
    assert.deepEqual(sizes(7, 3), [3, 2, 2]);
    assert.deepEqual(sizes(4, 3), [2, 2]);
    assert.deepEqual(sizes(40, 3).slice(-2), [2, 2]);
    assert.deepEqual(sizes(6, 3), [3, 3]);
  });
  test("одно окно — одна пачка из одного; пусто — пусто", () => {
    assert.deepEqual(sizes(1, 3), [1]);
    assert.deepEqual(sizes(0, 3), []);
  });
  test("порядок сохранён, ничего не потеряно и не задвоено", () => {
    for (const n of [2, 5, 11, 40]) {
      const items = Array.from({ length: n }, (_, i) => i);
      assert.deepEqual(equalBatches(items, 3).flat(), items);
      assert.ok(equalBatches(items, 3).every((b) => b.length <= 3 && (n === 1 || b.length > 1)));
    }
  });
});

describe("clipTargets: число клипов — производная от длины; явный --max сильнее", () => {
  test("до получаса включительно: 8 клипов, минимума нет", () => {
    assert.deepEqual(clipTargets(600, {}), { want: 8, min: 0 });
    assert.deepEqual(clipTargets(1800, {}), { want: 8, min: 0 });
  });
  test("дальше получаса: не меньше клипа на 5 минут", () => {
    assert.deepEqual(clipTargets(1801, {}), { want: 8, min: 7 });
    assert.deepEqual(clipTargets(3600, {}), { want: 12, min: 12 });
    assert.deepEqual(clipTargets(10800, {}), { want: 36, min: 36 });
  });
  test("явный --max — ровно столько, минимума нет (ни больше, ни «не меньше»)", () => {
    assert.deepEqual(clipTargets(3600, { explicitMax: 3 }), { want: 3, min: 0 });
    assert.deepEqual(clipTargets(600, { explicitMax: 20 }), { want: 20, min: 0 });
  });
});

describe("shortlistSize: шортлист — полтора числа клипов, не больше числа окон", () => {
  test("значения", () => {
    assert.equal(shortlistSize(8, 40), 12);
    assert.equal(shortlistSize(12, 40), 18);
    assert.equal(shortlistSize(3, 40), 5);
    assert.equal(shortlistSize(8, 5), 5);
  });
});

describe("clipsInRuns: клип не переходит через разрыв между окнами группы", () => {
  const group = [{ id: 2, start: 90, end: 180 }, { id: 3, start: 180, end: 270 }, { id: 7, start: 540, end: 630 }];
  const keep = (...pairs) => clipsInRuns(pairs.map(([start, end]) => ({ start, end })), group).map((c) => [c.start, c.end]);
  test("внутри окна и через границу соседних окон — годен", () => {
    assert.deepEqual(keep([100, 150], [170, 200], [545, 600]), [[100, 150], [170, 200], [545, 600]]);
  });
  test("за краем непрерывного куска и через разрыв 270–540 — отброшен", () => {
    assert.deepEqual(keep([260, 300], [250, 560], [10, 40]), []);
  });
  test("не числа — отброшены", () => {
    assert.deepEqual(clipsInRuns([{ start: "0", end: 30 }, { start: NaN, end: 5 }, {}], group), []);
  });
});

// ── станция на подменённом гейтвее ───────────────────────────────────────────────────────────────
let dir, gw;
before(() => { dir = mkdtempSync(join(tmpdir(), "vf-windows-")); });
after(async () => { await gw?.close(); rmSync(dir, { recursive: true, force: true }); });
const fresh = async (handler) => { await gw?.close(); gw = await startGateway(handler); return gw; };

function prepare(name, segments) {
  const d = join(dir, name);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "transcript.json"), JSON.stringify({ segments }));
  return { d, transcript: join(d, "transcript.json"), seg: join(d, "segments.json") };
}

const kindOf = (prompt) => (/ДОБОР КЛИПОВ ИЗ ОКОН/.test(prompt) ? "topup" : /ОТБОР КЛИПОВ ИЗ ОКОН/.test(prompt) ? "detail" : /ОЦЕНКА ОКОН/.test(prompt) ? "score" : "legacy");
const winsOf = (prompt) => [...prompt.matchAll(/^### ОКНО (\d+) \[(\d+\.\d)-(\d+\.\d)\]/gm)].map((m) => ({ id: Number(m[1]), start: Number(m[2]), end: Number(m[3]) }));
const ofKind = (g, k) => g.requests.filter((q) => kindOf(q.prompt) === k);
const clipFor = (w) => clip(w.start, w.start + 30, 70);

/** Подменённая модель окон: баллы окнам, клипы окнам; каждую часть можно подменить. */
const windowsModel = ({ scoreOf = (id) => 100 - id, detail = (wins) => wins.map(clipFor), topup = (wins) => wins.map(clipFor) } = {}) => ({ prompt }) => {
  const wins = winsOf(prompt);
  switch (kindOf(prompt)) {
    case "score": return { windows: wins.map((w) => ({ id: w.id, score: scoreOf(w.id) })) };
    case "detail": return { clips: detail(wins) };
    case "topup": return { clips: topup(wins) };
    default: return { clips: [clip(0, 51.8, 70)] };
  }
};

describe("без флага --windows: промпт и число вызовов прежние", () => {
  test("фикстура: один вызов, пул reasoning, 8000 токенов, промпт побуквенно как до задачи (золото снято со старого curate.mjs)", async () => {
    const g = await fresh(() => ({ clips: [clip(0, 51.8, 70)] }));
    const r = prepare("legacy", JSON.parse(readFileSync(FIXTURE_TRANSCRIPT, "utf8")).segments);
    const out = await runCurate([r.transcript], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    assert.equal(g.requests.length, 1);
    assert.equal(g.requests[0].model, "reasoning");
    assert.equal(g.requests[0].max_tokens, 8000);
    assert.equal(g.requests[0].prompt, readFileSync(GOLDEN, "utf8").replace(/\r\n/g, "\n"));
  });

  test("с --reprompt без флага: промпт побуквенно как до задачи (блок директивы владельца на месте)", async () => {
    const g = await fresh(() => ({ clips: [clip(0, 51.8, 70)] }));
    const r = prepare("legacy-reprompt", JSON.parse(readFileSync(FIXTURE_TRANSCRIPT, "utf8")).segments);
    const out = await runCurate([r.transcript, "--reprompt", "фокус на деньгах и клипы короче 30с"], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    assert.equal(g.requests.length, 1);
    assert.equal(g.requests[0].prompt, readFileSync(GOLDEN_REPROMPT, "utf8").replace(/\r\n/g, "\n"));
  });

  test("запись в час: всё равно один вызов с «до 8» — длина записи число клипов без флага не меняет", async () => {
    const g = await fresh(() => ({ clips: [clip(0, 60, 70)] }));
    const r = prepare("legacy-hour", recording(3600));
    const out = await runCurate([r.transcript], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    assert.equal(g.requests.length, 1);
    assert.match(g.requests[0].prompt, /Выбери до 8 НЕпересекающихся/);
    assert.doesNotMatch(g.requests[0].prompt, /ОКНО/);
  });

  test("явный --max без флага — по-старому: «до N» в одном промпте", async () => {
    const g = await fresh(() => ({ clips: [clip(0, 60, 70)] }));
    const r = prepare("legacy-max", recording(600));
    const out = await runCurate([r.transcript, "--max", "3"], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    assert.equal(g.requests.length, 1);
    assert.match(g.requests[0].prompt, /Выбери до 3 НЕпересекающихся/);
  });
});

describe("--windows на записи в час: окна, баллы, шортлист группами, минимум держит код", () => {
  test("план вызовов: 14 пачек оценки по ≤ 3 окна (все 40 окон по одному разу), 6 групп деталей по порядку записи, 12 клипов", async () => {
    const g = await fresh(windowsModel());
    const r = prepare("hour", recording(3600));
    const out = await runCurate([r.transcript, "--windows"], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);

    const scores = ofKind(g, "score");
    assert.equal(scores.length, 14);
    const scored = scores.flatMap((q) => winsOf(q.prompt));
    assert.ok(scores.every((q) => winsOf(q.prompt).length <= BATCH_WINDOWS && winsOf(q.prompt).length >= 2));
    assert.deepEqual(scored.map((w) => w.id).sort((a, b) => a - b), Array.from({ length: 40 }, (_, i) => i + 1));
    assert.ok(scored.every((w) => w.end - w.start >= WINDOW_S && w.end - w.start < WINDOW_S + 6), "окно оценки должно быть около 90 с");

    const details = ofKind(g, "detail");
    assert.equal(details.length, 6);
    const groups = details.map((q) => winsOf(q.prompt).map((w) => w.id));
    for (const ids of groups) assert.deepEqual(ids, [...ids].sort((a, b) => a - b), "внутри группы окна по порядку записи");
    for (let i = 1; i < groups.length; i++) assert.ok(Math.max(...groups[i - 1]) < Math.min(...groups[i]), "группы идут по порядку записи");
    assert.equal(ofKind(g, "topup").length, 0, "клипов хватило — добора нет");

    assert.equal(g.requests.every((q) => q.model === "reasoning" && q.max_tokens === 8000), true);
    const seg = JSON.parse(readFileSync(r.seg, "utf8"));
    assert.deepEqual(check("segments", seg), []);
    assert.equal(seg.clips.length, 12, "минимум «клип на 5 минут» = 12 на 60 минут");
    assert.ok(seg.clips.every((c, i, a) => i === 0 || a[i - 1].score >= c.score), "выдача лучшими первыми");
  });

  test("проход оценки ранжирует, а не выбирает: в шортлист идут лучшие окна ВСЕЙ записи, а не первые окна пачек", async () => {
    const scoreOf = (id) => (id % 7 === 0 ? 90 : 80 - id);
    const g = await fresh(windowsModel({ scoreOf }));
    const r = prepare("ranking", recording(3600));
    const out = await runCurate([r.transcript, "--windows"], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    const ids = Array.from({ length: 40 }, (_, i) => i + 1).sort((a, b) => scoreOf(b) - scoreOf(a) || a - b).slice(0, 18).sort((a, b) => a - b);
    const asked = ofKind(g, "detail").flatMap((q) => winsOf(q.prompt).map((w) => w.id)).sort((a, b) => a - b);
    assert.deepEqual(asked, ids);
  });

  test("минимум держит код: детали дали 6 клипов из 12 — окна без клипа спрошены ещё раз, и только они", async () => {
    const firstOfGroup = (wins) => [clipFor(wins[0])];
    const g = await fresh(windowsModel({ detail: firstOfGroup }));
    const r = prepare("topup", recording(3600));
    const out = await runCurate([r.transcript, "--windows"], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    const withClip = new Set(ofKind(g, "detail").map((q) => winsOf(q.prompt)[0].id));
    const topups = ofKind(g, "topup");
    assert.ok(topups.length > 0, "добора не было, а клипов меньше минимума");
    for (const q of topups) for (const w of winsOf(q.prompt)) assert.ok(!withClip.has(w.id), `в добор попало окно ${w.id}, у которого клип уже есть`);
    const seg = JSON.parse(readFileSync(r.seg, "utf8"));
    assert.deepEqual(check("segments", seg), []);
    assert.ok(seg.clips.length >= 12 && seg.clips.length <= 12, `клипов ${seg.clips.length}`);
  });

  test("пустой добор принимается: клипов меньше минимума, rc 0, нехватка названа в stderr, файл по схеме", async () => {
    const g = await fresh(windowsModel({ detail: (wins) => [clipFor(wins[0])], topup: () => [] }));
    const r = prepare("topup-empty", recording(3600));
    const out = await runCurate([r.transcript, "--windows"], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    assert.ok(ofKind(g, "topup").length > 0);
    const seg = JSON.parse(readFileSync(r.seg, "utf8"));
    assert.deepEqual(check("segments", seg), []);
    assert.equal(seg.clips.length, 6, "набивки нет: что вернулось, то и в выдаче");
    assert.match(out.stderr, /минимум.*не набран/i);
  });

  test("явный --max сильнее: --max 3 → шортлист 5 окон, не больше 3 клипов, добора нет даже при нехватке", async () => {
    const g = await fresh(windowsModel({ detail: (wins) => [clipFor(wins[0])] }));
    const r = prepare("explicit-max", recording(3600));
    const out = await runCurate([r.transcript, "--windows", "--max", "3"], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    const asked = ofKind(g, "detail").flatMap((q) => winsOf(q.prompt));
    assert.equal(asked.length, 5);
    assert.equal(ofKind(g, "topup").length, 0, "у явного --max минимума нет");
    const seg = JSON.parse(readFileSync(r.seg, "utf8"));
    assert.ok(seg.clips.length >= 1 && seg.clips.length <= 3, `клипов ${seg.clips.length}`);
  });

  test("явный --max режет и избыток: модель вернула клип на каждое окно — в выдаче ровно --max лучших", async () => {
    const g = await fresh(windowsModel({ detail: (wins) => wins.map((w) => clip(w.start, w.start + 30, 50 + w.id)) }));
    const r = prepare("explicit-cap", recording(3600));
    const out = await runCurate([r.transcript, "--windows", "--max", "3"], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    const seg = JSON.parse(readFileSync(r.seg, "utf8"));
    assert.equal(seg.clips.length, 3);
    assert.ok(seg.clips.every((c, i, a) => i === 0 || a[i - 1].score >= c.score));
  });

  test("до получаса — один проход деталей: 20 минут → один детальный вызов, минимума и добора нет, клипов ≤ 8", async () => {
    const g = await fresh(windowsModel({ detail: (wins) => [clipFor(wins[0])] }));
    const r = prepare("twenty", recording(1200));
    const out = await runCurate([r.transcript, "--windows"], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    assert.equal(ofKind(g, "detail").length, 1);
    assert.equal(ofKind(g, "topup").length, 0);
    const seg = JSON.parse(readFileSync(r.seg, "utf8"));
    assert.deepEqual(check("segments", seg), []);
    assert.ok(seg.clips.length >= 1 && seg.clips.length <= 8);
  });

  test("клип через разрыв между не соседними окнами шортлиста не принимается", async () => {
    // шортлист при --max 1 — окна 1 и 3 в одной группе, окно 2 между ними не в шортлисте: клип 80–190 через разрыв —
    // выдумка модели (текста окна 2 она не видела), принять его нельзя, и его балл 90 выиграл бы у честного клипа 70
    const scoreOf = (id) => (id === 1 || id === 3 ? 99 : 10);
    const g = await fresh(windowsModel({ scoreOf, detail: (wins) => [clip(80, 190, 90), clipFor(wins[0])] }));
    const r = prepare("gap", recording(1200));
    const out = await runCurate([r.transcript, "--windows", "--max", "1"], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    assert.deepEqual(ofKind(g, "detail").flatMap((q) => winsOf(q.prompt).map((w) => w.id)), [1, 3]);
    const seg = JSON.parse(readFileSync(r.seg, "utf8"));
    assert.equal(seg.clips.length, 1);
    assert.equal(seg.clips[0].score, 70, "клип через разрыв принят");
  });

  test("--reprompt доходит и до оценки окон, и до деталей (директива владельца управляет ранжированием)", async () => {
    const g = await fresh(windowsModel());
    const r = prepare("reprompt", recording(1200));
    const out = await runCurate([r.transcript, "--windows", "--reprompt", "фокус на деньгах"], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    for (const k of ["score", "detail"]) {
      assert.ok(ofKind(g, k).length > 0);
      assert.ok(ofKind(g, k).every((q) => q.prompt.includes("фокус на деньгах")), `директива не дошла до «${k}»`);
    }
  });

  // модель «забывает» балл у первого окна каждой пачки оценки; остальным ставит 60 (равные баллы: порядок решает очередь)
  const forgetsFirstOfBatch = () => fresh(({ prompt }) => (kindOf(prompt) === "score"
    ? { windows: winsOf(prompt).slice(1).map((w) => ({ id: w.id, score: 60 })) }
    : windowsModel()({ prompt })));
  const unscoredIds = (g) => new Set(ofKind(g, "score").map((q) => winsOf(q.prompt)[0].id));
  const askedIds = (g) => ofKind(g, "detail").flatMap((q) => winsOf(q.prompt).map((w) => w.id));

  test("окно без балла в ответе модели не роняет станцию, нехватка названа в stderr", async () => {
    const g = await forgetsFirstOfBatch();
    const r = prepare("unscored", recording(1200));
    const out = await runCurate([r.transcript, "--windows"], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    assert.match(out.stderr, /без балла/);
  });

  test("окно без балла в конце очереди: при --max 1 в шортлист (2 окна) идут только окна с баллом", async () => {
    const g = await forgetsFirstOfBatch();
    const r = prepare("unscored-order", recording(1200));
    const out = await runCurate([r.transcript, "--windows", "--max", "1"], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    const unscored = unscoredIds(g), asked = askedIds(g);
    assert.ok(unscored.size >= 2, "фикстура без окон без балла ничего не проверяет");
    assert.equal(asked.length, 2);
    for (const id of asked) assert.ok(!unscored.has(id), `непросмотренное окно ${id} попало в шортлист впереди окон с баллом`);
  });

  test("окно без балла в конце очереди: не вошло в шортлист окно без балла, а не окно с баллом", async () => {
    const g = await forgetsFirstOfBatch();
    const r = prepare("unscored-cut", recording(1200));
    const out = await runCurate([r.transcript, "--windows"], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    const unscored = unscoredIds(g), asked = new Set(askedIds(g));
    const all = ofKind(g, "score").flatMap((q) => winsOf(q.prompt).map((w) => w.id));
    const left = all.filter((id) => !asked.has(id));
    assert.ok(left.length > 0, "шортлист взял все окна — фикстура ничего не проверяет");
    for (const id of left) assert.ok(unscored.has(id), `за шортлистом осталось окно ${id} с баллом, хотя окна без балла в него вошли`);
  });

  test("гейтвей отвечает 401 на оценке окон: rc 10 по классу сбоя, segments.json не пишется", async () => {
    const g = await fresh(() => ({ __status: 401, __body: "bad key" }));
    const r = prepare("e401", recording(1200));
    const out = await runCurate([r.transcript, "--windows"], { gatewayUrl: g.url });
    assert.equal(out.status, 10, out.out);
    assert.ok(!existsSync(r.seg));
  });
});

describe("curate --dry-run: план отбора без вызова модели, запросов 0", () => {
  test("без флага: один проход, план назван, модель не зовётся, ничего не записано", async () => {
    const g = await fresh(() => ({ clips: [] }));
    const r = prepare("dry-plain", recording(600));
    const out = await runCurate([r.transcript, "--dry-run"], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    assert.match(out.stdout, /план отбора/);
    assert.match(out.stdout, /запросов 0/);
    assert.match(out.stdout, /один проход/);
    assert.equal(g.requests.length, 0);
    assert.ok(!existsSync(r.seg));
  });

  test("с --windows на записи в час: окон 40, пачек оценки 14, клипов до 12 и не меньше 12, групп деталей 6", async () => {
    const g = await fresh(() => ({ clips: [] }));
    const r = prepare("dry-windows", recording(3600));
    const out = await runCurate([r.transcript, "--windows", "--dry-run"], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    assert.match(out.stdout, /окон 40/);
    assert.match(out.stdout, /пачек оценки 14/);
    assert.match(out.stdout, /до 12/);
    assert.match(out.stdout, /не меньше 12/);
    assert.match(out.stdout, /групп деталей 6/);
    assert.equal(g.requests.length, 0);
    assert.ok(!existsSync(r.seg));
  });

  test("--dry-run --reprompt: откат segments.prev.json не создаётся, прежний segments.json не тронут", async () => {
    const g = await fresh(() => ({ clips: [] }));
    const r = prepare("dry-reprompt", recording(600));
    writeFileSync(r.seg, "{\"clips\":[]}");
    const out = await runCurate([r.transcript, "--reprompt", "короче", "--dry-run"], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    assert.equal(readFileSync(r.seg, "utf8"), "{\"clips\":[]}");
    assert.ok(!existsSync(join(r.d, "segments.prev.json")));
    assert.equal(g.requests.length, 0);
  });

  test("--frames-only --dry-run: план перемаркировки, ни vision-pool, ни записи (кадры не берутся)", async () => {
    const g = await fresh(() => ({ face: false, slide_or_screen_text: false }));
    const r = prepare("dry-frames", recording(600));
    const prior = JSON.stringify({ clips: [{ start: 0, end: 30, title: "a", score: 70 }, { start: 60, end: 90, title: "b", score: 60 }] });
    writeFileSync(r.seg, prior);
    const video = join(r.d, "v.mp4");
    writeFileSync(video, "не видео: до ffmpeg --dry-run не дойдёт");
    const out = await runCurate([r.transcript, "--frames-only", "--video", video, "--dry-run"], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    assert.match(out.stdout, /план отбора/);
    assert.match(out.stdout, /2 клипов/);
    assert.match(out.stdout, /до 6 запросов/);
    assert.equal(g.requests.length, 0);
    assert.equal(readFileSync(r.seg, "utf8"), prior);
    assert.ok(!existsSync(join(r.d, "segments.prev.json")));
  });

  test("--windows --max 0: использование — rc 2 до всякой сети", async () => {
    const g = await fresh(() => ({ clips: [] }));
    const r = prepare("max-zero", recording(600));
    const out = await runCurate([r.transcript, "--windows", "--max", "0"], { gatewayUrl: g.url });
    assert.equal(out.status, 2, out.out);
    assert.equal(g.requests.length, 0);
  });

  test("нет транскрипта: rc 1 и {error} при --json, а не стек", async () => {
    const out = await runCurate([join(dir, "zz-нет", "transcript.json"), "--dry-run", "--json"]);
    assert.equal(out.status, 1, out.out);
    const j = JSON.parse(out.stdout);
    assert.equal(j.error.code, 1);
    assert.equal(j.error.kind, "fail");
  });
});
