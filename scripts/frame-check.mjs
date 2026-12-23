import { statSync } from "node:fs";
import { extname, resolve } from "node:path";
import { die, SoftError, UsageError } from "./lib/args.mjs";
import { parseStation } from "./lib/contract.mjs";
import { checkFrame, framePlan } from "./lib/frame-check.mjs";

const CONTRACT = {
  station: "frame-check",
  title: "проверка кадра готового клипа: титры, стоп-кадр и громкость",
  usage: "usage: node scripts/frame-check.mjs <video.mp4|image.png> [--dry-run]",
  kind: "oneshot",
  inputs: [
    { name: "media", kind: "file", required: true, description: "готовый клип или обложка рядом с sidecar" },
    { name: "VF_FRAME_CHECK_CONFIG", kind: "env", required: false, description: "другой файл настроек вместо config/frame-check.json" },
  ],
  outputs: [{ name: "итог", kind: "stdout", description: "план или итог проверки; находки с таймкодом и пропуски проверок печатаются в stderr" }],
  flags: [{ name: "dry-run", type: "boolean", description: "показать план без запуска инструментов и записи файлов" }],
  exit_codes: [0, 1, 2, 3],
  timeout_s: null,
  dry_run: "plan",
  dry_run_example: { args: ["{fixture}/cover.png", "--dry-run"], expect: "план" },
};

try {
  const { flags, positionals } = parseStation(CONTRACT);
  if (positionals.length !== 1) throw new UsageError("нужен один путь к MP4 или PNG");
  const file = resolve(positionals[0]);
  if (![".mp4", ".png"].includes(extname(file).toLowerCase())) throw new UsageError("ожидается MP4 или PNG");
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) throw new SoftError("нет файла " + file);
  if (flags["dry-run"]) {
    const plan = framePlan(file);
    console.log(flags.json ? JSON.stringify({ plan }) :
      "[dry-run] план проверки " + file + "\nВходы: " + plan.inputs.join(", ") + "\nПроверки: " + plan.checks.join(", "));
  } else {
    const report = checkFrame(file, { config: process.env.VF_FRAME_CHECK_CONFIG || undefined });
    for (const message of report.findings) console.error("FAIL " + message);
    for (const message of report.unchecked) console.error("НЕ ПРОВЕРЕНО: " + message);
    for (const message of report.warnings) console.error(message);
    const code = report.unchecked.length ? 3 : report.findings.length ? 1 : 0;
    if (flags.json) console.log(JSON.stringify({ code, ...report }));
    else {
      for (const note of report.notes) console.log(note);
      if (!code) console.log("OK " + file);
    }
    process.exitCode = code;
  }
} catch (error) {
  die(error, CONTRACT.usage);
}
