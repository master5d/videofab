import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { needTool } from "./helpers/need-tool.mjs";
import { trimTail, probeDuration, findSourceNear, TAIL_TOL_S } from "../scripts/lib/transcript-tail.mjs";
import { startGateway, runCurate, clip, promptLines } from "./fixtures/contract/curate/fake-gateway.mjs";

const noFfmpeg = needTool("ffmpeg") || needTool("ffprobe");

/** n строк речи поровну на [from, to]: по одиннадцать слов, точка в конце (границы фраз у curate находятся). */
const speech = (from, to, n) => Array.from({ length: n }, (_, i) => ({
  start: from + ((to - from) * i) / n, end: from + ((to - from) * (i + 1)) / n,
  text: `Это настоящая строка речи номер ${i + 1} и в ней достаточно слов.`,
}));
const HALLUCINATION = "Редактор субтитров неизвестен корректор неизвестен";

function makeAudio(path, sec) {
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `sine=frequency=440:duration=${sec}`, "-c:a", "aac", path],
    { encoding: "utf8", timeout: 60_000 });
  if (r.status !== 0 || !existsSync(path)) throw new Error(`не собрался lavfi-файл: ${String(r.stderr).slice(-300)}`);
}
function makeVideo(path, sec) {
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=size=160x90:rate=5:duration=${sec}`,
    "-f", "lavfi", "-i", `sine=frequency=440:duration=${sec}`, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path],
    { encoding: "utf8", timeout: 60_000 });
  if (r.status !== 0 || !existsSync(path)) throw new Error(`не собрался lavfi-видеофайл: ${String(r.stderr).slice(-300)}`);
}

describe("trimTail: строки за концом звука отбрасываются", () => {
  const body = [{ start: 0, end: 250, text: "Первая." }, { start: 250, end: 511.8, text: "Вторая." }];

  test("строка-галлюцинация 511,8–541,8 при звуке 512,3 — отброшена: за концом 29,5 из 30 с", () => {
    const hall = { start: 511.8, end: 541.8, text: HALLUCINATION };
    const r = trimTail([...body, hall], 512.3);
    assert.deepEqual(r.segments, body);
    assert.equal(r.dropped.length, 1);
    assert.equal(r.dropped[0].text, HALLUCINATION);
  });

  test("строка целиком после конца звука — отброшена", () => {
    const r = trimTail([...body, { start: 520, end: 550, text: "после звука" }], 512.3);
    assert.deepEqual(r.segments, body);
    assert.equal(r.dropped.length, 1);
  });

  test("настоящая последняя строка с округлением на долю секунды за концом звука — остаётся, конец подрезан по звуку", () => {
    const last = { start: 500, end: 512.9, text: "Последняя." };
    const r = trimTail([body[0], last], 512.3);
    assert.equal(r.segments.length, 2);
    assert.equal(r.segments[1].end, 512.3);
    assert.equal(r.segments[1].start, 500);
    assert.equal(r.dropped.length, 0);
    assert.equal(r.clamped, 1);
  });

  test("звук длиннее транскрипта (тишина в конце) — строки как были, ничего не тронуто", () => {
    const r = trimTail(body, 600);
    assert.deepEqual(r.segments, body);
    assert.equal(r.dropped.length, 0);
    assert.equal(r.clamped, 0);
  });

  test("длина звука неизвестна — строки как были (вызыватель сам объявит «не проверено»)", () => {
    for (const unknown of [null, undefined, NaN, 0, -3]) assert.deepEqual(trimTail(body, unknown).segments, body);
  });

  test("вход не мутируется, у остальных строк поля (speaker) целы", () => {
    const input = [{ start: 0, end: 10, text: "а.", speaker: "SPEAKER_01" }, { start: 10, end: 40, text: HALLUCINATION }];
    const copy = structuredClone(input);
    const r = trimTail(input, 10.2);
    assert.deepEqual(input, copy);
    assert.equal(r.segments[0].speaker, "SPEAKER_01");
  });

  test(`допуск ${TAIL_TOL_S} с на округление: ровно на допуск за концом — ещё строка речи`, () => {
    const r = trimTail([{ start: 0, end: 10 + TAIL_TOL_S, text: "почти." }], 10);
    assert.equal(r.segments.length, 1);
    assert.equal(r.segments[0].end, 10);
  });
});

describe("findSourceNear: исходник рядом с транскриптом — source.<расширение>", () => {
  let dir;
  before(() => { dir = mkdtempSync(join(tmpdir(), "vf-near-")); });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test("source.m4a рядом — найден; чужие файлы и отчёт source.jumpcut.json не считаются", () => {
    const d = join(dir, "a"); mkdirSync(d);
    for (const f of ["transcript.json", "transcript.srt", "source.jumpcut.json", "other.mp4", "segments.json"]) writeFileSync(join(d, f), "x");
    assert.equal(findSourceNear(join(d, "transcript.json")), null);
    writeFileSync(join(d, "source.m4a"), "x");
    assert.equal(findSourceNear(join(d, "transcript.json")), join(d, "source.m4a"));
  });

  test("нет каталога — null, а не исключение", () => {
    assert.equal(findSourceNear(join(dir, "zz-нет", "transcript.json")), null);
  });
});

describe("probeDuration: длительность файла ffprobe", () => {
  test("нет файла — {error}, а не исключение и не число", () => {
    const r = probeDuration(join(tmpdir(), "zz-vf-no-such-file.mp4"));
    assert.ok(r.error, JSON.stringify(r));
    assert.equal(r.seconds, undefined);
  });

  test("ffprobe не нашёлся — {error} с причиной (подменённый запуск)", () => {
    const r = probeDuration("any.mp4", { run: () => ({ error: Object.assign(new Error("spawn ffprobe ENOENT"), { code: "ENOENT" }), status: null }) });
    assert.match(r.error, /ffprobe/);
  });

  test("ffprobe вернул мусор вместо числа — {error}", () => {
    const r = probeDuration("any.mp4", { run: () => ({ status: 0, stdout: "N/A\n", stderr: "" }) });
    assert.ok(r.error);
  });

  describe("настоящий ffprobe по lavfi-файлу", { skip: noFfmpeg }, () => {
    let dir;
    before(() => { dir = mkdtempSync(join(tmpdir(), "vf-probe-")); });
    after(() => rmSync(dir, { recursive: true, force: true }));

    test("12-секундный звук — 12 с с точностью до кадра aac", () => {
      const p = join(dir, "a.m4a");
      makeAudio(p, 12);
      const r = probeDuration(p);
      assert.equal(r.error, undefined, r.error);
      assert.ok(Math.abs(r.seconds - 12) < 0.3, `seconds=${r.seconds}`);
    });

    test("файл не медиа — {error}", () => {
      const p = join(dir, "junk.mp4");
      writeFileSync(p, "это не видео");
      assert.ok(probeDuration(p).error);
    });
  });
});

// ── станция на подменённом гейтвее ─────────────────────────────────────────────────────────────────
let dir, gw;
before(() => { dir = mkdtempSync(join(tmpdir(), "vf-tail-")); });
after(async () => { await gw?.close(); rmSync(dir, { recursive: true, force: true }); });
const fresh = async (handler) => { await gw?.close(); gw = await startGateway(handler); return gw; };

/** Каталог прогона: transcript.json (+ source.m4a звуком sec с, если withSource). */
function run(name, segments, { withSource = true, sec = 60 } = {}) {
  const d = join(dir, name);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "transcript.json"), JSON.stringify({ segments }));
  if (withSource) makeAudio(join(d, "source.m4a"), sec);
  return { d, transcript: join(d, "transcript.json"), seg: join(d, "segments.json") };
}

describe("curate: длина записи — по файлу, хвост-галлюцинация не пускает клип", { skip: noFfmpeg }, () => {
  test("хвост 30 с: клип в несуществующем хвосте не принят, длина в промпте — по ffprobe, строка-галлюцинация в промпт не уходит", async () => {
    const g = await fresh(() => ({ clips: [clip(5, 30, 80), clip(62, 88, 90)] }));
    const r = run("tail30", [...speech(0, 59.5, 5), { start: 59.6, end: 89.6, text: HALLUCINATION }]);
    const out = await runCurate([r.transcript], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    assert.equal(g.requests.length, 1);
    const { prompt } = g.requests[0];
    assert.match(prompt, /длительность 60s/, "длина записи должна быть из ffprobe (60 с), а не из конца транскрипта (90 с)");
    assert.doesNotMatch(prompt, /Редактор субтитров/);
    assert.ok(promptLines(prompt).every((l) => l.end <= 60.2), "в промпте остались строки позже конца звука");
    const seg = JSON.parse(readFileSync(r.seg, "utf8"));
    assert.equal(seg.clips.length, 1, `клип из хвоста принят: ${JSON.stringify(seg.clips.map((c) => [c.start, c.end]))}`);
    assert.ok(seg.clips[0].end <= 61);
    assert.match(out.stderr, /хвост/i, "отброшенный хвост должен быть назван в stderr");
  });

  test("транскрипт короче звука (тишина в конце): длина записи 60 с из ffprobe — клип до 58 с принят", async () => {
    const g = await fresh(() => ({ clips: [clip(30, 58, 80)] }));
    const r = run("silence-tail", speech(0, 40, 4));
    const out = await runCurate([r.transcript], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    assert.match(g.requests[0].prompt, /длительность 60s/);
    const seg = JSON.parse(readFileSync(r.seg, "utf8"));
    assert.equal(seg.clips.length, 1, "по длине транскрипта (40 с) клип до 58 с отвергался, по файлу — годен");
  });

  test("--dry-run на хвосте 30 с: план называет длину по ffprobe и отброшенный хвост, модель не зовётся, ничего не записано", async () => {
    const g = await fresh(() => ({ clips: [] }));
    const r = run("tail30-dry", [...speech(0, 59.5, 5), { start: 59.6, end: 89.6, text: HALLUCINATION }]);
    const out = await runCurate([r.transcript, "--dry-run"], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    assert.match(out.stdout, /длина записи: 60\.\d с — ffprobe, исходник рядом/);
    assert.match(out.stdout, /хвост за концом звука: отброшено 1 строк/);
    assert.equal(g.requests.length, 0);
    assert.ok(!existsSync(r.seg));
  });

  test("--video: длина по нему, а не по концу транскрипта; исходника рядом с транскриптом нет", async () => {
    const g = await fresh((rec) => (rec.vision ? { face: false, slide_or_screen_text: false } : { clips: [clip(5, 30, 80), clip(62, 88, 90)] }));
    const r = run("video-flag", [...speech(0, 59.5, 5), { start: 59.6, end: 89.6, text: HALLUCINATION }], { withSource: false });
    const video = join(r.d, "my-video.mp4");
    makeVideo(video, 60);
    const out = await runCurate([r.transcript, "--video", video], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    const chats = g.requests.filter((q) => !q.vision);
    assert.equal(chats.length, 1);
    assert.match(chats[0].prompt, /длительность 6[01]s/);
    assert.doesNotMatch(chats[0].prompt, /Редактор субтитров/);
    assert.equal(JSON.parse(readFileSync(r.seg, "utf8")).clips.length, 1);
  });
});

describe("curate: длину по файлу проверить нельзя — откат на конец транскрипта громкий, не молчание", () => {
  test("нет исходника и нет --video: длина по концу транскрипта, «не проверено» сказано в stderr", async () => {
    const g = await fresh(() => ({ clips: [clip(5, 30, 80)] }));
    const r = run("no-source", speech(0, 80, 5), { withSource: false });
    const out = await runCurate([r.transcript], { gatewayUrl: g.url });
    assert.equal(out.status, 0, out.out);
    assert.match(g.requests[0].prompt, /длительность 80s/);
    assert.match(out.stderr, /длина записи не проверена по файлу/);
  });

  test("ffprobe не найден в PATH при исходнике рядом: тот же громкий откат, причина названа", async () => {
    const g = await fresh(() => ({ clips: [clip(5, 30, 80)] }));
    const r = run("no-ffprobe", speech(0, 80, 5), { withSource: false });
    writeFileSync(join(r.d, "source.m4a"), "не медиа: ffprobe до него не дойдёт");
    const empty = join(dir, "empty-path");
    mkdirSync(empty, { recursive: true });
    const out = await runCurate([r.transcript], { gatewayUrl: g.url, env: { PATH: empty } });
    assert.equal(out.status, 0, out.out);
    assert.match(g.requests[0].prompt, /длительность 80s/);
    assert.match(out.stderr, /длина записи не проверена по файлу/);
    assert.match(out.stderr, /ffprobe/);
  });
});
