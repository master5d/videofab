// verdicts.test.mjs — замечания {t, text} к клипам: дверь scripts/lib/verdicts.mjs, схема verdicts и
// станции, которые замечания только читают и печатают (curate --reprompt, cut). Замечание — задача агенту: станок его
// не исполняет, поэтому тесты проверяют и «напечатано», и «в модель не ушло».
// Смотровая через живой сервер — tests/review-server.test.mjs. Без сети: гейтвей — loopback-подмена.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { needTool } from "./helpers/need-tool.mjs";
import { check, SchemaError } from "../scripts/lib/schema.mjs";
import {
  addNote, addNotes, readNotes, readAllNotes, parseNote, noteLine, noteReport, NoteError, NOTE_TEXT_MAX,
} from "../scripts/lib/verdicts.mjs";
import { startGateway, runCurate, clip } from "./fixtures/contract/curate/fake-gateway.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CUT = join(ROOT, "scripts", "cut.mjs");
const DOOR_URL = pathToFileURL(join(ROOT, "scripts", "lib", "verdicts.mjs")).href;
const noFfmpeg = needTool("ffmpeg") || needTool("ffprobe");

let TMP;
before(() => { TMP = mkdtempSync(join(tmpdir(), "vf-verdicts-")); });
after(() => { rmSync(TMP, { recursive: true, force: true }); });

let seq = 0;
/** Свой каталог на тест: verdicts.json внутри. */
const fresh = (name) => {
  const dir = join(TMP, `${name}-${seq++}`);
  mkdirSync(dir, { recursive: true });
  return { dir, file: join(dir, "verdicts.json") };
};
const load = (file) => JSON.parse(readFileSync(file, "utf8"));
const sha = "a".repeat(64);

describe("lib/verdicts — вход замечания {t, text}", () => {
  test("годные: только text; t = 0; пробелы по краям снимаются; t: null = таймкода нет", () => {
    assert.deepEqual(parseNote({ text: "обрезан звук" }), { text: "обрезан звук" });
    assert.deepEqual(parseNote({ t: 0, text: "  с самого начала  " }), { t: 0, text: "с самого начала" });
    assert.deepEqual(parseNote({ t: 12.5, text: "тут" }), { t: 12.5, text: "тут" });
    assert.deepEqual(parseNote({ t: null, text: "без таймкода" }), { text: "без таймкода" });
    assert.ok(!("t" in parseNote({ text: "x" })), "ключа t нет, а не t: undefined");
  });

  test("негодные: не объект, нет text, пустой или пробельный text, text не строкой, t не число или отрицательный, чужое поле", () => {
    const bad = [
      null, undefined, [], "строка", 5, {}, { text: "" }, { text: "   " }, { text: 5 }, { t: 1 },
      { t: -1, text: "x" }, { t: "1", text: "x" }, { t: Number.NaN, text: "x" }, { t: Infinity, text: "x" },
      { text: "x", extra: 1 }, { text: "x", at: "2026-11-28T10:00:00.000Z" }, { text: "я".repeat(NOTE_TEXT_MAX + 1) },
    ];
    for (const raw of bad) assert.throws(() => parseNote(raw), NoteError, `принято негодное замечание: ${JSON.stringify(raw)}`);
    assert.doesNotThrow(() => parseNote({ text: "я".repeat(NOTE_TEXT_MAX) }), "ровно предел — можно");
  });
});

describe("lib/verdicts — запись и чтение через дверь", () => {
  test("первое замечание создаёт verdicts.json по схеме: notes[clip] = [{t, text, at}], клипов-вердиктов не появляется", () => {
    const { file } = fresh("create");
    const stored = addNote(file, "clip-01", { t: 12.5, text: "обрезан звук" });
    const doc = load(file);
    assert.deepEqual(doc.clips, {}, "замечание — не вердикт: записи клипа с approve/reject оно не заводит");
    assert.equal(doc.notes["clip-01"].length, 1);
    const n = doc.notes["clip-01"][0];
    assert.equal(n.t, 12.5);
    assert.equal(n.text, "обрезан звук");
    assert.ok(Number.isFinite(Date.parse(n.at)) && n.at.endsWith("Z"), `время записи: ${n.at}`);
    assert.deepEqual(stored, n, "дверь возвращает то, что легло на диск");
    assert.deepEqual(check("verdicts", doc), []);
  });

  test("замечание без таймкода допустимо: ключа t в файле нет", () => {
    const { file } = fresh("no-t");
    addNote(file, "clip-02", { text: "хук слабый" });
    const n = load(file).notes["clip-02"][0];
    assert.equal(n.text, "хук слабый");
    assert.ok(!("t" in n), JSON.stringify(n));
    assert.deepEqual(readNotes(file, "clip-02").map((x) => x.text), ["хук слабый"]);
  });

  test("замечания копятся по порядку записи, у каждого клипа свои; пачка пишется одним замком", () => {
    const { file } = fresh("order");
    addNote(file, "clip-01", { text: "первое" });
    addNotes(file, "clip-02", [{ t: 3, text: "из пачки 1" }, { text: "из пачки 2" }]);
    addNote(file, "clip-01", { t: 7, text: "второе" });
    assert.deepEqual(readNotes(file, "clip-01").map((n) => n.text), ["первое", "второе"]);
    assert.deepEqual(readNotes(file, "clip-02").map((n) => n.text), ["из пачки 1", "из пачки 2"]);
    assert.deepEqual(readNotes(file, "clip-03"), []);
    assert.deepEqual(Object.keys(readAllNotes(file)).sort(), ["clip-01", "clip-02"]);
  });

  test("слияние по ключу: вердикты, history и поля старого формата стоят как были, байт в байт по clips", () => {
    const { file } = fresh("merge");
    const clips = {
      "clip-01": {
        verdict: "reject", reason: "слабый хук", at: "2026-11-28T10:00:02.000Z", sha256: sha, start: 10, end: 40,
        history: [
          { verdict: "approve", reason: "", at: "2026-11-28T10:00:01.000Z", sha256: sha, start: 10, end: 40 },
          { verdict: "reject", reason: "слабый хук", at: "2026-11-28T10:00:02.000Z", sha256: sha, start: 10, end: 40 },
        ],
      },
      "clip-02": { verdict: "approve", reason: "давний", at: "2026-08-20T10:00:00.000Z", size: 100, start: 130, end: 160 },
    };
    writeFileSync(file, JSON.stringify({ clips }));
    addNote(file, "clip-01", { t: 5, text: "после вердикта" });
    addNote(file, "clip-03", { text: "клип без вердикта" });
    const doc = load(file);
    assert.deepEqual(doc.clips, clips, "замечания не стирают ни history, ни поля вердикта");
    assert.deepEqual(readNotes(file, "clip-03").map((n) => n.text), ["клип без вердикта"]);
    assert.deepEqual(check("verdicts", doc), []);
  });

  test("негодное замечание или клип — отказ ДО файла: verdicts.json не создаётся, замка рядом нет", () => {
    const { dir, file } = fresh("refuse");
    assert.throws(() => addNote(file, "clip-01", { text: "   " }), NoteError);
    assert.throws(() => addNote(file, "clip-01", { t: -3, text: "x" }), NoteError);
    assert.throws(() => addNotes(file, "clip-01", [{ text: "годное" }, { text: "" }]), NoteError, "одно негодное — вся пачка не пишется");
    assert.throws(() => addNote(file, "первый", { text: "x" }), NoteError, "клип — только clip-N");
    assert.throws(() => addNote(file, "clip-1/../x", { text: "x" }), NoteError);
    assert.deepEqual(readdirSync(dir), [], "ни файла, ни замка, ни временных");
  });

  test("битый файл на диске не трогается: не JSON и не по схеме — отказ, байты прежние", () => {
    for (const [name, body] of [["junk", "{не json"], ["schema", JSON.stringify({ clips: { "clip-01": { verdict: "maybe" } } })]]) {
      const { file } = fresh(`broken-${name}`);
      writeFileSync(file, body);
      assert.throws(() => addNote(file, "clip-01", { text: "x" }), (e) => e instanceof Error && /verdicts\.json/.test(e.message), name);
      assert.equal(readFileSync(file, "utf8"), body, `${name}: файл тронут`);
      assert.throws(() => readNotes(file, "clip-01"), /verdicts\.json/, `${name}: читатель молча отдал пусто`);
    }
  });

  test("читатель видит замечание, дописанное чужой рукой, при каждом чтении; копию мутировать нельзя", () => {
    const { file } = fresh("fresh");
    assert.deepEqual(readNotes(file, "clip-01"), [], "файла нет — замечаний нет");
    writeFileSync(file, JSON.stringify({ clips: {}, notes: { "clip-01": [{ text: "рукой" }] } }));
    const first = readNotes(file, "clip-01");
    assert.deepEqual(first, [{ text: "рукой" }]);
    first[0].text = "испорчено";
    assert.equal(readNotes(file, "clip-01")[0].text, "рукой");
    writeFileSync(file, JSON.stringify({ clips: {}, notes: { "clip-01": [{ text: "рукой" }, { text: "ещё" }] } }));
    assert.equal(readNotes(file, "clip-01").length, 2);
  });

  test("два процесса пишут замечания в один файл разом — ни одно не потеряно (замок и свежее чтение)", async () => {
    const { file } = fresh("race");
    const code = `import { addNote } from ${JSON.stringify(DOOR_URL)}; const [file, tag] = process.argv.slice(1);`
      + " for (let i = 0; i < 6; i++) addNote(file, 'clip-01', { text: `${tag}-${i}` });";
    const run = (tag) => new Promise((ok, no) => {
      const c = spawn(process.execPath, ["--input-type=module", "-e", code, file, tag], { stdio: ["ignore", "pipe", "pipe"] });
      let err = "";
      c.stderr.on("data", (d) => { err += d; });
      c.on("exit", (status) => (status === 0 ? ok() : no(new Error(`${tag}: rc ${status}\n${err}`))));
    });
    await Promise.all([run("a"), run("b")]);
    const texts = readNotes(file, "clip-01").map((n) => n.text).sort();
    assert.equal(texts.length, 12, texts.join(","));
    assert.deepEqual(check("verdicts", load(file)), []);
  });
});

describe("схема verdicts описывает замечания", () => {
  const paths = (doc) => check("verdicts", doc).map((e) => e.path);
  const doc = (notes) => ({ clips: {}, notes });
  const at = "2026-11-28T10:00:00.000Z";

  test("годные: с таймкодом, без, t: null, пустой список, рядом с вердиктами и историей", () => {
    assert.deepEqual(check("verdicts", doc({ "clip-01": [{ t: 1.5, text: "тут", at }, { text: "без таймкода", at }, { t: null, text: "x" }], "clip-02": [] })), []);
    assert.deepEqual(check("verdicts", { clips: { "clip-01": { verdict: "approve", history: [{ verdict: "approve" }] } }, notes: { "clip-01": [{ text: "x" }] } }), []);
    assert.deepEqual(check("verdicts", { clips: {} }), [], "файл прежнего вида без notes остаётся годным");
  });

  test("негодные: notes не объект, ключ не clip-N, список не массив, нет text, пустой text, t отрицательный или строкой, at не датой", () => {
    assert.deepEqual(paths(doc([])), ["/notes"]);
    assert.deepEqual(paths(doc({ "клип-1": [] })), ["/notes/клип-1"]);
    assert.deepEqual(paths(doc({ "clip-01": "замечание" })), ["/notes/clip-01"]);
    assert.deepEqual(paths(doc({ "clip-01": [{ t: 1 }] })), ["/notes/clip-01/0/text"]);
    assert.deepEqual(paths(doc({ "clip-01": [{ text: "" }] })), ["/notes/clip-01/0/text"]);
    assert.deepEqual(paths(doc({ "clip-01": [{ text: "  \n " }] })), ["/notes/clip-01/0/text"]);
    assert.deepEqual(paths(doc({ "clip-01": [{ text: "x", t: -1 }] })), ["/notes/clip-01/0/t"]);
    assert.deepEqual(paths(doc({ "clip-01": [{ text: "x", t: "1" }] })), ["/notes/clip-01/0/t"]);
    assert.deepEqual(paths(doc({ "clip-01": [{ text: "x", at: "вчера" }] })), ["/notes/clip-01/0/at"]);
  });
});

describe("печать замечаний станциями: строка на замечание", () => {
  test("noteLine: клип, границы клипа, таймкод и текст в одну строку; без таймкода — без t=", () => {
    assert.equal(noteLine("clip-02", { t: 12.5, text: "обрезан звук" }, { start: 30, end: 60 }), "замечание clip-02 [30–60 с] t=12.5 с: обрезан звук");
    assert.equal(noteLine("clip-02", { text: "хук слабый" }), "замечание clip-02: хук слабый");
    assert.equal(noteLine("clip-01", { t: 0, text: "первая\nвторая\t  третья" }), "замечание clip-01 t=0 с: первая вторая третья", "перевод строки не рвёт строку печати");
  });

  test("noteReport: порядок по номерам клипов, фильтр only, нет файла — чисто без ошибки, битый файл — ошибка словами, а не исключение", () => {
    const { file } = fresh("report");
    assert.deepEqual(noteReport(file), { lines: [], byClip: new Map(), count: 0, error: null });
    addNote(file, "clip-10", { text: "десятый" });
    addNote(file, "clip-02", { t: 1, text: "второй" });
    const r = noteReport(file, { clips: [{ start: 0, end: 20 }, { start: 30, end: 50 }] });
    assert.deepEqual(r.lines, ["замечание clip-02 [30–50 с] t=1 с: второй", "замечание clip-10: десятый"]);
    assert.equal(r.count, 2);
    assert.deepEqual(r.byClip.get("clip-02"), [r.lines[0]]);
    assert.deepEqual(noteReport(file, { only: new Set(["clip-10"]) }).lines, ["замечание clip-10: десятый"]);
    writeFileSync(file, "{не json");
    const bad = noteReport(file);
    assert.equal(bad.count, 0);
    assert.match(bad.error, /verdicts\.json/);
  });
});

// ── станции: curate --reprompt и cut читают замечания и печатают, в модель и в ffmpeg они не идут ──────────────────
describe("curate --reprompt печатает замечания к прежней выдаче", () => {
  let gw, answer;
  const NOTE_A = "обрезан звук на слове «деньги»";
  const NOTE_B = "хук слабый, начать с цифры";
  const prepare = (name) => {
    const { dir, file } = fresh(name);
    // 60 с речи, точка в конце каждой из десяти строк: хватает и порогу речи, и границам фразы
    const lines = Array.from({ length: 10 }, (_, i) => ({ start: i * 6, end: (i + 1) * 6, text: `Строка ${i + 1} про тему записи и ещё несколько слов для объёма.` }));
    writeFileSync(join(dir, "transcript.json"), JSON.stringify({ segments: lines }));
    // прежняя выдача: на неё ссылаются замечания (номер клипа = позиция в segments.json)
    writeFileSync(join(dir, "segments.json"), JSON.stringify({ clips: [clip(0, 30, 80, { title: "первый" }), clip(30, 60, 70, { title: "второй" })] }));
    return { dir, file, transcript: join(dir, "transcript.json") };
  };
  const curate = (t, args) => runCurate([t.transcript, ...args], { gatewayUrl: gw.url });

  before(async () => { gw = await startGateway(() => answer); });
  after(async () => { await gw.close(); });

  test("--reprompt --dry-run: каждое замечание — своя строка в stdout, у клипа его границы; модель не вызвана", async () => {
    const t = prepare("curate-dry");
    addNote(t.file, "clip-02", { t: 12.5, text: NOTE_A });
    addNote(t.file, "clip-02", { text: NOTE_B });
    const before = gw.requests.length;
    const r = await curate(t, ["--reprompt", "про деньги", "--dry-run"]);
    assert.equal(r.status, 0, r.out);
    const got = r.stdout.split(/\r?\n/).filter((l) => l.startsWith("замечание "));
    assert.deepEqual(got, [
      `замечание clip-02 [30–60 с] t=12.5 с: ${NOTE_A}`,
      `замечание clip-02 [30–60 с]: ${NOTE_B}`,
    ]);
    assert.match(r.stdout, /план отбора/, "план отбора по-прежнему печатается");
    assert.equal(gw.requests.length, before, "--dry-run: запросов 0");
    assert.equal(JSON.parse(readFileSync(join(t.dir, "segments.json"), "utf8")).clips.length, 2, "прежняя выдача не тронута");
  });

  test("настоящий --reprompt: замечания напечатаны, но в промпт модели НЕ вшиты — станок их не исполняет", async () => {
    const t = prepare("curate-real");
    addNote(t.file, "clip-01", { t: 4, text: NOTE_A });
    answer = { clips: [clip(0, 30, 85, { title: "новый" })] };
    const before = gw.requests.length;
    const r = await curate(t, ["--reprompt", "про деньги"]);
    assert.equal(r.status, 0, r.out);
    assert.ok(r.stdout.split(/\r?\n/).includes(`замечание clip-01 [0–30 с] t=4 с: ${NOTE_A}`), r.stdout);
    const asked = gw.requests.slice(before);
    assert.equal(asked.length, 1);
    assert.ok(!asked[0].prompt.includes(NOTE_A), "текст замечания ушёл в модель: станок исполняет то, что должен лишь прочитать");
    assert.ok(asked[0].prompt.includes("про деньги"), "директива владельца в промпте, как прежде");
    assert.deepEqual(load(t.file).notes["clip-01"].map((n) => n.text), [NOTE_A], "замечание после перекурации на месте: закрывает его владелец, не станок");
  });

  test("без --reprompt замечания к прежней выдаче не печатаются; нет verdicts.json — молча и без WARN", async () => {
    const t = prepare("curate-plain");
    addNote(t.file, "clip-01", { text: NOTE_A });
    answer = { clips: [clip(0, 30, 80)] };
    const r = await curate(t, []);
    assert.equal(r.status, 0, r.out);
    assert.ok(!r.out.includes("замечание"), r.out);
    const none = prepare("curate-none");
    const r2 = await curate(none, ["--reprompt", "x", "--dry-run"]);
    assert.equal(r2.status, 0, r2.out);
    assert.ok(!/замечани/i.test(r2.out), `замечаний нет — станция молчит: ${r2.out}`);
  });

  test("verdicts.json не прочитался — громкий WARN в stderr, отбор идёт (проверено и «не смогли проверить» не одно и то же)", async () => {
    const t = prepare("curate-broken");
    writeFileSync(t.file, "{не json");
    const r = await curate(t, ["--reprompt", "x", "--dry-run"]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stderr, /WARN замечания не прочитаны.*verdicts\.json/);
    assert.ok(!r.stdout.includes("замечание "), "строк замечаний нет: читать было нечего");
  });
});

describe("cut печатает замечания клипа, рендер от них не меняется", { skip: noFfmpeg }, () => {
  let dir, seg, src;
  const NOTE = "в кадре лишний человек справа";
  const run = (args) => {
    const r = spawnSync(process.execPath, [CUT, seg, src, ...args], { cwd: ROOT, encoding: "utf8", timeout: 120_000 });
    return { ...r, lines: (r.stdout ?? "").split(/\r?\n/) };
  };

  before(() => {
    ({ dir } = fresh("cut"));
    src = join(dir, "source.mp4");
    const mk = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=duration=5:size=320x180:rate=25", "-c:v", "libx264", "-pix_fmt", "yuv420p", src], { encoding: "utf8", timeout: 60_000 });
    assert.equal(mk.status, 0, mk.stderr);
    seg = join(dir, "segments.json");
    writeFileSync(seg, JSON.stringify({ clips: [
      { start: 1, end: 3, title: "первый", hook: "крючок", score: 90 },
      { start: 0.5, end: 4, title: "второй", hook: "другой", score: 80 },
    ] }));
  });

  test("--dry-run: замечание стоит строкой под заголовком СВОЕГО клипа; остальной план тот же, что без замечаний", () => {
    const clean = run(["--dry-run"]);
    assert.equal(clean.status, 0, clean.stderr);
    assert.ok(!clean.stdout.includes("замечание "), "замечаний нет — строк нет");
    addNote(join(dir, "verdicts.json"), "clip-02", { t: 1.5, text: NOTE });
    addNote(join(dir, "verdicts.json"), "clip-02", { text: "и звук тише обычного" });
    const noted = run(["--dry-run"]);
    assert.equal(noted.status, 0, noted.stderr);
    const at = noted.lines.findIndex((l) => l.startsWith("замечание "));
    assert.ok(at > 0, noted.stdout);
    assert.match(noted.lines[at - 1], /^clip-02 \[/, "замечание — под заголовком клипа clip-02, не clip-01");
    assert.equal(noted.lines[at], `замечание clip-02 [0.5–4 с] t=1.5 с: ${NOTE}`);
    assert.equal(noted.lines[at + 1], "замечание clip-02 [0.5–4 с]: и звук тише обычного");
    assert.equal(noted.lines.filter((l) => l.startsWith("замечание ")).length, 2);
    const strip = (lines) => lines.filter((l) => !l.startsWith("замечание ")).join("\n");
    assert.equal(strip(noted.lines), strip(clean.lines), "замечание не меняет ни титры, ни аргументы ffmpeg: станок его не исполняет");
    assert.ok(!existsSync(join(dir, "clips")), "--dry-run ничего не записал");
  });

  test("verdicts.json не прочитался — WARN в stderr, план печатается, rc 0", () => {
    const stash = readFileSync(join(dir, "verdicts.json"), "utf8");
    try {
      writeFileSync(join(dir, "verdicts.json"), "{не json");
      const r = run(["--dry-run"]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stderr, /WARN замечания не прочитаны.*verdicts\.json/);
      assert.match(r.stdout, /\[dry-run\] рендер не выполнен/);
    } finally { writeFileSync(join(dir, "verdicts.json"), stash); }
  });

  test("настоящий рендер печатает те же строки перед клипом и пишет клип", () => {
    const r = run(["--no-subs", "--no-hook", "--min-score", "85"]);
    assert.equal(r.status, 0, `${r.stderr}\n${r.stdout}`);
    assert.ok(!r.stdout.includes(NOTE), "clip-02 ниже порога 85 — не рендерится, его замечания в плане не нужны");
    assert.ok(existsSync(join(dir, "clips", "clip-01.mp4")));
    addNote(join(dir, "verdicts.json"), "clip-01", { t: 0.5, text: "первый кадр темноват" });
    const again = run(["--no-subs", "--no-hook", "--min-score", "85"]);
    assert.equal(again.status, 0, `${again.stderr}\n${again.stdout}`);
    assert.ok(again.lines.includes("замечание clip-01 [1–3 с] t=0.5 с: первый кадр темноват"), again.stdout);
  });
});

// guard: схема из этой же ветки — SchemaError доступен читателям как прежде (дверь не прячет класс ошибки)
test("читатель двери бросает SchemaError на негодном файле — станции ловят его тем же классом, что и остальные схемы", () => {
  const { file } = fresh("class");
  writeFileSync(file, JSON.stringify({ clips: { "clip-01": { verdict: "maybe" } } }));
  assert.throws(() => readNotes(file, "clip-01"), SchemaError);
});
