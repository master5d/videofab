import { spawnSync } from "node:child_process";
import { mkdirSync, statSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { die, SoftError, UsageError } from "./lib/args.mjs";
import { LAYOUTS } from "./lib/clip-layout.mjs";
import { parseStation } from "./lib/contract.mjs";
import { EXIT } from "./lib/exit-codes.mjs";
import { SHEET_FILTER, sheetArgs } from "./lib/frame-sheet.mjs";
import { checkClip, checkPromo, checkSource, cutLayout, probeCutAspect, probeCutSource, readPromoProps, requireClean } from "./lib/precheck.mjs";
import { describeCommand, remotionCommand, remotionSubstitution, substitutionBanner } from "./lib/remotion.mjs";
import { loadSchema, readJsonChecked } from "./lib/schema.mjs";

const CONTRACT = {
  station: "precheck",
  title: "проверка композиции до рендера",
  usage: "usage: node scripts/precheck.mjs cut <segments.json> <источник> [--sheet <out.png> [--only NN] [--layout auto|crop|fit|none] [--subs-band]] | promo --props <json> [--still [--out <out.png>]] [--dry-run]",
  kind: "oneshot",
  commands: [
    { name: "cut", summary: "проверить исходник и окна клипов, по запросу собрать лист раскладки" },
    { name: "promo", summary: "проверить слои Promo, по запросу получить стоп-кадр" },
  ],
  inputs: [
    { name: "segments.json", kind: "file", required: false, description: "сегменты для cut" },
    { name: "источник", kind: "file", required: false, description: "исходное видео для cut" },
    { name: "props", kind: "file", required: false, description: "props.json для promo" },
  ],
  outputs: [
    { name: "итог", kind: "stdout", description: "план или результат проверки" },
    { name: "кадры", kind: "file", path: "<out.png>", description: "контактный лист или стоп-кадр, только по запросу" },
  ],
  flags: [
    { name: "sheet", type: "path", commands: ["cut"], description: "PNG одного листа раскладки (первые 30 с клипа)" },
    { name: "only", type: "number", commands: ["cut"], description: "номер клипа с единицы, без флага проверяются все; лист для первого" },
    { name: "layout", type: "enum", values: LAYOUTS, commands: ["cut"], description: "раскладка листа, по умолчанию auto" },
    { name: "subs-band", type: "boolean", commands: ["cut"], description: "срезать отмеченную полосу исходных субтитров при сборке листа" },
    { name: "props", type: "path", commands: ["promo"], description: "готовый props.json" },
    { name: "still", type: "boolean", commands: ["promo"], description: "получить стоп-кадр композиции Remotion" },
    { name: "out", type: "path", commands: ["promo"], description: "PNG стоп-кадра, по умолчанию promo.still.png рядом с props" },
    { name: "dry-run", type: "boolean", description: "план без запуска инструментов и записи файлов" },
  ],
  exit_codes: [0, 1, 2, 3],
  timeout_s: null,
  dry_run: "plan",
  dry_run_example: { args: ["promo", "--props", "{fixture}/props.json", "--dry-run"], expect: "план" },
};

function runPreview({ cmd, args, options }, out) {
  mkdirSync(dirname(out), { recursive: true });
  const before = statSync(out, { throwIfNoEntry: false });
  const { status, error, signal, stderr } = spawnSync(cmd, args, { ...options, stdio: "pipe", encoding: "utf8", timeout: 300_000 });
  if (status !== 0) {
    throw new SoftError(`PRECHECK UNVERIFIED: НЕ ПРОВЕРЕНО: ${error?.message ?? signal ?? (stderr?.trim() || `код ${status}`)} — ${out}`,
      { exitCode: EXIT.UNVERIFIED });
  }
  const after = statSync(out, { throwIfNoEntry: false });
  if (!after?.isFile() || !after.size || after.mtimeMs === before?.mtimeMs) {
    throw new SoftError(`PRECHECK UNVERIFIED: НЕ ПРОВЕРЕНО: инструмент не записал PNG — ${out}`,
      { exitCode: EXIT.UNVERIFIED });
  }
}

function cutPreview(clip, source, facts, flags, out) {
  let aspect = null;
  try { aspect = probeCutAspect(source); }
  catch (e) { console.error(`ASPECT_UNKNOWN: ${e.message} — окно за спикером выключено, кроп по центру`); }
  const { vf } = cutLayout(clip, facts, { mode: flags.layout, aspect, trimBand: flags["subs-band"] });
  const args = sheetArgs({ input: source, pattern: out, maxSheets: 1 });
  args.splice(args.indexOf("-i"), 0, "-ss", String(clip.start), "-to", String(clip.end));
  args[args.indexOf("-vf") + 1] = [...vf, SHEET_FILTER].join(",");
  // image2 пишет весь путь буквально, в том числе знак процента.
  args.splice(-1, 0, "-update", "1");
  runPreview({ cmd: "ffmpeg", args }, out);
}

function checkCut(positionals, flags) {
  if (positionals.length !== 3) throw new UsageError("cut: нужны segments.json и исходное видео");
  const [, segFile, input] = positionals;
  const source = resolve(input);
  const out = flags.sheet && resolve(flags.sheet);
  const only = flags.only === undefined ? undefined : Number(flags.only);
  if (only !== undefined && (!Number.isSafeInteger(only) || only < 1)) throw new UsageError("--only: нужен номер клипа с единицы");
  if (out && extname(out).toLowerCase() !== ".png") throw new UsageError("--sheet: нужен путь к PNG");
  if (out === source || out === resolve(segFile)) throw new UsageError("--sheet: выход совпадает со входом");
  if (!flags["dry-run"]) {
    const schema = structuredClone(loadSchema("segments"));
    // Числовые границы проверяет checkClip для выбранных отрезков.
    delete schema.$defs.clip.properties.start.minimum;
    delete schema.$defs.clip.properties.end.minimum;
    const { clips } = readJsonChecked(segFile, schema);
    if (only !== undefined && !clips[only - 1]) throw new UsageError("--only: номер вне диапазона клипов");
    if (!clips.length) throw new SoftError(`PRECHECK GAP: нет отрезков — ${segFile}`);
    const facts = probeCutSource(source);
    requireClean(checkSource(facts, source));
    requireClean(clips.flatMap((clip, i) => only !== undefined && only !== i + 1 ? []
      : checkClip(clip, facts.duration_s, `${segFile} · clip-${String(i + 1).padStart(2, "0")}`)));
    if (out) cutPreview(clips[(only ?? 1) - 1], source, facts, flags, out);
  }
  return { source, segments: resolve(segFile), ...(out && { sheet: out, clip: only ?? 1, layout: flags.layout ?? "auto" }) };
}

function checkPromoFile(positionals, flags) {
  if (positionals.length !== 1 || !flags.props) throw new UsageError("promo: нужен --props <json>");
  if (flags.out && !flags.still) throw new UsageError("--out требует --still");
  const props = resolve(flags.props);
  const out = flags.still && resolve(flags.out ?? resolve(dirname(props), "promo.still.png"));
  if (out && extname(out).toLowerCase() !== ".png") throw new UsageError("--out: нужен путь к PNG");
  if (out === props) throw new UsageError("--out: выход совпадает с props");
  requireClean(checkPromo(readPromoProps(props), props));
  if (!out) return { props };
  const promoDir = fileURLToPath(new URL("../promo", import.meta.url));
  const rc = remotionCommand(promoDir, ["still", "Promo", out, `--props=${props}`, "--frame=60"]);
  const swapped = remotionSubstitution();
  if (swapped) console.error(substitutionBanner(swapped));
  if (!flags["dry-run"]) runPreview(rc, out);
  return { props, still: out, command: describeCommand(rc) };
}

try {
  const { command, flags, positionals } = parseStation(CONTRACT);
  const result = command === "cut" ? checkCut(positionals, flags) : checkPromoFile(positionals, flags);
  const key = flags["dry-run"] ? "plan" : "result";
  console.log(flags.json ? JSON.stringify({ [key]: result })
    : `${flags["dry-run"] ? "[dry-run] план проверки" : "OK PRECHECK"} ${command}\n${JSON.stringify(result, null, 2)}`);
} catch (e) {
  die(e, CONTRACT.usage);
}
