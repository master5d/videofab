import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { needTool } from "./helpers/need-tool.mjs";
import { countWords, transcriptWords, checkSpeech, MIN_WORDS, MIN_WPM, NO_SPEECH } from "../scripts/lib/speech-density.mjs";
import { startGateway, runCurate, clip } from "./fixtures/contract/curate/fake-gateway.mjs";

const noFfmpeg = needTool("ffmpeg") || needTool("ffprobe");
const seg = (start, end, text) => ({ start, end, text });
const words = (n) => Array.from({ length: n }, (_, i) => `слово${i + 1}`).join(" ");

describe("countWords: слово — пробег букв и цифр, дефис и апостроф внутри слова не рвут его", () => {
  const CASES = [
    ["Первая фраза записи.", 3],
    ["Привет, мир!", 2],
    ["don't stop-motion 2026", 3],
    ["ёлка и Ёж", 3],
    ["", 0],
    ["... — !? ", 0],
    ["  много   пробелов \n и\tтабов ", 4],
  ];
  for (const [text, n] of CASES) test(`«${text.trim()}» → ${n}`, () => assert.equal(countWords(text), n));

  // языки без пробелов: фраза без знаков препинания — это много слов, а не одно (иначе китайская запись без запятых
  // получила бы «речи нет»); точные границы слов решает словарь ICU, поэтому тест держит нижнюю границу, а не число
  test("китайская, японская и тайская фразы без знаков препинания — не одно слово", () => {
    assert.ok(countWords("今天我们去公园玩耍然后回家吃饭") >= 6);
    assert.ok(countWords("今日は公園で遊んでから家に帰ってご飯を食べました") >= 6);
    assert.ok(countWords("วันนี้เราไปเที่ยวสวนสาธารณะแล้วกลับบ้านกินข้าว") >= 6);
  });

  test("запись на китайском без знаков препинания в минуту речи — речь есть (не отказ «речи нет»)", () => {
    const r = checkSpeech([seg(0, 60, "今天我们去公园玩耍然后回家吃饭今天天气很好我们玩得很开心")], 60);
    assert.equal(r.ok, true, r.reason);
  });

  test("слова с пробелами считаются как раньше: дефис и апостроф внутри слова не рвут его и в смеси с иероглифами", () => {
    assert.equal(countWords("stop-motion don’t 2026"), 3);
    assert.ok(countWords("Привет 世界 мир") >= 3);
  });

  test("текст не строка (null, число) — 0, а не исключение", () => {
    assert.equal(countWords(null), 0);
    assert.equal(countWords(undefined), 0);
    assert.equal(countWords(42), 0);
  });

  test("transcriptWords суммирует по строкам", () => {
    assert.equal(transcriptWords([seg(0, 5, "раз два"), seg(5, 9, "три"), seg(9, 10, "")]), 3);
    assert.equal(transcriptWords([]), 0);
  });
});

describe("checkSpeech: пороги — 8 слов и 5 слов в минуту, «меньше» строго", () => {
  const ok = (n, sec) => checkSpeech([seg(0, sec, words(n))], sec);

  test("семь слов за минуту — отказ: не хватает слов", () => {
    const r = ok(7, 60);
    assert.equal(r.ok, false);
    assert.equal(r.words, 7);
    assert.match(r.reason, new RegExp(NO_SPEECH));
    assert.match(r.reason, /7 слов/);
  });

  test("ровно восемь слов за минуту (8 сл/мин) — речь есть", () => {
    assert.equal(ok(MIN_WORDS, 60).ok, true);
  });

  test("восемь слов за две минуты (4 сл/мин) — отказ: слишком редко", () => {
    const r = ok(8, 120);
    assert.equal(r.ok, false);
    assert.match(r.reason, /сл\/мин/);
  });

  test("десять слов за две минуты — ровно 5 сл/мин, это не «меньше пяти»: речь есть", () => {
    const r = ok(10, 120);
    assert.equal(r.ok, true);
    assert.equal(r.wpm, MIN_WPM);
  });

  test("три слова на десять минут — отказ", () => {
    assert.equal(checkSpeech([seg(0, 600, "раз два три")], 600).ok, false);
  });

  test("длина записи ноль или неизвестна — отказ (темп не посчитать, «речь есть» не доказана)", () => {
    for (const d of [0, -1, NaN, null, undefined]) assert.equal(checkSpeech([seg(0, 5, words(20))], d).ok, false, String(d));
  });

  test("причина называет числа: сколько слов, сколько сл/мин, на какой длине, какие пороги", () => {
    const r = checkSpeech([seg(0, 600, "раз два три")], 600);
    assert.match(r.reason, /3 слов/);
    assert.match(r.reason, /0[.,]3 сл\/мин/);
    assert.match(r.reason, /10[.,]0 мин/);
    assert.match(r.reason, new RegExp(`${MIN_WORDS} слов`));
    assert.match(r.reason, new RegExp(`${MIN_WPM} сл/мин`));
  });
});

// ── станция ─────────────────────────────────────────────────────────────────────────────────────────
let dir, gw;
before(() => { dir = mkdtempSync(join(tmpdir(), "vf-speech-")); });
after(async () => { await gw?.close(); rmSync(dir, { recursive: true, force: true }); });
const fresh = async (handler = () => ({ clips: [clip(0, 30, 70)] })) => { await gw?.close(); gw = await startGateway(handler); return gw; };

function prepare(name, segments) {
  const d = join(dir, name);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "transcript.json"), JSON.stringify({ segments }));
  return { d, transcript: join(d, "transcript.json"), seg: join(d, "segments.json") };
}

describe("curate: редкая речь — отказ до вызова модели", () => {
  test("три слова на 10 минут: rc 1, «речи нет, отбор по тексту невозможен», в гейтвей не ходили, segments.json нет", async () => {
    const g = await fresh();
    const r = prepare("three-words", [seg(0, 600, "раз два три")]);
    const out = await runCurate([r.transcript], { gatewayUrl: g.url });
    assert.equal(out.status, 1, out.out);
    assert.match(out.stderr, /речи нет, отбор по тексту невозможен/);
    assert.equal(g.requests.length, 0, "к модели ходили");
    assert.ok(!existsSync(r.seg), "пустой segments.json выглядел бы как «клипов не нашлось»");
  });

  test("--json: отказ выходит {error:{code:1, kind:\"fail\"}}, класс не «использование»", async () => {
    const g = await fresh();
    const r = prepare("three-words-json", [seg(0, 600, "раз два три")]);
    const out = await runCurate([r.transcript, "--json"], { gatewayUrl: g.url });
    assert.equal(out.status, 1, out.out);
    const j = JSON.parse(out.stdout);
    assert.equal(j.error.code, 1);
    assert.equal(j.error.kind, "fail");
    assert.match(j.error.message, /речи нет, отбор по тексту невозможен/);
    assert.equal(g.requests.length, 0);
  });

  test("семь слов за минуту: порог по числу слов, модель не зовётся", async () => {
    const g = await fresh();
    const r = prepare("seven", [seg(0, 60, words(7))]);
    const out = await runCurate([r.transcript], { gatewayUrl: g.url });
    assert.equal(out.status, 1, out.out);
    assert.equal(g.requests.length, 0);
  });

  test("восемь слов за две минуты (4 сл/мин): порог по темпу, модель не зовётся", async () => {
    const g = await fresh();
    const r = prepare("slow", [seg(0, 120, words(8))]);
    const out = await runCurate([r.transcript], { gatewayUrl: g.url });
    assert.equal(out.status, 1, out.out);
    assert.match(out.stderr, /сл\/мин/);
    assert.equal(g.requests.length, 0);
  });

  test("десять слов за две минуты (ровно 5 сл/мин): отбор идёт, один вызов", async () => {
    const g = await fresh();
    const r = prepare("boundary", [seg(0, 60, words(5)), seg(60, 120, words(5))]);
    const out = await runCurate([r.transcript], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    assert.equal(g.requests.length, 1);
  });

  test("--reprompt над редкой речью: отказ, прежний segments.json и откат на месте", async () => {
    const g = await fresh();
    const r = prepare("reprompt-sparse", [seg(0, 600, "раз два три")]);
    const before = JSON.stringify({ clips: [{ start: 0, end: 30, title: "прежний", score: 70 }] });
    writeFileSync(r.seg, before);
    const out = await runCurate([r.transcript, "--reprompt", "короче"], { gatewayUrl: g.url });
    assert.equal(out.status, 1, out.out);
    assert.equal(readFileSync(r.seg, "utf8"), before);
    assert.ok(!existsSync(join(r.d, "segments.prev.json")), "откат не должен появиться без новой выдачи");
    assert.equal(g.requests.length, 0);
  });

  test("--dry-run над редкой речью предсказывает тот же отказ (план не врёт, что отбор пойдёт)", async () => {
    const g = await fresh();
    const r = prepare("dry-sparse", [seg(0, 600, "раз два три")]);
    const out = await runCurate([r.transcript, "--dry-run"], { gatewayUrl: g.url });
    assert.equal(out.status, 1, out.out);
    assert.match(out.stderr, /речи нет, отбор по тексту невозможен/);
    assert.equal(g.requests.length, 0);
  });
});

describe("curate: слова из отброшенного хвоста не делают речь «достаточной»", { skip: noFfmpeg }, () => {
  test("3 слова в записи 60 с и 11 слов-галлюцинации за её концом: слова хвоста не считаются — отказ", async () => {
    const g = await fresh();
    const r = prepare("tail-words", [
      seg(0, 10, "раз два три"),
      seg(70, 100, "Редактор субтитров неизвестен корректор неизвестен спасибо за просмотр и до новых встреч"),
    ]);
    const a = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=60", "-c:a", "aac", join(r.d, "source.m4a")],
      { encoding: "utf8", timeout: 60_000 });
    assert.equal(a.status, 0, String(a.stderr));
    const out = await runCurate([r.transcript], { gatewayUrl: g.url });
    assert.equal(out.status, 1, out.out);
    assert.match(out.stderr, /речи нет, отбор по тексту невозможен/);
    assert.equal(g.requests.length, 0);
  });
});
