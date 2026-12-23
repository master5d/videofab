// contract.test.mjs — машинный контракт станций и отказ на незнакомый флаг
//
// Реестра станций нет: тест сам обходит scripts/*.mjs и спрашивает у каждой `--contract --json`. Станция объявляет
// контракт у себя; список известных флагов — из него же, второго списка нет. Поэтому задача, которая позже переводит
// станцию на dry_run: plan, правит только её файл и фикстуру tests/fixtures/contract/<станция>/ — этот файл не трогает.
import { test, describe, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, existsSync, statSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { needTool } from "./helpers/need-tool.mjs";
import {
  CONTRACT_SCHEMA, describeContract, validateContract, parseStation, knownFlags, booleanFlags,
} from "../scripts/lib/contract.mjs";
import { parseArgs, UsageError, setJsonMode, isJsonMode } from "../scripts/lib/args.mjs";
import { EXIT_TABLE } from "../scripts/lib/exit-codes.mjs";
import { SEAMS } from "../scripts/lib/jumpcut-graph.mjs";
import { LAYOUTS } from "../scripts/lib/clip-layout.mjs";
import { DEFAULTS, FLAG_NAMES, SCHEMA } from "../scripts/lib/clip-signals.mjs";
import {
  REPO, makeStand, expandArg, absentCall, touchFiles, makeMedia, snapshot, diffSnapshots, fetchLog,
  runStation, runRepoStation, pool,
} from "./fixtures/contract/_support/mirror.mjs";

const STATIONS = readdirSync(join(REPO, "scripts")).filter((f) => f.endsWith(".mjs")).map((f) => f.slice(0, -4)).sort();

// ── образец и разбор argv ────────────────────────────────────────────────────────────────────────

const SAMPLE = {
  station: "demo", title: "Демо-станция", usage: "usage: node scripts/demo.mjs <in> [--n 3] [--dry-run]",
  kind: "oneshot",
  inputs: [{ name: "in", kind: "file", required: true, description: "входной файл" }],
  outputs: [{ name: "result", kind: "file", path: "<in>.out", description: "результат" }],
  flags: [
    { name: "n", type: "number", default: 3, description: "сколько" },
    { name: "dry-run", type: "boolean", description: "план без записи" },
  ],
  exit_codes: [0, 1, 2],
  timeout_s: null,
  dry_run: "plan",
  dry_run_example: { args: ["{fixture}/in.txt", "--dry-run"] },
};

describe("контракт: описание и валидатор", () => {
  const printed = () => structuredClone(describeContract(SAMPLE));

  test("образец проходит валидатор, схема названа", () => {
    const c = describeContract(SAMPLE);
    assert.equal(c.schema, CONTRACT_SCHEMA);
    assert.deepEqual(validateContract(c), []);
  });

  test("коды выхода печатаются классом из таблицы кодов", () => {
    const c = describeContract({ ...SAMPLE, exit_codes: [0, 1, 2, 11] });
    assert.deepEqual(c.exit_codes.map((r) => [r.code, r.kind]), [[0, "ok"], [1, "fail"], [2, "usage"], [11, "quota"]]);
  });

  test("--contract и --json объявлены общими флагами, свой --json станции не дублируется", () => {
    const names = (c) => describeContract(c).flags.map((f) => f.name);
    assert.deepEqual(names(SAMPLE).sort(), ["contract", "dry-run", "json", "n"]);
    const own = { ...SAMPLE, flags: [...SAMPLE.flags, { name: "json", type: "boolean", description: "находки машиной" }] };
    assert.equal(names(own).filter((n) => n === "json").length, 1);
  });

  const BAD = [
    ["код выхода вне таблицы", (c) => { c.exit_codes.push({ code: 7, kind: "fail", means: "x" }); }, /7/],
    ["нет кода 2 (ошибка вызова)", (c) => { c.exit_codes = c.exit_codes.filter((r) => r.code !== 2); }, /2/],
    ["dry_run plan без примера вызова", (c) => { delete c.dry_run_example; }, /dry_run_example/],
    ["пример dry-run без --dry-run", (c) => { c.dry_run_example.args = ["x"]; }, /--dry-run/],
    ["plan без объявленного флага --dry-run", (c) => { c.flags = c.flags.filter((f) => f.name !== "dry-run"); }, /dry-run/],
    ["none с объявленным флагом --dry-run", (c) => { c.dry_run = "none"; delete c.dry_run_example; }, /dry-run/],
    ["daemon с dry_run plan", (c) => { c.kind = "daemon"; }, /daemon/],
    ["n/a у не-демона", (c) => { c.dry_run = "n/a"; delete c.dry_run_example; c.flags = c.flags.filter((f) => f.name !== "dry-run"); }, /n\/a/],
    ["неизвестный тип флага", (c) => { c.flags[0].type = "float"; }, /type/],
    ["повтор имени флага", (c) => { c.flags.push({ ...c.flags[0] }); }, /повтор/],
    ["usage без «usage:»", (c) => { c.usage = "node scripts/demo.mjs"; }, /usage/],
    ["таймаут строкой", (c) => { c.timeout_s = "300"; }, /timeout_s/],
    ["enum без values", (c) => { c.flags[0] = { name: "mode", type: "enum", description: "режим" }; }, /values/],
    ["выход kind server у oneshot-станции", (c) => { c.outputs.push({ name: "страница", kind: "server", description: "страница суфлёра" }); }, /daemon/],
    ["absent_ok не boolean", (c) => { c.dry_run_example.absent_ok = "да"; }, /absent_ok/],
  ];
  for (const [name, mutate, re] of BAD) {
    test(`валидатор отвергает: ${name}`, () => {
      const c = printed();
      mutate(c);
      const problems = validateContract(c);
      assert.ok(problems.length > 0, "порча контракта прошла валидатор");
      assert.match(problems.join("\n"), re);
    });
  }

  test("демон с выходом kind server и plan-станция с absent_ok проходят валидатор", () => {
    const { dry_run_example: _example, ...bare } = SAMPLE;
    const daemon = { ...bare, kind: "daemon", exit_codes: [1, 2], dry_run: "n/a",
      flags: SAMPLE.flags.filter((f) => f.name !== "dry-run"),
      outputs: [{ name: "страница", kind: "server", path: "http://127.0.0.1:1", description: "сервер" }] };
    assert.deepEqual(validateContract(describeContract(daemon)), []);
    const lenient = { ...SAMPLE, dry_run_example: { ...SAMPLE.dry_run_example, absent_ok: true } };
    assert.deepEqual(validateContract(describeContract(lenient)), []);
  });
});

describe("parseStation: флаги берутся из контракта", () => {
  const OWN = { ...SAMPLE, flags: [...SAMPLE.flags, { name: "who", type: "string", description: "кто" }] };
  const captured = () => { const box = { text: "", code: null }; return { box, opts: { out: (s) => { box.text += s; }, exit: (c) => { box.code = c; } } }; };
  // JSON-режим — состояние процесса (lib/args.mjs): тест, включивший его через --json, возвращает как было
  afterEach(() => setJsonMode(false));

  test("--json в тесте разбора включает режим, но ловушек необработанных ошибок на процесс раннера не вешает", () => {
    const before = [process.listenerCount("uncaughtException"), process.listenerCount("unhandledRejection")];
    parseStation(OWN, ["a.txt", "--json"]);
    assert.equal(isJsonMode(), true);
    assert.deepEqual([process.listenerCount("uncaughtException"), process.listenerCount("unhandledRejection")], before);
    setJsonMode(false);
    assert.equal(isJsonMode(), false);
  });

  test("--json=true включает JSON-режим как --json; --json=false и «--json» после «--» — нет", () => {
    parseStation(OWN, ["a.txt", "--json=true"]);
    assert.equal(isJsonMode(), true, "--json=true не включил режим");
    setJsonMode(false);
    parseStation(OWN, ["a.txt", "--json=false"]);
    assert.equal(isJsonMode(), false, "--json=false включил режим");
    parseStation(OWN, ["a.txt", "--", "--json"]);
    assert.equal(isJsonMode(), false, "«--json» после «--» — позиционный аргумент, не флаг");
  });

  test("--contract --json=true печатает JSON", () => {
    const { box, opts } = captured();
    parseStation(OWN, ["--contract", "--json=true"], opts);
    assert.equal(box.code, 0);
    assert.equal(JSON.parse(box.text).station, "demo");
  });

  test("ловушки необработанных ошибок снимаются вместе с режимом", () => {
    const n = () => process.listenerCount("uncaughtException") + process.listenerCount("unhandledRejection");
    const before = n();
    setJsonMode(true, { crash: true });
    assert.equal(n(), before + 2);
    setJsonMode(true, { crash: true });
    assert.equal(n(), before + 2, "повторное включение удвоило ловушки");
    setJsonMode(false);
    assert.equal(n(), before);
  });

  test("известный флаг со значением и булев без значения", () => {
    const { flags, positionals } = parseStation(OWN, ["a.txt", "--n", "5", "--dry-run", "--who", "me"]);
    assert.deepEqual(positionals, ["a.txt"]);
    assert.equal(flags.n, "5");
    assert.equal(flags["dry-run"], true);
    assert.equal(flags.who, "me");
  });

  test("булев флаг контракта не съедает следующий аргумент", () => {
    const { flags, positionals } = parseStation(OWN, ["--dry-run", "a.txt"]);
    assert.equal(flags["dry-run"], true);
    assert.deepEqual(positionals, ["a.txt"]);
  });

  test("незнакомый флаг — UsageError с именем, в любой форме (значение, =, без значения)", () => {
    for (const argv of [["a", "--min-scor", "60"], ["a", "--min-scor=60"], ["a", "--min-scor"]]) {
      assert.throws(() => parseStation(OWN, argv), (e) => e instanceof UsageError && /--min-scor/.test(e.message), argv.join(" "));
    }
  });

  const ENUM = { ...SAMPLE, flags: [...SAMPLE.flags, { name: "mode", type: "enum", values: ["fast", "slow"], default: "fast", description: "режим" }] };

  test("значение enum-флага сверяется с values контракта: чужое — UsageError с допустимыми", () => {
    assert.equal(parseStation(ENUM, ["a.txt", "--mode", "slow"]).flags.mode, "slow");
    assert.equal(parseStation(ENUM, ["a.txt", "--mode=fast"]).flags.mode, "fast");
    for (const argv of [["a.txt", "--mode", "turbo"], ["a.txt", "--mode=turbo"]]) {
      assert.throws(() => parseStation(ENUM, argv),
        (e) => e instanceof UsageError && /--mode/.test(e.message) && /fast\|slow/.test(e.message) && /turbo/.test(e.message), argv.join(" "));
    }
  });

  test("enum подкоманды сверяется только у её флага; --contract не проверяет значения", () => {
    const sub = { ...SAMPLE, commands: [{ name: "up", summary: "залить" }, { name: "check", summary: "проверить" }],
      flags: [{ name: "privacy", type: "enum", values: ["private", "public"], commands: ["up"], description: "приватность" }] };
    assert.throws(() => parseStation(sub, ["up", "--privacy", "x"]), (e) => e instanceof UsageError && /private\|public/.test(e.message));
    assert.equal(parseStation(sub, ["up", "--privacy", "public"]).flags.privacy, "public");
    const { box, opts } = captured();
    parseStation(ENUM, ["--contract", "--mode", "turbo"], opts);
    assert.equal(box.code, 0, "--contract раньше любой проверки значений");
  });

  test("список известных флагов и булевых — производная контракта", () => {
    assert.deepEqual([...knownFlags(OWN)].sort(), ["contract", "dry-run", "json", "n", "who"]);
    assert.deepEqual([...booleanFlags(OWN)].sort(), ["contract", "dry-run", "json"]);
  });

  test("--contract печатает контракт и выходит 0 раньше всякой проверки обязательных аргументов", () => {
    const { box, opts } = captured();
    parseStation(OWN, ["--contract"], opts);
    assert.equal(box.code, 0);
    assert.match(box.text, /usage: node scripts\/demo\.mjs/);
  });

  test("--contract --json — один валидный JSON", () => {
    const { box, opts } = captured();
    parseStation(OWN, ["--contract", "--json"], opts);
    assert.equal(box.code, 0);
    const c = JSON.parse(box.text);
    assert.equal(c.station, "demo");
    assert.deepEqual(validateContract(c), []);
  });

  const CMD = {
    ...SAMPLE, commands: [{ name: "up", summary: "залить" }, { name: "check", summary: "проверить" }],
    flags: [
      { name: "title", type: "string", commands: ["up"], description: "заголовок" },
      { name: "all", type: "boolean", commands: ["check"], description: "все" },
      { name: "dry-run", type: "boolean", commands: ["up"], description: "план" },
    ],
  };

  test("флаг чужой подкоманды отвергается, общий список — объединение", () => {
    assert.deepEqual([...knownFlags(CMD)].sort(), ["all", "contract", "dry-run", "json", "title"]);
    assert.deepEqual([...knownFlags(CMD, "up")].sort(), ["contract", "dry-run", "json", "title"]);
    const ok = parseStation(CMD, ["up", "f.mp4", "--title", "t"]);
    assert.equal(ok.command, "up");
    assert.throws(() => parseStation(CMD, ["up", "f.mp4", "--all"]), (e) => e instanceof UsageError && /--all/.test(e.message) && /up/.test(e.message));
    assert.throws(() => parseStation(CMD, ["nope"]), (e) => e instanceof UsageError && /nope/.test(e.message));
  });
});

describe("parseArgs: список известных флагов", () => {
  test("незнакомое имя — UsageError до проверки значения", () => {
    assert.throws(() => parseArgs(["--zz"], { known: ["a"] }), (e) => e instanceof UsageError && /--zz/.test(e.message) && !/значени/.test(e.message));
  });
  test("без known разбор прежний (совместимость)", () => {
    assert.equal(parseArgs(["--zz", "1"]).flags.zz, "1");
  });
});

// ── обход scripts/*.mjs: каждая станция, настоящим процессом ────────────────────────────────────

const R = {};
const PROBES = {
  contract: ["--contract", "--json"],
  text: ["--contract"],
  unknown: ["--min-scor", "60", "--json"],
  eq: ["--min-scor=60"],
  bare: ["--min-scor"],
  dry: ["--dry-run"],
};
let scratch;

before(async () => {
  scratch = mkdtempSync(join(tmpdir(), "vf-contract-"));
  // смотровая — демон: до реализации контракта запуск без аргументов поднимает сервер, поэтому порт и каталог — свои
  const env = { REVIEW_PORT: "0", REVIEW_OUT: scratch };
  await pool(STATIONS.flatMap((st) => Object.entries(PROBES).map(([k, args]) => async () => {
    (R[st] ??= {})[k] = await runRepoStation(st, args, { env });
  })), 8);
  for (const st of STATIONS) {
    try { R[st].c = JSON.parse(R[st].contract.stdout); } catch { R[st].c = null; }
  }
  // станции с подкомандами: незнакомый флаг при названной подкоманде
  await pool(STATIONS.filter((st) => R[st].c?.commands?.length).map((st) => async () => {
    R[st].sub = await runRepoStation(st, [R[st].c.commands[0].name, "--min-scor", "60"], { env });
  }), 4);
});

describe("обход scripts/*.mjs", () => {
  test("видит станции и смотровую", () => {
    for (const st of ["storyboard-lint", "clip-signals", "review-server", "jumpcut", "speedup"]) {
      assert.ok(STATIONS.includes(st), `станции ${st} нет в обходе`);
    }
    assert.ok(STATIONS.length >= 17, `станций ${STATIONS.length}`);
  });

  test("у всех станций есть dry-run plan, кроме смотровой", () => {
    for (const st of STATIONS) {
      const c = R[st].c;
      assert.equal(c.outputs.some((o) => o.kind === "server"), c.kind === "daemon", `${st}: server и daemon разошлись`);
      if (st === "review-server") assert.equal(c.kind, "daemon", `${st}: kind`);
    }
    const offenders = STATIONS.filter((st) => R[st].c.dry_run !== (st === "review-server" ? "n/a" : "plan"));
    assert.deepEqual(offenders, [], `станции с неверным dry_run: ${offenders.join(", ")}`);
  });
});

// Поведение существующих станций стало строже (контракт — единственный список флагов): живые пробы, не только образцы.
describe("строже прежнего: живые пробы станций", () => {
  // scratch создаёт верхний before, уже после сборки describe: окружение — по месту вызова
  const envNow = () => ({ REVIEW_PORT: "0", REVIEW_OUT: scratch });

  test("review-server: лишний позиционный аргумент — rc 2 до запуска сервера (раньше молча игнорировался)", async () => {
    const r = await runRepoStation("review-server", ["zz-extra"], { env: envNow(), timeout: 8_000 });
    assert.equal(r.status, 2, r.out);
    assert.match(r.stderr, /лишний аргумент «zz-extra»/);
    assert.match(r.stderr, /usage:/);
    assert.doesNotMatch(r.stdout, /смотровая: http/, "сервер поднялся");
  });

  test("--json=true у живой станции: ошибка вызова выходит {error} на stdout, rc 2", async () => {
    const r = await runRepoStation("jumpcut", ["--json=true"], { env: envNow() });
    assert.equal(r.status, 2, r.out);
    assertJsonError(r, { code: 2, kind: "usage", message: /нужен путь к видео/ });
    assert.match(r.stderr, /usage:/, "человеческий usage в stderr остаётся");
  });

});

for (const st of STATIONS) {
  describe(`станция ${st}`, () => {
    test("--contract --json — валидный JSON-контракт, имя файла = имя станции", () => {
      const r = R[st].contract;
      assert.equal(r.status, 0, r.out);
      assert.ok(R[st].c, `stdout не JSON:\n${r.stdout.slice(0, 300)}`);
      const problems = validateContract(R[st].c);
      assert.deepEqual(problems, [], `контракт ${st}`);
      assert.equal(R[st].c.station, st);
    });

    test("--contract без --json — читаемый текст с usage", () => {
      const r = R[st].text;
      assert.equal(r.status, 0, r.out);
      assert.match(r.stdout, /usage:/);
      assert.doesNotMatch(r.stdout.trim(), /^\{/, "ожидался текст, а не JSON");
    });

    test("незнакомый флаг --min-scor — отказ rc 2 с usage (значение, =, без значения)", () => {
      for (const k of ["unknown", "eq", "bare"]) {
        const r = R[st][k];
        assert.equal(r.status, 2, `${k}: ${r.out.slice(0, 300)}`);
        assert.match(r.out, /usage:/, k);
        // голое /--min-scor/ подошло бы под «--min-score» из usage: ищем фразу отказа и конец имени флага
        assert.match(r.out, /неизвестный флаг --min-scor(?![\w-])/, `${k}: отказ не называет флаг`);
        assert.doesNotMatch(r.out, /^\s+at /m, `${k}: стек вместо отказа`);
      }
    });

    test("ошибка в JSON-режиме — {error: {code, kind, message}} на stdout", () => {
      const r = R[st].unknown;
      let j;
      try { j = JSON.parse(r.stdout); } catch { assert.fail(`stdout не JSON:\n${r.stdout.slice(0, 300)}`); }
      assert.deepEqual(Object.keys(j), ["error"]);
      assert.equal(j.error.code, 2);
      assert.equal(j.error.kind, "usage");
      assert.equal(j.error.message, "неизвестный флаг --min-scor");
    });

    test("подкоманда не отменяет проверку флагов (у станции без подкоманд — и пробы нет)", () => {
      assert.equal(Boolean(R[st].sub), Boolean(R[st].c.commands), `${st}: проба с подкомандой и поле commands разошлись`);
      if (!R[st].sub) return;
      assert.equal(R[st].sub.status, 2, R[st].sub.out.slice(0, 300));
      assert.match(R[st].sub.out, /неизвестный флаг --min-scor(?![\w-])/);
    });

    test("enum-флаги: значение не из values контракта — отказ rc 2, названы флаг и допустимые значения", async () => {
      const enums = R[st].c.flags.filter((f) => f.type === "enum");
      const env = { REVIEW_PORT: "0", REVIEW_OUT: scratch };
      for (const f of enums) {
        const cmd = f.commands ? [f.commands[0]] : [];
        const r = await runRepoStation(st, [...cmd, `--${f.name}`, "zz-not-a-value"], { env });
        assert.equal(r.status, 2, `--${f.name}: ${r.out.slice(0, 300)}`);
        // первая строка отказа, не usage: в usage те же имена и значения есть всегда и подошли бы под любой отказ
        const first = r.stderr.split(/\r?\n/)[0];
        assert.ok(first.includes(`--${f.name}`) && first.includes("zz-not-a-value") && first.includes(f.values.join("|")),
          `--${f.name}: первая строка отказа не называет флаг, значение и допустимые значения: ${first.slice(0, 200)}`);
        assert.match(r.stderr, /usage:/);
      }
    });

    test("--dry-run есть ровно у станций с dry_run: plan; у остальных — отказ как у незнакомого флага", () => {
      const c = R[st].c;
      const declared = c.flags.some((f) => f.name === "dry-run");
      assert.equal(declared, c.dry_run === "plan", `${st}: флаг dry-run и поле dry_run разошлись`);
      const r = R[st].dry;
      if (c.dry_run === "plan") {
        // принимается: голый вызов упадёт на отсутствии аргумента, но не на «неизвестный флаг»
        assert.doesNotMatch(r.out, /неизвестный флаг --dry-run/, `${st}: plan-станция отвергла свой --dry-run`);
        return;
      }
      assert.equal(r.status, 2, r.out.slice(0, 300));
      assert.match(r.out, /неизвестный флаг --dry-run/);
    });
  });
}

// ── ошибка в JSON-режиме: не только отказ разбора флагов, но и сбой в работе станции ──────────

/**
 * stdout целиком — один JSON вида {error: {code, kind, message}}; code = коду выхода, kind — из таблицы.
 * lastLine: станция успела напечатать ход работы (план, итог) — ошибка последней строкой stdout, перед ней обычный текст.
 */
function assertJsonError(r, { code, kind, message, lastLine = false } = {}) {
  let j;
  const body = lastLine ? r.stdout.trim().split(/\r?\n/).at(-1) : r.stdout;
  try { j = JSON.parse(body); } catch { assert.fail(`stdout не JSON (rc ${r.status}):\n${r.stdout.slice(0, 300)}\nstderr:\n${r.stderr.slice(0, 300)}`); }
  assert.deepEqual(Object.keys(j), ["error"]);
  assert.deepEqual(Object.keys(j.error), ["code", "kind", "message"]);
  assert.equal(j.error.code, r.status, "code в JSON и код выхода разошлись");
  assert.equal(j.error.kind, EXIT_TABLE.find((row) => row.code === j.error.code)?.kind, "kind не из таблицы");
  if (code !== undefined) assert.equal(j.error.code, code);
  if (kind !== undefined) assert.equal(j.error.kind, kind);
  if (message !== undefined) assert.match(j.error.message, message);
  assert.ok(j.error.message.trim(), "пустой message");
  return j;
}

describe("--json: сбой в работе станции выходит {error: {code, kind, message}}", () => {
  const PROBE = [
    'import { parseStation } from "./lib/contract.mjs";',
    'import { SoftError } from "./lib/args.mjs";',
    'const CONTRACT = { station: "zz-probe-crash", title: "проба", usage: "usage: node scripts/zz-probe-crash.mjs", kind: "oneshot",',
    '  inputs: [], outputs: [], flags: [], exit_codes: [0, 1, 2], timeout_s: null, dry_run: "none" };',
    "parseStation(CONTRACT);",
    "const how = process.env.VF_PROBE;",
    'if (how === "throw") throw new Error("boom-sync");',
    'if (how === "soft") throw new SoftError("потолок трат", { exitCode: 11 });',
    'if (how === "reject") { Promise.reject(new Error("boom-async")); setTimeout(() => {}, 5000); }',
    'if (how === "late") setTimeout(() => { throw new Error("boom-timer"); }, 20);',
    'if (how === "none") console.log("дошла до конца");',
  ].join("\n");
  let stand;
  before(() => { stand = makeStand(); writeFileSync(join(stand.repo, "scripts", "zz-probe-crash.mjs"), PROBE); });
  after(() => stand?.cleanup());
  const run = (how, ...args) => runStation(stand, "zz-probe-crash", args, { env: { VF_PROBE: how }, timeout: 20_000 });

  test("необработанное исключение на верхнем уровне", () => {
    const r = run("throw", "--json");
    assert.equal(r.status, 1, r.out);
    assertJsonError(r, { code: 1, kind: "fail", message: /boom-sync/ });
    assert.match(r.stderr, /boom-sync/, "человеческий текст в stderr остаётся");
  });

  test("необработанный отказ промиса", () => {
    const r = run("reject", "--json");
    assert.equal(r.status, 1, r.out);
    assertJsonError(r, { code: 1, kind: "fail", message: /boom-async/ });
  });

  test("исключение из таймера, уже после разбора", () => {
    const r = run("late", "--json");
    assert.equal(r.status, 1, r.out);
    assertJsonError(r, { code: 1, kind: "fail", message: /boom-timer/ });
  });

  test("ошибка с классом несёт свой код и kind из таблицы", () => {
    const r = run("soft", "--json");
    assert.equal(r.status, 11, r.out);
    assertJsonError(r, { code: 11, kind: "quota", message: /потолок трат/ });
  });

  test("без --json поведение прежнее: stdout пуст, стек в stderr", () => {
    for (const how of ["throw", "reject"]) {
      const r = run(how);
      assert.equal(r.status, 1, `${how}: ${r.out}`);
      assert.equal(r.stdout, "", `${how}: stdout не пуст без --json`);
      assert.match(r.stderr, /boom-/);
    }
  });

  test("без сбоя в JSON-режиме stdout чист от ошибки", () => {
    const r = run("none", "--json");
    assert.equal(r.status, 0, r.out);
    assert.equal(r.stdout.trim(), "дошла до конца");
  });

  // Реальные станции: сбой в работе, а не в разборе флагов. Входа нет — станция обязана сказать это машиной.
  //
  // Вызов «нет входа» у станции plan НЕ описан в тесте: это её же пример из контракта (dry_run_example), у которого каждый
  // плейсхолдер указывает в несуществующее место (mirror.absentCall). Станция, которую позже переведут на plan, правит
  // свой файл и фикстуру, а этот файл не трогает.
  // Пример, у которого пустой вход — законный пустой план (метрики без леджера), объявляет это сам: absent_ok: true.
  const MISSING = "zz-no-such-input";

  /** Один прогон вызова «нет входа» в гермо-стенде; prepare(stand) докладывает в стенд станцию-пробу. */
  function absentRunOnce(st, ex, { prepare } = {}) {
    const stand = makeStand();
    try {
      prepare?.(stand);
      const { args, env } = absentCall(ex, stand);
      for (const a of [...args, ...Object.values(env)]) assert.doesNotMatch(a, /\{[a-z]+\}/, `плейсхолдер не раскрыт: ${a}`);
      const before = snapshot(stand);
      const r = runStation(stand, st, [...args, "--json"], { env });
      return { r, diff: diffSnapshots(before, snapshot(stand)), requests: fetchLog(stand) };
    } finally { stand.cleanup(); }
  }

  /** Что обязана дать станция plan на вызове без входа: отказ кодом 1 и {error} (или законный пустой план по absent_ok). */
  function assertAbsentOutcome(st, ex, run) {
    if (ex.absent_ok) {
      assert.equal(run.r.status, 0, `${st}: absent_ok, а rc ${run.r.status}\n${run.r.out.slice(0, 300)}`);
      assert.doesNotMatch(run.r.stdout, /"error"\s*:/, `${st}: absent_ok, а на stdout {error}`);
    } else {
      assert.equal(run.r.status, 1, `${st}: rc ${run.r.status}\n${run.r.out.slice(0, 300)}`);
      assertJsonError(run.r, { code: 1, kind: "fail" });
    }
    assert.deepEqual(run.diff, [], `${st}: вызов без входа что-то записал`);
    assert.deepEqual(run.requests, [], `${st}: вызов без входа сходил в сеть`);
  }

  test("станции plan: пример вызова без входа — код 1, {error} на stdout, ничего не записано и в сеть не ходили", async (t) => {
    const planned = STATIONS.filter((st) => R[st].c?.dry_run === "plan");
    assert.ok(planned.length >= 6, `станций plan: ${planned.length}`);
    for (const st of planned) {
      await t.test(st, () => {
        const ex = R[st].c.dry_run_example;
        assertAbsentOutcome(st, ex, absentRunOnce(st, ex));
      });
    }
  });

  // Тест тестера: станция, о которой этот файл ничего не знает, проходит ту же проверку без единой правки теста.
  test("новая plan-станция (проба в стенде) проходит «нет входа» без записи в тесте", () => {
    const PROBE_PLAN = [
      'import { existsSync } from "node:fs";',
      'import { die, SoftError } from "./lib/args.mjs";',
      'import { parseStation } from "./lib/contract.mjs";',
      'const CONTRACT = { station: "zz-probe-plan", title: "проба", usage: "usage: node scripts/zz-probe-plan.mjs <in> [--dry-run]", kind: "oneshot",',
      '  inputs: [{ name: "in", kind: "file", required: true, description: "вход" }], outputs: [{ name: "plan", kind: "stdout", description: "план" }],',
      '  flags: [{ name: "dry-run", type: "boolean", description: "план" }], exit_codes: [0, 1, 2], timeout_s: null, dry_run: "plan",',
      '  dry_run_example: { args: ["{fixture}/in.txt", "--dry-run"], expect: "план" } };',
      'try {',
      '  const { positionals } = parseStation(CONTRACT);',
      '  if (!existsSync(positionals[0] ?? "")) throw new SoftError(`нет файла: ${positionals[0]}`);',
      '  console.log("план");',
      '} catch (e) { die(e, CONTRACT.usage); }',
    ].join("\n");
    const prepare = (stand) => writeFileSync(join(stand.repo, "scripts", "zz-probe-plan.mjs"), PROBE_PLAN);
    const stand = makeStand();
    let contract;
    try {
      prepare(stand);
      contract = JSON.parse(runStation(stand, "zz-probe-plan", ["--contract", "--json"]).stdout);
    } finally { stand.cleanup(); }
    assert.deepEqual(validateContract(contract), []);
    assert.equal(contract.dry_run, "plan");
    assertAbsentOutcome("zz-probe-plan", contract.dry_run_example, absentRunOnce("zz-probe-plan", contract.dry_run_example, { prepare }));
  });

  test("cut (не plan): нет входа — необработанный ENOENT выходит {error}, код 1", async () => {
    const r = await runRepoStation("cut", [MISSING, "zz-no-such-video.mp4", "--json"], { env: { VF_OUT: scratch } });
    assert.equal(r.status, 1, `cut: rc ${r.status}\n${r.out.slice(0, 300)}`);
    assertJsonError(r, { code: 1, kind: "fail" });
  });

  // Провал ffmpeg на рендере: статус ffmpeg (в таблицу кодов выхода не входит; на Windows и Linux он разный) наружу не идёт —
  // код 1, а сам статус остаётся в тексте. Рендер подменён внедрением (inject.mjs,
  // VF_INJECT_FFMPEG_FAIL): замеры и ffprobe настоящие, провал даёт только запись в файл.
  for (const [st, args, text] of [
    ["speedup", ["--factor", "1.25"], /ffmpeg rc 234/],
    ["jumpcut", [], /ffmpeg fail/],
  ]) {
    test(`${st}: рендер ffmpeg упал статусом 234 — код 1, а не статус ffmpeg; {error} в JSON-режиме`, (t) => {
      const why = needTool("ffmpeg") || needTool("ffprobe");
      if (why) return t.skip(why);
      const stand = makeStand();
      try {
        const media = makeMedia(stand);
        const r = runStation(stand, st, [media, ...args, "--json"], { env: { VF_INJECT_FFMPEG_FAIL: "234" } });
        assert.equal(r.status, 1, `${st}: rc ${r.status} (статус ffmpeg 234 ушёл наружу?)\n${r.out.slice(0, 400)}`);
        assertJsonError(r, { code: 1, kind: "fail", message: text, lastLine: true }); // перед ошибкой — строка плана/отчёта
        assert.match(r.stderr, /fake-ffmpeg: рендер подменён/, "хвост stderr ffmpeg остаётся в тексте ошибки");
        const made = readdirSync(stand.media).filter((f) => f !== "input.mp4" && f.endsWith(".mp4"));
        assert.deepEqual(made, [], `${st}: после провала остался выход ${made.join(", ")}`);
      } finally { stand.cleanup(); }
    });
  }

});

describe("контракт и код не расходятся", () => {
  const enumValues = (st, flag) => R[st].c.flags.find((f) => f.name === flag)?.values;
  const same = (a, b) => assert.deepEqual([...a].sort(), [...b].sort());

  test("перечисления флагов совпадают с константами станций", () => {
    same(enumValues("jumpcut", "seam"), SEAMS);
    same(enumValues("cut", "layout"), LAYOUTS);
  });

  test("clip-signals: все пороги из lib объявлены флагами", () => {
    const declared = R["clip-signals"].c.flags.map((f) => f.name);
    for (const n of [...FLAG_NAMES, "force"]) assert.ok(declared.includes(n), `флаг --${n} не объявлен в контракте clip-signals`);
  });

  test("коды выхода каждой станции — из таблицы кодов", () => {
    const table = new Set(EXIT_TABLE.map((r) => r.code));
    for (const st of STATIONS) for (const { code } of R[st].c.exit_codes) assert.ok(table.has(code), `${st}: код ${code}`);
  });

});

// ── --dry-run: пустой каталог, подменённый fetch — ни файлов, ни запросов ───────────────────────

/**
 * Один прогон примера dry-run станции в гермо-стенде. inject — переменные внедрения (tests/fixtures/contract/_support/
 * inject.mjs): мутационные тесты «если процесс при --dry-run запишет — тест это увидит» меняют не текст станции, а её
 * процесс снаружи. Возвращает {skip} без нужного инструмента.
 */
function dryRunOnce(st, { inject = {} } = {}) {
  const ex = R[st].c.dry_run_example;
  const stand = makeStand({ fixture: st });
  try {
    touchFiles(stand, ex.touch);
    if (ex.args.some((a) => a.includes("{media}"))) {
      const why = needTool("ffmpeg") || needTool("ffprobe");
      if (why) return { skip: why };
      makeMedia(stand);
    }
    const args = ex.args.map((a) => expandArg(a, stand));
    const env = Object.fromEntries(Object.entries(ex.env ?? {}).map(([k, v]) => [k, expandArg(v, stand)]));
    for (const a of [...args, ...Object.values(env)]) assert.doesNotMatch(a, /\{[a-z]+\}/, `плейсхолдер не раскрыт: ${a}`);
    const before = snapshot(stand);
    const r = runStation(stand, st, args, { env: { ...env, ...inject } });
    return { ex, r, env, diff: diffSnapshots(before, snapshot(stand)), requests: fetchLog(stand), dir: stand.dir };
  } finally { stand.cleanup(); }
}

describe("--dry-run станций plan", () => {
  test("план без записи и без сети: новых файлов и запросов нет", async (t) => {
    const plan = STATIONS.filter((st) => R[st].c?.dry_run === "plan");
    assert.ok(plan.length >= 6, `станций plan: ${plan.length}`);
    for (const st of plan) {
      await t.test(st, (t2) => {
        const run = dryRunOnce(st);
        if (run.skip) return t2.skip(run.skip);
        assert.equal(run.r.status, 0, run.r.out);
        if (run.ex.expect) assert.match(run.r.out, new RegExp(run.ex.expect), `${st}: dry-run не дошёл до плана — тест был бы пустым`);
        assert.deepEqual(run.diff, [], `${st}: --dry-run что-то записал`);
        assert.deepEqual(run.requests, [], `${st}: --dry-run сходил в сеть`);
      });
    }
  });

  test("clip-signals с кешем печатает план без сети и записи", () => {
    const stand = makeStand({ fixture: "clip-signals" });
    try {
      touchFiles(stand, ["clip.mp4"]);
      const src = join(stand.fixture, "clip.mp4");
      const { size, mtimeMs } = statSync(src);
      writeFileSync(join(stand.fixture, "clip.signals.json"), JSON.stringify({
        schema: SCHEMA, fingerprint: { size, mtime_ms: mtimeMs }, params: DEFAULTS,
      }));
      const before = snapshot(stand);
      const cases = [
        ["clip-signals", [src], /sidecar свежий.*ffmpeg не нужен/s],
        ["clip-signals", [src, "--force"], /sidecar свежий.*принудительный проход ffmpeg/s],
        ["clip-signals", [src, "--black", "1"], /sidecar устарел.*проход ffmpeg/s],
      ];
      for (const [station, args, expected] of cases) {
        const r = runStation(stand, station, [...args, "--dry-run"]);
        assert.equal(r.status, 0, r.out);
        assert.match(r.stdout, expected);
      }
      assert.deepEqual(diffSnapshots(before, snapshot(stand)), []);
      assert.deepEqual(fetchLog(stand), []);
    } finally { stand.cleanup(); }
  });

  test("стенд ловит запись в cwd, в корень репо, в каталог стенда рядом с репо и запрос fetch (тест тестера)", () => {
    const stand = makeStand();
    try {
      writeFileSync(join(stand.repo, "scripts", "zz-probe.mjs"), [
        'import { writeFileSync, mkdirSync } from "node:fs";',
        'import { join } from "node:path";',
        'writeFileSync("leak-cwd.txt", "x");',
        'mkdirSync(join(import.meta.dirname, "..", "out"), { recursive: true });',
        'writeFileSync(join(import.meta.dirname, "..", "out", "leak-root.txt"), "x");',
        'writeFileSync(join(import.meta.dirname, "..", "..", "ledger.json"), "{}");',
        'try { await fetch("https://example.invalid/x", { method: "POST" }); } catch {}',
      ].join("\n"));
      const before = snapshot(stand);
      const r = runStation(stand, "zz-probe", []);
      assert.equal(r.status, 0, r.out);
      const diff = diffSnapshots(before, snapshot(stand));
      assert.ok(diff.includes("добавлено: cwd/leak-cwd.txt"), diff.join("; "));
      assert.ok(diff.includes("добавлено: repo/out/leak-root.txt"), diff.join("; "));
      assert.ok(diff.includes("добавлено: ledger.json"), `запись прямо в каталог стенда не видна: ${diff.join("; ") || "(пусто)"}`);
      assert.deepEqual(fetchLog(stand), ["POST https://example.invalid/x"]);
    } finally { stand.cleanup(); }
  });

  test("журнал запросов подмены fetch (_log) в снимок не входит", () => {
    const stand = makeStand();
    try {
      const before = snapshot(stand);
      writeFileSync(stand.log, "POST https://example.invalid/x\n");
      assert.deepEqual(diffSnapshots(before, snapshot(stand)), []);
    } finally { stand.cleanup(); }
  });

  test("у станций plan пример вызова лежит в контракте, а не в тесте", () => {
    for (const st of STATIONS.filter((s) => R[s].c?.dry_run === "plan")) {
      const ex = R[st].c.dry_run_example;
      assert.ok(Array.isArray(ex?.args) && ex.args.includes("--dry-run"), `${st}: нет dry_run_example`);
      for (const a of ex.args) if (a.startsWith("{fixture}")) {
        const dir = join(REPO, "tests", "fixtures", "contract", st);
        assert.ok(existsSync(dir), `${st}: пример ссылается на {fixture}, а каталога ${dir} нет`);
      }
    }
  });
});

after(() => { if (scratch) rmSync(scratch, { recursive: true, force: true }); });
