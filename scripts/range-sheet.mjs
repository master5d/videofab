// range-sheet.mjs — PNG для осмотра диапазона. Повторный запуск заменяет PNG по указанному пути.
// Картинка не несёт sidecar, маркировку ИИ или проверку раскрытия.
import { statSync } from "node:fs";
import { join, parse, resolve } from "node:path";
import { die, num, SoftError, UsageError } from "./lib/args.mjs";
import { parseStation } from "./lib/contract.mjs";
import { RANGE_SHEET, rangeSheet } from "./lib/frames.mjs";
import { readWords } from "./lib/words.mjs";

const CONTRACT = {
  station: "range-sheet",
  title: "сводная картинка диапазона",
  usage: "usage: node scripts/range-sheet.mjs <video> --from <с> --to <с> [--words <words.json>] [--frames N] [--width W] [--out <png>] [--dry-run]",
  kind: "oneshot",
  inputs: [
    { name: "video", kind: "file", required: true, description: "видео для осмотра" },
    { name: "words.json", kind: "file", required: false, description: "пословный транскрипт" },
  ],
  outputs: [
    { name: "png", kind: "file", path: "<video>.range-<from>-<to>.png", description: "лента кадров, волна звука и полоса слов при --words" },
  ],
  flags: [
    { name: "from", type: "number", required: true, description: "начало диапазона в секундах" },
    { name: "to", type: "number", required: true, description: "конец диапазона в секундах, отрезок до 120 с" },
    { name: "words", type: "path", description: "явный путь к words.json" },
    { name: "frames", type: "number", default: RANGE_SHEET.frames, description: "число кадров от 2 до 24" },
    { name: "width", type: "number", default: RANGE_SHEET.width, description: "ширина PNG в пикселях" },
    { name: "out", type: "path", description: "путь выходного PNG, имеющийся файл заменяется" },
    { name: "dry-run", type: "boolean", description: "план с пропорциями 16:9 без проверки длительности, инструментов и записи" },
  ],
  exit_codes: [0, 1, 2],
  timeout_s: null,
  dry_run: "plan",
  dry_run_example: {
    args: ["{fixture}/clip.mp4", "--from", "1", "--to", "7", "--words", "{fixture}/words.json", "--dry-run"],
    touch: ["clip.mp4"],
    expect: "План диапазона",
  },
};

const nameTime = (seconds) => String(seconds).replace(".", "p");

try {
  const { flags, positionals } = parseStation(CONTRACT);
  if (positionals.length !== 1 || !positionals[0].trim()) throw new UsageError("нужен один путь к видео");
  const video = resolve(positionals[0]);
  if (!statSync(video, { throwIfNoEntry: false })?.isFile()) throw new SoftError(`нет видео: ${video}`);
  const from = num(flags, "from");
  const to = num(flags, "to");
  const { dir, name } = parse(video);
  if (flags.out !== undefined && !flags.out.trim()) throw new UsageError("--out: нужен путь к PNG");
  const out = flags.out ?? join(dir, `${name}.range-${nameTime(from)}-${nameTime(to)}.png`);
  const words = flags.words === undefined ? undefined : readWords(flags.words);
  const dryRun = flags["dry-run"];
  const report = rangeSheet({ video, from, to, words, frames: num(flags, "frames"),
    width: num(flags, "width"), out, dryRun });

  if (words === undefined) console.error("подписей слов нет: --words не задан");
  else if (report.word_count === 0) console.error("слов в диапазоне нет");
  if (report.has_audio === false) console.error("звука нет");
  if (flags.json) console.log(JSON.stringify(report));
  else {
    const { layout, times, word_count } = report;
    console.log(`${dryRun ? "План диапазона" : "Диапазон"}: ${layout.width}×${layout.height}, кадров ${layout.frames}, слов ${word_count}`);
    console.log(`Кадры, с: ${times.map((time) => Number(time.toFixed(6))).join(", ")}`);
    if (dryRun) console.log("Длина видео не проверялась, пропорции для плана 16:9");
    console.log(`→ ${report.out}`);
  }
} catch (error) {
  die(error, CONTRACT.usage);
}
