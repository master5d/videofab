// args.mjs — общий разбор argv для станций video-fab.
//
// Почему это отдельный файл: копия хелпера `flag()` жила в шести скриптах, и в одном из них
// она принимала ЗНАЧЕНИЕ флага за позиционный аргумент — `query "X" --k 8` давало scope="8"
// и поиск падал в «индексов нет». Здесь значение флага
// потребляется парсером, поэтому в positionals оно попасть не может по построению.

import { writeSync } from "node:fs";
import { EXIT, EXIT_TABLE, exitCodeOf } from "./exit-codes.mjs";

/** Флаг, аргумент, формат входа — код 2: вызывающий чинит вызов, а не повторяет его как есть. */
export class UsageError extends Error {
  exitCode = EXIT.USAGE;
}

/**
 * Ожидаемое состояние, а не поломка: «файл уже публиковали», «нет файла», «нет токена».
 * Печатается одной строкой без стектрейса — стек здесь врёт, будто это баг инструмента.
 * Код по умолчанию 1; состояние со своим классом несёт код таблицы (потолок денег — 11).
 */
export class SoftError extends Error {
  constructor(message, { exitCode = EXIT.FAIL } = {}) {
    super(message);
    this.exitCode = exitCode;
  }
}

// JSON-режим (--json у любой станции, lib/contract.mjs): ошибка уходит ещё и машиной — {error: {code, kind, message}}
// на stdout одной строкой. Человеческий текст в stderr остаётся: стек и usage нужны тому, кто читает глазами.
//
// Состояние — на процесс станции. Тест разбора, включивший режим, обязан его выключить: setJsonMode(false).
// crash: true — процесс станции дополнительно ловит необработанное исключение и необработанный отказ промиса и выходит
// тем же {error} (раньше они давали стек и пустой stdout: машина не отличала «станция упала» от «станция молчит»).
// Ловушки вешает только станция-процесс (parseStation без своего argv); раннер тестов их не получает.
let jsonMode = false;
let crashTraps = false;
const onCrash = (err) => die(err instanceof Error ? err : new Error(String(err)), "");
export function setJsonMode(on = true, { crash = false } = {}) {
  jsonMode = Boolean(on);
  if (jsonMode && crash && !crashTraps) {
    process.on("uncaughtException", onCrash);
    process.on("unhandledRejection", onCrash);
    crashTraps = true;
  } else if (!jsonMode && crashTraps) {
    process.off("uncaughtException", onCrash);
    process.off("unhandledRejection", onCrash);
    crashTraps = false;
  }
}
export const isJsonMode = () => jsonMode;

/** Синхронная запись в stdout: после неё станция сразу выходит process.exit, и асинхронный хвост потерялся бы. */
export function writeOut(text) {
  try { writeSync(1, text); } catch { process.stdout.write(text); }
}

/**
 * @param {string[]} argv               обычно process.argv.slice(2)
 * @param {{booleans?: string[], known?: Iterable<string>}} opts
 *   booleans — имена флагов БЕЗ значения (--dry-run и т.п.);
 *   known — все допустимые имена флагов: незнакомое — UsageError «неизвестный флаг», а не молчаливое значение
 *   по умолчанию. Станции берут список из своего контракта.
 * @returns {{flags: Record<string,string|true>, positionals: string[]}}
 */
export function parseArgs(argv, { booleans = [], known = null } = {}) {
  const bool = new Set(booleans);
  const allowed = known ? new Set(known) : null;
  const flags = Object.create(null);
  const positionals = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { positionals.push(a); continue; }
    if (a === "--") { positionals.push(...argv.slice(i + 1)); break; }

    const eq = a.indexOf("=");
    const name = eq >= 0 ? a.slice(2, eq) : a.slice(2);
    if (!name) throw new UsageError(`пустое имя флага в «${a}»`);
    if (allowed && !allowed.has(name)) throw new UsageError(`неизвестный флаг --${name}`);

    if (eq >= 0) {
      const v = a.slice(eq + 1);
      // булев флаг с «=»: `--dry-run=false` раньше клал строку "false", и Boolean("false")
      // делал dry-run из его отмены
      if (bool.has(name)) {
        if (v !== "true" && v !== "false") throw new UsageError(`--${name} принимает только true|false, получено «${v}»`);
        flags[name] = v === "true";
      } else flags[name] = v;
      continue;
    }
    if (bool.has(name)) { flags[name] = true; continue; }

    const next = argv[i + 1];
    // отрицательные числа — законное значение (--noise -45), это не следующий флаг
    if (next === undefined || (next.startsWith("--") && next.length > 2)) {
      throw new UsageError(`флаг --${name} требует значения`);
    }
    flags[name] = next;
    i++;
  }
  return { flags, positionals };
}

/** Число с проверкой: «--max abc» должно падать внятно, а не давать NaN вниз по трубе. */
export function num(flags, name, dflt) {
  const raw = flags[name];
  if (raw === undefined) return dflt;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new UsageError(`--${name} ожидает число, получено «${raw}»`);
  return n;
}

export function str(flags, name, dflt) {
  const raw = flags[name];
  if (raw === undefined) return dflt;
  if (raw === true) throw new UsageError(`--${name} ожидает значение`);
  return String(raw);
}

/** Текст ошибки для человека и для JSON: одна строка, у ошибки с системной причиной — с её кодом. */
function messageOf(err) {
  const why = err?.cause?.code && !String(err.message).includes(err.cause.code) ? ` (${err.cause.code})` : "";
  return `${err?.message ?? String(err)}${why}`;
}

/** {error: {code, kind, message}} — kind по таблице кодов выхода (lib/exit-codes.mjs); свой класс от 20 — «custom». */
export function errorJson(err) {
  const code = exitCodeOf(err);
  const kind = EXIT_TABLE.find((r) => r.code === code)?.kind ?? "custom";
  return { error: { code, kind, message: messageOf(err) } };
}

/**
 * Обёртка точки входа: UsageError печатается как usage (код 2); ошибка с классом (SoftError, сбой гейтвея,
 * голый сбой сети) — одной строкой, код её класса; ошибка без класса — со стеком и кодом 1.
 * В JSON-режиме (--json) к тексту добавляется {error: {code, kind, message}} одной строкой на stdout.
 * Пустой usage (ловушка необработанной ошибки: станция неизвестна) — без строки usage.
 */
export function die(err, usage) {
  const code = exitCodeOf(err);
  if (jsonMode) writeOut(`${JSON.stringify(errorJson(err))}\n`);
  if (err instanceof UsageError) {
    console.error(usage ? `${err.message}\n${usage}` : err.message);
  } else if (err instanceof SoftError || typeof err?.exitCode === "number" || code !== EXIT.FAIL) {
    console.error(messageOf(err));
  } else {
    console.error(err?.stack ?? String(err));
  }
  process.exit(code);
}
