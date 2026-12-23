import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { movingFaceVideo } from "./helpers/face-video.mjs";
import { needTool, needFaceDetector } from "./helpers/need-tool.mjs";
import { readSidecar } from "../scripts/lib/sidecar.mjs";
import { trackFaces } from "../scripts/lib/face-local.mjs";

const cut = fileURLToPath(new URL("../scripts/cut.mjs", import.meta.url));
const cleanEnv = { ...process.env };
delete cleanEnv.VF_FACE_TRACK_FILE;
delete cleanEnv.VF_AUDIO_CONFIG;

function run(args, env = {}) {
  return spawnSync(process.execPath, [cut, ...args], { encoding: "utf8", timeout: 180000, env: { ...cleanEnv, ...env } });
}
function status(result, expected = 0) {
  assert.equal(result.status, expected, result.error?.message ?? result.stderr);
  return result;
}
function followLine(result, reason) {
  status(result);
  const lines = result.stderr.split(/\r?\n/).filter((line) => line.startsWith("FOLLOW:"));
  assert.equal(lines.length, 1, result.stderr);
  assert.match(lines[0], reason);
}
function inside(file, t) {
  const r = spawnSync("ffmpeg", ["-v", "error", "-ss", String(t), "-i", file, "-vf", "scale=108:192",
    "-frames:v", "1", "-pix_fmt", "gray", "-f", "rawvideo", "-"], { timeout: 30000 });
  assert.equal(r.status, 0, r.stderr?.toString());
  assert.equal(r.stdout.length, 108 * 192);
  const cols = Array.from({ length: 108 }, (_, x) => {
    for (let y = 0; y < 192; y++) if (r.stdout[y * 108 + x] > 24) return true;
    return false;
  });
  const left = cols.indexOf(true), right = cols.lastIndexOf(true);
  const center = (left + right) / (2 * 107);
  return left > 0 && right < 107 && center >= 0.25 && center <= 0.75 && cols.slice(left, right + 1).every(Boolean);
}

test("контракт cut объявляет --follow", () => {
  const contract = JSON.parse(status(run(["--contract", "--json"])).stdout);
  assert.equal(contract.flags.find(({ name }) => name === "follow")?.type, "boolean");
  assert.match(contract.usage, /--follow/);
});

describe("камера за фигурой в настоящем рендере cut", { skip: needTool("ffmpeg") || needTool("ffprobe") }, () => {
  let root, moving, samples, trackFile;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "vf-cut-follow-"));
    moving = movingFaceVideo(root, { seconds: 8, face: [200, 150], x0: 100, x1: 980, fps: 10 });
    samples = Array.from({ length: 40 }, (_, i) => ({ t: i / 5, faces: [moving.truth(i / 5)] }));
    trackFile = join(root, "track.json");
    writeFileSync(trackFile, JSON.stringify({ samples, fps: 7 }));
  });
  after(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  function stand(name, clip = { start: 0, end: 8 }, file = moving.file) {
    const dir = join(root, name);
    mkdirSync(dir);
    const seg = join(dir, "segments.json");
    writeFileSync(seg, JSON.stringify({ clips: [clip] }));
    const path = (stem) => join(dir, "clips", stem);
    return { dir, path, cut: (args, env) => run([seg, file, ...args], env),
      side: (name = "clip-01") => readSidecar(path(name + ".json"), { kind: "clip" }) };
  }
  const crop = ["--layout", "crop"];
  const follow = [...crop, "--follow"];

  test("окно без отметок следует за блоком, статичное его теряет, рамки спроецированы в моменты проб", () => {
    const st = stand("блок");
    const r = st.cut(follow, { VF_FACE_TRACK_FILE: trackFile });
    followLine(r, /окно по лицу: узлов \d+, ход .+, лицо в 40 из 40 отсчётов/);
    assert.match(r.stderr, /^FACE_TRACK:/m);
    const file = st.path("clip-01.mp4");
    for (const t of [1, 3, 5, 7]) assert.ok(inside(file, t), "блок у края или вне окна на секунде " + t);
    const s = st.side();
    assert.equal(s.follow.detector, "file");
    assert.equal(s.follow.fps, 5);
    assert.equal(s.follow.found, 40);
    assert.ok(s.follow.knots.length <= 80);
    assert.ok(!("crop_x" in s));
    assert.equal(s.measured.verified, true);
    assert.equal(s.head_bbox.length, 3);
    for (const [i, t] of [2, 4, 6].entries()) {
      const [x1, y1, x2, y2] = s.head_bbox[i];
      const truth = moving.truth(t);
      assert.ok(Math.abs(y1 - truth.y1) < 0.001 && Math.abs(y2 - truth.y2) < 0.001);
      // Камера в установившемся движении отстаёт: центр лица правее середины.
      assert.ok((x1 + x2) / 2 > 0.6 && (x1 + x2) / 2 <= 0.75);
    }
    status(st.cut(crop));
    assert.equal(inside(file, 7), false);
  });

  test("SAR клипа со слежением тот же, что у статичного кропа: intro-body склеивает только равный SAR", () => {
    const sar = (file) => {
      const p = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,sample_aspect_ratio",
        "-of", "csv=p=0", file], { encoding: "utf8", timeout: 30000 });
      assert.equal(p.status, 0, p.stderr);
      const [w, h, s] = p.stdout.trim().split(",");
      assert.deepEqual([w, h], ["1080", "1920"]);
      return s;
    };
    const moved = stand("sar-слежение");
    followLine(moved.cut(follow, { VF_FACE_TRACK_FILE: trackFile }), /окно по лицу/);
    const fixed = stand("sar-статика");
    status(fixed.cut(crop));
    assert.equal(sar(moved.path("clip-01.mp4")), sar(fixed.path("clip-01.mp4")));
  });

  test("несовместимые флаги отклоняются до чтения исходника", () => {
    const st = stand("конфликты", undefined, join(root, "нет.mp4"));
    for (const other of [["--speaker-cut"], ["--crop-x", "0.5"], ["--layout", "fit"], ["--layout", "split"],
      ["--layout", "none"], ["--no-crop"]]) {
      const r = status(st.cut(["--only", "1", "--follow", ...other]), 2);
      const message = r.stderr.split(/usage:/i)[0];
      assert.match(message, /--follow несовместим/);
      assert.ok(message.includes(other[0]), message);
      assert.equal(existsSync(st.path("clip-01.mp4")), false);
    }
  });

  test("нет детектора, ошибка чтения трека, два лица и редкие лица сохраняют обычный кроп", () => {
    const st = stand("причины", { start: 0, end: 2, frames: { no_face: false, speaker_x: [0.3] } });
    status(st.cut(crop));
    const base = st.side();
    assert.equal(base.crop_x, 0.3);
    const bad = join(st.dir, "отсчёты.json");
    const emptyHome = join(st.dir, "пустой-каталог");
    mkdirSync(emptyHome);
    const subset = samples.filter(({ t }) => t < 2);
    const two = subset.map(({ t, faces }) => ({ t, faces: [...faces, { x1: 0.05, x2: 0.15, y1: 0.2, y2: 0.3 }] }));
    const rare = two.map((s, i) => i < 4 ? s : { ...s, faces: [] });
    for (const [payload, reason] of [[null, /нет файла Python/], ["{", /подложенный трек/],
      [JSON.stringify({ samples: two }), /несколько лиц в 100 %/], [JSON.stringify({ samples: rare }), /лицо в 4 из 10/]]) {
      const env = { VF_FACE_HOME: emptyHome, VF_FACE_PY: undefined, VF_FACE_MODEL: undefined };
      if (payload !== null) {
        writeFileSync(bad, payload);
        env.VF_FACE_TRACK_FILE = bad;
      }
      const r = st.cut(follow, env);
      followLine(r, reason);
      assert.match(r.stderr, /камера как без --follow/);
      const side = st.side();
      assert.ok(!("follow" in side));
      assert.deepEqual([side.layout, side.crop_x, side.measured.width, side.measured.height],
        [base.layout, base.crop_x, base.measured.width, base.measured.height]);
    }
  });

  test("dry-run оставляет прежний план и сообщает первую причину до чтения трека", () => {
    const st = stand("план");
    const env = { VF_FACE_TRACK_FILE: join(root, "нет-трека.json") };
    const r = st.cut([...follow, "--dry-run"], env);
    followLine(r, /трек лиц и окно строятся при рендере/);
    assert.doesNotMatch(r.stderr, /^FACE_TRACK:|нет файла подмены/m);
    assert.equal(r.stdout, status(st.cut([...crop, "--dry-run"])).stdout);
    assert.equal(existsSync(st.path("clip-01.mp4")), false);
    const auto = stand("широкий-размах", { start: 0, end: 8, frames: { no_face: false, speaker_x: [0.2, 0.8] } });
    const planned = auto.cut(["--layout", "auto", "--follow", "--dry-run"], env);
    followLine(planned, /при --layout auto раскладка fit.*сменится на crop, если слежение построится/);
    assert.match(planned.stdout, /fit/);
    assert.equal(existsSync(auto.path("clip-01.mp4")), false);
  });

  test("auto с --follow: ходящего спикера сначала берёт слежение (crop), fit остаётся запасным путём", () => {
    const walker = { start: 0, end: 8, frames: { no_face: false, speaker_x: [0.2, 0.8] } };
    const plain = stand("ходит-без-слежения", walker);
    status(plain.cut(["--layout", "auto"]));
    assert.equal(plain.side().layout, "fit");

    const st = stand("ходит-со-слежением", walker);
    followLine(st.cut(["--layout", "auto", "--follow"], { VF_FACE_TRACK_FILE: trackFile }), /окно по лицу/);
    const side = st.side();
    assert.equal(side.layout, "crop");
    assert.ok(side.follow.knots.length > 1);
    assert.ok(!("crop_x" in side));
    assert.equal(side.measured.width, 1080);
    assert.equal(side.measured.height, 1920);

    const noTrack = stand("ходит-детектора-нет", walker);
    const failed = noTrack.cut(["--layout", "auto", "--follow"], { VF_FACE_TRACK_FILE: join(root, "нет-трека.json") });
    followLine(failed, /нет файла подмены.*камера как без --follow/);
    const fallback = noTrack.side();
    assert.equal(fallback.layout, "fit");
    assert.ok(!("follow" in fallback));
  });

  test("auto с --follow: нет лица и текст на экране остаются fit без попытки слежения", () => {
    const st = stand("текст-на-экране", { start: 0, end: 8, frames: { no_face: true, onscreen_text: true } });
    const r = st.cut(["--layout", "auto", "--follow"], { VF_FACE_TRACK_FILE: trackFile });
    followLine(r, /раскладка fit; слежение только для crop/);
    assert.doesNotMatch(r.stderr, /^FACE_TRACK:/m);
    assert.equal(st.side().layout, "fit");
    assert.ok(!("follow" in st.side()));
  });

  test("новая версия наследует камеру и пересчитывает время, явный центр отключает её", () => {
    const st = stand("версии", { start: 0, end: 6 });
    const env = { VF_FACE_TRACK_FILE: trackFile };
    status(st.cut(follow, env));
    const args = ["--only", "1", "--start", "3", "--new-version"];
    followLine(st.cut(args, env), /окно по лицу/);
    const v2 = st.side("clip-01-v2");
    assert.equal(v2.replaces.file, "clip-01.mp4");
    assert.ok(!("crop_x" in v2));
    assert.equal(v2.follow.samples, 16);
    assert.equal(v2.follow.knots[0].t, 0);
    assert.equal(v2.follow.knots.at(-1).t, 3);
    assert.ok(Math.abs(v2.follow.knots[0].x - moving.truth(3.2).cx) < 0.001);
    followLine(st.cut([...args, "--follow=false", "--dry-run"], env), /основа следила за лицом, эта версия — нет.*--follow=false/);
    followLine(st.cut([...args, "--follow", "--speaker-cut=false", "--dry-run"], env), /окно строятся при рендере/);
    followLine(st.cut([...args, "--crop-x", "0.5"], env), /основа следила за лицом, эта версия — нет.*--crop-x/);
    const v3 = st.side("clip-01-v3");
    assert.ok(!("follow" in v3));
    assert.equal(v3.crop_x, 0.5);
  });

  test("сбой отдельного замера пропорций имеет приоритет перед dry-run и детектором", () => {
    const st = stand("пропорции", { start: 0, end: 2 });
    const stub = join(st.dir, "aspect.mjs");
    writeFileSync(stub, `
      import cp from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      const spawn = cp.spawnSync;
      cp.spawnSync = (cmd, args, opts) => cmd === "ffprobe" && args.includes("stream=width,height,sample_aspect_ratio:stream_side_data=rotation")
        ? { status: 1, stdout: "", stderr: "нет пропорций" } : spawn(cmd, args, opts);
      syncBuiltinESMExports();
    `);
    const env = { NODE_OPTIONS: "--import=" + pathToFileURL(stub).href, VF_FACE_TRACK_FILE: trackFile };
    for (const args of [[...follow, "--dry-run"], follow]) {
      const r = st.cut(args, env);
      followLine(r, /пропорции исходника неизвестны.*камера как без --follow/);
      assert.match(r.stderr, /^ASPECT_UNKNOWN:/m);
      assert.doesNotMatch(r.stderr, /^FACE_TRACK:/m);
    }
    assert.ok(!("follow" in st.side()));
  });

  test("хук в движущемся окне учитывает срез полосы, наезд по слову остаётся в графе", () => {
    const frames = { no_face: false, speaker_x: [0.6], source_subtitle_band: 0.8,
      hook_window_s: 2, hook_head_bbox: [[0.302, 0.08, 0.307, 0.25]] };
    const st = stand("слои", { start: 0, end: 4, hook: "Проба", frames });
    writeFileSync(join(st.dir, "words.json"), JSON.stringify({ words: [{ word: "акцент", start: 2, end: 2.3 }] }));
    const args = [...follow, "--subs-band", "--punch-in", "--punch-words", "акцент", "--hook-dur", "2", "--hook-place"];
    followLine(st.cut(args, { VF_FACE_TRACK_FILE: trackFile }), /окно по лицу/);
    const s = st.side();
    assert.equal(s.source_subtitle_band, 0.8);
    assert.deepEqual(s.punch_in, [{ t: 2, amount: 0.12 }]);
    assert.equal(s.measured.verified, true);
    assert.ok(!("crop_x" in s));
    // У статичного окна с центром 0.6 этой рамки не видно. Следящее окно видит
    // лицо и опускает хук до y2 / 0.8 высоты результата.
    assert.match(readFileSync(st.path("clip-01-hook.ass"), "utf8"), /^Dialogue: .*?,Hook,,0,0,600,,/m);
  });

  test("проба head_bbox без лица в радиусе секунды пропускается, отметки куратора её не заменяют", () => {
    const st = stand("пропуск", { start: 0, end: 8, frames: { head_bbox: [[0, 0, 1, 1]] } });
    const gapFile = join(st.dir, "gap.json");
    writeFileSync(gapFile, JSON.stringify({ samples: samples.map((s) => s.t >= 3 && s.t <= 5 ? { ...s, faces: [] } : s) }));
    followLine(st.cut([...follow, "--no-hook"], { VF_FACE_TRACK_FILE: gapFile }), /окно по лицу/);
    assert.equal(st.side().head_bbox.length, 2);
  });

  test("YuNet подтверждает положение лица при повторном замере выходного клипа", { skip: needFaceDetector() }, () => {
    const real = movingFaceVideo(root, { name: "real.mp4", seconds: 10, face: [240, 180], x0: 200, x1: 800, fps: 10 });
    const st = stand("детектор", { start: 0, end: 10 }, real.file);
    followLine(st.cut(follow), /окно по лицу/);
    const s = st.side();
    assert.equal(s.follow.detector, "yunet-2023mar");
    assert.ok(s.follow.found >= 0.8 * s.follow.samples);
    const output = trackFaces(st.path("clip-01.mp4"), { start: 0, end: 10, fps: 5, env: cleanEnv });
    const held = output.samples.filter(({ faces }) => {
      if (faces.length !== 1) return false;
      const cx = (faces[0].x1 + faces[0].x2) / 2;
      return cx >= 0.2 && cx <= 0.8;
    });
    assert.ok(held.length >= 0.8 * output.samples.length, held.length + " из " + output.samples.length);
  });
});
