// storyboard-lint.mjs — станция «линт раскадровки»
import { existsSync, statSync } from "node:fs";
import { die, UsageError, SoftError } from "./lib/args.mjs";
import { parseStation } from "./lib/contract.mjs";
import { lintFile, loadRules, exitCode, RULES_DIR } from "./lib/storyboard-lint.mjs";

const CONTRACT = {
  station: "storyboard-lint",
  title: "линт раскадровки: разбирает storyboard.md и прогоняет правила каталога lib/storyboard-rules/; ничего не пишет",
  usage: "usage: node scripts/storyboard-lint.mjs <storyboard.md> [--words <words.json>] [--json] [--dry-run]",
  kind: "oneshot",
  inputs: [
    { name: "storyboard.md", kind: "file", required: true, description: "раскадровка (формат — docs/storyboard-format.md)" },
    { name: "words", kind: "file", required: false, description: "пословный транскрипт (по умолчанию words.json рядом с раскадровкой)" },
  ],
  outputs: [
    { name: "находки", kind: "stdout", description: "строки {level, where, detail} и сводка; с --json — {file, rules, findings}; rc 1 только на error" },
  ],
  flags: [
    { name: "words", type: "string", description: "путь к words.json" },
    { name: "json", type: "boolean", description: "находки машиной: {file, rules, findings}" },
    { name: "dry-run", type: "boolean", description: "принимается ради единого вида станций: станция и так ничего не пишет и не ходит в сеть, запуск тот же" },
  ],
  exit_codes: [0, 1, 2],
  timeout_s: null,
  dry_run: "plan",
  dry_run_example: { args: ["{fixture}/clean.md", "--dry-run"], expect: "правил \\d+, находок" },
};
const USAGE = CONTRACT.usage;

async function main() {
  const { flags, positionals } = parseStation(CONTRACT);
  const [file, ...extra] = positionals;
  if (!file) throw new UsageError("нужен путь к storyboard.md");
  if (extra.length) throw new UsageError(`лишние аргументы: ${extra.join(" ")}`);
  if (!existsSync(file) || !statSync(file).isFile()) throw new SoftError(`нет файла: ${file}`);

  if (flags.words && (!existsSync(flags.words) || !statSync(flags.words).isFile())) {
    throw new SoftError(`нет файла: ${flags.words}`);
  }

  let rules;
  try {
    rules = await loadRules();
  } catch (e) {
    // нет каталога правил — поломка установки, а не баг станции: одной строкой, без стека
    throw new SoftError(`правила не загрузились: ${e?.message ?? e}`);
  }
  const findings = lintFile(file, rules, { words: flags.words });
  // «правил нет» обязано отличаться от «проверено, чисто»
  if (rules.length === 0) console.error(`правил нет: проверен только разбор формата (каталог ${RULES_DIR})`);

  if (flags.json) {
    console.log(JSON.stringify({ file, rules: rules.map((r) => r.id), findings }, null, 2));
  } else {
    for (const f of findings) console.log(`${f.level.padEnd(5)}  ${f.where}: ${f.detail} [${f.rule}]`);
    const n = (level) => findings.filter((f) => f.level === level).length;
    console.log(`${file}: правил ${rules.length}, находок ${findings.length} (error ${n("error")}, warn ${n("warn")})`);
  }
  return exitCode(findings);
}

main().then((code) => { process.exitCode = code; }, (e) => die(e, USAGE));
