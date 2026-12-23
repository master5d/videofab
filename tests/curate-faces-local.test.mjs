import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as frames from "../scripts/lib/frames.mjs";
import { probeFaces } from "../scripts/lib/face-local.mjs";
import { assertValid } from "../scripts/lib/schema.mjs";
import { movingFaceVideo } from "./helpers/face-video.mjs";
import { needFaceDetector, needTool } from "./helpers/need-tool.mjs";

const station = fileURLToPath(new URL("../scripts/curate.mjs", import.meta.url));
const noFfmpeg = needTool("ffmpeg");
const env = { ...process.env, GATEWAY_API_KEY: "test-key", GATEWAY_URL: "http://127.0.0.1:9/v1" };
for (const key of ["VF_FACE_HOME", "VF_FACE_PY", "VF_FACE_MODEL", "VF_FACE_TRACK_FILE"]) delete env[key];
const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

function stand(t) {
  const dir = mkdtempSync(join(tmpdir(), "vf-curate-local-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const preload = join(dir, "fetch.mjs");
  writeFileSync(preload, `
    import { appendFileSync } from "node:fs";
    let headCalls = 0;
    globalThis.fetch = async (_, init) => {
      const content = JSON.parse(init.body).messages[0].content;
      const select = typeof content === "string";
      const band = !select && content[0].text.includes("burned-in");
      appendFileSync("calls.txt", (select ? "select" : band ? "band" : "vision") + "\\n");
      const box = [256, 36, 384, 72];
      const face = process.env.VF_TEST_NO_FACE !== "1" || (!select && !band && ++headCalls > 3);
      const result = select ? { clips: [{ start: 0, end: 18, title: "Клип", hook: "Хук", score: 90 }] }
        : band ? { top: 0.8 }
        : { face, slide_or_screen_text: true, head_bbox: face ? box : null, face_bboxes: face ? [box] : [] };
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) }, finish_reason: "stop" }] }));
    };
  `);
  const run = (args, overrides) => {
    writeFileSync(join(dir, "calls.txt"), "");
    const result = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, station, ...args], {
      cwd: dir, env: { ...env, ...overrides }, encoding: "utf8", timeout: 120_000,
    });
    assert.ifError(result.error);
    return { ...result, calls: readFileSync(join(dir, "calls.txt"), "utf8").trim().split("\n").filter(Boolean) };
  };
  const seg = join(dir, "segments.json");
  const prev = join(dir, "segments.prev.json");
  const readClip = () => JSON.parse(readFileSync(seg, "utf8")).clips[0];
  return { dir, run, seg, prev, readClip };
}

function selectionStand(t) {
  const st = stand(t);
  const result = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=s=320x180:r=10:d=20",
    "-f", "lavfi", "-i", "sine=duration=20", "-c:v", "libx264", "source.mp4"],
  { cwd: st.dir, encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  writeFileSync(join(st.dir, "transcript.json"), JSON.stringify({
    segments: [{ start: 0, end: 18, text: "Здесь полное предложение с достаточным количеством слов для тестового отбора." }],
  }));
  return { ...st, args: ["transcript.json", "--video", "source.mp4"] };
}

test("прежний путь curate --video и оба плана сохранены", { skip: noFfmpeg }, (t) => {
  const st = selectionStand(t);
  const plan = st.run([...st.args, "--dry-run"]);
  assert.equal(plan.status, 0, plan.stderr);
  assert.deepEqual(plan.calls, []);
  assert.equal(existsSync(st.seg), false);
  const base = st.run(st.args);
  assert.equal(base.status, 0, base.stderr);
  assert.deepEqual(base.calls, ["select", "vision", "vision", "vision"]);
  const frameLine = base.stdout.split(/\r?\n/).find((line) => line.startsWith("frames: "));
  const framesPlan = st.run([...st.args, "--frames-only", "--dry-run"]);
  assert.equal(framesPlan.status, 0, framesPlan.stderr);
  assert.deepEqual(framesPlan.calls, []);
  assert.equal(sha(st.seg), "5cc2426e37d97b631698792237a6ad9e2cfb88ac61f5903520aa4b9fc2575ee7");
  assert.equal(frameLine, "frames: no_face=false onscreen_text=true speaker_x=0.5/0.5/0.5 faces=1/1/1 (3/3) · Клип");
  assert.equal(plan.stdout, `план отбора (--dry-run: модель не вызывается, запросов 0)
транскрипт: transcript.json — строк 1
длина записи: 20.0 с — ffprobe, --video: source.mp4
хвост за концом звука: нет
речь: 10 слов, 30.0 сл/мин — достаточно (порог: 8 слов и 5 сл/мин)
режим: один проход — 1 запрос в настоящем прогоне, до 8 клипов, пул reasoning, бюджет ответа 8000 токенов
запись: segments.json — в этом прогоне не пишется
кадры: source.mp4 — по 3 кадра на каждого отобранного кандидата через vision-pool после отбора (в план не входят)
words: words.json нет — границы по строкам
`);
  assert.equal(framesPlan.stdout, `план отбора (--dry-run: кадры и модель не вызываются, запросов 0)
--frames-only: перемаркировать 1 клипов из segments.json; исходник source.mp4
в настоящем прогоне: до 3 запросов к vision-pool (3 кадра на клип); отбор не меняется, прежний → segments.prev.json
words: words.json нет — границы по строкам
`);
  assert.equal(st.readClip().frames.faces_source, undefined);
  const hash = sha(st.seg);
  const vision = st.run([...st.args, "--faces", "vision"]);
  assert.equal(vision.status, 0, vision.stderr);
  assert.equal(vision.stdout, base.stdout);
  assert.equal(sha(st.seg), hash);
});

const local = ["--faces", "local"];
const face = { x1: 0.125, y1: 0.25, x2: 0.375, y2: 0.75, score: 0.9 };
const bbox = [0.125, 0.25, 0.375, 0.75];

test("локальные лица в отборе и перемаркировке с откатом, планы без запросов", { skip: noFfmpeg }, (t) => {
  const st = selectionStand(t);
  const base = st.run(st.args);
  assert.equal(base.status, 0, base.stderr);
  const clip = st.readClip();
  const track = join(st.dir, "track.json");
  const times = frames.probeTimes(clip);
  const writeTrack = (samples) => writeFileSync(track, JSON.stringify({ samples }));
  writeTrack(times.map((time) => ({ t: time, faces: [face] })));
  const trackEnv = { VF_FACE_TRACK_FILE: track };
  const originalHash = sha(st.seg);
  for (const mode of [[], ["--frames-only"]]) {
    const plan = st.run([...st.args, ...mode, ...local, "--dry-run"], trackEnv);
    assert.equal(plan.status, 0, plan.stderr);
    assert.match(plan.stdout, /лица: локальный детектор, 9 проб на клип \(запросов к vision-pool не прибавляется\)/);
    assert.match(plan.stdout, /детектор лиц: доступен/);
    assert.deepEqual(plan.calls, []);
    assert.doesNotMatch(plan.stderr, /FACE_TRACK/);
    assert.equal(sha(st.seg), originalHash);
    assert.equal(existsSync(st.prev), false);
  }

  const selected = st.run([...st.args, ...local], trackEnv);
  assert.equal(selected.status, 0, selected.stderr);
  assert.deepEqual(selected.calls, base.calls);
  assert.match(selected.stdout, /frames: .*src=local/);
  const localFrames = {
    ...clip.frames, faces_source: "local",
    faces: Array(9).fill([{ bbox, cx: 0.25 }]), speaker_x: Array(9).fill(0.25), head_bbox: Array(9).fill(bbox),
  };
  assert.deepEqual(st.readClip().frames, localFrames);
  const selectedHash = sha(st.seg);
  writeTrack(times.map((time, index) => ({ t: time, faces: index < 5 ? [face] : [] })));
  const remarked = st.run([...st.args, "--frames-only", "--subs-band", "--hook-place", ...local],
    { ...trackEnv, VF_TEST_NO_FACE: "1" });
  assert.equal(remarked.status, 0, remarked.stderr);
  assert.match(remarked.stderr, /FACES_CONFLICT: Клип — vision-pool: лиц нет, локальный детектор: лицо в 5 из 9 проб; no_face остаётся от vision-pool/);
  assert.equal(sha(st.prev), selectedHash);
  assert.deepEqual(st.readClip().frames, {
    ...localFrames, no_face: true, faces: [...localFrames.faces.slice(0, 5), [], [], [], []],
    speaker_x: localFrames.speaker_x.slice(0, 5), head_bbox: localFrames.head_bbox.slice(0, 5),
    source_subtitle_band: 0.8, hook_window_s: 2.5, hook_head_bbox: clip.frames.head_bbox.concat(clip.frames.head_bbox),
  });
});

test("отсутствующий детектор, ошибка трека и пустые пробы сохраняют отметки vision", { skip: noFfmpeg }, (t) => {
  const st = selectionStand(t);
  const base = st.run(st.args);
  assert.equal(base.status, 0, base.stderr);
  const clip = st.readClip();
  const emptyHome = join(st.dir, "empty");
  mkdirSync(emptyHome);
  const track = join(st.dir, "track.json");
  const fallback = (overrides, message) => {
    const result = st.run([...st.args, ...local], overrides);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr.split(/\r?\n/).filter((line) => line.startsWith("FACES:")).length, 1);
    assert.match(result.stderr, message);
    assert.match(result.stdout, /frames: .*src=vision/);
    assert.deepEqual(st.readClip().frames, { ...clip.frames, faces_source: "vision" });
  };
  const missing = { VF_FACE_HOME: emptyHome };
  const plan = st.run([...st.args, ...local, "--dry-run"], missing);
  assert.equal(plan.status, 0, plan.stderr);
  assert.deepEqual(plan.calls, []);
  assert.match(plan.stdout, /детектор лиц: недоступен:/);
  fallback(missing, /FACES: локальный детектор недоступен \(.+\) — лица от vision-pool/);
  const trackEnv = { VF_FACE_TRACK_FILE: track };
  writeFileSync(track, JSON.stringify({ samples: [{ t: 0, faces: [face] }] }));
  fallback(trackEnv, /FACES: Клип — .*нет отсчёта у t=2 — лица от vision-pool/);
  writeFileSync(track, JSON.stringify({ samples: frames.probeTimes(clip).map((time) => ({ t: time, faces: [] })) }));
  fallback(trackEnv, /FACES: Клип — локальный детектор не нашёл лица ни в одной из 9 проб — оставлены значения vision-pool/);
});

test("контракт объявляет --faces, неверные вызовы останавливаются до сети", (t) => {
  const st = stand(t);
  for (const args of [["transcript.json", ...local], ["transcript.json", "--faces", "other"]]) {
    const result = st.run(args);
    assert.equal(result.status, 2, result.stderr);
    assert.deepEqual(result.calls, []);
    assert.match(result.stderr + result.stdout, args.at(-1) === "local" ? /--faces local требует --video <исходник>/ : /faces/);
  }
  const result = st.run(["--contract", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const flag = JSON.parse(result.stdout).flags.find(({ name }) => name === "faces");
  assert.deepEqual(flag, { name: "faces", type: "enum", default: "vision", values: ["vision", "local"],
    description: "откуда брать рамки лиц клипа: vision-pool (3 кадра) или локальный детектор (9 проб); нужен --video" });
});

test("схема segments ограничивает значение faces_source", () => {
  const doc = (faces_source) => ({ clips: [{ start: 0, end: 10, frames: { faces_source } }] });
  for (const source of [undefined, "local", "vision"]) {
    assert.doesNotThrow(() => assertValid("segments", doc(source)));
  }
  assert.throws(() => assertValid("segments", doc("other")), /faces_source/);
});

const noDetector = needFaceDetector({ env });
const noFfprobe = needTool("ffprobe");
test("нечитаемый ffprobe исходник сохраняет vision-отметки", { skip: noDetector || noFfprobe }, (t) => {
  const st = stand(t);
  const video = join(st.dir, "broken.mp4");
  writeFileSync(video, "битое видео");
  const vision = { no_face: false, onscreen_text: true, speaker_x: [0.5] };
  const clip = { start: 0, end: 10, title: "Клип", frames: { ...vision } };
  const logs = [];
  const source = frames.applyLocalFaces(clip, video, {
    probe: (file, times) => probeFaces(file, times, { env }), log: (line) => logs.push(line),
  });
  assert.equal(source, "vision");
  assert.deepEqual(clip.frames, { ...vision, faces_source: "vision" });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^FACES: Клип — .*ffprobe.* — лица от vision-pool$/);
});

test("настоящий YuNet отслеживает движущееся лицо при перемаркировке", { skip: noFfmpeg || noDetector }, (t) => {
  const st = stand(t);
  const { file, truth } = movingFaceVideo(st.dir, { seconds: 10, x0: 200, x1: 800 });
  const clip = { start: 0, end: 10 };
  writeFileSync(st.seg, JSON.stringify({ clips: [clip] }));
  const result = st.run(["transcript.json", "--video", file, "--frames-only", ...local]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, ["vision", "vision", "vision"]);
  const marks = st.readClip().frames;
  assert.equal(marks.no_face, false);
  assert.equal(marks.faces_source, "local");
  assert.equal(marks.faces.length, 9);
  const centers = [];
  const times = frames.probeTimes(clip);
  marks.faces.forEach((sample, index) => {
    if (sample.length !== 1) return;
    const [{ cx }] = sample;
    assert.ok(Math.abs(cx - truth(times[index]).cx) <= 0.05, `t=${times[index]} cx=${cx}`);
    centers.push(Math.round(cx * 1000) / 1000);
  });
  assert.ok(centers.length >= 7);
  assert.deepEqual(marks.speaker_x, centers);
});
