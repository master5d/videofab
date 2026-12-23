// frames.test.mjs — «кадры по запросу» в курировании.
// Сеть и ffmpeg подменяются: grab/see передаются в lookClip, vision() проверяется через globalThis.fetch.
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { frameTimes, parseLook, marksOf, lookClip, LOOK_PROMPT } from "../scripts/lib/frames.mjs";
import { vision } from "../scripts/lib/gateway.mjs";
import { rangeFrameTimes, rangeLayout, rangeSheet } from "../scripts/lib/frames.mjs";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as frames from "../scripts/lib/frames.mjs";
import { FaceDetectorError, FaceDetectorUnavailable } from "../scripts/lib/face-local.mjs";

test("probeTimes делит диапазон frameTimes, включая короткий клип и границу 8 с", () => {
  assert.equal(frames.LOCAL_PROBES, 9);
  for (const [clip, endpoints] of [
    [{ start: 10, end: 27.3 }, [12, 25.3]],
    [{ start: 10, end: 16 }, [10.9, 15.1]],
    [{ start: 10, end: 18 }, [12, 16]],
  ]) {
    const times = frames.probeTimes(clip);
    assert.equal(times.length, 9);
    assert.deepEqual([times[0], times.at(-1)], endpoints);
    assert.deepEqual(endpoints, [frameTimes(clip)[0], frameTimes(clip).at(-1)]);
    assert.ok(times.every((time) => time > clip.start && time < clip.end));
    const steps = times.slice(1).map((time, i) => time - times[i]);
    assert.ok(Math.min(...steps) >= 0);
    assert.ok(Math.max(...steps) - Math.min(...steps) <= 0.1 + 1e-12);
  }
  assert.deepEqual(frames.probeTimes({ start: 0, end: 10 }, 3), [2, 5, 8]);
});

test("localMarks сохраняет порядок проб и выбирает наибольшую рамку", () => {
  const small = { x1: 0.1234, y1: 0.2, x2: 0.2345, y2: 0.3, score: 0.99 };
  const large = { x1: 0.5, y1: 0.25, x2: 0.75, y2: 0.75, score: 0.8 };
  const a = { bbox: [0.1234, 0.2, 0.2345, 0.3], cx: (0.1234 + 0.2345) / 2 };
  const b = { bbox: [0.5, 0.25, 0.75, 0.75], cx: 0.625 };
  assert.deepEqual(frames.localMarks([{ faces: [small] }, { faces: [] }, { faces: [small, large] }]), {
    faces: [[a], [], [a, b]], speaker_x: [0.179, 0.625], head_bbox: [a.bbox, b.bbox], found: 2,
  });
  assert.deepEqual(frames.localMarks([{ faces: [] }, { faces: [] }]), { faces: [[], []], found: 0 });
});

test("applyLocalFaces сохраняет vision при классах сбоя детектора и пропускает TypeError", () => {
  const marks = { no_face: false, onscreen_text: true, speaker_x: [0.5] };
  for (const ErrorClass of [FaceDetectorUnavailable, FaceDetectorError]) {
    const clip = { start: 0, end: 10, title: "Клип", frames: { ...marks } };
    const lines = [];
    const probe = () => { throw new ErrorClass("сбой"); };
    assert.equal(frames.applyLocalFaces(clip, "source.mp4", { probe, log: (msg) => lines.push(msg) }), "vision");
    assert.deepEqual(clip.frames, { ...marks, faces_source: "vision" });
    assert.deepEqual(lines, ["FACES: Клип — сбой — лица от vision-pool"]);
  }
  const probe = () => { throw new TypeError("неверный вызов"); };
  assert.throws(() => frames.applyLocalFaces({ start: 0, end: 10, frames: {} }, "source.mp4", { probe }), TypeError);
});

test("range-sheet: середины ячеек и геометрия без инструментов", () => {
  assert.deepEqual(rangeFrameTimes(1, 7, 3), [2, 4, 6]);
  assert.deepEqual(rangeLayout({ width: 640, frames: 3, aspect: 2, wave_h: 40, words_h: 20 }),
    { width: 640, height: 167, frames: 3, tile_widths: [213, 213, 214], tile_h: 107, wave_h: 40, words_h: 20 });
});

test("range-sheet: план без процессов, ASS разносит плотные слова и включает нулевую длину", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vf-range-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const options = {
    video: join(dir, "input.mp4"), from: 1, to: 7, width: 640, frames: 3, out: join(dir, "out.png"),
    words: [
      { word: "до", start: 0, end: 2 },
      { word: "первое", start: 2, end: 2, zero_length: true },
      { word: "второе", start: 2, end: 2.1 },
      { word: "после середины", start: 6, end: 8 },
      { word: "после", start: 7, end: 7 },
    ],
  };
  let calls = 0;
  const plan = rangeSheet({ ...options, dryRun: true, run: () => { calls++; } });
  assert.equal(calls, 0);
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(plan.times, [2, 4, 6]);
  assert.equal(plan.word_count, 2);
  assert.equal(plan.duration_s, null);

  writeFileSync(options.out, "предыдущий PNG");
  assert.throws(() => rangeSheet({ ...options, run: (tool, args, { cwd } = {}) => {
    if (tool === "ffprobe") return { status: 0, stdout: JSON.stringify({
      streams: [{ codec_type: "video", width: 320, height: 180 }, { codec_type: "audio", codec_name: "aac" }],
      format: { duration: "8" },
    }) };
    assert.deepEqual(args.flatMap((arg, i) => arg === "-ss" ? [Number(args[i + 1])] : []), [...plan.times, options.from]);
    const graph = args[args.indexOf("-filter_complex") + 1];
    const layout = rangeLayout({ width: options.width, frames: options.frames });
    for (const [i, width] of layout.tile_widths.entries()) {
      assert.ok(graph.split(";").some((filter) => filter.startsWith(`[${i}:v:0]scale=${width}:${layout.tile_h},`)),
        `плитка ${i} использует вход ${i} и размер ${width}×${layout.tile_h}`);
    }
    assert.match(graph, /hstack=inputs=3/);
    assert.match(graph, /showwavespic/);
    assert.match(graph, /subtitles=words\.ass/);
    const ass = readFileSync(join(cwd, "words.ass"), "utf8");
    const positions = [...ass.matchAll(/\\pos\((\d+),(\d+)\)/g)];
    assert.equal(positions.length, 2);
    assert.equal(positions[0][1], positions[1][1]);
    assert.notEqual(positions[0][2], positions[1][2]);
    assert.match(ass, /первое/);
    assert.match(ass, /второе/);
    writeFileSync(join(cwd, args.at(-1)), "обрыв");
    return { status: 1, stderr: "причина\nхвост ffmpeg" };
  } }), /хвост ffmpeg/);
  assert.deepEqual(readdirSync(dir), ["out.png"]);
  assert.equal(readFileSync(options.out, "utf8"), "предыдущий PNG");
});

describe("frameTimes", () => {
  test("три кадра: начало +2 с, середина, конец −2 с", () => {
    assert.deepEqual(frameTimes({ start: 100, end: 130 }), [102, 115, 128]);
  });
  test("короткий клип — отступ 15 % длины, кадры внутри клипа", () => {
    assert.deepEqual(frameTimes({ start: 10, end: 14 }), [10.6, 12, 13.4]);
  });
});

describe("parseLook", () => {
  test("JSON модели → два булева", () => {
    assert.deepEqual(parseLook('{"face": false, "slide_or_screen_text": true, "kind": "slide"}'), { face: false, onscreenText: true });
  });
  test("JSON внутри прозы и забора тоже берётся", () => {
    assert.deepEqual(parseLook('Вот:\n```json\n{"face": true, "slide_or_screen_text": false}\n```'), { face: true, onscreenText: false });
  });
  test("нет JSON или нет полей — ошибка, а не «лица нет» по умолчанию", () => {
    assert.throws(() => parseLook("не знаю"), /JSON/);
    assert.throws(() => parseLook('{"kind": "slide"}'), /face/);
  });
  test("рамка головы → headX = центр рамки / 640", () => {
    assert.deepEqual(
      parseLook('{"face": true, "slide_or_screen_text": false, "head_bbox": [200, 40, 260, 110]}'),
      { face: true, onscreenText: false, headX: 0.359 },
    );
  });
  test("битая рамка (не 4 числа, x2 ≤ x1) — без headX, отметки остаются", () => {
    for (const b of ["null", "[1, 2, 3]", '["a", 1, 2, 3]', "[300, 10, 300, 50]", "[310, 10, 290, 50]"]) {
      assert.deepEqual(parseLook(`{"face": true, "slide_or_screen_text": false, "head_bbox": ${b}}`), { face: true, onscreenText: false }, b);
    }
  });
  test("рамка за пределами 640 px (модель ответила в другой шкале, напр. 0–1000) — без headX, а не догадка", () => {
    assert.deepEqual(parseLook('{"face": true, "slide_or_screen_text": false, "head_bbox": [600, 10, 720, 90]}'), { face: true, onscreenText: false });
  });
  test("лица нет — рамку не берём, даже если модель её прислала", () => {
    assert.deepEqual(parseLook('{"face": false, "slide_or_screen_text": true, "head_bbox": [10, 10, 50, 50]}'), { face: false, onscreenText: true });
  });
  test("LOOK_PROMPT спрашивает рамку головы, а не фигуры, и называет ширину кадра", () => {
    assert.match(LOOK_PROMPT, /head_bbox/);
    assert.match(LOOK_PROMPT, /HEAD only/);
    assert.match(LOOK_PROMPT, /640 pixels wide/);
  });
});

describe("marksOf", () => {
  test("лица нет ни в одном кадре, текст в большинстве → no_face и onscreen_text", () => {
    const m = marksOf([{ face: false, onscreenText: true }, { face: false, onscreenText: true }, { face: false, onscreenText: false }]);
    assert.deepEqual(m, { no_face: true, onscreen_text: true, looked: 3, of: 3 });
  });
  test("лицо хотя бы в одном кадре → no_face false; текст в меньшинстве → onscreen_text false", () => {
    const m = marksOf([{ face: true, onscreenText: true }, { face: false, onscreenText: false }, { face: false, onscreenText: false }]);
    assert.deepEqual(m, { no_face: false, onscreen_text: false, looked: 3, of: 3 });
  });
  test("упавший кадр не считается «без лица»: отметки по ответившим, счёт виден", () => {
    const m = marksOf([{ error: "таймаут" }, { face: false, onscreenText: true }, { face: false, onscreenText: true }]);
    assert.deepEqual(m, { no_face: true, onscreen_text: true, looked: 2, of: 3 });
  });
  test("ни один кадр не ответил → отметок нет (null), раскладка останется прежней", () => {
    assert.equal(marksOf([{ error: "a" }, { error: "b" }]), null);
  });
  test("центры головы кадров с лицом → speaker_x в порядке кадров", () => {
    const m = marksOf([
      { face: true, onscreenText: false, headX: 0.334 },
      { face: true, onscreenText: false },
      { face: true, onscreenText: false, headX: 0.397 },
    ]);
    assert.deepEqual(m, { no_face: false, onscreen_text: false, looked: 3, of: 3, speaker_x: [0.334, 0.397] });
  });
});

describe("lookClip", () => {
  test("рамки всех лиц остаются привязаны к пробе, включая сбой и кадр без лиц", async () => {
    const jpg = Buffer.from("ffd8ffc00008080168028003", "hex");
    const replies = [
      { face: true, slide_or_screen_text: false, head_bbox: [160, 90, 320, 180],
        face_bboxes: [[160, 90, 320, 180], [400, 90, 480, 180], [400, 180, 480, 400]] },
      null,
      { face: false, slide_or_screen_text: false, face_bboxes: [] },
    ];
    const marks = await lookClip({ start: 0, end: 30 }, "src", {
      grab: () => jpg,
      see: async () => {
        const reply = replies.shift();
        if (!reply) throw new Error("таймаут");
        return JSON.stringify(reply);
      },
    });
    assert.deepEqual(marks.faces, [[
      { bbox: [0.25, 0.25, 0.5, 0.5], cx: 0.375 },
      { bbox: [0.625, 0.25, 0.75, 0.5], cx: 0.6875 },
    ], null, []]);
    assert.deepEqual(marks.speaker_x, [0.375]);
    assert.match(LOOK_PROMPT, /face_bboxes.*every visible face/is);
  });
  test("рамка лица, вылезшая за край кадра в пределах 5 %, зажимается в кадр; дальше допуска — отбрасывается", async () => {
    const jpg = Buffer.from("ffd8ffc00008080168028003", "hex");
    const marks = await lookClip({ start: 0, end: 30 }, "src", {
      grab: () => jpg,
      see: async () => JSON.stringify({ face: true, slide_or_screen_text: false, head_bbox: [209, 104, 348, 364],
        face_bboxes: [[209, 104, 348, 364], [400, 180, 480, 400], [600, 90, 660, 180], [10, 10, 10, 50]] }),
    });
    // 1-я: y2 364 → 360 (в допуске, зажата); 2-я: y2 400 — на 11 % за краем, отброшена; 3-я: x2 660 — на 3 % за краем,
    // зажата до 640; 4-я: нулевая ширина, отброшена
    assert.deepEqual(marks.faces[0], [
      { bbox: [209 / 640, 104 / 360, 348 / 640, 1], cx: (209 + 348) / 1280 },
      { bbox: [600 / 640, 0.25, 1, 0.5], cx: (600 + 640) / 1280 },
    ]);
    assert.equal(marks.faces.length, 3);
  });
  test("берёт кадры по frameTimes и отдаёт отметки", async () => {
    const asked = [];
    const r = await lookClip({ start: 100, end: 130 }, "src.mp4", {
      grab: (video, t) => { asked.push([video, t]); return Buffer.from("jpg"); },
      see: async () => '{"face": false, "slide_or_screen_text": true}',
    });
    assert.deepEqual(asked, [["src.mp4", 102], ["src.mp4", 115], ["src.mp4", 128]]);
    assert.deepEqual(r, { no_face: true, onscreen_text: true, looked: 3, of: 3 });
  });
  test("все кадры упали → {error}, без отметок", async () => {
    const r = await lookClip({ start: 0, end: 30 }, "src.mp4", {
      grab: () => Buffer.from("jpg"),
      see: async () => { throw new Error("gateway 503"); },
    });
    assert.equal(r.no_face, undefined);
    assert.match(r.error, /gateway 503/);
  });
});

describe("vision() — клиент шлюза", () => {
  const realFetch = globalThis.fetch, realKey = process.env.GATEWAY_API_KEY;
  afterEach(() => {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.GATEWAY_API_KEY; else process.env.GATEWAY_API_KEY = realKey;
  });
  test("картинка уходит data-URI в vision-pool", async () => {
    process.env.GATEWAY_API_KEY = "test-key";
    process.env.GATEWAY_URL = "http://127.0.0.1:9/v1";
    let seen;
    globalThis.fetch = async (url, init) => {
      seen = { url, headers: init.headers, body: JSON.parse(init.body) };
      return new Response(JSON.stringify({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }] }));
    };
    assert.equal(await vision(LOOK_PROMPT, Buffer.from([0xff, 0xd8])), "{}");
    assert.match(seen.url, /\/chat\/completions$/);
    assert.equal(seen.body.model, "vision-pool");
    const parts = seen.body.messages[0].content;
    assert.equal(parts[0].type, "text");
    assert.equal(parts[1].image_url.url, "data:image/jpeg;base64,/9g=");
  });
});

test("отдельный вопрос о полосе, 40 % всех кадров и нижняя четверть", async () => {
  const { lookSubtitleBand, SUBTITLE_BAND_PROMPT } = await import("../scripts/lib/frames.mjs");
  assert.notEqual(SUBTITLE_BAND_PROMPT, LOOK_PROMPT);
  const scan = (values) => lookSubtitleBand(values.map((_, i) => i), "src", {
    grab: (_, i) => i,
    see: async (question, i) => {
      assert.equal(question, SUBTITLE_BAND_PROMPT);
      if (values[i] === undefined) throw new Error("таймаут");
      return JSON.stringify({ top: values[i] });
    },
  });
  assert.equal(await scan([0.9, 0.81, null, 0.75, null]), 0.81);
  assert.equal(await scan([0.9, null, null, null, null]), null);
  await assert.rejects(scan([0.9, undefined, 0.85, null, null]), /таймаут/);
});

test("три рамки клипа и шесть кадров окна хука в долях исходного кадра", async () => {
  const { lookHook } = await import("../scripts/lib/frames.mjs");
  const jpg = Buffer.from("ffd8ffc00008080168028003", "hex");
  const times = [];
  const opts = {
    grab: (_, t) => { times.push(t); return jpg; },
    see: async () => '{"face":true,"slide_or_screen_text":false,"head_bbox":[160,90,320,180]}',
  };
  const clip = { start: 10, end: 30 };
  const box = [0.25, 0.25, 0.5, 0.5];
  assert.deepEqual((await lookClip(clip, "src", opts)).head_bbox, Array(3).fill(box));
  times.length = 0;
  assert.deepEqual(await lookHook(clip, "src", 3, opts), Array(6).fill(box));
  assert.deepEqual(times, [10.25, 10.75, 11.25, 11.75, 12.25, 12.75]);
});

test("сбой всех кадров хука отличается от успешной проверки без лиц", async () => {
  const { lookHook } = await import("../scripts/lib/frames.mjs");
  const clip = { start: 0, end: 2 };
  const grab = () => Buffer.from("jpg");
  await assert.rejects(lookHook(clip, "src", 2, {
    grab, see: async () => { throw new Error("vision timeout"); },
  }), /6.*vision timeout/);
  assert.deepEqual(await lookHook(clip, "src", 2, {
    grab, see: async () => '{"face":false,"slide_or_screen_text":false}',
  }), []);
});
