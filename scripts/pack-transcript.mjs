import { readFileSync, writeFileSync } from "node:fs";
import { parse } from "node:path";
import { die, UsageError, writeOut } from "./lib/args.mjs";
import { parseStation } from "./lib/contract.mjs";
import { estimateTokens, packTranscript } from "./lib/pack-transcript.mjs";

const CONTRACT = {
  station: "pack-transcript",
  title: "пофразовая упаковка транскрипта с картой исходных строк",
  usage: "usage: node scripts/pack-transcript.mjs <transcript.json> [--dry-run]",
  kind: "oneshot",
  inputs: [{ name: "transcript.json", kind: "file", required: true, description: "транскрипт, формат — docs/files.md" }],
  outputs: [
    { name: "фразы", kind: "file", path: "<имя>.packed.txt", description: "фразы с таймкодами и краткими метками спикеров" },
    { name: "карта", kind: "file", path: "<имя>.packed.map.json", description: "для каждой фразы — индексы первой и последней строки, с нуля" },
    { name: "токены", kind: "stdout", description: "оценка токенов сырого JSON и упакованного текста" },
  ],
  flags: [{ name: "dry-run", type: "boolean", description: "показать вход и выходы без записи" }],
  exit_codes: [0, 1, 2],
  timeout_s: null,
  dry_run: "plan",
  dry_run_example: { args: ["{fixture}/transcript.json", "--dry-run"], expect: "план упаковки" },
};

try {
  const { flags, positionals: [file, ...extra] } = parseStation(CONTRACT);
  if (!file || extra.length) throw new UsageError("нужен один путь к transcript.json");
  const raw = readFileSync(file, "utf8");
  let segments;
  try { ({ segments } = JSON.parse(raw)); }
  catch { throw new UsageError("не удалось разобрать JSON транскрипта"); }
  if (!Array.isArray(segments) || !segments.every((s) => Number.isFinite(s?.start)
    && Number.isFinite(s.end) && s.start >= 0 && s.end >= s.start && typeof s.text === "string"
    && (s.speaker == null || typeof s.speaker === "string"))) {
    throw new UsageError("ожидается транскрипт {segments:[{start,end,text,speaker?}]}");
  }
  const { dir, name } = parse(file);
  const base = dir ? `${dir}/${name}` : name;
  const textPath = `${base}.packed.txt`;
  const mapPath = `${base}.packed.map.json`;
  const packed = packTranscript(segments);
  if (flags["dry-run"]) {
    writeOut(`план упаковки: ${file} — строк ${segments.length}, фраз ${packed.map.length}\nвыходы: ${textPath}, ${mapPath}\n`);
  } else {
    const output = packed.text ? `${packed.text}\n` : "";
    writeFileSync(textPath, output, "utf8");
    writeFileSync(mapPath, `${JSON.stringify(packed.map)}\n`, "utf8");
    const before = estimateTokens(raw);
    const after = estimateTokens(output);
    const change = Math.round((1 - after / before) * 100);
    writeOut(`токены: сырой ${before} → упакованный ${after} (${change < 0 ? "+" : "−"}${Math.abs(change)} %)\n`);
  }
} catch (error) {
  die(error, CONTRACT.usage);
}
