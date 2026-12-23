// measure.test.mjs — замер готового файла после станции: ffprobe + общий замер громкости
// (lib/measure.mjs), сверка с ожидаемым станции, запись в sidecar. Чистые части (разбор вывода ffprobe на
// подложенном тексте, сверка, допуски) — без ffmpeg; настоящий ffmpeg — замер lavfi-файлов и станции jumpcut и
// speedup целиком. Без ffmpeg/ffprobe блок пропускается с «НЕ ПРОВЕРЕНО»
// (tests/helpers/need-tool.mjs), под VF_REQUIRE_TOOLS=1 — провал.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { needTool } from "./helpers/need-tool.mjs";
import {
  parseProbe, probeMedia, verifyFacts, durationTolerance, measureFile, measuredRecord, measureLoudness, peakAdvisory, draftPath,
  MeasureError, FPS_TOLERANCE,
} from "../scripts/lib/measure.mjs";
import { check } from "../scripts/lib/schema.mjs";
import { loadAudioConfig } from "../scripts/lib/loudnorm.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const noFfmpeg = needTool("ffmpeg") || needTool("ffprobe");

// ---- подложенный вывод ffprobe -----------------------------------------------------------------------

const stream = (o) => ({ index: 0, ...o });
const VIDEO = stream({ codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 1080, height: 1920, r_frame_rate: "25/1", avg_frame_rate: "25/1", nb_read_frames: "100" });
const AUDIO = stream({ index: 1, codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 1, r_frame_rate: "0/0", avg_frame_rate: "0/0" });
const probeText = (streams, format = { duration: "4.021000", size: "512345" }) => JSON.stringify({ streams, format });

describe("разбор вывода ffprobe на подложенном тексте (parseProbe)", () => {
  test("видео + звук: длительность и размер контейнера, размер кадра, fps, кодеки", () => {
    assert.deepEqual(parseProbe(probeText([VIDEO, AUDIO])), {
      duration_s: 4.021, size_bytes: 512345, width: 1080, height: 1920, fps: 25, video_codec: "h264", pix_fmt: "yuv420p", frames: 100,
      audio_codec: "aac", sample_rate: 48000,
    });
  });

  test("дробная частота: 30000/1001 — число, а не строка; звук с «0/0» частотой не мешает", () => {
    const f = parseProbe(probeText([{ ...VIDEO, r_frame_rate: "30000/1001", avg_frame_rate: "30000/1001" }, AUDIO]));
    assert.ok(Math.abs(f.fps - 29.97003) < 1e-4, String(f.fps));
  });

  test("частота — как её выбирает ffmpeg: r_frame_rate выше 210 при avg ниже 70 — берётся avg (VFR-запись телефона)", () => {
    assert.equal(parseProbe(probeText([{ ...VIDEO, r_frame_rate: "90000/1", avg_frame_rate: "25/1" }])).fps, 25);
    assert.equal(parseProbe(probeText([{ ...VIDEO, r_frame_rate: "30/1", avg_frame_rate: "29/1" }])).fps, 30);
  });

  test("нет звука — audio_codec и sample_rate null; нет видео (аудиофайл) — поля кадра null", () => {
    const mute = parseProbe(probeText([VIDEO]));
    assert.equal(mute.audio_codec, null);
    assert.equal(mute.sample_rate, null);
    const onlyAudio = parseProbe(probeText([AUDIO]));
    assert.deepEqual([onlyAudio.video_codec, onlyAudio.width, onlyAudio.height, onlyAudio.fps, onlyAudio.audio_codec], [null, null, null, null, "aac"]);
  });

  test("длительность N/A или нет формата — null, а не NaN; пустой список потоков не отказ", () => {
    const f = parseProbe(JSON.stringify({ streams: [], format: { duration: "N/A" } }));
    assert.deepEqual([f.duration_s, f.size_bytes, f.video_codec, f.audio_codec], [null, null, null, null]);
    assert.equal(parseProbe("{}").duration_s, null);
  });

  test("не JSON и не объект — MeasureError NO_PROBE, а не нули вниз по трубе", () => {
    for (const bad of ["", "Invalid data found", "[1,2]", "null"]) {
      assert.throws(() => parseProbe(bad), (e) => e instanceof MeasureError && e.code === "NO_PROBE", JSON.stringify(bad));
    }
  });

  // портретная запись телефона: кодировано 1920x1080 и display matrix 90 — ffmpeg при перекодировании применяет автоповорот и
  // пишет выход 1080x1920 без метаданных поворота; ожидание станции по размеру входа обязано быть «как после автоповорота»
  test("поворот 90/270 в side_data_list: ширина и высота — как после автоповорота ffmpeg (поменяны местами)", () => {
    const coded = { ...VIDEO, width: 1920, height: 1080 };
    for (const deg of [90, -90, 270, -270, 90.4, 89.5]) {
      const f = parseProbe(probeText([{ ...coded, side_data_list: [{ side_data_type: "Display Matrix", rotation: deg }] }, AUDIO]));
      assert.deepEqual([f.width, f.height], [1080, 1920], `rotation ${deg}`);
    }
    const nested = parseProbe(probeText([{ ...coded, side_data_list: [{ side_data_type: "Mastering display metadata" }, { rotation: "-90" }] }]));
    assert.deepEqual([nested.width, nested.height], [1080, 1920], "поворот не первым элементом списка, числом-строкой");
  });

  test("поворот 0, 180 и «нечётный» — размеры кодированные (ffmpeg меняет их только на 90/270); нет side_data — как раньше", () => {
    const coded = { ...VIDEO, width: 1920, height: 1080 };
    for (const side of [[{ rotation: 0 }], [{ rotation: 180 }], [{ rotation: -180 }], [{ rotation: 45 }], [{ rotation: "N/A" }], [{}], []]) {
      const f = parseProbe(probeText([{ ...coded, side_data_list: side }]));
      assert.deepEqual([f.width, f.height], [1920, 1080], JSON.stringify(side));
    }
    assert.deepEqual([parseProbe(probeText([coded])).width, parseProbe(probeText([coded])).height], [1920, 1080]);
  });

  test("probeMedia просит у ffprobe поворот (stream_side_data=rotation) — без него размеры вращённого входа не те", () => {
    let seen;
    const run = (cmd, args) => { seen = args; return { status: 0, stdout: probeText([VIDEO]) }; };
    probeMedia("clip.mp4", { run });
    assert.match(seen[seen.indexOf("-show_entries") + 1], /stream_side_data=rotation/);
  });
});

describe("probeMedia — вызов ffprobe и его отказы (шов run)", () => {
  test("аргументы: -v error, нужные поля, JSON, файл последним; кадры не считаются без просьбы", () => {
    let seen;
    const run = (cmd, args) => { seen = { cmd, args }; return { status: 0, stdout: probeText([VIDEO, AUDIO]) }; };
    const f = probeMedia("clip.mp4", { run });
    assert.equal(seen.cmd, "ffprobe");
    assert.deepEqual(seen.args.slice(0, 2), ["-v", "error"]);
    assert.equal(seen.args.at(-1), "clip.mp4");
    assert.equal(seen.args[seen.args.indexOf("-of") + 1], "json");
    assert.ok(!seen.args.includes("-count_frames"), "счёт кадров декодирует весь файл — только по просьбе");
    assert.match(seen.args[seen.args.indexOf("-show_entries") + 1], /format=duration,size:stream=.*r_frame_rate/);
    assert.equal(f.video_codec, "h264");
    probeMedia("clip.mp4", { run, countFrames: true });
    assert.ok(seen.args.includes("-count_frames"));
  });

  test("ffprobe вернул ошибку или не запустился — MeasureError FFPROBE с хвостом stderr", () => {
    const bad = () => ({ status: 1, stdout: "", stderr: "clip.mp4: Invalid data found when processing input\n" });
    assert.throws(() => probeMedia("clip.mp4", { run: bad }), (e) => e instanceof MeasureError && e.code === "FFPROBE" && /Invalid data/.test(e.message));
    const missing = () => ({ status: null, error: Object.assign(new Error("spawnSync ffprobe ENOENT"), { code: "ENOENT" }), stdout: "", stderr: "" });
    assert.throws(() => probeMedia("clip.mp4", { run: missing }), (e) => e instanceof MeasureError && e.code === "FFPROBE" && /ENOENT/.test(e.message));
  });
});

describe("verifyFacts — сверка замера с ожиданием станции", () => {
  const facts = { duration_s: 4.02, width: 1080, height: 1920, fps: 25, video_codec: "h264", audio_codec: "aac", lufs: -14.1, true_peak: -1.3 };
  const want = {
    duration_s: { target: 4, tolerance: 0.25 }, width: 1080, height: 1920, fps: { target: 25, tolerance: FPS_TOLERANCE },
    video_codec: "h264", audio_codec: "aac", lufs: { target: -14, tolerance: 1 }, true_peak: { max: 0 },
  };

  test("всё сходится — расхождений нет", () => assert.deepEqual(verifyFacts(facts, want), []));

  test("другой fps — одно расхождение с именем поля, ожидаемым и фактическим", () => {
    const bad = verifyFacts({ ...facts, fps: 30 }, want);
    assert.equal(bad.length, 1);
    assert.equal(bad[0].field, "fps");
    assert.equal(bad[0].actual, 30);
    assert.match(bad[0].text, /fps/);
    assert.match(bad[0].text, /25/);
    assert.match(bad[0].text, /30/);
  });

  test("допуски: на границе годен, за ней — расхождение; max — потолок", () => {
    assert.deepEqual(verifyFacts({ ...facts, duration_s: 4.25 }, want), []);
    assert.deepEqual(verifyFacts({ ...facts, duration_s: 4.26 }, want).map((b) => b.field), ["duration_s"]);
    assert.deepEqual(verifyFacts({ ...facts, lufs: -13 }, want), []);
    assert.deepEqual(verifyFacts({ ...facts, lufs: -12.9 }, want).map((b) => b.field), ["lufs"]);
    assert.deepEqual(verifyFacts({ ...facts, true_peak: 0 }, want), []);
    assert.deepEqual(verifyFacts({ ...facts, true_peak: 0.4 }, want).map((b) => b.field), ["true_peak"]);
  });

  test("ожидание null — «нет»: звук там, где его быть не должно, это расхождение", () => {
    assert.deepEqual(verifyFacts({ ...facts, audio_codec: null }, { audio_codec: null }), []);
    assert.deepEqual(verifyFacts(facts, { audio_codec: null }).map((b) => b.field), ["audio_codec"]);
  });

  test("не измерено там, где ожидалось число — расхождение «не измерено», а не молчаливый успех", () => {
    const bad = verifyFacts({ ...facts, lufs: null }, want);
    assert.deepEqual(bad.map((b) => b.field), ["lufs"]);
    assert.match(bad[0].text, /не измерено/);
    assert.deepEqual(verifyFacts({ ...facts, width: null }, want).map((b) => b.field), ["width"]);
  });

  test("несколько расхождений — все, в порядке ожидания; поля без ожидания не проверяются", () => {
    const bad = verifyFacts({ ...facts, width: 720, fps: 30, video_codec: "hevc", size_bytes: 1 }, want);
    assert.deepEqual(bad.map((b) => b.field), ["width", "fps", "video_codec"]);
  });
});

describe("draftPath — черновик рядом с файлом, расширение остаётся", () => {
  test("<имя>.part<расширение>: по расширению ffmpeg выбирает контейнер", () => {
    assert.equal(draftPath(join("d", "s.tight.mp4")), join("d", "s.tight.part.mp4"));
    assert.equal(draftPath(join("d", "rec.x1.25.mov")), join("d", "rec.x1.25.part.mov"));
  });
});

describe("durationTolerance — допуск длительности по длине и частоте кадров", () => {
  test("короткий ролик — пол 0.25 с; длинный — доля длины; кадры по числу швов", () => {
    assert.equal(durationTolerance(4, { fps: 25 }), 0.25);
    assert.equal(durationTolerance(1200, { fps: 25 }), 6);
    assert.equal(durationTolerance(60, { fps: 25, frames: 100 }), 4);
  });
});

describe("peakAdvisory — пик выше потолка цели называется вслух, но в вердикт не входит", () => {
  const cfg = { TP: -1, tolerance: 1 };
  test("в потолке TP + допуск и на нём — тишина; выше — строка с пиком и потолком; нет замера — null", () => {
    assert.equal(peakAdvisory(-1.3, cfg), null);
    assert.equal(peakAdvisory(0, cfg), null);
    assert.match(peakAdvisory(0.4, cfg), /true peak 0\.4 dBTP выше 0 \(цель TP -1 \+ допуск 1\)/);
    assert.equal(peakAdvisory(null, cfg), null);
    assert.equal(peakAdvisory(-Infinity, cfg), null);
  });
  test("перелёт — не расхождение: verifyFacts по ожиданию без true_peak его не видит", () => {
    assert.deepEqual(verifyFacts({ lufs: -14, true_peak: 0.4 }, { lufs: { target: -14, tolerance: 1 } }), []);
  });
});

describe("measuredRecord — что станция пишет в sidecar", () => {
  const facts = { duration_s: 4.0214, size_bytes: 512345, width: 1080, height: 1920, fps: 25, video_codec: "h264", pix_fmt: "yuv420p", frames: null, audio_codec: "aac", sample_rate: 48000, lufs: -14.04, true_peak: -1.3 };
  const want = { fps: { target: 25, tolerance: FPS_TOLERANCE }, lufs: { target: -14, tolerance: 1 } };

  test("verified, длительность, размер, кадр, fps, кодеки, LUFS и true peak, ожидание — и всё проходит схему sidecar", () => {
    const r = measuredRecord(facts, want);
    assert.deepEqual(r, {
      verified: true, duration_s: 4.021, size_bytes: 512345, width: 1080, height: 1920, fps: 25, video_codec: "h264", pix_fmt: "yuv420p",
      audio_codec: "aac", lufs: -14.04, true_peak: -1.3, expected: want,
    });
    assert.deepEqual(check("sidecar", { synthetic: false, measured: r }), []);
    assert.deepEqual(JSON.parse(JSON.stringify(r)), r, "запись переживает JSON");
  });

  test("нет звука — audio_codec null, без lufs и true_peak (схема это принимает)", () => {
    const r = measuredRecord({ ...facts, audio_codec: null, lufs: null, true_peak: null }, want);
    assert.equal(r.audio_codec, null);
    assert.ok(!("lufs" in r) && !("true_peak" in r));
    assert.deepEqual(check("sidecar", { synthetic: false, measured: r }), []);
  });

  test("ядро схемы пропускает основание synthetic строкой (jumpcut, speedup, blender-scene) и объектом (intro-body пишет {intro, body})", () => {
    assert.deepEqual(check("sidecar", { synthetic: false, synthetic_basis: "у входа нет sidecar", synthetic_assumed: true }), []);
    assert.deepEqual(check("sidecar", { synthetic: true, synthetic_basis: { intro: true, body: false } }), []);
    assert.deepEqual(check("sidecar", { synthetic: false, synthetic_assumed: "да" }).map((e) => e.path), ["/synthetic_assumed"]);
  });

  test("схема режет негодную запись: verified не булев, нет поля, размер нецелый", () => {
    const r = measuredRecord(facts, want);
    const bad = (m) => check("sidecar", { synthetic: false, measured: m }).map((e) => e.path);
    assert.deepEqual(bad({ ...r, verified: "yes" }), ["/measured/verified"]);
    const { fps, ...noFps } = r;
    assert.deepEqual(bad(noFps), ["/measured/fps"]);
    assert.deepEqual(bad({ ...r, size_bytes: 12.5 }), ["/measured/size_bytes"]);
  });
});

// ---- настоящий ffmpeg ---------------------------------------------------------------------------------

/** lavfi-файл: картинка + тон; fps и звук настраиваются. audio: "tone" | "silence" | "none". */
function makeMedia(path, { seconds = 3, size = "320x180", rate = 25, audio = "tone" } = {}) {
  const args = ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=duration=${seconds}:size=${size}:rate=${rate}`];
  if (audio !== "none") {
    args.push("-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}:sample_rate=48000`,
      "-af", audio === "silence" ? "volume=0" : "volume=0.5", "-c:a", "aac");
  }
  args.push("-c:v", "libx264", "-pix_fmt", "yuv420p", "-shortest", path);
  const r = spawnSync("ffmpeg", args, { encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, `lavfi-файл не собрался: ${r.stderr}`);
  return path;
}

/** Правда о файле из ffprobe, прочитанная независимо от lib/measure.mjs. */
function truth(file) {
  const r = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name,width,height,r_frame_rate", "-of", "json", file], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  const v = j.streams.find((s) => s.codec_type === "video");
  const a = j.streams.find((s) => s.codec_type === "audio");
  const [n, d] = v.r_frame_rate.split("/").map(Number);
  return { duration: Number(j.format.duration), size: statSync(file).size, width: v.width, height: v.height, fps: n / d, vcodec: v.codec_name, acodec: a?.codec_name ?? null };
}

describe("общий замер файла (настоящий ffmpeg)", { skip: noFfmpeg }, () => {
  let dir;
  before(() => { dir = mkdtempSync(join(tmpdir(), "vf-measure-")); });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test("measureFile: факты совпадают с ffprobe, громкость — та же функция measureLoudness", () => {
    const f = makeMedia(join(dir, "tone.mp4"));
    const m = measureFile(f, { target: loadAudioConfig() });
    const t = truth(f);
    assert.deepEqual([m.width, m.height, m.fps, m.video_codec, m.audio_codec], [t.width, t.height, t.fps, t.vcodec, t.acodec]);
    assert.equal(m.size_bytes, t.size);
    assert.ok(Math.abs(m.duration_s - t.duration) < 1e-6);
    const l = measureLoudness(f);
    assert.equal(m.lufs, l.i);
    assert.equal(m.true_peak, l.tp);
    assert.ok(Number.isFinite(m.lufs) && m.lufs < 0);
  });

  test("подложенный файл с другим fps: ожидали 25 — расхождение по полю fps", () => {
    const f = makeMedia(join(dir, "fps30.mp4"), { rate: 30 });
    const bad = verifyFacts(measureFile(f), { fps: { target: 25, tolerance: FPS_TOLERANCE }, width: 320, height: 180, video_codec: "h264" });
    assert.deepEqual(bad.map((b) => b.field), ["fps"], JSON.stringify(bad));
    assert.equal(bad[0].actual, 30);
  });

  test("без звука — audio_codec null и громкости нет; цифровая тишина — звук есть, громкости нет (−inf не пишется)", () => {
    const mute = measureFile(makeMedia(join(dir, "mute.mp4"), { audio: "none" }));
    assert.deepEqual([mute.audio_codec, mute.lufs, mute.true_peak], [null, null, null]);
    const silent = measureFile(makeMedia(join(dir, "silent.mp4"), { audio: "silence" }));
    assert.deepEqual([silent.audio_codec, silent.lufs, silent.true_peak], ["aac", null, null]);
  });

  test("файла нет — MeasureError, а не пустые факты", () => {
    assert.throws(() => measureFile(join(dir, "нет.mp4")), (e) => e instanceof MeasureError);
  });
});

// ---- один разбор: следы в исходниках -------------------------------------------------------------------

describe("замер готового файла — один модуль lib/measure.mjs", () => {
  const strip = (s) => s.replace(/\/\/[^\n]*/g, "");
  const read = (...p) => readFileSync(join(ROOT, ...p), "utf8");

  test("cut, jumpcut и speedup берут замер из lib/measure.mjs и своего разбора ebur128/loudnorm не заводят", () => {
    for (const [file, from] of [["cut.mjs", "./lib/measure.mjs"], ["jumpcut.mjs", "./lib/measure.mjs"], ["speedup.mjs", "./lib/measure.mjs"]]) {
      const src = read("scripts", file);
      assert.ok(src.includes(`from "${from}"`), `${file}: нет импорта ${from}`);
      assert.doesNotMatch(strip(src), /ebur128|loudnorm\s*=|print_format/, `${file}: свой разбор громкости`);
    }
  });
});

// ---- станции jumpcut и speedup: sidecar с замером --------------------------------------------------------

/** Те же 12 с, что у шовов jumpcut: картинка + тон с двумя тихими окнами 3–5 и 7–9 с. */
function makePausedSource(path) {
  const r = spawnSync("ffmpeg", [
    "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=duration=12:size=320x240:rate=25",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=12:sample_rate=48000",
    "-af", "volume=enable='between(t,3,5)+between(t,7,9)':volume=0",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path,
  ], { encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  return path;
}

/** Подкладывает в процесс станции частоту выхода: к каждому рендеру ffmpeg (запись в файл) дописывается -r <VF_TEST_FORCE_FPS>. */
const FORCE_FPS = [
  'import cp from "node:child_process";',
  'import { syncBuiltinESMExports } from "node:module";',
  "const real = cp.spawnSync;",
  "cp.spawnSync = (command, args, options) => {",
  '  if (command === "ffmpeg" && Array.isArray(args) && args.at(-1) !== "-" && process.env.VF_TEST_FORCE_FPS) {',
  '    return real(command, [...args.slice(0, -1), "-r", process.env.VF_TEST_FORCE_FPS, args.at(-1)], options);',
  "  }",
  "  return real(command, args, options);",
  "};",
  "syncBuiltinESMExports();",
].join("\n");

describe("jumpcut и speedup: замер выхода, sidecar и вердикт verified (настоящий ffmpeg)", { skip: noFfmpeg }, () => {
  let root, preload;
  const cfg = loadAudioConfig();
  before(() => {
    root = mkdtempSync(join(tmpdir(), "vf-measure-st-"));
    preload = join(root, "force-fps.mjs");
    writeFileSync(preload, FORCE_FPS);
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  const stand = (name) => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    return { dir, src: makePausedSource(join(dir, "s.mp4")) };
  };
  const run = (station, args, env = {}) => {
    const r = spawnSync(process.execPath, [join(ROOT, "scripts", `${station}.mjs`), ...args], {
      cwd: ROOT, encoding: "utf8", timeout: 180_000, env: { ...process.env, VF_AUDIO_CONFIG: "", ...env },
    });
    return { ...r, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  };
  const withFps = (fps) => ({ VF_TEST_FORCE_FPS: String(fps), NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${pathToFileURL(preload).href}`.trim() });
  const sidecarOf = (file) => JSON.parse(readFileSync(file, "utf8"));

  for (const [station, args, outName, sideName, expectDur] of [
    ["jumpcut", [], "s.tight.mp4", "s.tight.json", null],
    ["speedup", ["--factor", "1.25"], "s.x1.25.mp4", "s.x1.25.json", 12 / 1.25],
  ]) {
    test(`${station}: sidecar рядом с файлом — длительность, размер, кадр, fps, кодеки, LUFS и true peak, verified`, () => {
      const st = stand(`${station}-ok`);
      const r = run(station, [st.src, ...args]);
      assert.equal(r.status, 0, r.out);
      const out = join(st.dir, outName), side = join(st.dir, sideName);
      assert.ok(existsSync(out) && existsSync(side), `нет выхода или sidecar: ${readdirSync(st.dir)}`);
      assert.deepEqual(readdirSync(st.dir).filter((n) => /\.part|\.tmp$|\.lock/.test(n)), [], "черновик и следы записи убраны");
      const sc = sidecarOf(side), t = truth(out);
      assert.deepEqual(check("sidecar", sc), [], JSON.stringify(sc));
      assert.equal(sc.source, resolve(st.src));
      assert.equal(sc.synthetic, false);
      assert.match(sc.synthetic_basis, /нет sidecar/);
      assert.equal(sc.synthetic_assumed, true, "допущение помечено в sidecar: следующая станция цепочки наследует его, а не принимает за знание");
      const m = sc.measured;
      assert.equal(m.verified, true);
      assert.equal(m.size_bytes, t.size);
      assert.ok(Math.abs(m.duration_s - t.duration) < 0.001, `${m.duration_s} / ${t.duration}`);
      assert.deepEqual([m.width, m.height, m.fps, m.video_codec, m.audio_codec], [320, 240, 25, t.vcodec, t.acodec]);
      assert.equal(m.video_codec, "h264");
      assert.equal(m.audio_codec, "aac");
      if (expectDur) assert.ok(Math.abs(m.duration_s - expectDur) < 0.25, `${m.duration_s} против ${expectDur}`);
      // громкость — та же функция, что у cut: число из sidecar = замер готового файла
      const l = measureLoudness(out);
      assert.equal(m.lufs, l.i);
      assert.equal(m.true_peak, l.tp);
      // ожидание — громкость входа в допуске audio.json (станция громкость не меняет); цель −14 у cut, не здесь
      const inLufs = measureLoudness(st.src).i;
      assert.deepEqual(m.expected.lufs, { target: inLufs, tolerance: cfg.tolerance });
      assert.equal(m.expected.fps.target, 25);
      assert.equal(m.expected.width, 320);
      assert.equal(m.expected.video_codec, "h264");
    });

    test(`${station}: у входа нет sidecar — в stderr сказано, что synthetic принят false (публикация иначе не узнает о допущении)`, () => {
      const st = stand(`${station}-warn`);
      const r = run(station, [st.src, ...args]);
      assert.equal(r.status, 0, r.out);
      assert.match(r.stderr, /synthetic принят false: у входа нет sidecar \(s\.json\)/, r.stderr);
    });

    test(`${station}: подложенный файл с другим fps — rc 1, поле fps названо, выхода и sidecar нет, черновик остаётся`, () => {
      const st = stand(`${station}-fps`);
      const r = run(station, [st.src, ...args], withFps(30));
      assert.equal(r.status, 1, r.out);
      assert.match(r.stderr, /fps/);
      assert.match(r.stderr, /ожидали 25/);
      assert.match(r.stderr, /получили 30/);
      assert.ok(!existsSync(join(st.dir, outName)), "негодный выход лёг под настоящим именем");
      assert.ok(!existsSync(join(st.dir, sideName)), "sidecar на негодный выход");
      assert.ok(readdirSync(st.dir).some((n) => /\.part\./.test(n)), `черновика для разбора нет: ${readdirSync(st.dir)}`);
    });

    test(`${station}: громкость выхода ушла дальше допуска audio.json от громкости входа — rc 1 с полем lufs`, () => {
      const st = stand(`${station}-lufs`);
      const strict = join(st.dir, "audio-strict.json");
      writeFileSync(strict, JSON.stringify({ loudnorm: { I: -14, TP: -1, LRA: 11 }, tolerance_lu: 0.001 }));
      const r = run(station, [st.src, ...args], { VF_AUDIO_CONFIG: strict });
      // jumpcut держит громкость почти точно (−21.99 → −22.01): допуск 0.001 LU достаёт любую разницу, а не только speedup
      assert.equal(r.status, 1, r.out);
      assert.match(r.stderr, /lufs/);
      assert.ok(!existsSync(join(st.dir, sideName)));
    });
  }

  // шов меняет длительность выхода: xfade съедает перекрытие, morph вставляет кадры; ожидание станции считает это по отчёту
  for (const seam of ["xfade", "morph"]) {
    test(`jumpcut --seam ${seam}: ожидание длительности учитывает шов, замер сошёлся — rc 0, verified`, () => {
      const st = stand(`jumpcut-${seam}`);
      const r = run("jumpcut", [st.src, "--seam", seam]);
      assert.equal(r.status, 0, r.out);
      const rep = sidecarOf(join(st.dir, "s.jumpcut.json"));
      assert.equal(rep.seam, seam);
      assert.ok(rep.seams_count >= 2 && rep.seam_s > 0, JSON.stringify(rep));
      const m = sidecarOf(join(st.dir, "s.tight.json")).measured;
      assert.equal(m.verified, true);
      const shift = rep.seams_count * rep.seam_s * (seam === "morph" ? 1 : -1);
      assert.ok(Math.abs(m.expected.duration_s.target - (rep.kept_s + shift)) < 0.01, `ожидали ${m.expected.duration_s.target}, отчёт: kept ${rep.kept_s}, шов ${shift}`);
      // направление шва видно в самом файле: xfade короче суммы окон, morph — длиннее
      if (seam === "xfade") assert.ok(m.duration_s < rep.kept_s - 0.05, `xfade: ${m.duration_s} против окон ${rep.kept_s}`);
      else assert.ok(m.duration_s > rep.kept_s + 0.05, `morph: ${m.duration_s} против окон ${rep.kept_s}`);
      assert.ok(Math.abs(m.duration_s - m.expected.duration_s.target) <= m.expected.duration_s.tolerance);
    });
  }

  // вход с метаданными поворота (портретная запись телефона): кодировано 320xN, display matrix 90. ffmpeg перекодирует с
  // автоповоротом — выход Nx320 без метаданных поворота, и станция ждёт именно этого, а не кодированных размеров входа
  const rotatedStand = (name, deg = 90) => {
    const st = stand(name);
    const rot = join(st.dir, "rot.mp4");
    const c = spawnSync("ffmpeg", ["-v", "error", "-y", "-display_rotation", String(deg), "-i", st.src, "-c", "copy", rot], { encoding: "utf8", timeout: 60_000 });
    assert.equal(c.status, 0, c.stderr);
    const side = JSON.parse(spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,width,height:stream_side_data=rotation", "-of", "json", rot], { encoding: "utf8" }).stdout);
    const v = side.streams.find((s) => s.codec_type === "video");
    const turn = (((v.side_data_list?.[0]?.rotation ?? 0) % 360) + 360) % 360;
    assert.deepEqual([v.width, v.height, turn], [320, 240, deg], "самопроверка стенда: вход кодирован 320x240 и несёт поворот");
    return { ...st, src: rot };
  };

  for (const [station, args, outName, sideName] of [
    ["jumpcut", [], "rot.tight.mp4", "rot.tight.json"],
    ["speedup", ["--factor", "1.25"], "rot.x1.25.mp4", "rot.x1.25.json"],
  ]) {
    test(`${station}: вход с поворотом 90 — как до замера: rc 0, verified, выход развёрнут (240x320), поворота в нём нет`, () => {
      const st = rotatedStand(`${station}-rot`);
      const r = run(station, [st.src, ...args]);
      assert.equal(r.status, 0, r.out);
      const out = join(st.dir, outName);
      const t = truth(out);
      assert.deepEqual([t.width, t.height], [240, 320], "ffmpeg развернул картинку");
      const m = sidecarOf(join(st.dir, sideName)).measured;
      assert.equal(m.verified, true);
      assert.deepEqual([m.width, m.height, m.expected.width, m.expected.height], [240, 320, 240, 320]);
      assert.deepEqual(check("sidecar", sidecarOf(join(st.dir, sideName))), []);
      assert.deepEqual(readdirSync(st.dir).filter((n) => /\.part/.test(n)), [], "черновика нет: замер сошёлся");
    });
  }

  test("speedup: поворот 270 (−90) — то же: развёрнутый размер в ожидании и в выходе", () => {
    const st = rotatedStand("speedup-rot270", 270);
    const r = run("speedup", [st.src, "--factor", "1.25"]);
    assert.equal(r.status, 0, r.out);
    const m = sidecarOf(join(st.dir, "rot.x1.25.json")).measured;
    assert.deepEqual([m.verified, m.width, m.height], [true, 240, 320]);
  });

  test("speedup: sidecar входа говорит synthetic:true — выход наследует, основание названо", () => {
    const st = stand("speedup-synth");
    writeFileSync(join(st.dir, "s.json"), JSON.stringify({ synthetic: true, title: "сгенерировано" }));
    const r = run("speedup", [st.src, "--factor", "1.25"]);
    assert.equal(r.status, 0, r.out);
    const sc = sidecarOf(join(st.dir, "s.x1.25.json"));
    assert.equal(sc.synthetic, true);
    assert.match(sc.synthetic_basis, /sidecar входа/);
    assert.ok(!("title" in sc), "поля чужого ролика не копируются: у выхода другая длина и громкость");
    assert.ok(!("synthetic_assumed" in sc), "вход объявил synthetic сам — допущения нет, и в sidecar его пометки нет");
    assert.doesNotMatch(r.stderr, /synthetic принят/, "synthetic объявлен входом — допущения нет, предупреждать не о чем");
  });

  // допущение «принят false» не переживало второй станции: jumpcut писал synthetic:false, speedup по его выходу читал уже
  // объявленное поле, и публикация (предупреждает только при отсутствующем поле) допущения не видела
  test("цепочка jumpcut → speedup: допущение synthetic не отмывается — вторая станция тоже говорит о нём в stderr, основание дошло до sidecar", () => {
    const st = stand("chain");
    const j = run("jumpcut", [st.src]);
    assert.equal(j.status, 0, j.out);
    const r = run("speedup", [join(st.dir, "s.tight.mp4"), "--factor", "1.25"]);
    assert.equal(r.status, 0, r.out);
    const sc = sidecarOf(join(st.dir, "s.tight.x1.25.json"));
    assert.deepEqual([sc.synthetic, sc.synthetic_assumed], [false, true]);
    assert.match(sc.synthetic_basis, /sidecar входа s\.tight\.json/);
    assert.match(sc.synthetic_basis, /у входа нет sidecar \(s\.json\)/, "исходное основание допущения не потеряно");
    assert.match(r.stderr, /synthetic принят false: sidecar входа s\.tight\.json.*у входа нет sidecar \(s\.json\)/, r.stderr);
    assert.deepEqual(check("sidecar", sc), []);
  });

  test("цепочка со sidecar, объявленным входом (synthetic:true → jumpcut → speedup): объявление идёт дальше без допущения и без предупреждений", () => {
    const st = stand("chain-declared");
    writeFileSync(join(st.dir, "s.json"), JSON.stringify({ synthetic: true }));
    assert.equal(run("jumpcut", [st.src]).status, 0);
    const r = run("speedup", [join(st.dir, "s.tight.mp4"), "--factor", "1.25"]);
    assert.equal(r.status, 0, r.out);
    const sc = sidecarOf(join(st.dir, "s.tight.x1.25.json"));
    assert.deepEqual([sc.synthetic, "synthetic_assumed" in sc], [true, false]);
    assert.doesNotMatch(r.stderr, /synthetic принят/);
  });

  test("speedup: sidecar входа есть, но synthetic в нём не объявлен — выход false с основанием и предупреждением в stderr", () => {
    const st = stand("speedup-undeclared");
    writeFileSync(join(st.dir, "s.json"), JSON.stringify({ title: "без поля synthetic" }));
    const r = run("speedup", [st.src, "--factor", "1.25"]);
    assert.equal(r.status, 0, r.out);
    const sc = sidecarOf(join(st.dir, "s.x1.25.json"));
    assert.equal(sc.synthetic, false);
    assert.match(sc.synthetic_basis, /synthetic не объявлен/);
    assert.match(r.stderr, /synthetic принят false: в sidecar входа s\.json synthetic не объявлен/, r.stderr);
  });

  test("sidecar входа есть, но не читается — отказ до рендера: без него неизвестно, синтетика ли вход", () => {
    const st = stand("speedup-broken");
    writeFileSync(join(st.dir, "s.json"), "{ не json");
    const r = run("speedup", [st.src, "--factor", "1.25"]);
    assert.equal(r.status, 1, r.out);
    assert.match(r.stderr, /s\.json/);
    assert.deepEqual(readdirSync(st.dir).sort(), ["s.json", "s.mp4"], "рендер не стартовал");
  });

  test("повторный прогон с провалом: прежний выход и sidecar не тронуты, и сообщение говорит, что они не подтверждены", () => {
    const st = stand("speedup-rerun");
    assert.equal(run("speedup", [st.src, "--factor", "1.25"]).status, 0);
    const before = [readFileSync(join(st.dir, "s.x1.25.mp4")), readFileSync(join(st.dir, "s.x1.25.json"), "utf8")];
    const r = run("speedup", [st.src, "--factor", "1.25"], withFps(30));
    assert.equal(r.status, 1, r.out);
    assert.match(r.stderr, /прежний s\.x1\.25\.mp4 и его sidecar — от прошлого прогона/);
    assert.ok(before[0].equals(readFileSync(join(st.dir, "s.x1.25.mp4"))));
    assert.equal(readFileSync(join(st.dir, "s.x1.25.json"), "utf8"), before[1]);
  });
});
