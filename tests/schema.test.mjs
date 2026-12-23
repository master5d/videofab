import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  validate, loadSchema, check, assertValid, readJsonChecked, SchemaError, SchemaDefinitionError,
} from "../scripts/lib/schema.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// ---- валидатор -------------------------------------------------------------------------------------

describe("валидатор: подмножество JSON Schema", () => {
  const paths = (schema, data) => validate(schema, data).map((e) => e.path);
  const ok = (schema, data) => assert.deepEqual(validate(schema, data), [], JSON.stringify(data));

  test("type: число не пропускает строку и NaN, integer — дробь, массив и null — не объект", () => {
    assert.deepEqual(paths({ type: "number" }, "1"), [""]);
    assert.deepEqual(paths({ type: "number" }, Number.NaN), [""]);
    assert.deepEqual(paths({ type: "number" }, Infinity), [""]);
    ok({ type: "number" }, 1.5);
    assert.deepEqual(paths({ type: "integer" }, 1.5), [""]);
    ok({ type: "integer" }, 2);
    assert.deepEqual(paths({ type: "object" }, []), [""]);
    assert.deepEqual(paths({ type: "object" }, null), [""]);
    assert.deepEqual(paths({ type: "array" }, {}), [""]);
    ok({ type: ["string", "null"] }, null);
    ok({ type: ["string", "null"] }, "x");
    assert.deepEqual(paths({ type: ["string", "null"] }, 5), [""]);
  });

  test("сообщение называет ожидаемое и полученное", () => {
    const [e] = validate({ type: "number" }, "x");
    assert.match(e.message, /ожидалось number, получено string/);
  });

  test("required: путь указывает на отсутствующее поле; properties спускаются по пути", () => {
    const schema = { type: "object", required: ["a"], properties: { a: { type: "object", required: ["b"], properties: { b: { type: "number" } } } } };
    assert.deepEqual(paths(schema, {}), ["/a"]);
    assert.deepEqual(paths(schema, { a: {} }), ["/a/b"]);
    assert.deepEqual(paths(schema, { a: { b: "x" } }), ["/a/b"]);
    ok(schema, { a: { b: 1 } });
  });

  test("поле со значением undefined — как в JSON его нет: не лишнее, не неверного типа, но обязательное оно не закрывает", () => {
    const s = { type: "object", required: ["a"], properties: { a: { type: "string" }, b: { type: "string" } }, additionalProperties: false };
    assert.deepEqual(paths(s, { a: "x", b: undefined, c: undefined }), []);
    assert.deepEqual(paths(s, { a: undefined }), ["/a"]);
  });

  test("additionalProperties: false — лишнее поле; схема — только для полей вне properties", () => {
    assert.deepEqual(paths({ type: "object", properties: { a: {} }, additionalProperties: false }, { a: 1, z: 2 }), ["/z"]);
    const schema = { type: "object", properties: { a: { type: "string" } }, additionalProperties: { type: "number" } };
    assert.deepEqual(paths(schema, { a: "s", z: "не число" }), ["/z"]);
    ok(schema, { a: "s", z: 3 });
  });

  test("items, minItems, maxItems", () => {
    const schema = { type: "array", items: { type: "number" }, minItems: 1, maxItems: 2 };
    assert.deepEqual(paths(schema, []), [""]);
    assert.deepEqual(paths(schema, [1, 2, 3]), [""]);
    assert.deepEqual(paths(schema, [1, "x"]), ["/1"]);
    ok(schema, [1, 2]);
  });

  test("enum и const сравнивают по значению", () => {
    assert.deepEqual(paths({ enum: ["a", null] }, "b"), [""]);
    ok({ enum: ["a", null] }, null);
    assert.deepEqual(paths({ const: { x: 1 } }, { x: 2 }), [""]);
    ok({ const: { x: 1 } }, { x: 1 });
  });

  test("строки: minLength, maxLength, pattern; pattern не трогает не-строки", () => {
    const schema = { type: ["string", "null"], minLength: 2, maxLength: 3, pattern: "^[a-z]+$" };
    assert.deepEqual(paths(schema, "a"), [""]);
    assert.deepEqual(paths(schema, "abcd"), [""]);
    assert.deepEqual(paths(schema, "AB"), [""]);
    ok(schema, "abc");
    ok(schema, null);
  });

  test("format date-time: ISO-8601 со смещением или Z, мусор и «дата без времени» — нет", () => {
    const s = { type: "string", format: "date-time" };
    ok(s, "2026-11-28T10:11:12.345Z");
    ok(s, "2026-11-24T09:15:00+00:00");
    assert.deepEqual(paths(s, "2026-11-28"), [""]);
    assert.deepEqual(paths(s, "вчера"), [""]);
    assert.deepEqual(paths(s, "2026-13-45T99:00:00Z"), [""]);
  });

  test("minimum и maximum — включительно", () => {
    const s = { type: "number", minimum: 0, maximum: 100 };
    ok(s, 0);
    ok(s, 100);
    assert.deepEqual(paths(s, -0.1), [""]);
    assert.deepEqual(paths(s, 100.5), [""]);
  });

  test("propertyNames: ключи проверяются отдельной схемой, путь — на ключе", () => {
    const s = { type: "object", propertyNames: { pattern: "^clip-\\d+$" } };
    assert.deepEqual(paths(s, { "clip-01": 1, bad: 2 }), ["/bad"]);
  });

  test("$ref на корень и на $defs, allOf", () => {
    const s = {
      type: "object", properties: { next: { $ref: "#/$defs/n" }, again: { $ref: "#" } },
      $defs: { n: { type: "number" } },
      allOf: [{ required: ["next"] }],
    };
    assert.deepEqual(paths(s, {}), ["/next"]);
    assert.deepEqual(paths(s, { next: "x" }), ["/next"]);
    assert.deepEqual(paths(s, { next: 1, again: { next: "x" } }), ["/again/next"]);
    ok(s, { next: 1, again: { next: 2 } });
  });

  test("собирает все ошибки, а не первую", () => {
    const s = { type: "object", required: ["a", "b"], properties: { c: { type: "number" } } };
    assert.deepEqual(paths(s, { c: "x" }), ["/a", "/b", "/c"]);
  });

  // «проверено, чисто» и «проверить не смогли» должны выглядеть по-разному: ключевое слово,
  // которого валидатор не знает, не игнорируется молча, а отказывает — иначе схема с опечаткой пропускала бы всё.
  test("ключевое слово вне подмножества и опечатка в нём — отказ SchemaDefinitionError, а не «чисто»", () => {
    for (const bad of [{ oneOf: [{ type: "string" }] }, { requierd: ["a"] }, { type: "object", properties: { a: { not: {} } } }]) {
      assert.throws(() => validate(bad, {}), (e) => e instanceof SchemaDefinitionError && /не поддержан/.test(e.message), JSON.stringify(bad));
    }
    assert.throws(() => validate({ type: "strin" }, "x"), SchemaDefinitionError);
    assert.throws(() => validate({ $ref: "#/$defs/нет" }, "x"), SchemaDefinitionError);
    assert.throws(() => validate({ type: "string", format: "email" }, "x"), SchemaDefinitionError);
  });

  test("assertValid: SchemaError несёт код 2, имя файла и пути", () => {
    assert.throws(() => assertValid({ type: "object", required: ["a"] }, {}, "x.json"), (e) => {
      assert.ok(e instanceof SchemaError);
      assert.equal(e.exitCode, 2);
      assert.match(e.message, /x\.json/);
      assert.match(e.message, /\/a/);
      assert.equal(e.errors.length, 1);
      return true;
    });
  });

  test("в корневом package.json нет зависимостей — валидатор свой", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    for (const k of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      assert.deepEqual(Object.keys(pkg[k] ?? {}), [], k);
    }
  });
});

// ---- схемы -----------------------------------------------------------------------------------------

describe("config/schemas: схемы грузятся, их ключевые слова валидатор знает", () => {
  for (const name of ["segments", "verdicts", "sidecar"]) {
    test(name, () => {
      const s = loadSchema(name);
      assert.equal(typeof s.title, "string", "у схемы есть название");
      assert.doesNotThrow(() => validate(s, {}), SchemaDefinitionError);
    });
  }

  test("имя схемы — не путь: выйти из config/schemas нельзя", () => {
    assert.throws(() => loadSchema("../../package"), /имя схемы/);
  });
});

describe("segments.json: нынешние форматы проходят, битые — нет", () => {
  const clip = (extra = {}) => ({ start: 10, end: 40, title: "t", score: 70, ...extra });
  const good = (doc) => assert.deepEqual(check("segments", doc), [], JSON.stringify(doc).slice(0, 120));
  const badPaths = (doc) => check("segments", doc).map((e) => e.path);

  test("минимальный (то, что кладут тесты и ранние прогоны) и полный выход curate", () => {
    good({ clips: [clip()] });
    good({ clips: [] });
    good({
      source: "out/x/transcript.json", model: "reasoning", reprompt: "фокус на деньгах", video: "x.mp4", framesPool: "vision-pool",
      clips: [clip({
        hook: "крючок", rationale: "почему", hook_score: 75, flow_score: 90, payoff_score: 85, description: "d", tags: ["a", "b"],
        start_curated: 12.5, end_curated: 38, mid_start: false, mid_end: null,
        frames: { no_face: false, onscreen_text: true, speaker_x: [0.4, 0.45], looked: 3, of: 3 },
      })],
    });
  });

  test("клип без отметок кадров, с провалом зрения {error}, с пустыми текстами и score null — тоже формат", () => {
    good({ clips: [clip({ frames: { error: "ни один из 3 кадров не разобран" } }), clip({ title: null, hook: null, description: null, score: null })] });
  });

  test("битые: нет clips, нет end, start строкой, tags строкой, score строкой и вне 0–100, кадры не объектом", () => {
    assert.deepEqual(badPaths({}), ["/clips"]);
    assert.deepEqual(badPaths({ clips: {} }), ["/clips"]);
    assert.deepEqual(badPaths({ clips: [{ start: 1, title: "t" }] }), ["/clips/0/end"]);
    assert.deepEqual(badPaths({ clips: [clip({ start: "10" })] }), ["/clips/0/start"]);
    assert.deepEqual(badPaths({ clips: [clip({ start: -1 })] }), ["/clips/0/start"]);
    assert.deepEqual(badPaths({ clips: [clip({ tags: "a, b" })] }), ["/clips/0/tags"]);
    assert.deepEqual(badPaths({ clips: [clip({ tags: [1] })] }), ["/clips/0/tags/0"]);
    assert.deepEqual(badPaths({ clips: [clip({ score: "70" })] }), ["/clips/0/score"]);
    assert.deepEqual(badPaths({ clips: [clip({ score: 170 })] }), ["/clips/0/score"]);
    assert.deepEqual(badPaths({ clips: [clip({ frames: "лицо" })] }), ["/clips/0/frames"]);
    assert.deepEqual(badPaths({ clips: [clip({ frames: { speaker_x: "0.5" } })] }), ["/clips/0/frames/speaker_x"]);
  });
});

describe("verdicts.json: вердикт старого вида проходит", () => {
  const sha = "a".repeat(64);
  const good = (doc) => assert.deepEqual(check("verdicts", doc), [], JSON.stringify(doc));
  const badPaths = (doc) => check("verdicts", doc).map((e) => e.path);

  test("новый (sha256 + границы), прежний (size + границы), без отпечатка, без причины и времени", () => {
    good({ clips: {
      "clip-01": { verdict: "approve", reason: "", at: "2026-11-28T10:00:00.000Z", sha256: sha, start: 10, end: 40 },
      "clip-02": { verdict: "reject", reason: "слабый хук", at: "2026-08-20T10:00:00.000Z", size: 1048576, start: 0, end: 20 },
      "clip-03": { verdict: "approve" },
      "clip-04": { verdict: "approve", reason: "", at: "2026-07-12T16:22:34.951Z" },
      "clip-05": { verdict: "approve", sha256: null, start: null, end: null },
    } });
    good({ clips: {} });
  });

  test("битые: вердикт вне approve|reject, нет вердикта, clips массивом, ключ не clip-NN, sha256 числом, at не датой", () => {
    assert.deepEqual(badPaths({ clips: { "clip-01": { verdict: "maybe" } } }), ["/clips/clip-01/verdict"]);
    assert.deepEqual(badPaths({ clips: { "clip-01": { reason: "x" } } }), ["/clips/clip-01/verdict"]);
    assert.deepEqual(badPaths({ clips: [] }), ["/clips"]);
    assert.deepEqual(badPaths({}), ["/clips"]);
    assert.deepEqual(badPaths({ clips: { "клип-1": { verdict: "approve" } } }), ["/clips/клип-1"]);
    assert.deepEqual(badPaths({ clips: { "clip-01": { verdict: "approve", sha256: 12 } } }), ["/clips/clip-01/sha256"]);
    assert.deepEqual(badPaths({ clips: { "clip-01": { verdict: "approve", sha256: "не sha" } } }), ["/clips/clip-01/sha256"]);
    assert.deepEqual(badPaths({ clips: { "clip-01": { verdict: "approve", at: "вчера" } } }), ["/clips/clip-01/at"]);
  });
});

describe("sidecar: общее ядро + поля cut, чужие поля не запрещены", () => {
  const cutSidecar = (extra = {}) => ({
    title: "t", hook: "h", description: "d", tags: ["a"], score: 70, start: 1, end: 5, source: "/x/s.mp4", synthetic: false,
    layout: "crop", loudness: { target_lufs: -14, source_lufs: -40, lufs: -14.1, true_peak: -1.2, mode: "linear" }, ...extra,
  });

  test("sidecar cut (с crop_x и без, тихий исходник без звука) проходит и ядро, и вид clip", () => {
    for (const sc of [cutSidecar(), cutSidecar({ crop_x: 0.4 }), cutSidecar({ score: null, loudness: { target_lufs: -14, skipped: "no_audio" } })]) {
      assert.deepEqual(check("sidecar", sc), [], JSON.stringify(sc));
      assert.deepEqual(check("sidecar", sc, { def: "clip" }), [], JSON.stringify(sc));
    }
  });

  test("sidecar других станций (промо, обложка, B-roll, иллюстрация, анимация, 3D) — ядро их не запрещает", () => {
    const others = [
      { kind: "promo", engine: "remotion", synthetic: true, props: { hook: ["a", "b"] }, at: "2026-11-01T10:00:00Z" },
      { kind: "thumbnail", engine: "remotion", synthetic: true, title: "Заголовок", bg: null },
      { n: 1, prompt: "lake", license: "x", synthetic: true, seconds: 5 },
      { n: 3, prompt: "p", seed: 7, size: "1024x576", engine: "local-image-model", license: "Apache-2.0", synthetic: true, at: "2026-11-20T10:00:00.000Z" },
      { n: 2, frames: 97, synthetic: true, seconds: 4.04, license: "LTX-2 Community License — output marked AI-generated" },
      { synthetic: true, synthetic_basis: "код-рендер по сценарию, написанному ИИ-агентом", scene_sha256: "ab", render: { wall_s: 120 } },
      { title: "клип A", synthetic: false }, // как у cli-seam
    ];
    for (const sc of others) assert.deepEqual(check("sidecar", sc), [], JSON.stringify(sc));
  });

  test("битые: нет synthetic, synthetic строкой, tags строкой, layout не из списка, цель громкости не числом", () => {
    const bad = (sc, def) => check("sidecar", sc, def ? { def } : {}).map((e) => e.path);
    assert.deepEqual(bad({ title: "t" }), ["/synthetic"]);
    assert.deepEqual(bad(cutSidecar({ synthetic: "false" })), ["/synthetic"]);
    assert.deepEqual(bad(cutSidecar({ tags: "a" })), ["/tags"]);
    assert.deepEqual(bad(cutSidecar({ layout: "wide" })), ["/layout"]);
    assert.deepEqual(bad(cutSidecar({ loudness: { target_lufs: "-14" } })), ["/loudness/target_lufs"]);
    assert.deepEqual(bad(cutSidecar({ loudness: { target_lufs: -14, mode: "auto" } })), ["/loudness/mode"]);
    assert.deepEqual(bad(cutSidecar({ crop_x: 1.4 })), ["/crop_x"]);
  });

  test("вид clip требует поля cut, ядро — нет", () => {
    const { start, end, loudness, ...rest } = cutSidecar();
    assert.deepEqual(check("sidecar", rest), []);
    assert.deepEqual(check("sidecar", rest, { def: "clip" }).map((e) => e.path).sort(), ["/end", "/loudness", "/start"]);
  });
});

// ---- станции: битая фикстура роняет станцию кодом 2 ------------------------------------------------

// Подмена fetch в процессе станции: шаги отдаются по очереди, каждый вызов оставляет след FAKE_FETCH в stderr —
// станция, которой следа нет, до сети не дошла (как в tests/exit-codes.test.mjs).
const PRELOAD = `
const steps = JSON.parse(process.env.VF_FAKE_FETCH || "[]");
let i = 0;
globalThis.fetch = async (url, init = {}) => {
  const s = steps[Math.min(i++, steps.length - 1)] ?? { status: 599 };
  process.stderr.write("FAKE_FETCH " + (init.method ?? "GET") + " " + url + "\\n");
  return new Response(JSON.stringify(s.body ?? {}), { status: s.status ?? 200 });
};
`;

describe("curate пишет segments.json по схеме", () => {
  let dir, preload;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "vf-schema-curate-"));
    writeFileSync(join(dir, "fake-fetch.mjs"), PRELOAD);
    preload = pathToFileURL(join(dir, "fake-fetch.mjs")).href;
    writeFileSync(join(dir, "v.mp4"), "не видео: до ffmpeg станция не дойдёт");
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  const answer = (clips) => ({ body: { choices: [{ message: { content: JSON.stringify({ clips }) } }] } });
  const goodClip = { start: 0, end: 20, title: "t", hook: "h", rationale: "r", hook_score: 60, flow_score: 60, payoff_score: 60, score: 60, description: "d", tags: ["a", "b"] };
  const run = (name, steps, args = []) => {
    const d = join(dir, name);
    mkdirSync(d, { recursive: true });
    // 15 слов за 30 с = 30 сл/мин: не меньше порога «речи нет», отбор доходит до модели
    writeFileSync(join(d, "transcript.json"), JSON.stringify({ segments: [
      { start: 0, end: 10, text: "Первая фраза записи с достаточным числом слов." }, { start: 10, end: 30, text: "Вторая фраза, длиннее первой и тоже со словами." },
    ] }));
    const r = spawnSync(process.execPath, ["--import", preload, join(ROOT, "scripts", "curate.mjs"), join(d, "transcript.json"), ...args], {
      cwd: ROOT, encoding: "utf8", timeout: 60_000,
      env: { ...process.env, GATEWAY_API_KEY: "test-key", GATEWAY_URL: "http://127.0.0.1:9/v1", VF_FAKE_FETCH: JSON.stringify(steps) },
    });
    return { d, status: r.status, out: r.stdout ?? "", err: r.stderr ?? "", all: `${r.stdout ?? ""}${r.stderr ?? ""}`, seg: join(d, "segments.json") };
  };

  test("годный ответ куратора: rc 0, segments.json проходит схему (в нём отметки границ фразы)", () => {
    const r = run("good", [answer([goodClip])]);
    assert.match(r.err, /FAKE_FETCH /, r.all);
    assert.equal(r.status, 0, r.all);
    const doc = JSON.parse(readFileSync(r.seg, "utf8"));
    assert.deepEqual(check("segments", doc), []);
    assert.equal(doc.clips.length, 1);
    assert.ok("mid_start" in doc.clips[0] && "mid_end" in doc.clips[0], "стенд видит поля, которые curate дописывает после отбора");
  });

  test("ответ куратора с tags строкой — rc 2, путь назван, segments.json не записан", () => {
    const r = run("bad-tags", [answer([{ ...goodClip, tags: "a, b" }])]);
    assert.match(r.err, /FAKE_FETCH /, `до подменённой сети станция не дошла:\n${r.all.slice(0, 400)}`);
    assert.equal(r.status, 2, r.all);
    assert.match(r.err, /segments\.json/);
    assert.match(r.err, /\/clips\/0\/tags/);
    assert.ok(!existsSync(r.seg), "битый segments.json не должен лечь на диск");
  });

  test("--reprompt с битым ответом: прежний segments.json на месте, откат segments.prev.json не затёрт", () => {
    const first = run("reprompt", [answer([goodClip])]);
    assert.equal(first.status, 0, first.all);
    const before = readFileSync(first.seg, "utf8");
    const r = spawnSync(process.execPath, ["--import", preload, join(ROOT, "scripts", "curate.mjs"), join(first.d, "transcript.json"), "--reprompt", "короче"], {
      cwd: ROOT, encoding: "utf8", timeout: 60_000,
      env: { ...process.env, GATEWAY_API_KEY: "test-key", GATEWAY_URL: "http://127.0.0.1:9/v1", VF_FAKE_FETCH: JSON.stringify([answer([{ ...goodClip, hook_score: "много" }])]) },
    });
    assert.equal(r.status, 2, `${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /\/clips\/0\/hook_score/);
    assert.equal(readFileSync(first.seg, "utf8"), before, "прежний segments.json перезаписан негодным");
    assert.ok(!existsSync(join(first.d, "segments.prev.json")), "откат не должен появиться раньше годной записи");
  });

  test("--frames-only над битым segments.json: rc 2 ДО кадров и сети, файл не тронут", () => {
    const d = join(dir, "frames-only");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "transcript.json"), JSON.stringify({ segments: [{ start: 0, end: 8, text: "x" }] }));
    const broken = JSON.stringify({ clips: [{ start: "0", end: 4, title: "a", score: 60 }] });
    writeFileSync(join(d, "segments.json"), broken);
    const r = spawnSync(process.execPath, ["--import", preload, join(ROOT, "scripts", "curate.mjs"), join(d, "transcript.json"), "--frames-only", "--video", join(dir, "v.mp4")], {
      cwd: ROOT, encoding: "utf8", timeout: 60_000,
      env: { ...process.env, GATEWAY_API_KEY: "test-key", GATEWAY_URL: "http://127.0.0.1:9/v1", VF_FAKE_FETCH: "[]" },
    });
    assert.equal(r.status, 2, `${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /\/clips\/0\/start/);
    assert.doesNotMatch(r.stderr, /FAKE_FETCH/, "станция пошла в сеть, не проверив вход");
    assert.equal(readFileSync(join(d, "segments.json"), "utf8"), broken);
    assert.ok(!existsSync(join(d, "segments.prev.json")));
  });
});

// ---- смотровая: вердикты по схеме ------------------------------------------------------------------

describe("смотровая пишет и читает вердикты по схеме", () => {
  const SERVER = join(ROOT, "scripts", "review-server.mjs");
  const LAUNCH = /смотровая: http:\/\/localhost:(\d+)/;
  let root;
  before(() => { root = mkdtempSync(join(tmpdir(), "vf-schema-review-")); });
  after(() => rmSync(root, { recursive: true, force: true }));

  /** Каталог out/ с одним прогоном; segments/verdicts — строки (чтобы подложить и битый JSON). */
  function makeOut(name, { segments, verdicts } = {}) {
    const out = join(root, name);
    mkdirSync(join(out, "run1", "clips"), { recursive: true });
    writeFileSync(join(out, "run1", "segments.json"), segments ?? JSON.stringify({ clips: [{ start: 10, end: 40, title: "t", score: 70 }] }));
    writeFileSync(join(out, "run1", "clips", "clip-01.mp4"), Buffer.alloc(100, 1));
    if (verdicts !== undefined) writeFileSync(join(out, "run1", "verdicts.json"), verdicts);
    return out;
  }
  const verdictsOf = (out) => join(out, "run1", "verdicts.json");

  /** Смотровая «до выхода»: станция, которая не проверила вход, поднялась бы и повисла до таймаута. */
  const runToExit = (out) => spawnSync(process.execPath, [SERVER], {
    cwd: ROOT, encoding: "utf8", timeout: 15_000, env: { ...process.env, REVIEW_PORT: "0", REVIEW_OUT: out },
  });

  function startServer(out) {
    const child = spawn(process.execPath, [SERVER], { env: { ...process.env, REVIEW_PORT: "0", REVIEW_OUT: out }, stdio: ["ignore", "pipe", "pipe"] });
    const exited = new Promise((ok) => child.once("exit", (code, signal) => ok({ code, signal })));
    let stdout = "", stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    return new Promise((ok, no) => {
      const timer = setTimeout(() => no(new Error(`смотровая не поднялась за 10 с:\n${stdout}${stderr}`)), 10_000);
      child.stdout.on("data", (d) => {
        stdout += d;
        const m = stdout.match(LAUNCH);
        if (m) { clearTimeout(timer); ok({ child, exited, base: `http://127.0.0.1:${m[1]}`, stderr: () => stderr }); }
      });
      exited.then(({ code }) => { clearTimeout(timer); no(new Error(`смотровая вышла с ${code} до строки запуска:\n${stderr}`)); });
    });
  }
  const stop = async (s) => {
    if (!s) return;
    if (s.child.exitCode === null && s.child.signalCode === null) s.child.kill();
    await s.exited;
  };
  const post = (base, body) => fetch(`${base}/api/verdict`, {
    method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
    signal: AbortSignal.timeout(15_000),
  });

  test("битый verdicts.json на диске (вердикт вне approve|reject) — смотровая не встаёт, rc 2, файл и путь названы", () => {
    const out = makeOut("bad-verdict", { verdicts: JSON.stringify({ clips: { "clip-01": { verdict: "maybe" } } }) });
    const r = runToExit(out);
    assert.equal(r.status, 2, `${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /verdicts\.json/);
    assert.match(r.stderr, /\/clips\/clip-01\/verdict/);
    assert.doesNotMatch(r.stdout, LAUNCH, "строка запуска напечатана до проверки");
  });

  test("битый segments.json (start строкой) и segments.json не JSON — rc 2", () => {
    for (const [name, segments] of [["bad-seg", JSON.stringify({ clips: [{ start: "10", end: 40, title: "t" }] })], ["trunc-seg", '{"clips": [{"start": 1']]) {
      const r = runToExit(makeOut(name, { segments }));
      assert.equal(r.status, 2, `${name}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /segments\.json/);
    }
  });

  test("вердикты старого вида (size, без отпечатка) и новые — смотровая встаёт и отдаёт страницу", async () => {
    const out = makeOut("old-formats", { verdicts: JSON.stringify({ clips: {
      "clip-01": { verdict: "approve", reason: "", at: "2026-08-01T10:00:00.000Z", size: 100, start: 10, end: 40 },
      "clip-02": { verdict: "approve" },
    } }) });
    let s;
    try {
      s = await startServer(out);
      const r = await fetch(`${s.base}/run/run1`, { signal: AbortSignal.timeout(10_000) });
      assert.equal(r.status, 200, s.stderr());
    } finally { await stop(s); }
  });

  test("запись вердикта идёт по схеме: годный вердикт ложится и проходит её, битый verdicts.json после старта — 500, файл не тронут, процесс жив", async () => {
    const out = makeOut("live", {});
    let s;
    try {
      s = await startServer(out);
      const ok = await post(s.base, { run: "run1", clip: "clip-01", verdict: "approve" });
      assert.equal(ok.status, 200, s.stderr());
      const written = JSON.parse(readFileSync(verdictsOf(out), "utf8"));
      assert.deepEqual(check("verdicts", written), []);
      assert.equal(written.clips["clip-01"].verdict, "approve");
      assert.match(written.clips["clip-01"].sha256, /^[0-9a-f]{64}$/);

      // кто-то испортил соседний вердикт под работающей смотровой: JSON тот же, форма — нет. Дописывать в такой
      // файл нельзя: новая запись ложилась бы рядом с негодной, и владелец решал бы поверх мусора
      const broken = JSON.stringify({ clips: { "clip-01": written.clips["clip-01"], "clip-02": { verdict: "maybe" } } });
      writeFileSync(verdictsOf(out), broken);
      const r = await post(s.base, { run: "run1", clip: "clip-01", verdict: "reject", reason: "x" });
      assert.equal(r.status, 500);
      assert.match(await r.text(), /\/clips\/clip-02\/verdict/);
      assert.equal(readFileSync(verdictsOf(out), "utf8"), broken, "битый verdicts.json перезаписан поверх");
      assert.equal(s.child.exitCode, null, "смотровая умерла от одного запроса");
    } finally { await stop(s); }
  });
});

describe("readJsonChecked", () => {
  let dir;
  before(() => { dir = mkdtempSync(join(tmpdir(), "vf-schema-read-")); });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test("годный файл — объект; не JSON и не по схеме — SchemaError (код 2) с именем файла", () => {
    const good = join(dir, "g.json"), junk = join(dir, "j.json"), wrong = join(dir, "w.json");
    writeFileSync(good, JSON.stringify({ clips: [] }));
    writeFileSync(junk, "{ not json");
    writeFileSync(wrong, JSON.stringify({ clips: "x" }));
    assert.deepEqual(readJsonChecked(good, "segments"), { clips: [] });
    for (const f of [junk, wrong]) {
      assert.throws(() => readJsonChecked(f, "segments"), (e) => e instanceof SchemaError && e.exitCode === 2 && e.message.includes(f), f);
    }
  });

  test("нет файла — исключение ФС как есть, а не «не по схеме»", () => {
    assert.throws(() => readJsonChecked(join(dir, "нет.json"), "segments"), (e) => e.code === "ENOENT");
  });
});
