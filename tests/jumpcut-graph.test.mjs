// jumpcut-graph.test.mjs — швы джамп-катов.
// buildGraph — чистая функция: строка filter_complex проверяется без ffmpeg; сквозные прогоны с живым
// ffmpeg — на синтетическом исходнике lavfi (без ffmpeg — пропуск с причиной, под VF_REQUIRE_TOOLS=1 провал).
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, copyFileSync, existsSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildGraph, SEAMS } from "../scripts/lib/jumpcut-graph.mjs";
import { needTool } from "./helpers/need-tool.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const keep = [[0, 2], [3, 5], [6, 10]];

for (const seam of SEAMS) {
  test(`buildGraph: шов ${seam} берёт звук из внешней дорожки`, () => {
    const original = buildGraph(keep, { seam });
    assert.equal(buildGraph(keep, { seam, audioInput: "0:a" }), original);

    const external = buildGraph(keep, { seam, fps: 25, audioInput: "1:a" });
    assert.doesNotMatch(external, /\[0:a\]/);
    assert.match(external, /\[1:a\]atrim/);
    assert.equal(external, original.replaceAll("[0:a]", "[1:a]"));
    if (seam === "morph") {
      for (const index of [0, 1]) {
        const insertion = external.split(";").find((line) => line.endsWith(`[ma${index}]`));
        assert.ok(insertion?.startsWith("[1:a]atrim"), `источник звука для ma${index}: ${insertion}`);
      }
    }
  });
}

describe("buildGraph — швы", () => {
  // Осознанная смена строки: прежний «встык» без фейда щёлкал на швах — край звука
  // рубился на произвольной фазе. Теперь каждый звуковой сегмент несёт afade 30 мс на входе и выходе;
  // видео и порядок concat прежние.
  test("none = trim/atrim + afade 30 мс на входе и выходе каждого сегмента + concat, строка графа", () => {
    const g = buildGraph(keep, { seam: "none" });
    assert.equal(g,
      "[0:v]trim=start=0.000:end=2.000,setpts=PTS-STARTPTS[v0];" +
      "[0:a]atrim=start=0.000:end=2.000,asetpts=PTS-STARTPTS,afade=t=in:st=0.000:d=0.030,afade=t=out:st=1.970:d=0.030[a0];" +
      "[0:v]trim=start=3.000:end=5.000,setpts=PTS-STARTPTS[v1];" +
      "[0:a]atrim=start=3.000:end=5.000,asetpts=PTS-STARTPTS,afade=t=in:st=0.000:d=0.030,afade=t=out:st=1.970:d=0.030[a1];" +
      "[0:v]trim=start=6.000:end=10.000,setpts=PTS-STARTPTS[v2];" +
      "[0:a]atrim=start=6.000:end=10.000,asetpts=PTS-STARTPTS,afade=t=in:st=0.000:d=0.030,afade=t=out:st=3.970:d=0.030[a2];" +
      "[v0][a0][v1][a1][v2][a2]concat=n=3:v=1:a=1[v][a]");
  });

  test("none: afade на каждом сегменте — по паре (вход+выход), в видео фейда нет", () => {
    const g = buildGraph(keep, { seam: "none" });
    assert.equal((g.match(/afade=t=in:st=0\.000:d=0\.030/g) ?? []).length, 3);
    assert.equal((g.match(/afade=t=out:/g) ?? []).length, 3);
    assert.doesNotMatch(g, /(?<!a)fade=/); // видеофейда (fade=) нет, только afade=
  });

  test("none: сегмент короче 60 мс — фейд не длиннее половины сегмента, вход и выход не наезжают", () => {
    const g = buildGraph([[0, 0.04], [1, 3]], { seam: "none" });
    assert.match(g, /atrim=start=0\.000:end=0\.040,asetpts=PTS-STARTPTS,afade=t=in:st=0\.000:d=0\.020,afade=t=out:st=0\.020:d=0\.020\[a0\]/);
    assert.match(g, /atrim=start=1\.000:end=3\.000,asetpts=PTS-STARTPTS,afade=t=in:st=0\.000:d=0\.030,afade=t=out:st=1\.970:d=0\.030\[a1\]/);
  });

  test("none: сегмент короче миллисекунды — без afade (d=0 ffmpeg не принимает)", () => {
    const g = buildGraph([[0, 0.0004], [1, 3]], { seam: "none" });
    assert.match(g, /atrim=start=0\.000:end=0\.000,asetpts=PTS-STARTPTS\[a0\]/);
    assert.match(g, /afade=t=in:st=0\.000:d=0\.030/); // второй сегмент — с фейдом
  });

  test("xfade и morph фейдов afade не получают (у них свой шов)", () => {
    for (const seam of ["xfade", "morph"]) {
      assert.doesNotMatch(buildGraph(keep, { seam }), /afade/, `seam ${seam}`);
    }
  });

  test("xfade: N-1 диссолвов, смещение = накопленная длина минус длительность", () => {
    const g = buildGraph(keep, { seam: "xfade", xfadeDur: 0.1 });
    assert.equal((g.match(/xfade=/g) ?? []).length, 2);
    assert.equal((g.match(/acrossfade=/g) ?? []).length, 2);
    assert.match(g, /xfade=transition=fade:duration=0\.100:offset=1\.900/);
    assert.match(g, /xfade=transition=fade:duration=0\.100:offset=3\.800/);
    assert.match(g, /\[v\]$|\[v\];|\[v\]\[a\]|\[a\]$/); // выходные метки на месте
    assert.doesNotMatch(g, /concat=n=3/);
  });

  test("xfade: диссолв не длиннее половины короткого сегмента", () => {
    const g = buildGraph([[0, 2], [3, 3.1], [4, 8]], { seam: "xfade", xfadeDur: 0.1 });
    assert.match(g, /duration=0\.040/); // 0.1 с сегмент → 0.4·0.1
  });

  test("morph: N-1 вставок minterpolate, звук вставки — из вырезанной тишины", () => {
    const g = buildGraph(keep, { seam: "morph", fps: 25, morphFrames: 4 });
    assert.equal((g.match(/minterpolate=/g) ?? []).length, 2);
    assert.match(g, /concat=n=5:v=1:a=1\[v\]\[a\]/); // 3 сегмента + 2 шва
    assert.match(g, /minterpolate=fps=125/); // 25·(4+1)
    assert.match(g, /atrim=start=2\.000:end=2\.160/); // 4 кадра / 25 = 0.16 с после конца сегмента A
    assert.match(g, /\[v0\]\[a0\]\[m0\]\[ma0\]\[v1\]\[a1\]\[m1\]\[ma1\]\[v2\]\[a2\]concat/);
  });

  test("один сегмент — швов нет в любом режиме", () => {
    for (const seam of SEAMS) {
      const g = buildGraph([[0, 5]], { seam });
      assert.doesNotMatch(g, /xfade|minterpolate/);
      assert.match(g, /concat=n=1/);
    }
  });

  test("неизвестный режим — отказ", () => {
    assert.throws(() => buildGraph(keep, { seam: "ai" }), /seam/);
  });
});

// Исходник синтетический (lavfi): 12 с картинки и тона с двумя паузами по 2 с.
const noFfmpeg = needTool("ffmpeg") || needTool("ffprobe");

function makeSource(path) {
  return spawnSync("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "testsrc=duration=12:size=320x240:rate=25",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=12:sample_rate=48000",
    "-af", "volume=enable='between(t,3,5)+between(t,7,9)':volume=0",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path,
  ], { encoding: "utf8" });
}

describe("jumpcut --seam живьём (ffmpeg, синтетический исходник 12 с)", { skip: noFfmpeg }, () => {
  let dir, src;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "vf-seam-"));
    src = join(dir, "s.mp4");
    const r = makeSource(src);
    assert.equal(r.status, 0, r.stderr);
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  const probeN = (file, sel, entry) => Number(spawnSync("ffprobe", ["-v", "error", "-count_frames", "-select_streams", sel, "-show_entries", entry, "-of", "csv=p=0", file], { encoding: "utf8" }).stdout);

  test("--seam none: граф читается из файла (ffmpeg ≥ 7: -/filter_complex), две паузы вырезаны, звук и видео сходятся", () => {
    const r = spawnSync(process.execPath, [join(ROOT, "scripts", "jumpcut.mjs"), src], { encoding: "utf8", timeout: 120_000 });
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    const rep = JSON.parse(readFileSync(join(dir, "s.jumpcut.json"), "utf8"));
    assert.equal(rep.cuts, 2, `ожидались 2 выреза: ${JSON.stringify(rep)}`);
    assert.equal(rep.seam, "none");
    assert.ok(existsSync(join(dir, "s.tight.mp4")));
    assert.ok(!existsSync(join(dir, "s.jumpcut.filter")), "файл графа убран после рендера");
    // afade длительности не меняет: видео = kept_s (шов none ничего не съедает), звук идёт за видео
    const out = join(dir, "s.tight.mp4");
    const vDur = probeN(out, "v:0", "stream=nb_read_frames") / rep.fps;
    const aDur = probeN(out, "a:0", "stream=duration");
    assert.ok(Math.abs(vDur - rep.kept_s) < 0.2, `видео ${vDur.toFixed(2)}s vs kept_s ${rep.kept_s}`);
    assert.ok(Math.abs(aDur - vDur) < 0.15, `A/V разъехались: звук ${aDur.toFixed(2)}s, видео ${vDur.toFixed(2)}s`);
  });

  for (const seam of ["xfade", "morph"]) {
    test(`--seam ${seam}: ffmpeg rc 0, отчёт знает режим, длительность в допуске`, () => {
      const r = spawnSync(process.execPath, [join(ROOT, "scripts", "jumpcut.mjs"), src, "--seam", seam], { encoding: "utf8", timeout: 120_000 });
      assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
      const rep = JSON.parse(readFileSync(join(dir, "s.jumpcut.json"), "utf8"));
      assert.equal(rep.seam, seam);
      assert.ok(rep.seams_count >= 1, "на смоке должен быть хотя бы один шов");
      const out = join(dir, "s.tight.mp4");
      const vFrames = probeN(out, "v:0", "stream=nb_read_frames");
      const aDur = probeN(out, "a:0", "stream=duration");
      const vDur = vFrames / rep.fps;
      const expected = seam === "morph" ? rep.kept_s + rep.seams_count * rep.seam_s : rep.kept_s - rep.seams_count * rep.seam_s;
      assert.ok(Math.abs(vDur - expected) < 0.35, `видео ${vDur.toFixed(2)}s (${vFrames} кадров) vs ожидание ${expected.toFixed(2)}`);
      assert.ok(Math.abs(aDur - vDur) < 0.15, `A/V разъехались: звук ${aDur.toFixed(2)}s, видео ${vDur.toFixed(2)}s`);
    });
  }

  // Фейд виден в самих сэмплах: тон 1002.5 Гц непрерывный, границы сегментов (0.5, 1.5, 2.5, 3.5 с — граф округляет
  // до миллисекунд) попадают на пик синуса (дробная часть числа периодов .25 / .75), поэтому без afade первый
  // и последний сэмпл сегмента — почти полная амплитуда (щелчок), а с afade — почти ноль.
  test("--seam none: на стыках сегментов звук съезжает в ноль и возвращается за 30 мс (сэмплы, не строка графа)", () => {
    const tone = join(dir, "tone.mp4");
    const mk = spawnSync("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=duration=4:size=160x120:rate=25",
      "-f", "lavfi", "-i", "sine=frequency=1002.5:duration=4:sample_rate=48000",
      "-af", "volume=6", // lavfi sine даёт амплитуду 1/8; поднимаем до ≈ 0.75, чтобы щелчок на краю был виден
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", tone,
    ], { encoding: "utf8" });
    assert.equal(mk.status, 0, mk.stderr);
    const rate = 48000;
    const segLen = 1.0; // сегменты [0.5, 1.5] и [2.5, 3.5]
    const g = buildGraph([[0.5, 1.5], [2.5, 3.5]], { seam: "none" });
    const r = spawnSync("ffmpeg", [
      "-v", "error", "-i", tone, "-filter_complex", g,
      "-map", "[a]", "-ac", "1", "-ar", String(rate), "-f", "f32le", "pipe:1",
      "-map", "[v]", "-f", "null", "-",
    ], { maxBuffer: 64 * 1024 * 1024, timeout: 120_000 });
    assert.equal(r.status, 0, String(r.stderr));
    const buf = r.stdout;
    const n = buf.length / 4;
    const at = (i) => buf.readFloatLE(i * 4);
    const peak = (from, to) => { let m = 0; for (let i = from; i < to; i++) m = Math.max(m, Math.abs(at(i))); return m; };
    assert.ok(Math.abs(n - 2 * segLen * rate) < 0.05 * rate, `ожидалось ≈ ${2 * segLen * rate} сэмплов, получено ${n}`);
    const joint = Math.round(segLen * rate); // индекс первого сэмпла второго сегмента (afade не меняет длину)
    const fade = Math.round(0.030 * rate);
    // края сегментов: первый сэмпл входа и последний сэмпл выхода — почти ноль
    for (const [name, i] of [["вход 1", 0], ["выход 1", joint - 1], ["вход 2", joint], ["выход 2", n - 1]]) {
      assert.ok(Math.abs(at(i)) < 0.02, `${name}: сэмпл ${i} = ${at(i).toFixed(3)}, ожидался ≈ 0`);
    }
    // за пределами фейда звук на месте: сигнал вернулся, а не задавлен целиком
    for (const [name, from] of [["после входа 1", fade + 48], ["перед выходом 1", joint - 2 * fade], ["после входа 2", joint + fade + 48], ["перед выходом 2", n - 2 * fade]]) {
      assert.ok(peak(from, from + 48) > 0.5, `${name}: пик ${peak(from, from + 48).toFixed(3)} — сигнал не вернулся`);
    }
  });
});

import { readdirSync, writeFileSync } from "node:fs";
import { sha256File } from "../scripts/lib/select.mjs";

test("сбой детектора и успешный поиск без пауз дают разные коды и причины", { skip: noFfmpeg }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vf-detector-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const src = join(dir, "clip-01.mp4");
  const mk = makeSource(src);
  assert.equal(mk.status, 0, mk.stderr);
  writeFileSync(join(dir, "clip-01.json"), JSON.stringify({ synthetic: false }));
  const argv = [join(ROOT, "scripts", "jumpcut.mjs"), src, "--new-version", "--from", "0", "--to", "2"];
  const run = (preload = []) => spawnSync(process.execPath, [...preload, ...argv], { encoding: "utf8", timeout: 30_000 });
  const ok = run();
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /вырезать нечего/);
  for (const filter of ["volumedetect", "silencedetect"]) {
    const preload = `
      import cp from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      const real = cp.spawnSync;
      cp.spawnSync = (cmd, args, opts) =>
        cmd === "ffmpeg" && args.some(a => a.includes(${JSON.stringify(filter)}))
          ? { status: 1, stderr: "ошибка тестового детектора" } : real(cmd, args, opts);
      syncBuiltinESMExports();`;
    const bad = run(["--import", "data:text/javascript," + encodeURIComponent(preload)]);
    assert.equal(bad.status, 1, bad.stdout + bad.stderr);
    assert.match(bad.stderr, new RegExp(filter));
    assert.match(bad.stderr, /ошибка тестового детектора/);
    assert.doesNotMatch(bad.stdout, /вырезать нечего/);
  }
  assert.deepEqual(readdirSync(dir).sort(), ["clip-01.json", "clip-01.mp4"]);
});

test("jumpcut: одна пауза в заданном отрезке, новая версия и неизменные файлы основы", { skip: noFfmpeg }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vf-jumpcut-versions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const src = join(dir, "clip-01.mp4");
  const mk = makeSource(src);
  assert.equal(mk.status, 0, mk.stderr);
  const base = { synthetic: false, source: join(dir, "original.mp4"), start: 20, end: 32, layout: "crop", crop_x: 0.6, hook: "Хук" };
  writeFileSync(join(dir, "clip-01.json"), JSON.stringify(base));
  writeFileSync(join(dir, "clip-01.srt"), "титры");
  const snapshot = () => Object.fromEntries(readdirSync(dir).map((file) => [file, sha256File(join(dir, file))]));
  const before = snapshot();
  const run = (file, ...args) => {
    const r = spawnSync(process.execPath, [join(ROOT, "scripts", "jumpcut.mjs"), file, ...args], { encoding: "utf8", timeout: 120_000 });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  let r = run(src, "--new-version", "--from", "2", "--to", "6", "--dry-run");
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(snapshot(), before);
  r = run(src, "--new-version", "--from", "2", "--to", "6");
  assert.equal(r.status, 0, r.out);
  const side = JSON.parse(readFileSync(join(dir, "clip-01-v2.json"), "utf8"));
  for (const [key, val] of Object.entries(base)) assert.equal(side[key], val);
  assert.deepEqual(side.replaces, { file: "clip-01.mp4", sha256: before["clip-01.mp4"] });
  assert.deepEqual(side.tightened, { from: 2, to: 6, removed_s: side.tightened.removed_s });
  assert.ok(side.tightened.removed_s > 1.5 && side.tightened.removed_s < 2);
  assert.ok(Math.abs(side.measured.duration_s - (12 - side.tightened.removed_s)) < 0.15);
  const report = JSON.parse(readFileSync(join(dir, "clip-01-v2.jumpcut.json"), "utf8"));
  assert.equal(report.cuts, 1);
  const second = join(dir, "clip-01-v2.mp4");
  const detected = spawnSync("ffmpeg", ["-i", second, "-af", "silencedetect=noise=-35dB:d=0.6", "-f", "null", "-"],
    { encoding: "utf8", timeout: 30_000 });
  assert.equal(detected.status, 0, detected.stderr);
  const starts = [...detected.stderr.matchAll(/silence_start: ([\d.]+)/g)].map((m) => Number(m[1]));
  assert.equal(starts.length, 1, detected.stderr);
  assert.ok(Math.abs(starts[0] - (7 - side.tightened.removed_s)) < 0.1, detected.stderr);
  const cutFiles = snapshot();
  for (const [file, hash] of Object.entries(before)) assert.equal(cutFiles[file], hash);
  for (const [file, args] of [[src, ["--new-version"]], [second, ["--from", "2"]], [second, ["--from", "2", "--to", "13"]]]) {
    r = run(file, ...args);
    assert.equal(r.status, 2, r.out);
    assert.deepEqual(snapshot(), cutFiles);
  }
  r = run(second, "--new-version", "--from", "5", "--to", "8");
  assert.equal(r.status, 0, r.out);
  const v3 = JSON.parse(readFileSync(join(dir, "clip-01-v3.json"), "utf8"));
  assert.deepEqual(v3.replaces, { file: "clip-01-v2.mp4", sha256: cutFiles["clip-01-v2.mp4"] });
  for (const [file, hash] of Object.entries(cutFiles)) assert.equal(sha256File(join(dir, file)), hash);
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

test("jumpcut добавляет тишину и сохраняет видео без звука", { skip: noFfmpeg }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vf-jumpcut-mute-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const src = join(dir, "mute.mp4");
  const mk = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=s=160x96:r=25:d=2",
    "-c:v", "libx264", src], { encoding: "utf8", timeout: 30_000 });
  assert.equal(mk.status, 0, mk.stderr);
  const r = spawnSync(process.execPath, [join(ROOT, "scripts/jumpcut.mjs"), src],
    { encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  const { measured } = JSON.parse(readFileSync(join(dir, "mute.tight.json"), "utf8"));
  assert.ok(Math.abs(measured.duration_s - 2) < 0.06);
  assertSilentStreams(join(dir, "mute.tight.mp4"), measured);
});

test("buildGraph: отдельная метка видеовыхода для каждого шва", () => {
  for (const seam of SEAMS) {
    assert.equal(buildGraph(keep, { seam, videoLabel: "vj" }), buildGraph(keep, { seam }).replace("[v]", "[vj]"));
  }
});
