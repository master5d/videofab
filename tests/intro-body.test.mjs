// intro-body.test.mjs — станция «вступление + тело»: N вступлений × одно тело →
// N роликов копированием потоков, без перерендера; sidecar несёт id тела и что изменено.
//
// Чистая часть (проверка совместимости, имена, список concat, аргументы ffmpeg, сверка результата, sidecar) — на
// подложенных фактах ffprobe, без инструментов. Сквозной блок — настоящие ffmpeg/ffprobe на lavfi-роликах
// (needTool: без них пропуск с причиной «НЕ ПРОВЕРЕНО», под VF_REQUIRE_TOOLS=1 — провал). Отсутствие перекодирования
// доказано не флагами, а данными: хеши пакетов склейки = хеши пакетов вступления + хеши пакетов тела (у видео — без
// наборов параметров SPS/PPS, которые мультиплексор дублирует в ключевой пакет; см. packetHashes).
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { SoftError } from "../scripts/lib/args.mjs";
import { EXIT } from "../scripts/lib/exit-codes.mjs";
import { validateContract } from "../scripts/lib/contract.mjs";
import {
  SCHEMA, DURATION_TOLERANCE_S, COMPAT_FIELDS, parseRate, factsFromProbe, incompatibilities, describeIncompat,
  joinedName, planJoins, concatList, joinArgs, verifyJoin, mergeSynthetic, buildSidecar, executeJoin,
} from "../scripts/lib/intro-body.mjs";
import { needTool } from "./helpers/need-tool.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const STATION = join(ROOT, "scripts", "intro-body.mjs");

// ── чистая часть ─────────────────────────────────────────────────────────────────────────────────

// Настоящий ответ ffprobe 9.1 (`-count_packets -show_streams -show_format -of json`) на lavfi-ролике 320×180, сокращён до
// полей, которые читает станция.
const PROBE = {
  streams: [
    { index: 0, codec_name: "h264", profile: "Constrained Baseline", codec_type: "video", width: 320, height: 180,
      pix_fmt: "yuv420p", level: 12, sample_aspect_ratio: "1:1", r_frame_rate: "25/1", avg_frame_rate: "25/1",
      duration: "2.000000", nb_read_packets: "50" },
    { index: 1, codec_name: "aac", profile: "LC", codec_type: "audio", sample_rate: "44100", channels: 1,
      channel_layout: "mono", r_frame_rate: "0/0", avg_frame_rate: "0/0", duration: "2.000000", nb_read_packets: "88" },
  ],
  format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "2.000000" },
};

const FACTS = Object.freeze(factsFromProbe(PROBE));
const withField = (facts, field, value) => {
  const f = structuredClone(facts);
  const [a, b] = field.split(".");
  if (b) f[a][b] = value; else f[a] = value;
  return f;
};

describe("факты ffprobe", () => {
  test("ответ ffprobe → компактные факты: раскладка, видео, звук, пакеты, длительность", () => {
    assert.deepEqual(FACTS, {
      streams: "video+audio", duration_s: 2,
      video: { codec: "h264", profile: "Constrained Baseline", level: 12, width: 320, height: 180, pix_fmt: "yuv420p", fps: "25/1", sar: "1:1", packets: 50 },
      audio: { codec: "aac", profile: "LC", sample_rate: 44100, channels: 1, packets: 88 },
    });
  });

  test("fps сводится к несократимой дроби, неизвестный SAR — 1:1, видео без звука — раскладка video", () => {
    assert.equal(parseRate("50/2"), "25/1");
    assert.equal(parseRate("30000/1001"), "30000/1001");
    assert.equal(parseRate("0/0"), null);
    assert.equal(parseRate("N/A"), null);
    const noAudio = factsFromProbe({
      streams: [{ codec_type: "video", codec_name: "h264", width: 2, height: 2, r_frame_rate: "60/2", sample_aspect_ratio: "0:1" }],
      format: { duration: "1.5" },
    });
    assert.equal(noAudio.streams, "video");
    assert.equal(noAudio.audio, null);
    assert.equal(noAudio.video.fps, "30/1");
    assert.equal(noAudio.video.sar, "1:1");
    assert.equal(noAudio.duration_s, 1.5);
  });

  test("в раскладку идут только первое видео и первый звук: служебные потоки склейку не ломают", () => {
    const f = factsFromProbe({
      streams: [...PROBE.streams, { codec_type: "data", codec_name: "bin_data" }, { codec_type: "subtitle", codec_name: "mov_text" }],
      format: PROBE.format,
    });
    assert.equal(f.streams, "video+audio");
  });
});

describe("проверка совместимости частей (чистая функция)", () => {
  test("одинаковые части совместимы", () => {
    assert.deepEqual(incompatibilities(FACTS, structuredClone(FACTS)), []);
  });

  test("длительность и число пакетов совместимости не касаются: вступление может быть любой длины", () => {
    const other = structuredClone(FACTS);
    other.duration_s = 17.5; other.video.packets = 999; other.audio.packets = 1;
    assert.deepEqual(incompatibilities(FACTS, other), []);
  });

  const CHANGED = {
    video: null, streams: "video",
    "video.codec": "hevc", "video.profile": "High", "video.level": 40, "video.width": 640, "video.height": 360,
    "video.pix_fmt": "yuv444p", "video.fps": "30/1", "video.sar": "4:3",
    "audio.codec": "mp3", "audio.profile": "HE-AAC", "audio.sample_rate": 48000, "audio.channels": 2,
  };

  test("перечень полей и таблица изменений совпадают: новое поле без случая в таблице — провал", () => {
    assert.deepEqual([...COMPAT_FIELDS].sort(), Object.keys(CHANGED).sort());
  });

  for (const field of COMPAT_FIELDS) {
    test(`расхождение одного поля называется по имени: ${field}`, () => {
      const got = incompatibilities(FACTS, withField(FACTS, field, CHANGED[field]));
      assert.deepEqual(got.map((x) => x.field), [field]);
      assert.notEqual(got[0].body, got[0].part, "значения тела и части в находке должны различаться");
    });
  }

  test("несколько расхождений — все поля в списке, порядок стабилен", () => {
    const other = withField(withField(FACTS, "video.width", 640), "audio.sample_rate", 48000);
    assert.deepEqual(incompatibilities(FACTS, other).map((x) => x.field), ["video.width", "audio.sample_rate"]);
  });

  test("сообщение об отказе называет поле, оба значения и имя вступления", () => {
    const list = incompatibilities(FACTS, withField(FACTS, "video.fps", "30/1"));
    const text = describeIncompat([{ name: "intro-b.mp4", list }]);
    assert.match(text, /intro-b\.mp4/);
    assert.match(text, /video\.fps/);
    assert.match(text, /25\/1/);
    assert.match(text, /30\/1/);
  });
});

describe("имена и план склеек", () => {
  const OUT = join(tmpdir(), "vf-plan-out");

  test("имя склейки: <вступление>+<тело><расширение тела>", () => {
    assert.equal(joinedName("a/intro-1.mov", "b/body.mp4"), "intro-1+body.mp4");
    assert.equal(joinedName("x/привет мир.mp4", "y/тело.mkv"), "привет мир+тело.mkv");
    assert.equal(joinedName("x/i.mp4", "y/body"), "i+body.mp4");
  });

  test("N вступлений → N склеек: выход, черновик и sidecar лежат в каталоге выхода", () => {
    const jobs = planJoins({ body: "d/body.mp4", intros: ["d/a.mp4", "d/b.mp4", "d/c.mp4"], outDir: OUT });
    assert.equal(jobs.length, 3);
    assert.deepEqual(jobs.map((j) => j.output), ["a", "b", "c"].map((n) => join(OUT, `${n}+body.mp4`)));
    assert.equal(jobs[0].part, join(OUT, "a+body.part.mp4"));
    assert.equal(jobs[0].sidecar, join(OUT, "a+body.json"));
  });

  test("два вступления с одним именем — отказ до работы, оба пути названы", () => {
    assert.throws(() => planJoins({ body: "d/body.mp4", intros: ["x/intro.mp4", "y/intro.mp4"], outDir: OUT }),
      (e) => e instanceof SoftError && /x[\\/]intro\.mp4/.test(e.message) && /y[\\/]intro\.mp4/.test(e.message));
  });

  test("выход, черновик или sidecar на месте входа — отказ: сырьё не перезаписывается", () => {
    for (const clash of ["a+body.mp4", "a+body.part.mp4", "a+body.json"]) {
      assert.throws(() => planJoins({ body: "d/body.mp4", intros: ["d/a.mp4", join(OUT, clash)], outDir: OUT }), SoftError, clash);
    }
  });

  test("без вступлений — отказ использования (rc 2)", () => {
    assert.throws(() => planJoins({ body: "d/body.mp4", intros: [], outDir: OUT }), (e) => e.exitCode === EXIT.USAGE);
  });
});

describe("список concat и аргументы ffmpeg", () => {
  test("пути — в одинарных кавычках, апостроф экранирован, на Windows обратные косые заменены (на POSIX — нет)", () => {
    const paths = ["C:\\tmp\\it's a test.mp4", "/data/body.mp4"];
    assert.equal(concatList(paths, { slashes: true }), "file 'file:C:/tmp/it'\\''s a test.mp4'\nfile 'file:/data/body.mp4'\n");
    assert.equal(concatList(paths, { slashes: false }), "file 'file:C:\\tmp\\it'\\''s a test.mp4'\nfile 'file:/data/body.mp4'\n");
  });

  test("перевод строки в имени файла — отказ: он порвал бы список", () => {
    assert.throws(() => concatList(["a\nb.mp4"]), SoftError);
  });

  test("аргументы: только копирование потоков, без фильтров и без кодеков", () => {
    const args = joinArgs("out.part.mp4");
    const i = args.indexOf("-c");
    assert.equal(args[i + 1], "copy");
    assert.equal(args.filter((a) => a === "-c" || a === "-c:v" || a === "-c:a").length, 1, "кодек задан ровно один раз — copy");
    for (const bad of ["-vf", "-af", "-filter_complex", "-/filter_complex", "libx264", "aac", "-crf", "-b:v"]) {
      assert.ok(!args.includes(bad), `в аргументах склейки не должно быть ${bad}`);
    }
    assert.equal(args.at(-1), "out.part.mp4");
    assert.ok(args.includes("concat"));
  });
});

describe("сверка результата склейки (чистая функция)", () => {
  const body = { ...structuredClone(FACTS), duration_s: 4, video: { ...FACTS.video, packets: 100 }, audio: { ...FACTS.audio, packets: 174 } };
  const intro = structuredClone(FACTS);
  const good = { ...structuredClone(FACTS), duration_s: 6.023, video: { ...FACTS.video, packets: 150 }, audio: { ...FACTS.audio, packets: 262 } };

  test("длительность в пределах допуска и пакеты сошлись — замечаний нет", () => {
    assert.deepEqual(verifyJoin({ parts: [intro, body], out: good }), []);
    assert.ok(DURATION_TOLERANCE_S >= 0.05 && DURATION_TOLERANCE_S <= 0.25, "допуск — доли секунды: кадр звука ≈ 23 мс, а потерянная часть — секунды");
  });

  test("длительность за допуском — замечание duration_s с ожидаемым и полученным", () => {
    const p = verifyJoin({ parts: [intro, body], out: { ...good, duration_s: 4.0 } });
    assert.deepEqual(p.map((x) => x.field), ["duration_s"]);
    assert.equal(p[0].expected, 6);
    assert.equal(p[0].got, 4);
  });

  test("потерян или добавлен пакет видео/звука — замечание по потоку", () => {
    const lost = { ...good, video: { ...good.video, packets: 149 }, audio: { ...good.audio, packets: 263 } };
    assert.deepEqual(verifyJoin({ parts: [intro, body], out: lost }).map((x) => x.field), ["video.packets", "audio.packets"]);
  });

  test("параметры результата другие, чем у частей (значит, был перекодирован) — замечание с именем поля", () => {
    const re = { ...good, video: { ...good.video, codec: "hevc", width: 640 } };
    assert.deepEqual(verifyJoin({ parts: [intro, body], out: re }).map((x) => x.field), ["out:video.codec", "out:video.width"]);
  });
});

describe("synthetic склейки наследуется от частей", () => {
  test("любая часть синтетика — склейка синтетика; все явно false — false; иначе «не знаем» (поля нет)", () => {
    assert.equal(mergeSynthetic([true, false]), true);
    assert.equal(mergeSynthetic([false, true]), true);
    assert.equal(mergeSynthetic([true, null]), true);
    assert.equal(mergeSynthetic([false, false]), false);
    assert.equal(mergeSynthetic([false, null]), undefined);
    assert.equal(mergeSynthetic([undefined, undefined]), undefined);
  });
});

describe("sidecar склейки", () => {
  const SIDE_DIR = join(tmpdir(), "vf-sidecar-out");
  const job = { output: join(SIDE_DIR, "a+body.mp4"), sidecar: join(SIDE_DIR, "a+body.json"),
    intro: { path: join("d", "a.mp4"), sha256: "a".repeat(64), size: 11, facts: { ...FACTS, duration_s: 2 }, synthetic: true } };
  const plan = { body: { path: join("d", "body.mp4"), sha256: "b".repeat(64), size: 22, facts: { ...FACTS, duration_s: 4 }, id: "bbbbbbbbbbbbbbbb", id_source: "sha256", synthetic: false } };
  const out = { ...FACTS, duration_s: 6.023, video: { ...FACTS.video, packets: 150 }, audio: { ...FACTS.audio, packets: 262 } };

  test("несёт id тела с источником, отпечатки частей и что изменено", () => {
    const s = buildSidecar({ plan, job, outFacts: out, at: "2026-11-28T00:00:00.000Z" });
    assert.equal(s.schema, SCHEMA);
    assert.equal(s.output, "a+body.mp4");
    assert.deepEqual(s.body, { id: "bbbbbbbbbbbbbbbb", id_source: "sha256", source: "body.mp4", sha256: "b".repeat(64), size: 22, duration_s: 4 });
    assert.deepEqual(s.intro, { source: "a.mp4", sha256: "a".repeat(64), size: 11, duration_s: 2 });
    assert.equal(s.reencoded, false);
    assert.equal(s.mode, "stream-copy");
    assert.deepEqual(s.changed, [{ part: "intro", what: "prepended", source: "a.mp4", duration_s: 2 }]);
    assert.deepEqual(s.unchanged, [{ part: "body", id: "bbbbbbbbbbbbbbbb" }]);
    assert.equal(s.duration_s, 6.023);
    assert.equal(s.expected_duration_s, 6);
  });

  test("synthetic — от частей: вступление синтетика → склейка синтетика, основание названо", () => {
    const s = buildSidecar({ plan, job, outFacts: out, at: "x" });
    assert.equal(s.synthetic, true);
    assert.deepEqual(s.synthetic_basis, { intro: true, body: false });
  });

  test("synthetic неизвестен у части — поля synthetic нет (publish предупредит), основание названо", () => {
    const j = { ...job, intro: { ...job.intro, synthetic: null } };
    const s = buildSidecar({ plan, job: j, outFacts: out, at: "x" });
    assert.ok(!("synthetic" in s));
    assert.deepEqual(s.synthetic_basis, { intro: null, body: false });
  });
});

describe("сбой ffmpeg при склейке: честный код, итоговый файл не появляется", () => {
  const dir = mkdtempSync(join(tmpdir(), "vf-ib-fail-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const plan = () => ({ outDir: dir, body: { path: join(dir, "body.mp4"), sha256: "b", size: 1, facts: FACTS, id: "x", id_source: "flag", synthetic: false } });
  const job = () => ({ output: join(dir, "a+body.mp4"), part: join(dir, "a+body.part.mp4"), sidecar: join(dir, "a+body.json"),
    intro: { path: join(dir, "a.mp4"), sha256: "a", size: 1, facts: FACTS, synthetic: false } });

  test("ffmpeg вернул ненулевой статус — SoftError rc 1 с хвостом stderr, ни выхода, ни sidecar", () => {
    const run = () => ({ status: 1, stdout: "", stderr: "Invalid data found when processing input\n" });
    assert.throws(() => executeJoin(plan(), job(), { run }),
      (e) => e instanceof SoftError && e.exitCode === EXIT.FAIL && /Invalid data/.test(e.message));
    assert.deepEqual(readdirSync(dir), []);
  });

  test("ffmpeg не уложился в срок — код 12 (таймаут), не 1", () => {
    const run = () => ({ error: Object.assign(new Error("spawnSync ffmpeg ETIMEDOUT"), { code: "ETIMEDOUT" }), status: null, stdout: "", stderr: "" });
    assert.throws(() => executeJoin(plan(), job(), { run }), (e) => e.exitCode === EXIT.TIMEOUT);
  });

  test("нет ffmpeg в PATH — внятный отказ, а не стек", () => {
    const run = () => ({ error: Object.assign(new Error("spawnSync ffmpeg ENOENT"), { code: "ENOENT" }), status: null, stdout: "", stderr: "" });
    assert.throws(() => executeJoin(plan(), job(), { run }), (e) => e instanceof SoftError && /нет ffmpeg в PATH/.test(e.message));
  });
});

// ── контракт станции ─────────────────────────────────────────────────────────────────────────────

const station = (args, opts = {}) => {
  const r = spawnSync(process.execPath, [STATION, ...args], { encoding: "utf8", timeout: 120_000, cwd: opts.cwd ?? tmpdir(), env: { ...process.env, GATEWAY_API_KEY: "" } });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
};

describe("контракт станции (--contract --json)", () => {
  test("контракт годен, --dry-run объявлен как plan с примером вызова", () => {
    const r = station(["--contract", "--json"]);
    assert.equal(r.status, 0, r.out);
    const c = JSON.parse(r.stdout);
    assert.deepEqual(validateContract(c), []);
    assert.equal(c.station, "intro-body");
    assert.equal(c.kind, "oneshot");
    assert.equal(c.dry_run, "plan");
    assert.ok(c.dry_run_example.args.includes("--dry-run"));
    for (const name of ["body", "body-id", "out", "force", "dry-run"]) assert.ok(c.flags.some((f) => f.name === name), `нет флага --${name}`);
    assert.equal(c.flags.find((f) => f.name === "body").required, true);
  });

  test("незнакомый флаг — rc 2 и usage; без --body и без вступлений — rc 2", () => {
    const bad = station(["a.mp4", "--body", "b.mp4", "--no-such-flag"]);
    assert.equal(bad.status, 2, bad.out);
    assert.match(bad.out, /неизвестный флаг --no-such-flag/);
    const noBody = station(["a.mp4"]);
    assert.equal(noBody.status, 2, noBody.out);
    assert.match(noBody.out, /--body/);
    const noIntro = station(["--body", "b.mp4"]);
    assert.equal(noIntro.status, 2, noIntro.out);
    assert.match(noIntro.out, /usage:/);
  });

  test("нет файла — rc 1 с именем файла, ничего не записано; --json — {error} на stdout", () => {
    const dir = mkdtempSync(join(tmpdir(), "vf-ib-miss-"));
    try {
      const r = station([join(dir, "no-intro.mp4"), "--body", join(dir, "no-body.mp4"), "--out", join(dir, "o"), "--json"]);
      assert.equal(r.status, 1, r.out);
      assert.match(r.stderr, /нет файла/);
      assert.equal(JSON.parse(r.stdout.trim().split("\n").at(-1)).error.kind, "fail");
      assert.deepEqual(readdirSync(dir), []);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

// ── настоящий ffmpeg ─────────────────────────────────────────────────────────────────────────────

const noTool = needTool("ffmpeg") || needTool("ffprobe");

function makeClip(path, { dur, freq = 440, size = "320x180", fps = 25, audio = true, rate = 44100 } = {}) {
  const args = ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=${fps}:duration=${dur}`];
  if (audio) args.push("-f", "lavfi", "-i", `sine=frequency=${freq}:sample_rate=${rate}:duration=${dur}`);
  args.push("-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p");
  if (audio) args.push("-c:a", "aac", "-ac", "1", "-shortest");
  args.push(path);
  const r = spawnSync("ffmpeg", args, { encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, `не собрался lavfi-ролик ${path}: ${r.stderr}`);
  return path;
}

const duration = (path) => Number(spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path], { encoding: "utf8" }).stdout.trim());

/**
 * Хеши пакетов потока без декодирования: `size:md5` на пакет. Совпали — данные потока побайтово те же, перекодирования не
 * было. У видео перед хешем снимаются наборы параметров SPS/PPS (NAL 7 и 8): mp4-мультиплексор ffmpeg 9.1 кладёт копию
 * параметров из avcC в первый ключевой пакет каждой части — слайсы и SEI при этом не тронуты.
 * У звука в хеш не входят служебные поля framemd5 (S=… — отрезки прайминга AAC, они в склейке переезжают в список правок).
 */
function packetHashes(path, map) {
  const bsf = map.startsWith("0:v") ? ["-bsf:v", "filter_units=remove_types=7|8"] : [];
  const r = spawnSync("ffmpeg", ["-v", "error", "-i", path, "-map", map, "-c", "copy", ...bsf, "-f", "framemd5", "-"], { encoding: "utf8", maxBuffer: 64 << 20, timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.split(/\r?\n/).filter((l) => l && !l.startsWith("#")).map((l) => l.split(",").slice(4, 6).map((x) => x.trim()).join(":"));
}

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const listing = (dir) => readdirSync(dir, { recursive: true }).map(String).sort();

describe("склейка с настоящим ffmpeg: N вступлений и одно тело", { skip: noTool }, () => {
  let dir, body, intros, out;
  // имена с пробелом, кириллицей и апострофом: проверяют экранирование списка concat на настоящем ffmpeg
  const INTRO_DURS = [1, 1.6, 2.4];
  const BODY_DUR = 3;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), "vf-ib-"));
    out = join(dir, "out");
    body = makeClip(join(dir, "тело ролика.mp4"), { dur: BODY_DUR, freq: 440 });
    intros = [
      makeClip(join(dir, "intro-a.mp4"), { dur: INTRO_DURS[0], freq: 660 }),
      makeClip(join(dir, "о'кей вступление.mp4"), { dur: INTRO_DURS[1], freq: 880 }),
      makeClip(join(dir, "intro-c.mp4"), { dur: INTRO_DURS[2], freq: 1100 }),
    ];
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test("сверка по хешам пакетов видит перекодирование (тест тестера): тело, прогнанное через libx264 заново, не сходится", () => {
    const re = join(dir, "re.mp4");
    const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-i", body, "-c:v", "libx264", "-preset", "veryfast", "-crf", "30", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "1", re], { encoding: "utf8", timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.notDeepEqual(packetHashes(re, "0:v:0"), packetHashes(body, "0:v:0"));
    assert.deepEqual(packetHashes(body, "0:v:0"), packetHashes(body, "0:v:0"), "и тот же файл с самим собой сходится");
  });

  test("--dry-run: план в stdout, ничего не записано (ни выходов, ни каталога выхода)", () => {
    const before = listing(dir);
    const r = station([...intros, "--body", body, "--out", out, "--dry-run"]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /\[dry-run\] склейка не выполнена/);
    assert.match(r.stdout, /intro-a\+тело ролика\.mp4/);
    assert.match(r.stdout, /о'кей вступление\+тело ролика\.mp4/);
    assert.match(r.stdout, /intro-c\+тело ролика\.mp4/);
    assert.deepEqual(listing(dir), before);
    assert.ok(!existsSync(out), "каталог выхода при --dry-run создаваться не должен");
  });

  // На Windows путь с буквой диска ffmpeg открывает и без протокола; путь от корня — как на Linux, где склейка падала.
  test("абсолютный путь без буквы диска открывается из списка, поданного через stdin", () => {
    const joined = join(dir, "bare.mp4");
    const bare = [intros[0], body].map((p) => p.replaceAll("\\", "/").replace(/^[A-Za-z]:/, ""));
    try {
      const r = spawnSync("ffmpeg", joinArgs(joined), { cwd: dir, input: concatList(bare), encoding: "utf8", timeout: 60_000 });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(packetHashes(joined, "0:v:0"), [...packetHashes(intros[0], "0:v:0"), ...packetHashes(body, "0:v:0")]);
    } finally { rmSync(joined, { force: true }); }
  });

  test("одобренный пакет склеивается, подмена вступления после просмотра останавливает сборку", () => {
    const manifest = join(dir, "variations.json");
    const vFile = join(dir, "verdicts.json");
    const bodyPart = { id: "_common-body", file: basename(body) };
    const introPart = { id: "intro-a", file: basename(intros[0]) };
    const parts = Object.fromEntries([bodyPart, introPart].map(({ id, file }) => {
      const path = join(dir, file);
      const vote = { verdict: "approved", reason: "", at: new Date().toISOString(), sha256: sha256(path), size: statSync(path).size };
      return [id, { ...vote, history: [vote] }];
    }));
    writeFileSync(manifest, JSON.stringify({ v: 1, body: bodyPart, intros: [introPart] }));
    writeFileSync(vFile, JSON.stringify({ clips: {}, parts }));
    try {
      const joined = station([intros[0], "--body", body, "--require-approved", manifest]);
      assert.equal(joined.status, 0, joined.out);
      const output = join(dir, "intro-body", "intro-a+тело ролика.json");
      const sidecar = JSON.parse(readFileSync(output, "utf8"));
      assert.equal(sidecar.body.id, parts[bodyPart.id].sha256.slice(0, 16));
      assert.equal(sidecar.body.sha256, parts[bodyPart.id].sha256);
      assert.equal(sidecar.intro.sha256, parts[introPart.id].sha256);

      const foreign = station([intros[1], "--body", body, "--require-approved", manifest, "--dry-run"]);
      assert.equal(foreign.status, 2, foreign.out);
      assert.match(foreign.out, /отсутствует в пакете/);
      const original = readFileSync(intros[0]);
      try {
        writeFileSync(intros[0], readFileSync(intros[1]));
        const stale = station([intros[0], "--body", body, "--require-approved", manifest, "--force"]);
        assert.equal(stale.status, 4, stale.out);
        assert.match(stale.out, /intro-a.*sha256/);
        assert.equal(JSON.parse(readFileSync(output, "utf8")).intro.sha256, sidecar.intro.sha256);
      } finally {
        writeFileSync(intros[0], original);
      }
    } finally {
      rmSync(manifest);
      rmSync(vFile);
      rmSync(join(dir, "intro-body"), { recursive: true, force: true });
    }
  });

  test("три вступления и одно тело: три ролика, длительность = вступление + тело, перекодирования нет", () => {
    const r = station([...intros, "--body", body, "--out", out]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /3\/3 склеек/);

    const files = readdirSync(out).sort();
    assert.equal(files.filter((f) => f.endsWith(".mp4")).length, 3, files.join(", "));
    assert.equal(files.filter((f) => f.endsWith(".json")).length, 3, files.join(", "));
    assert.ok(!files.some((f) => f.includes(".part")), `черновик остался: ${files.join(", ")}`);

    const bodyV = packetHashes(body, "0:v:0"), bodyA = packetHashes(body, "0:a:0");
    assert.ok(bodyV.length > 50 && bodyA.length > 50, "в теле должны быть пакеты");
    intros.forEach((intro, i) => {
      const name = `${intro.replace(/^.*[\\/]/, "").replace(/\.mp4$/, "")}+тело ролика.mp4`;
      const joined = join(out, name);
      assert.ok(existsSync(joined), `нет ${name}`);

      // длительность равна сумме: допуск — один кадр звука на шов, не секунды
      const got = duration(joined), want = INTRO_DURS[i] + BODY_DUR;
      assert.ok(Math.abs(got - want) <= DURATION_TOLERANCE_S, `${name}: ${got} с, ожидалось ${want} ± ${DURATION_TOLERANCE_S}`);

      // перекодирования нет: пакеты склейки = пакеты вступления, затем пакеты тела, байт в байт
      assert.deepEqual(packetHashes(joined, "0:v:0"), [...packetHashes(intro, "0:v:0"), ...bodyV], `${name}: видеопакеты изменились`);
      assert.deepEqual(packetHashes(joined, "0:a:0"), [...packetHashes(intro, "0:a:0"), ...bodyA], `${name}: аудиопакеты изменились`);
    });
  });

  test("sidecar каждой склейки: id тела = sha256 тела, что изменено, отпечатки частей, длительность", () => {
    const bodySha = sha256(body);
    intros.forEach((intro, i) => {
      const stem = intro.replace(/^.*[\\/]/, "").replace(/\.mp4$/, "");
      const s = JSON.parse(readFileSync(join(out, `${stem}+тело ролика.json`), "utf8"));
      assert.equal(s.schema, SCHEMA);
      assert.equal(s.output, `${stem}+тело ролика.mp4`);
      assert.equal(s.body.id, bodySha.slice(0, 16));
      assert.equal(s.body.id_source, "sha256");
      assert.equal(s.body.sha256, bodySha);
      assert.equal(s.intro.sha256, sha256(intro));
      assert.equal(s.reencoded, false);
      assert.equal(s.mode, "stream-copy");
      assert.equal(s.changed.length, 1);
      assert.equal(s.changed[0].what, "prepended");
      assert.equal(s.changed[0].source, `${stem}.mp4`);
      assert.deepEqual(s.unchanged, [{ part: "body", id: bodySha.slice(0, 16) }]);
      assert.ok(Math.abs(s.duration_s - (INTRO_DURS[i] + BODY_DUR)) <= DURATION_TOLERANCE_S);
      // у lavfi-частей sidecar'ов нет: synthetic неизвестен, поля в склейке нет
      assert.ok(!("synthetic" in s));
      assert.deepEqual(s.synthetic_basis, { intro: null, body: null });
    });
  });

  test("повтор без --force: выходы уже есть — rc 1, файлы не тронуты; с --force — rc 0", () => {
    const target = join(out, "intro-a+тело ролика.mp4");
    const before = statSync(target).mtimeMs;
    const refused = station([...intros, "--body", body, "--out", out]);
    assert.equal(refused.status, 1, refused.out);
    assert.match(refused.stderr, /уже есть/);
    assert.match(refused.stderr, /--force/);
    assert.equal(statSync(target).mtimeMs, before, "отказ не должен трогать готовый файл");

    const forced = station([intros[0], "--body", body, "--out", out, "--force"]);
    assert.equal(forced.status, 0, forced.out);
    assert.ok(statSync(target).mtimeMs >= before);
    assert.ok(!listing(out).some((f) => f.includes(".part")));
  });

  test("--body-id задаёт id тела, источник в sidecar — flag", () => {
    const out2 = join(dir, "out-id");
    const r = station([intros[0], "--body", body, "--out", out2, "--body-id", "order-42.body_v1"]);
    assert.equal(r.status, 0, r.out);
    const s = JSON.parse(readFileSync(join(out2, "intro-a+тело ролика.json"), "utf8"));
    assert.equal(s.body.id, "order-42.body_v1");
    assert.equal(s.body.id_source, "flag");
    assert.equal(s.body.sha256, sha256(body), "отпечаток остаётся sha256 при заданном id");
    const bad = station([intros[0], "--body", body, "--out", join(dir, "out-bad"), "--body-id", "плохой id!"]);
    assert.equal(bad.status, 2, bad.out);
    assert.ok(!existsSync(join(dir, "out-bad")));
  });

  test("sidecar частей задаёт synthetic склейки: синтетическое вступление к живому телу — синтетика", () => {
    const d = mkdtempSync(join(tmpdir(), "vf-ib-syn-"));
    try {
      const b = makeClip(join(d, "body.mp4"), { dur: 1 });
      const i = makeClip(join(d, "intro.mp4"), { dur: 1, freq: 700 });
      writeFileSync(join(d, "body.json"), JSON.stringify({ synthetic: false }));
      writeFileSync(join(d, "intro.json"), JSON.stringify({ synthetic: true }));
      const r = station([i, "--body", b, "--out", join(d, "o")]);
      assert.equal(r.status, 0, r.out);
      const s = JSON.parse(readFileSync(join(d, "o", "intro+body.json"), "utf8"));
      assert.equal(s.synthetic, true);
      assert.deepEqual(s.synthetic_basis, { intro: true, body: false });
      writeFileSync(join(d, "intro.json"), "{не json");
      const broken = station([i, "--body", b, "--out", join(d, "o2")]);
      assert.equal(broken.status, 1, broken.out);
      assert.match(broken.stderr, /intro\.json/);
      assert.ok(!existsSync(join(d, "o2")));
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});

describe("несовместимые части: отказ с именем поля, ничего не записано", { skip: noTool }, () => {
  let dir, body;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "vf-ib-bad-"));
    body = makeClip(join(dir, "body.mp4"), { dur: 1 });
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  const cases = [
    ["размер", { size: "640x360" }, "video.width"],
    ["fps", { fps: 30 }, "video.fps"],
    ["частота звука", { rate: 48000 }, "audio.sample_rate"],
    ["нет звука", { audio: false }, "streams"],
  ];
  for (const [what, opts, field] of cases) {
    test(`${what}: отказ называет поле ${field}, rc 1, выходов нет`, () => {
      const intro = makeClip(join(dir, `bad-${field}.mp4`), { dur: 1, ...opts });
      const out = join(dir, `out-${field}`);
      const r = station([intro, "--body", body, "--out", out]);
      assert.equal(r.status, 1, r.out);
      assert.match(r.stderr, new RegExp(field.replace(".", "\\.")));
      assert.match(r.stderr, /bad-/);
      assert.ok(!existsSync(out), `каталог выхода создан при отказе: ${out}`);
    });
  }

  test("из трёх вступлений негодное одно — отказ целиком, годные тоже не склеиваются, виновник назван", () => {
    const good = makeClip(join(dir, "good.mp4"), { dur: 1, freq: 500 });
    const bad = makeClip(join(dir, "wide.mp4"), { dur: 1, size: "640x360" });
    const out = join(dir, "out-mix");
    const r = station([good, bad, "--body", body, "--out", out]);
    assert.equal(r.status, 1, r.out);
    assert.match(r.stderr, /wide\.mp4/);
    assert.doesNotMatch(r.stderr, /good\.mp4/);
    assert.ok(!existsSync(out));
  });
});

test("--require-approved ждёт все части пакета до чтения медиа и создания выхода", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vf-intro-gate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = join(dir, "variations.json");
  const body = { id: "body", file: "body.mp4" };
  const intro = { id: "intro", file: "intro.mp4" };
  writeFileSync(manifest, JSON.stringify({ v: 1, body, intros: [intro] }));
  for (const part of [body, intro]) writeFileSync(join(dir, part.file), part.id);
  const result = spawnSync(process.execPath, ["scripts/intro-body.mjs", join(dir, intro.file), "--body", join(dir, body.file),
    "--require-approved", manifest], { encoding: "utf8", timeout: 15_000 });
  assert.equal(result.status, 4, result.stderr);
  assert.match(result.stderr, /body/);
  assert.equal(existsSync(join(dir, "intro-body")), false);
});

test("--require-approved отклоняет битый verdicts.json кодом 2 до склейки", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vf-intro-bad-verdicts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = join(dir, "variations.json");
  const verdicts = join(dir, "verdicts.json");
  const body = { id: "body", file: "body.mp4" };
  const intro = { id: "intro", file: "intro.mp4" };
  writeFileSync(manifest, JSON.stringify({ v: 1, body, intros: [intro] }));
  writeFileSync(verdicts, "{");
  for (const part of [body, intro]) writeFileSync(join(dir, part.file), part.id);
  const out = join(dir, "joined");
  const result = spawnSync(process.execPath, ["scripts/intro-body.mjs", join(dir, intro.file), "--body", join(dir, body.file),
    "--require-approved", manifest, "--out", out], { encoding: "utf8", timeout: 15_000 });
  assert.equal(result.status, 2, result.stderr);
  assert.ok(result.stderr.includes(verdicts), result.stderr);
  assert.equal(existsSync(out), false);
});
