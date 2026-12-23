// contract.mjs — машинный контракт станции video-fab и отказ на незнакомый флаг.
//
// Станция объявляет контракт СВОЕЙ константой CONTRACT в начале своего файла: входы, выходы, флаги, коды выхода
// (подмножество таблицы из lib/exit-codes.mjs), таймаут по умолчанию и поле dry_run. Общего реестра нет:
// тест (tests/contract.test.mjs) обходит scripts/*.mjs и спрашивает у каждой станции `--contract --json`.
//
// Список известных флагов — ТОЛЬКО контракт: второго списка (`booleans: [...]` у станции) нет. Незнакомый флаг —
// UsageError «неизвестный флаг --x» → die() печатает usage и выходит кодом 2. Так же и значение enum-флага вне его
// `values`: перечисление в контракте — проверка, а не документация. Не сверяются с кодом `exit_codes` и `timeout_s`.
//
// С `--json` станция-процесс ловит и необработанное исключение с отказом промиса: {error: {code, kind, message}} на stdout
// и код выхода по классу ошибки (lib/args.mjs, setJsonMode). Ошибка, которую станция сама превращает в `process.exit(n)`
// с `console.error`, этого не получает: такие места переводятся на `die(new SoftError(..., {exitCode}))`.
import { EXIT_TABLE } from "./exit-codes.mjs";
import { parseArgs, UsageError, setJsonMode, writeOut } from "./args.mjs";

export const CONTRACT_SCHEMA = "video-fab/station-contract/1";
export const KINDS = ["oneshot", "daemon"];
export const DRY_RUN_MODES = ["plan", "none", "n/a"];
export const FLAG_TYPES = ["boolean", "string", "number", "path", "enum"];
export const INPUT_KINDS = ["file", "dir", "text", "env", "service"];
export const OUTPUT_KINDS = ["file", "dir", "stdout", "server", "remote"];

/** Флаги, которые есть у каждой станции без объявления. */
export const COMMON_FLAGS = Object.freeze([
  { name: "contract", type: "boolean", common: true, description: "напечатать контракт станции и выйти 0 (с --json — JSON)" },
  { name: "json", type: "boolean", common: true, description: "машинный режим: --contract печатает JSON, ошибка — {error: {code, kind, message}} на stdout" },
].map(Object.freeze));

const NAME = /^[a-z0-9][a-z0-9-]*$/;
const tableRow = (code) => EXIT_TABLE.find((r) => r.code === code);

/** Флаги станции + общие (общие — если станция не объявила одноимённый сама), для подкоманды — только её. */
function flagList(contract, command = null) {
  const own = (contract.flags ?? []).filter((f) => !command || !f.commands || f.commands.includes(command));
  const names = new Set((contract.flags ?? []).map((f) => f.name));
  return [...own, ...COMMON_FLAGS.filter((f) => !names.has(f.name))];
}

/** Имена всех допустимых флагов (для подкоманды — только её и общие). */
export const knownFlags = (contract, command = null) => new Set(flagList(contract, command).map((f) => f.name));

/** Имена флагов без значения. */
export const booleanFlags = (contract, command = null) =>
  new Set(flagList(contract, command).filter((f) => f.type === "boolean").map((f) => f.name));

/** Контракт в том виде, в каком его печатает --contract --json: коды выхода — с классом и смыслом из таблицы. */
export function describeContract(contract) {
  return {
    schema: CONTRACT_SCHEMA,
    station: contract.station, title: contract.title, usage: contract.usage, kind: contract.kind,
    ...(contract.commands ? { commands: contract.commands } : {}),
    inputs: contract.inputs, outputs: contract.outputs,
    flags: flagList(contract),
    exit_codes: contract.exit_codes.map((code) => {
      const r = tableRow(code);
      return r ? { code, kind: r.kind, means: r.means } : { code, kind: "unknown", means: "" };
    }),
    timeout_s: contract.timeout_s,
    dry_run: contract.dry_run,
    ...(contract.dry_run_example ? { dry_run_example: contract.dry_run_example } : {}),
  };
}

/** Что не так с контрактом (в печатном виде). Пустой список — контракт годен. */
export function validateContract(c) {
  const p = [];
  if (!c || typeof c !== "object" || Array.isArray(c)) return ["контракт — не объект"];
  const text = (v, what) => { if (typeof v !== "string" || !v.trim()) p.push(`${what}: нужна непустая строка`); };
  const oneOf = (v, list, what) => { if (!list.includes(v)) p.push(`${what}: «${v}», допустимо ${list.join("|")}`); };

  if (c.schema !== CONTRACT_SCHEMA) p.push(`schema: ожидалось ${CONTRACT_SCHEMA}, получено ${c.schema}`);
  text(c.station, "station");
  if (typeof c.station === "string" && !NAME.test(c.station)) p.push(`station: «${c.station}» — имя файла без .mjs в нижнем регистре`);
  text(c.title, "title");
  if (typeof c.usage !== "string" || !c.usage.startsWith("usage:")) p.push("usage: строка должна начинаться с «usage:»");
  oneOf(c.kind, KINDS, "kind");

  const commandNames = new Set();
  if (c.commands !== undefined) {
    if (!Array.isArray(c.commands) || !c.commands.length) p.push("commands: нужен непустой список, если подкоманды есть");
    else for (const cmd of c.commands) {
      text(cmd?.name, "commands[].name"); text(cmd?.summary, `commands[${cmd?.name}].summary`);
      commandNames.add(cmd?.name);
    }
  }

  const list = (v, what, each) => {
    if (!Array.isArray(v)) { p.push(`${what}: нужен список`); return; }
    v.forEach((row, i) => each(row ?? {}, `${what}[${i}]`));
  };
  list(c.inputs, "inputs", (r, w) => {
    text(r.name, `${w}.name`); oneOf(r.kind, INPUT_KINDS, `${w}.kind`);
    if (typeof r.required !== "boolean") p.push(`${w}.required: нужен boolean`);
    text(r.description, `${w}.description`);
  });
  list(c.outputs, "outputs", (r, w) => {
    text(r.name, `${w}.name`); oneOf(r.kind, OUTPUT_KINDS, `${w}.kind`);
    if (r.path !== undefined) text(r.path, `${w}.path`);
    text(r.description, `${w}.description`);
  });
  // станция, поднимающая сервер, сама не выходит: помощник станка, читающий контракт, не должен ждать её выхода
  if (Array.isArray(c.outputs) && c.outputs.some((r) => r?.kind === "server") && c.kind !== "daemon") {
    p.push(`kind: у станции с выходом kind server — daemon (слушает порт и сама не выходит), получено «${c.kind}»`);
  }

  const flagNames = new Set();
  list(c.flags, "flags", (f, w) => {
    if (typeof f.name !== "string" || !NAME.test(f.name)) p.push(`${w}.name: «${f.name}» — нужно имя вида kebab-case без «--»`);
    if (flagNames.has(f.name)) p.push(`${w}: повтор имени --${f.name}`);
    flagNames.add(f.name);
    oneOf(f.type, FLAG_TYPES, `${w}.type`);
    if (f.type === "enum" && (!Array.isArray(f.values) || !f.values.length)) p.push(`${w}: у enum нужен непустой values`);
    if (f.commands !== undefined) {
      if (!Array.isArray(f.commands) || !f.commands.length) p.push(`${w}.commands: нужен непустой список`);
      else for (const cn of f.commands) if (!commandNames.has(cn)) p.push(`${w}.commands: подкоманды «${cn}» нет в commands`);
    }
    text(f.description, `${w}.description`);
  });

  if (!Array.isArray(c.exit_codes) || !c.exit_codes.length) p.push("exit_codes: нужен непустой список");
  else {
    const seen = new Set();
    for (const r of c.exit_codes) {
      const row = tableRow(r?.code);
      if (!row) p.push(`exit_codes: код ${r?.code} — не из таблицы кодов`);
      else if (r.kind !== row.kind) p.push(`exit_codes: код ${r.code} назван «${r.kind}», в таблице — «${row.kind}»`);
      if (seen.has(r?.code)) p.push(`exit_codes: повтор кода ${r?.code}`);
      seen.add(r?.code);
    }
    for (const must of c.kind === "daemon" ? [1, 2] : [0, 1, 2]) {
      if (!seen.has(must)) p.push(`exit_codes: нет обязательного кода ${must}`);
    }
  }

  if (c.timeout_s !== null && !(typeof c.timeout_s === "number" && Number.isFinite(c.timeout_s) && c.timeout_s > 0)) {
    p.push("timeout_s: число секунд > 0 или null");
  }

  oneOf(c.dry_run, DRY_RUN_MODES, "dry_run");
  const hasFlag = flagNames.has("dry-run");
  if (c.kind === "daemon" && c.dry_run !== "n/a") p.push(`dry_run: у kind daemon — n/a, получено «${c.dry_run}»`);
  if (c.kind !== "daemon" && c.dry_run === "n/a") p.push("dry_run: n/a допустим только для kind daemon");
  if (c.dry_run === "plan") {
    if (!hasFlag) p.push("dry_run plan: флаг --dry-run не объявлен в flags");
    const ex = c.dry_run_example;
    if (!ex || typeof ex !== "object") p.push("dry_run plan: нужен dry_run_example {args, ...}");
    else {
      if (!Array.isArray(ex.args) || !ex.args.every((a) => typeof a === "string") || !ex.args.includes("--dry-run")) {
        p.push("dry_run_example.args: список строк с --dry-run");
      }
      if (ex.env !== undefined && !(ex.env && typeof ex.env === "object" && Object.values(ex.env).every((v) => typeof v === "string"))) p.push("dry_run_example.env: объект строк");
      if (ex.touch !== undefined && !(Array.isArray(ex.touch) && ex.touch.every((t) => typeof t === "string"))) p.push("dry_run_example.touch: список строк");
      if (ex.absent_ok !== undefined && typeof ex.absent_ok !== "boolean") p.push("dry_run_example.absent_ok: нужен boolean");
      if (ex.expect !== undefined) {
        try { new RegExp(ex.expect); } catch { p.push("dry_run_example.expect: не регэксп"); }
      }
    }
  } else {
    if (hasFlag) p.push(`dry_run ${c.dry_run}: флаг --dry-run объявлен, а плана нет — поставь dry_run plan и пример вызова`);
    if (c.dry_run_example !== undefined) p.push(`dry_run ${c.dry_run}: dry_run_example не нужен`);
  }
  return p;
}

/** Читаемый вид контракта (--contract без --json). */
export function formatContract(c) {
  const lines = [`${c.station} — ${c.title}`, c.usage, `вид: ${c.kind} · dry_run: ${c.dry_run} · таймаут: ${c.timeout_s === null ? "нет" : `${c.timeout_s} с`}`];
  if (c.commands) lines.push("команды:", ...c.commands.map((x) => `  ${x.name} — ${x.summary}`));
  lines.push("входы:", ...c.inputs.map((i) => `  ${i.name} (${i.kind}${i.required ? ", обязателен" : ""}) — ${i.description}`));
  lines.push("выходы:", ...c.outputs.map((o) => `  ${o.path ?? o.name} (${o.kind}) — ${o.description}`));
  lines.push("флаги:", ...c.flags.map((f) => {
    const t = f.type === "enum" ? f.values.join("|") : f.type;
    const d = f.default !== undefined ? `, по умолчанию ${f.default}` : "";
    return `  --${f.name} <${t}>${f.required ? " (обязателен)" : ""}${d}${f.commands ? ` [${f.commands.join(",")}]` : ""} — ${f.description}`;
  }));
  lines.push("коды выхода:", ...c.exit_codes.map((r) => `  ${r.code} ${r.kind} — ${r.means}`));
  return `${lines.join("\n")}\n`;
}

/**
 * Вызов просит JSON-режим: `--json` или `--json=true`. После «--» всё позиционное, и «--json» там не флаг.
 */
function wantsJson(argv) {
  const end = argv.indexOf("--");
  return (end < 0 ? argv : argv.slice(0, end)).some((a) => a === "--json" || a === "--json=true");
}

/**
 * Разбор argv станции по её контракту — вместо parseArgs. Известные флаги и булевы берутся из контракта;
 * `--contract` печатает контракт и выходит 0 раньше всякой проверки обязательных аргументов.
 * Станция с подкомандами (contract.commands): первая позиционная — подкоманда, флаг чужой подкоманды — отказ.
 * @param {object} contract  CONTRACT станции
 * @param {string[]} [argv]
 * @param {{out?: (s:string)=>void, exit?: (code:number)=>void}} [io]  подмена вывода и выхода (тесты)
 * @returns {{flags: Record<string,string|true>, positionals: string[], command: string|null}}
 */
export function parseStation(contract, argv, { out = writeOut, exit = (c) => process.exit(c) } = {}) {
  // вызов без argv — станция-процесс: только она вешает ловушку необработанных ошибок (lib/args.mjs, setJsonMode);
  // тест разбора с явным argv процесс раннера не трогает
  const live = argv === undefined;
  argv ??= process.argv.slice(2);
  // до разбора: ошибка самого разбора тоже должна выйти машиной, если вызов был с --json
  if (wantsJson(argv)) setJsonMode(true, { crash: live });
  const { flags, positionals } = parseArgs(argv, { booleans: booleanFlags(contract), known: knownFlags(contract) });

  if (flags.contract === true) {
    const c = describeContract(contract);
    out(flags.json === true ? `${JSON.stringify(c, null, 2)}\n` : formatContract(c));
    exit(0);
    return { flags, positionals, command: null };
  }

  let command = null;
  if (contract.commands) {
    command = positionals[0] ?? null;
    const names = contract.commands.map((c) => c.name);
    if (command === null) throw new UsageError(`нужна команда: ${names.join(" | ")}`);
    if (!names.includes(command)) throw new UsageError(`неизвестная команда «${command}» (есть: ${names.join(", ")})`);
    const own = knownFlags(contract, command);
    for (const name of Object.keys(flags)) {
      if (!own.has(name)) {
        const def = contract.flags.find((f) => f.name === name);
        throw new UsageError(`--${name} не относится к команде «${command}» (он для: ${def?.commands?.join(", ")})`);
      }
    }
  }
  // значения enum — из контракта же: «values» не документация, а проверка; у станции второго списка нет
  for (const f of flagList(contract, command)) {
    if (f.type === "enum" && flags[f.name] !== undefined && !f.values.includes(flags[f.name])) {
      throw new UsageError(`--${f.name}: допустимо ${f.values.join("|")}, получено «${flags[f.name]}»`);
    }
  }
  return { flags, positionals, command };
}
