// clip-signals.mjs — станция «сигналы готового клипа»: один проход ffmpeg (blackdetect + freezedetect + scdet) →
// sidecar `<name>.signals.json` рядом с клипом. Отпечаток «размер + mtime»: неизменённый файл с теми же порогами
// повторно не считается (ответ из sidecar, ffmpeg не зовётся); --force — пересчитать. Сигналы — данные, не вердикт:
// найденное чёрное или стоп-кадр rc не меняет (вердикт — у «Проверки кадра готового ролика»). Логика — lib/clip-signals.mjs.
//
// usage:
//   node scripts/clip-signals.mjs <video> [--black 0.5] [--pix-th 0.10] [--freeze 2] [--noise -60] [--scene 10] [--force]
import { existsSync, readFileSync, statSync } from "node:fs";
import { die, UsageError, SoftError } from "./lib/args.mjs";
import { parseStation } from "./lib/contract.mjs";
import { clipSignals, fingerprint, isFresh, paramsFromFlags, sidecarPath, summary } from "./lib/clip-signals.mjs";

const CONTRACT = {
  station: "clip-signals",
  title: "сигналы готового клипа: blackdetect + freezedetect + scdet одним проходом ffmpeg → sidecar .signals.json",
  usage: "usage: node scripts/clip-signals.mjs <video> [--black 0.5] [--pix-th 0.10] [--freeze 2] [--noise -60] [--scene 10] [--force] [--dry-run]",
  kind: "oneshot",
  inputs: [
    { name: "video", kind: "file", required: true, description: "готовый клип" },
  ],
  outputs: [
    { name: "сигналы", kind: "file", path: "<video>.signals.json", description: "<name>.signals.json рядом с клипом; свежий, пока совпали схема, размер, mtime и все пороги" },
    { name: "сводка", kind: "stdout", description: "строка со сводкой найденного; вердикта нет — rc не зависит от найденного" },
  ],
  flags: [
    { name: "dry-run", type: "boolean", description: "напечатать план без запуска станции" },
    { name: "black", type: "number", default: 0.5, description: "минимальная длина чёрного, с" },
    { name: "pix-th", type: "number", default: 0.1, description: "порог пикселя для blackdetect" },
    { name: "freeze", type: "number", default: 2, description: "минимальная длина стоп-кадра, с" },
    { name: "noise", type: "number", default: -60, description: "порог шума freezedetect, дБ" },
    { name: "scene", type: "number", default: 10, description: "порог смены сцены scdet" },
    { name: "force", type: "boolean", description: "пересчитать, даже если sidecar свежий" },
  ],
  exit_codes: [0, 1, 2],
  timeout_s: null,
  dry_run: "plan",
  dry_run_example: {"args":["{fixture}/clip.txt","--black","0.8","--dry-run"],"expect":"ПЛАН.*clip\\.txt.*clip\\.signals\\.json[\\s\\S]*0\\.8[\\s\\S]*sidecar отсутствует.*проход ffmpeg"},
};
const USAGE = CONTRACT.usage;

try {
  // опечатка в имени порога — отказ «неизвестный флаг» (список флагов — из контракта)
  const { flags, positionals } = parseStation(CONTRACT);
  if (!positionals[0]) throw new UsageError("нужен путь к видео");
  if (positionals.length > 1) throw new UsageError(`лишние аргументы: ${positionals.slice(1).join(" ")}`);
  const params = paramsFromFlags(flags);
  const src = positionals[0];
  if (!existsSync(src)) throw new SoftError(`нет файла: ${src}`);
  if (flags["dry-run"]) {
    const path = sidecarPath(src);
    const fp = fingerprint(statSync(src));
    const exists = existsSync(path);
    let side;
    if (exists) {
      try { side = JSON.parse(readFileSync(path, "utf8")); } catch { /* битый sidecar будет пересчитан */ }
    }
    const fresh = isFresh(side, fp, params);
    const state = fresh ? "свежий" : exists ? "устарел" : "отсутствует";
    const action = flags.force ? "принудительный проход ffmpeg" : fresh ? "ffmpeg не нужен" : "проход ffmpeg";
    console.log(`ПЛАН clip-signals: ${src} → ${path}`);
    console.log(`пороги: ${JSON.stringify(params)}`);
    console.log(`sidecar ${state}, ${action}`);
    process.exit(0);
  }
  console.log(summary(src, clipSignals(src, { params, force: flags.force === true })));
} catch (e) { die(e, USAGE); }
