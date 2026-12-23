// speed-graph.test.mjs — арифметика ускорения без ffmpeg
import { test, describe } from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { needTool } from "./helpers/need-tool.mjs";
import assert from "node:assert/strict";
import { atempoChain, speedGraph, factorForTarget, wordBudget, captionChunks, MAX_SPEECH_FACTOR } from "../scripts/lib/speed-graph.mjs";
import * as timing from "../scripts/lib/speed-graph.mjs";

describe("atempoChain", () => {
  test("в пределах звена — одно звено", () => assert.deepEqual(atempoChain(1.25), [1.25]));
  test("выше 2 — раскладывается, произведение сохраняется", () => {
    const ch = atempoChain(5);
    assert.ok(ch.every((k) => k >= 0.5 && k <= 2));
    assert.ok(Math.abs(ch.reduce((p, k) => p * k, 1) - 5) < 1e-9);
  });
  test("0 и NaN — отказ", () => { assert.throws(() => atempoChain(0)); assert.throws(() => atempoChain(NaN)); });
});

describe("speedGraph", () => {
  test("внешний звук использует anull для тишины и atempo для обычной дорожки", () => {
    assert.equal(speedGraph(1.25, { audioInput: "1:a", silent: true }),
      "[0:v]setpts=PTS/1.250[v];[1:a]anull[a]");
    assert.equal(speedGraph(1.25, { audioInput: "1:a" }),
      "[0:v]setpts=PTS/1.250[v];[1:a]atempo=1.250[a]");
  });
  test("setpts делит PTS, atempo держит высоту", () => {
    assert.equal(speedGraph(1.25), "[0:v]setpts=PTS/1.250[v];[0:a]atempo=1.250[a]");
  });
  test("замедление — не эта станция", () => assert.throws(() => speedGraph(0.8), /factor/));
});

describe("factorForTarget", () => {
  test("110 с в 90 с при 2 с карточки → 1.25", () => {
    const r = factorForTarget({ srcSec: 110, targetSec: 90, fixedSec: 2 });
    assert.equal(r.status, "ok");
    assert.equal(r.factor, 1.25);
  });
  test("уже влезает — factor 1, не замедляем", () => {
    assert.deepEqual(factorForTarget({ srcSec: 60, targetSec: 90 }), { factor: 1, status: "ok", need: 0, room: 90 });
  });
  test("не влезает даже на потолке — over с дефицитом секунд речи", () => {
    const r = factorForTarget({ srcSec: 200, targetSec: 90 });
    assert.equal(r.status, "over");
    assert.equal(r.factor, MAX_SPEECH_FACTOR);
    assert.equal(r.need, 200 - 90 * MAX_SPEECH_FACTOR);
  });
  test("отрицательное — отказ", () => assert.throws(() => factorForTarget({ srcSec: -1, targetSec: 90 })));
});

describe("wordBudget", () => {
  test("90 с, 2 с карточка, 150 wpm, 10 % тишины, ×1.25 → ~305 слов", () => {
    const w = wordBudget({ targetSec: 90, fixedSec: 2, wpm: 150, silenceRatio: 0.1, factor: 1.25 });
    assert.ok(w >= 300 && w <= 310, String(w));
  });
  test("окна нет — 0", () => assert.equal(wordBudget({ targetSec: 2, fixedSec: 2 }), 0));
});

describe("captionChunks", () => {
  test("режет по maxWords, время равномерно по словам, конец = длительности", () => {
    const c = captionChunks("one two three four five six seven", 7, { maxWords: 4 });
    assert.equal(c.length, 2);
    assert.deepEqual(c[0], { start: 0, end: 4, text: "one two three four" });
    assert.equal(c[1].end, 7);
  });
  test("пусто → []", () => { assert.deepEqual(captionChunks("", 5), []); assert.deepEqual(captionChunks("a", 0), []); });
  test("перераспределяет время в пользу длинного титра", () => {
    const word = "abcdefghijklmnopqrst";
    const c = captionChunks(`${word} ${word} ${word} a`, 2.5);
    assert.deepEqual(c.map(({ text }) => text), [`${word} ${word}`, `${word} a`]);
    assert.ok(c[0].end >= 41 / 30);
    assert.equal(c[1].end, 2.5);
  });
});

function assertSilentStreams(file, measured) {
  assert.equal(measured.verified, true);
  assert.equal(measured.lufs, undefined);
  const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries",
    "stream=codec_type,duration", "-of", "json", file], { encoding: "utf8", timeout: 30_000 });
  assert.equal(probe.status, 0, probe.stderr);
  const streams = JSON.parse(probe.stdout).streams;
  const audio = Number(streams.find((s) => s.codec_type === "audio")?.duration);
  const video = Number(streams.find((s) => s.codec_type === "video")?.duration);
  assert.ok(Math.abs(audio - video) < 0.06, `звук ${audio} с, видео ${video} с`);
}

const noFfmpeg = needTool("ffmpeg") || needTool("ffprobe");

function silentStand(t, name = "mute.mp4") {
  const dir = mkdtempSync(join(tmpdir(), "vf-speed-mute-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const src = join(dir, name);
  const mk = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=s=160x96:r=25:d=2",
    "-c:v", "libx264rgb", "-f", "mp4", src], { encoding: "utf8", timeout: 30_000 });
  assert.equal(mk.status, 0, mk.stderr);
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/speedup.mjs", import.meta.url)),
    src, "--factor", "1.25"], { encoding: "utf8", timeout: 60_000 });
  return { dir, result };
}

test("speedup добавляет тихую дорожку и ускоряет оба потока", { skip: noFfmpeg }, (t) => {
  const { dir, result } = silentStand(t);
  assert.equal(result.status, 0, result.stderr);
  const { measured } = JSON.parse(readFileSync(join(dir, "mute.x1.25.json"), "utf8"));
  assert.ok(Math.abs(measured.duration_s - 1.6) < 0.08);
  assertSilentStreams(join(dir, "mute.x1.25.mp4"), measured);
});

test("speedup убирает черновик после отказа кодека в контейнере WebM", { skip: noFfmpeg }, (t) => {
  const { dir, result: r } = silentStand(t, "bad.webm");
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /Only VP8 or VP9 or AV1/);
  for (const name of ["bad.x1.25.part.webm", "bad.x1.25.webm", "bad.x1.25.json"]) {
    assert.equal(existsSync(join(dir, name)), false, name);
  }
});

test("граф делит исходник в точке стоп-кадра и сохраняет скорость вне заданных участков", () => {
  const plan = timing.planTiming(4, "1-3:0.25", "2:0.8");
  assert.deepEqual(plan.pieces, [
    { start: 0, end: 1, factor: 1, duration: 1 },
    { start: 1, end: 2, factor: 0.25, duration: 4 },
    { at: 2, duration: 0.8 },
    { start: 2, end: 3, factor: 0.25, duration: 4 },
    { start: 3, end: 4, factor: 1, duration: 1 },
  ]);
  assert.equal(plan.duration, 10.8);
});

test("золотой граф замедления с цепочкой atempo", () => {
  assert.equal(timing.timingGraph(timing.planTiming(1, "0-1:0.25"), { fps: 25 }),
    "[0:v]setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=0.04,fps=25[srcv];" +
    "[srcv]trim=start_frame=0:end_frame=25,settb=AVTB,setpts=(PTS-STARTPTS)/0.25,tpad=stop_mode=clone:stop_duration=4,fps=25,trim=end_frame=100[v0];" +
    "[0:a]asetpts=PTS-STARTPTS,atrim=start=0:end=1,asetpts=PTS-STARTPTS,atempo=0.5,atempo=0.5,apad,atrim=duration=4[a0];" +
    "[v0][a0]concat=n=1:v=1:a=1[editv][a];[editv]fps=25,tpad=stop_mode=clone:stop_duration=0.12,trim=end_frame=100[v]");
});

test("границы кусочков и стоп-кадра", () => {
  for (const piece of ["0-1:0.24", "0-1:NaN", "2-1:1", "0-5:1", "0-1:"]) {
    assert.throws(() => timing.planTiming(4, piece), (e) => e.message.includes(piece));
  }
  for (const ramp of ["2-3:1,1-2:1", "0-2:1,1-3:1"]) {
    assert.throws(() => timing.planTiming(4, ramp), (e) => e.message.includes(ramp.split(",")[1]));
  }
  assert.throws(() => timing.planTiming(4, "0-1:1.6"), /выше потолка речи 1.5/);
  assert.doesNotThrow(() => timing.planTiming(4, "0-1:1.6", undefined, 2));
  for (const freeze of ["2:0", "2:10.01", "4:1", "-1:1", "2:"]) {
    assert.throws(() => timing.planTiming(4, undefined, freeze), /--freeze/);
  }
  assert.equal(timing.planTiming(4, undefined, "0:10").duration, 14);
});

test("сверка длительностей замечает короткий, отсутствующий и рассинхронизированный потоки", () => {
  const check = (video, audio) => timing.streamDurationFindings([
    { codec_type: "video", duration: video },
    ...(audio === undefined ? [] : [{ codec_type: "audio", duration: audio }]),
  ], 4.8, 25);
  assert.match(check("4.8", "4.5").join(), /звук.*4\.5.*4\.8/);
  assert.match(check("4.5", "4.8").join(), /видео.*4\.5.*4\.8/);
  assert.deepEqual(check("4.76", "4.8"), []);
  assert.match(check("4.76", "4.84").join(), /видео.*звук/);
  assert.match(check("4.8").join(), /звук.*нет/);
});

for (const [type, label] of [["video", "видео"], ["audio", "звук"]]) {
  for (const fields of [{ duration: "N/A" }, { duration: "" }, {}]) {
    test(`сверка длительностей: ${label} с полями ${JSON.stringify(fields)} даёт одну находку`, () => {
      const streams = ["video", "audio"].map((codec_type) =>
        codec_type === type ? { codec_type, ...fields } : { codec_type, duration: "4.8" });
      assert.deepEqual(timing.streamDurationFindings(streams, 4.8, 25), [
        `${label}: длительность потока не определена контейнером — синхронность не проверена`,
      ]);
    });
  }
}

function timingStand(t, { silent = false, name = "source.mp4", video = "testsrc=s=160x96:r=25:d=4" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "vf-speed-timing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const src = join(dir, name);
  const audio = silent ? [] : ["-f", "lavfi", "-i", "sine=f=440:r=48000:d=4"];
  const mk = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", video,
    ...audio, "-c:v", "libx264", "-f", "mp4", src], { encoding: "utf8", timeout: 30_000 });
  assert.equal(mk.status, 0, mk.stderr);
  const run = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/speedup.mjs", import.meta.url)),
    src, ...args], { encoding: "utf8", timeout: 60_000 });
  return { dir, src, run };
}

test("потолок речи даёт одинаковую диагностику в обоих режимах speedup", { skip: noFfmpeg }, (t) => {
  const { run } = timingStand(t);
  const constant = run("--factor", "1.6");
  const edited = run("--ramp", "0-1:1.6");
  assert.equal(constant.status, 2, constant.stderr);
  assert.equal(edited.status, 2, edited.stderr);
  assert.match(constant.stderr, /--factor 1\.6 выше потолка речи 1\.5/);
  assert.equal(edited.stderr, constant.stderr);
});

test("стоп-кадр держит выбранное изображение и глушит только вставку", { skip: noFfmpeg }, (t) => {
  const { dir, src, run } = timingStand(t, {
    video: "color=c=black:s=160x96:r=25:d=4,geq=lum='clip(255*T/4,0,255)':cb=128:cr=128",
  });
  const edited = run("--freeze", "1:0.8");
  assert.equal(edited.status, 0, edited.stderr);
  const out = join(dir, "source.ramp.mp4");
  assertStreamTiming(out, 4.8);

  const decode = (file, at, args) => {
    const result = spawnSync("ffmpeg", ["-v", "error", "-ss", String(at), "-i", file, ...args, "-"],
      { timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr.toString());
    return result.stdout;
  };
  const brightness = (file, at) => {
    const frame = decode(file, at, ["-frames:v", "1", "-pix_fmt", "yuv420p", "-f", "rawvideo"]);
    const pixels = 160 * 96;
    assert.equal(frame.length, pixels * 1.5);
    return frame.subarray(0, pixels).reduce((sum, value) => sum + value, 0) / pixels;
  };
  for (const [outputTime, sourceTime] of [[0.5, 0.5], [1.4, 1], [2.4, 1.6]]) {
    assert.ok(Math.abs(brightness(out, outputTime) - brightness(src, sourceTime)) <= 4,
      `кадр выхода в ${outputTime} с должен совпадать с исходником в ${sourceTime} с`);
  }
  assert.ok(Math.abs(brightness(out, 1.4) - brightness(src, 1.4)) >= 15);

  const peak = (at, duration) => {
    const pcm = decode(out, at, ["-t", String(duration), "-vn", "-ac", "1", "-ar", "8000", "-f", "s16le"]);
    assert.equal(pcm.length, duration * 8000 * 2);
    let max = 0;
    for (let i = 0; i < pcm.length; i += 2) max = Math.max(max, Math.abs(pcm.readInt16LE(i)));
    return max;
  };
  assert.ok(peak(1.1, 0.6) <= 50, "во вставке должна быть тишина");
  assert.ok(peak(0.1, 0.8) >= 1000, "перед вставкой должен быть звук");
  assert.ok(peak(2, 0.8) >= 1000, "после вставки должен быть звук");
});

test("speedup показывает план и отклоняет конфликтующие флаги и неверные границы кодом 2", { skip: noFfmpeg }, (t) => {
  const { dir, run } = timingStand(t);
  const plan = run("--ramp", "1-3:0.25", "--freeze", "2:0.8", "--dry-run");
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /10\.8/);
  assert.match(plan.stdout, /1–2.*0\.25/);
  assert.match(plan.stdout, /стоп-кадр.*2.*0\.8/);
  assert.equal(existsSync(join(dir, "source.ramp.mp4")), false);
  assert.equal(existsSync(join(dir, "source.ramp.json")), false);
  for (const args of [
    ["--ramp", "0-1:1", "--factor", "1.25"], ["--freeze", "1:2", "--target", "3"],
    ["--freeze", "1:2", "--fixed", "1"], ["--ramp", "0-5:1"], ["--ramp", "0-1:1.6"], ["--freeze", "1:11"],
  ]) {
    const bad = run(...args, "--dry-run");
    assert.equal(bad.status, 2, bad.stderr);
  }
});

function assertStreamTiming(file, expected) {
  const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,duration",
    "-of", "json", file], { encoding: "utf8", timeout: 30_000 });
  assert.equal(probe.status, 0, probe.stderr);
  const streams = JSON.parse(probe.stdout).streams;
  const audio = Number(streams.find((s) => s.codec_type === "audio")?.duration);
  const video = Number(streams.find((s) => s.codec_type === "video")?.duration);
  const frame = 1 / 25 + 1e-9; // Граница ровно в кадр с учётом арифметики double.
  assert.ok(Math.abs(audio - expected) <= frame, `звук ${audio} с, расчёт ${expected} с`);
  assert.ok(Math.abs(video - expected) <= frame, `видео ${video} с, расчёт ${expected} с`);
  assert.ok(Math.abs(audio - video) <= frame, `звук ${audio} с, видео ${video} с`);
}

test("speedup рендерит замедление, ускорение и стоп-кадр со звуком и без него", { skip: noFfmpeg }, (t) => {
  for (const silent of [false, true]) {
    const { dir, run } = timingStand(t, { silent });
    const constant = run("--factor", "1.25");
    assert.equal(constant.status, 0, constant.stderr);
    assertStreamTiming(join(dir, "source.x1.25.mp4"), 3.2);
    const edited = run("--ramp", "0.5-1.5:0.25,2-3.25:1.25", "--freeze", "1:0.8");
    assert.equal(edited.status, 0, edited.stderr);
    assertStreamTiming(join(dir, "source.ramp.mp4"), 7.55);
    const { measured } = JSON.parse(readFileSync(join(dir, "source.ramp.json"), "utf8"));
    assert.equal(measured.verified, true);
    assert.ok(Math.abs(measured.duration_s - 7.55) <= 1 / 25);
    assert.equal(Number.isFinite(measured.lufs), !silent);
    assert.ok(existsSync(join(dir, "source.x1.25.mp4")));
  }
});

test("speedup убирает черновик кусочного графика при сбое ffmpeg", { skip: noFfmpeg }, (t) => {
  const { dir, run } = timingStand(t, { name: "bad.webm" });
  const failed = run("--freeze", "1:0.8");
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /Only VP8 or VP9 or AV1/);
  for (const name of ["bad.ramp.part.webm", "bad.ramp.webm", "bad.ramp.json"]) {
    assert.equal(existsSync(join(dir, name)), false, name);
  }
});
