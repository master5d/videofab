// camera-vocab.test.mjs — словарь приёмов файлом
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SoftError } from "../scripts/lib/args.mjs";
import { EXIT, exitCodeOf } from "../scripts/lib/exit-codes.mjs";
import {
  GROUPS, MOTION_GROUPS, VOCAB_PATH, VocabError, loadVocab, vocabProblems, checkMotion, assertMotion,
} from "../scripts/lib/camera-vocab.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const clone = (v) => JSON.parse(JSON.stringify(v));
const rawVocab = () => JSON.parse(readFileSync(VOCAB_PATH, "utf8"));
const ids = (vocab, group) => vocab[group].map((e) => e.id).sort();

const REFERENCE_MOVES = ["pan", "tilt", "dolly-in", "zoom-in", "tracking", "orbit", "crane-up", "dolly-zoom", "rack-focus", "handheld", "fpv", "dutch-angle"];
const EXTENSION_MOVES = ["dolly-out", "zoom-out", "truck", "pedestal", "crane-down", "overhead", "pov"];
const SIZES = ["extreme-wide", "wide", "full", "medium-wide", "medium", "medium-close-up", "close-up", "extreme-close-up"];
const ANGLES = ["eye-level", "high-angle", "low-angle", "birds-eye", "worms-eye"];

describe("config/camera-vocab.json: состав и схема", () => {
  test("файл читается, UTF-8 без BOM, проверка схемы чистая", () => {
    const text = readFileSync(VOCAB_PATH, "utf8");
    assert.notEqual(text.charCodeAt(0), 0xfeff, "BOM в начале файла");
    assert.deepEqual(vocabProblems(JSON.parse(text)), []);
    assert.deepEqual(GROUPS, ["move", "time", "transition", "size", "angle"]);
    assert.deepEqual(MOTION_GROUPS, ["move", "time", "transition"]);
  });

  test("предел движений на шот — 2, задан в файле", () => {
    assert.equal(loadVocab().max_moves, 2);
  });

  test("файл не прочитан или негоден — VocabError с кодом 1: «проверить не смогли» не выглядит ни «чисто», ни отказом входа", () => {
    const dir = mkdtempSync(join(tmpdir(), "vf-vocab-bad-"));
    try {
      assert.throws(() => loadVocab(join(dir, "nope.json")), (e) => e instanceof VocabError && /не читается/.test(e.message) && exitCodeOf(e) === EXIT.FAIL);
      const garbled = join(dir, "garbled.json");
      writeFileSync(garbled, "{ не json");
      assert.throws(() => loadVocab(garbled), (e) => e instanceof VocabError && /не читается/.test(e.message));
      const broken = clone(rawVocab());
      delete broken.move[0].why;
      const brokenPath = join(dir, "broken.json");
      writeFileSync(brokenPath, JSON.stringify(broken));
      assert.throws(() => loadVocab(brokenPath), (e) => e instanceof VocabError && /негоден.*why/.test(e.message) && exitCodeOf(e) === EXIT.FAIL);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("move: 12 основных приёмов, static и расширения", () => {
    const v = loadVocab();
    assert.deepEqual(ids(v, "move"), [...REFERENCE_MOVES, "static", ...EXTENSION_MOVES].sort());
    const origin = (id) => v.move.find((e) => e.id === id).origin;
    for (const id of REFERENCE_MOVES) assert.equal(origin(id), "reference", id);
    for (const id of EXTENSION_MOVES) assert.equal(origin(id), "extension", id);
    assert.equal(origin("static"), "service");
  });

  test("time (4) и transition (8 + служебный cut)", () => {
    const v = loadVocab();
    assert.deepEqual(ids(v, "time"), ["freeze-frame", "slow-motion", "speed-ramp", "time-lapse"]);
    assert.deepEqual(ids(v, "transition"),
      ["cross-dissolve", "cut", "j-cut", "jump-cut", "l-cut", "match-cut", "smash-cut", "whip-pan", "wipe"]);
    assert.equal(v.transition.find((e) => e.id === "cut").origin, "service");
  });

  test("size и angle — закрытые списки общего кино-словаря", () => {
    const v = loadVocab();
    assert.deepEqual(ids(v, "size"), [...SIZES].sort());
    assert.deepEqual(ids(v, "angle"), [...ANGLES].sort());
    assert.ok(v.size.every((e) => e.origin === "general") && v.angle.every((e) => e.origin === "general"));
    assert.ok(!v.angle.some((e) => e.id === "dutch-angle"));
  });

  test("у каждого значения строка «зачем», у каждого расширения — условие видимости", () => {
    const v = loadVocab();
    for (const g of GROUPS) {
      for (const e of v[g]) {
        assert.equal(typeof e.why, "string", `${g}/${e.id}: why`);
        assert.ok(e.why.trim().length >= 5 && !e.why.includes("\n"), `${g}/${e.id}: why — одна строка`);
        assert.ok(e.term.trim(), `${g}/${e.id}: term`);
      }
    }
    for (const e of v.move.filter((x) => x.origin === "extension")) {
      assert.ok(typeof e.visible_when === "string" && e.visible_when.trim().length >= 10 && e.visible_when !== "—", `${e.id}: условие видимости`);
    }
  });

  describe("негодный файл отвергается с названной причиной", () => {
    const problemsOf = (mutate) => { const v = clone(rawVocab()); mutate(v); return vocabProblems(v).join(" | "); };
    const cases = [
      ["значение без «зачем»", (v) => { delete v.move[0].why; }, /why/],
      ["«зачем» из двух строк", (v) => { v.time[0].why = "первая\nвторая"; }, /why/],
      ["расширение без условия видимости", (v) => { v.move.find((e) => e.id === "truck").visible_when = null; }, /truck.*visible_when|visible_when.*truck/],
      ["id не kebab-case", (v) => { v.size[0].id = "Extreme Wide"; }, /id/],
      ["повтор id внутри группы", (v) => { v.angle[1].id = v.angle[0].id; }, /повтор/],
      ["один id в двух группах", (v) => { v.angle[0].id = "pan"; }, /pan/],
      ["нет группы", (v) => { delete v.angle; }, /angle/],
      ["лишняя группа", (v) => { v.speed = []; }, /speed/],
      ["пустой список группы", (v) => { v.time = []; }, /time/],
      ["термин одного приёма — слово другого", (v) => { v.move[0].aliases = ["dolly in"]; }, /dolly in/],
      ["неизвестный origin", (v) => { v.move[0].origin = "guess"; }, /origin/],
    ];
    for (const [name, mutate, re] of cases) test(name, () => assert.match(problemsOf(mutate), re));
  });
});

const cells = (line) => line.replace(/^\|/, "").replace(/\|\s*$/, "").split("|").map((c) => c.trim());
function tableRows(md, headingRe) {
  const lines = md.split("\n");
  const start = lines.findIndex((l) => headingRe.test(l));
  assert.ok(start >= 0, `в docs/camera-vocabulary.md нет раздела ${headingRe}`);
  const rows = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#{1,3} /.test(lines[i])) break;
    if (lines[i].startsWith("|") && !/^\|[\s:|-]+\|?$/.test(lines[i])) rows.push(cells(lines[i]));
  }
  return rows;
}

// ---- motion по словарю --------------------------------------------------------------------------------------------
const refusal = (motion, kind) => {
  const r = checkMotion(motion);
  assert.equal(r.ok, false, `«${motion}» должен быть отказан`);
  assert.equal(r.kind, kind, `«${motion}»: вид отказа`);
  return r;
};

describe("checkMotion: один-два приёма move или static проходят", () => {
  test("одно движение, в том числе по формуле «термин → объект → направление → скорость»", () => {
    for (const m of ["dolly in", "slow dolly in toward the lake over 4 seconds", "rack focus", "pedestal", "POV shot"]) {
      assert.equal(checkMotion(m).ok, true, m);
    }
    assert.deepEqual(checkMotion("slow dolly in toward the lake over 4 seconds").moves, ["dolly-in"]);
  });

  test("пара движений проходит, static проходит", () => {
    const pair = checkMotion("dolly in with a gentle pan to the right");
    assert.equal(pair.ok, true);
    assert.deepEqual(pair.moves, ["dolly-in", "pan"]);
    assert.deepEqual(checkMotion("static").moves, ["static"]);
    assert.deepEqual(checkMotion("static shot, locked off").moves, ["static"]);
  });

  test("регистр, дефис, подчёркивание и пробелы не важны; id и термин — одно и то же", () => {
    for (const m of ["Dolly In", "DOLLY-IN", "dolly_in", "dolly   in", "dolly-in,"]) assert.deepEqual(checkMotion(m).moves, ["dolly-in"], m);
    assert.deepEqual(checkMotion("FPV").moves, ["fpv"]);
    assert.deepEqual(checkMotion("arc shot around the hero").moves, ["orbit"]);
  });

  test("одно значение дважды — одно движение; слово внутри другого слова не термин", () => {
    assert.deepEqual(checkMotion("pan left, then pan right").moves, ["pan"]);
    assert.equal(checkMotion("span of the bridge").ok, false, "«span» — не «pan»");
    assert.equal(checkMotion("panorama").ok, false);
  });

  test("самый длинный термин забирает слово: «dolly zoom in» — одно движение dolly-zoom", () => {
    assert.deepEqual(checkMotion("dolly zoom in toward her").moves, ["dolly-zoom"]);
    assert.deepEqual(checkMotion("dolly out and zoom out").moves, ["dolly-out", "zoom-out"]);
  });

  test("каждое значение move проходит само: и по id, и по термину, один раз", () => {
    for (const e of loadVocab().move) {
      for (const phrase of [e.id, e.term, `slow ${e.term} toward the lake`]) {
        const r = checkMotion(phrase);
        assert.equal(r.ok, true, `${e.id}: «${phrase}» → ${r.message}`);
        assert.deepEqual(r.moves, [e.id], `${e.id}: «${phrase}»`);
      }
    }
  });
});

describe("checkMotion: отказы", () => {
  test("вольный текст (freeform) — отказ со списком допустимого", () => {
    for (const m of ["slow aerial push-in", "dolly left", "медленный наезд камеры", "cinematic", "something moves"]) {
      const r = refusal(m, "freeform");
      assert.match(r.message, /вне словаря/);
      assert.match(r.message, /dolly in/);
      assert.match(r.message, /static/);
    }
  });

  test("пустой и не строка — тот же отказ, а не исключение", () => {
    for (const m of ["", "   ", null, undefined, 42, { id: "pan" }]) refusal(m, "freeform");
  });

  test("три движения — отказ, названы все три; два остаются в рамке", () => {
    const r = refusal("dolly in, pan and tilt", "too-many-moves");
    assert.match(r.message, /три движения/);
    for (const id of ["dolly-in", "pan", "tilt"]) assert.ok(r.message.includes(id), id);
    assert.match(r.message, /до двух/);
    refusal("dolly in, pan, tilt and crane up", "too-many-moves");
  });

  test("термин time — «это поле монтажа», термин назван с группой", () => {
    for (const [m, term, group] of [["slow motion", "slow-motion", "time"], ["dolly in in slow motion", "slow-motion", "time"],
      ["time-lapse of the street", "time-lapse", "time"], ["freeze frame at the peak", "freeze-frame", "time"], ["speed ramp", "speed-ramp", "time"]]) {
      const r = refusal(m, "montage-term");
      assert.match(r.message, /это поле монтажа/);
      assert.ok(r.message.includes(term) && r.message.includes(group), `${m}: ${r.message}`);
    }
  });

  test("термин transition — «это поле монтажа»; «whip pan» — переход, а не pan", () => {
    for (const m of ["jump cut", "cross dissolve to the next scene", "smash cut", "match cut", "wipe", "j-cut", "L-cut", "cut"]) {
      assert.match(refusal(m, "montage-term").message, /это поле монтажа/, m);
    }
    const w = refusal("whip pan to the door", "montage-term");
    assert.match(w.message, /whip-pan/);
    assert.deepEqual(w.moves, [], "pan внутри «whip pan» не засчитан движением");
  });

  test("термин монтажа первее счёта движений: три движения и slow motion — отказ по монтажу", () => {
    refusal("slow motion, dolly in, pan and tilt", "montage-term");
  });

  test("каждое значение time и transition само по себе — отказ «это поле монтажа» с его id", () => {
    const v = loadVocab();
    for (const g of ["time", "transition"]) {
      for (const e of v[g]) {
        for (const phrase of [e.id, e.term]) {
          const r = refusal(phrase, "montage-term");
          assert.ok(r.message.includes(e.id), `${g}/${e.id}: «${phrase}» → ${r.message}`);
        }
      }
    }
  });

  test("словарь можно подать снаружи (шов тестов): чужой список — чужой ответ", () => {
    const v = clone(loadVocab());
    v.move = v.move.filter((e) => e.id === "pan" || e.id === "static");
    assert.equal(checkMotion("pan", { vocab: v }).ok, true);
    assert.equal(checkMotion("dolly in", { vocab: v }).kind, "freeform");
  });
});

describe("assertMotion: отказ — SoftError с кодом 2 и номером реплики", () => {
  test("годный motion возвращает найденные приёмы, негодный бросает", () => {
    assert.deepEqual(assertMotion("dolly in and pan", { n: 4 }).moves, ["dolly-in", "pan"]);
    for (const [m, re] of [["push-in", /вне словаря/], ["pan, tilt, orbit", /три движения/], ["slow motion", /это поле монтажа/]]) {
      assert.throws(() => assertMotion(m, { n: 7 }),
        (e) => e instanceof SoftError && e.exitCode === EXIT.USAGE && /^реплика 7: /.test(e.message) && re.test(e.message), m);
    }
  });

  test("отказ называет, где править: motion правится в исходных данных", () => {
    assert.throws(() => assertMotion("push-in", { n: 1 }), /исходных данных/);
  });
});

// ---- станция при негодном словаре: одна строка причины, а не стек --------------------------------------------------
describe("негодный или потерянный словарь: одна строка причины и код 1, без стека", () => {
  test("die() станции печатает VocabError одной строкой: «проверить не смогли» читается как причина, а не как падение инструмента", () => {
    const dir = mkdtempSync(join(tmpdir(), "vf-vocab-die-"));
    try {
      const href = (rel) => pathToFileURL(join(ROOT, "scripts", "lib", rel)).href;
      const code = `import { die } from ${JSON.stringify(href("args.mjs"))};
import { loadVocab } from ${JSON.stringify(href("camera-vocab.mjs"))};
try { loadVocab(${JSON.stringify(join(dir, "nope.json"))}); } catch (e) { die(e, ""); }`;
      const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
      assert.equal(r.status, EXIT.FAIL, r.stderr);
      assert.match(r.stderr, /словарь приёмов .* не читается/);
      assert.doesNotMatch(r.stderr, /\n\s+at /, "стека в выводе нет");
      assert.equal(r.stderr.trim().split(/\r?\n/).length, 1, "одна строка");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
