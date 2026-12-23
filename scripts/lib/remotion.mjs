// remotion.mjs — как звать Remotion CLI из станций.
// НЕ через `remotion.cmd` + shell:true: на win32 shell не квотит аргументы, и путь с пробелом
// разваливал команду. Команда = текущий node + JS-вход CLI пакета.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SoftError } from "./args.mjs";

/** Имя переменной окружения шва подмены. */
export const REMOTION_CLI_ENV = "VF_REMOTION_CLI";

/** Путь подмены из окружения или null, если рендер настоящий. */
export function remotionSubstitution(env = process.env) {
  const v = env[REMOTION_CLI_ENV];
  return typeof v === "string" && v.trim() ? v : null;
}

/** Строка для stderr станции, когда рендер подменён. */
export const substitutionBanner = (path) =>
  `ВНИМАНИЕ: рендер подменён ${REMOTION_CLI_ENV}=${path} — это НЕ настоящий Remotion: по ролику нельзя судить о кадрах, публиковать его нельзя`;

/** Командная строка для печати (--dry-run, журнал): аргументы с пробелом — в кавычках. */
export function describeCommand(rc) {
  const q = (s) => (/[\s"]/.test(s) ? JSON.stringify(s) : s);
  return [rc.cmd, ...rc.args].map(q).join(" ");
}

/**
 * @param {string} promoDir  проект Remotion (promo/): cwd рендера
 * @param {string[]} args    аргументы CLI (`render <Композиция> <выход> --props=...`)
 * @param {{env?: object}} [o]  окружение (тест подкладывает своё); по умолчанию process.env
 * @returns {{cmd: string, args: string[], options: object}} для spawnSync
 * @throws {SoftError} VF_REMOTION_CLI указывает на несуществующий файл
 */
export function remotionCommand(promoDir, args, { env = process.env } = {}) {
  const options = { cwd: promoDir, stdio: ["ignore", "inherit", "inherit"] };
  const swap = remotionSubstitution(env);
  if (swap) {
    if (!existsSync(swap)) throw new SoftError(`${REMOTION_CLI_ENV} указывает на несуществующий файл: ${swap}`);
    return /\.[cm]?js$/i.test(swap)
      ? { cmd: process.execPath, args: [swap, ...args], options }
      : { cmd: swap, args, options };
  }
  return {
    cmd: process.execPath,
    args: [join(promoDir, "node_modules", "@remotion", "cli", "remotion-cli.js"), ...args],
    options,
  };
}
