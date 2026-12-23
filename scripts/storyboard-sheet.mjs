// Решение: файлы шота — артефакты frames. Файл mid означает готовый рендер.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { die, SoftError, UsageError } from "./lib/args.mjs";
import { parseStation } from "./lib/contract.mjs";
import { parseStoryboard } from "./lib/storyboard.mjs";
import { decodeStoryboard } from "./lib/storyboard-lint.mjs";
import { buildStoryboardSheet, insideDirectory } from "./lib/storyboard-sheet.mjs";

const CONTRACT = {
  station: "storyboard-sheet",
  title: "лист всех шотов раскадровки",
  usage: "usage: node scripts/storyboard-sheet.mjs <storyboard.md> [--out <html>] [--dry-run]",
  kind: "oneshot",
  inputs: [
    { name: "storyboard.md", kind: "file", required: true, description: "раскадровка и относительные пути к кадрам" },
  ],
  outputs: [
    { name: "лист шотов", kind: "file", description: "<имя>.sheet.html рядом с раскадровкой или файл --out" },
    { name: "сводка", kind: "stdout", description: "число шотов, время, статусы рендера и путь листа" },
  ],
  flags: [
    { name: "out", type: "string", description: "другой путь к странице" },
    { name: "dry-run", type: "boolean", description: "проверить файлы и вывести сводку без записи страницы" },
  ],
  exit_codes: [0, 1, 2],
  timeout_s: null,
  dry_run: "plan",
  dry_run_example: { args: ["{fixture}/storyboard.md", "--dry-run"], expect: "1 шотов · суммарно 4 с" },
};

function writePage(output, html) {
  const temp = `${output}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, html, { encoding: "utf8", flag: "wx" });
    renameSync(temp, output);
  } catch (error) {
    if (error.code !== "EEXIST" && existsSync(temp)) unlinkSync(temp);
    throw new SoftError(`лист не записан: ${error.message}`);
  }
}

function main() {
  const { flags, positionals } = parseStation(CONTRACT);
  const [file, ...extra] = positionals;
  if (!file) throw new UsageError("нужен путь к storyboard.md");
  if (extra.length) throw new UsageError(`лишние аргументы: ${extra.join(" ")}`);
  const input = resolve(file);
  const directory = dirname(input);
  const output = resolve(flags.out ?? `${input.slice(0, input.length - extname(input).length)}.sheet.html`);
  if (!relative(input, output) || (existsSync(input) && existsSync(output)
    && !relative(realpathSync(input), realpathSync(output)))) {
    throw new UsageError("--out совпадает с входом");
  }
  if (!existsSync(input) || !statSync(input).isFile()) throw new SoftError(`нет файла: ${file}`);
  const outputDirectory = dirname(output);
  if (isAbsolute(relative(outputDirectory, directory))) {
    throw new UsageError("--out должен быть на том же диске, чтобы сохранить относительные ссылки на кадры");
  }

  const decoded = decodeStoryboard(readFileSync(input));
  if (decoded.error) throw new SoftError(`${decoded.where}: ${decoded.error}`);
  const storyboard = parseStoryboard(decoded.text);
  const findings = storyboard.findings;
  const print = ({ level, where, detail }) => console.error(`${level} ${where}: ${detail}`);
  if (findings.some(({ level }) => level === "error")) {
    findings.slice(0, 5).forEach(print);
    throw new SoftError("сначала запусти storyboard-lint");
  }
  findings.forEach(print);
  const realDirectory = realpathSync(directory);
  const exists = (frame) => {
    if (!existsSync(frame)) return false;
    const realFrame = realpathSync(frame);
    return insideDirectory(realDirectory, realFrame) && statSync(realFrame).isFile();
  };
  const { html, summary } = buildStoryboardSheet(storyboard, { directory, outputDirectory, exists });
  if (!flags["dry-run"]) writePage(output, html);
  console.log(`${summary}\n${output}`);
}

try { main(); } catch (error) { die(error, CONTRACT.usage); }
