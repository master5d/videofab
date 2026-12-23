// make-promo.mjs — промо-ролик 1080x1920, 20 с (Remotion): props.json → mp4 + sidecar.
// usage: node scripts/make-promo.mjs --props path/to/props.json [--out out/promo.mp4] [--dry-run]
//
// props-схема (см. promo/src/Composition.tsx PromoProps):
//   { hookLine1, hookLine2, thoughts:[{text,accent?}]×3, outroTitle, outroSubtitle, outroUrl }
//
// После рендера рядом с роликом и sidecar ложатся лист кадров и стоп-кадры приёма:
// <имя>.sheet-NN.png и <имя>.still-start|mid|peak|seam.png; sidecar называет их в frame_sheet. Склейка — хук→первая мысль
// (4 с), вершина — середина финала (18 с): структура композиции promo/src/Composition.tsx (хук, три мысли и финал по 4 с).
// --dry-run (plan): печатает props и команду рендера, ничего не запускает и не пишет, сеть не нужна.
// Рендер подменяется переменной VF_REMOTION_CLI (lib/remotion.mjs); подмена объявляется в stderr и в sidecar (render_substituted).
//
// Читаемость на 390 px: до рендера станция считает размер каждой надписи props в
// пересчёте на ширину 390 px по исходнику композиции (promo/src/Composition.tsx) и называет надпись мельче порога замечанием
// в stderr, в том числе при --dry-run. Замечание советующее: рендер не останавливает. Исходник не прочитан — «НЕ ПРОВЕРЕНА».
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { markVideo } from "./lib/ai-mark.mjs";
import { writeSidecar } from "./lib/sidecar.mjs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { str, num, die, UsageError, SoftError } from "./lib/args.mjs";
import { parseStation } from "./lib/contract.mjs";
import { siblingPath } from "./lib/media.mjs";
import { remotionCommand, remotionSubstitution, substitutionBanner, describeCommand } from "./lib/remotion.mjs";
import { checkPromo, PRECHECK_BYPASS, PROMO_SCENE_S, readPromoProps, requireClean } from "./lib/precheck.mjs";
import { frameSheetOrWarn, sheetBase, sheetRecord, sheetSummary, sheetPlan } from "./lib/frame-sheet.mjs";
import { promoSrcDir, legibilityReport, SRC_ENV } from "./lib/legibility.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const PROMO = join(ROOT, "promo");
const CONTRACT = {
  station: "make-promo",
  title: "промо-ролик 1080×1920 20 с (Remotion): props.json → mp4 + sidecar synthetic:true",
  usage: "usage: node scripts/make-promo.mjs --props <json> [--out <mp4>] [--no-precheck] [--dry-run]",
  kind: "oneshot",
  inputs: [
    { name: "props", kind: "file", required: true, description: "props.json (флаг --props): hookLine1/2, thoughts×3, outro*" },
    { name: "promo", kind: "dir", required: true, description: "проект Remotion promo/ (npm install там)" },
    { name: "VF_REMOTION_CLI", kind: "env", required: false, description: "подмена рендера: JS-файл вместо входа CLI Remotion (тесты, машины без compositor); подмена объявляется в stderr и в sidecar" },
    { name: SRC_ENV, kind: "env", required: false, description: "каталог исходников композиций (Composition.tsx) вместо promo/src: из него читаются размеры шрифта для проверки читаемости на 390 px; в пустоту — отказ" },
  ],
  outputs: [
    { name: "ролик", kind: "file", path: "out/promo/promo.mp4", description: "mp4 и sidecar .json (synthetic:true, frame_sheet)" },
    { name: "props", kind: "file", path: "out/promo/props.json", description: "props.json рядом с роликом" },
    { name: "лист кадров", kind: "file", path: "out/promo/promo.sheet-NN.png", description: "лист fps=2,scale=384:-1,tile=6x10, по 30 с ролика на лист" },
    { name: "стоп-кадры", kind: "file", path: "out/promo/promo.still-<start|mid|peak|seam>.png", description: "начало, середина, вершина (середина финала), склейка хук→мысль" },
  ],
  flags: [
    { name: "props", type: "path", description: "готовый props.json" },
    { name: "no-precheck", type: "boolean", description: "пропустить предполётную проверку композиции" },
    { name: "out", type: "path", default: "out/promo/promo.mp4", description: "куда писать mp4" },
    { name: "dry-run", type: "boolean", description: "план: props и команда рендера печатаются, рендер не запускается, файлы не пишутся" },
  ],
  exit_codes: [0, 1, 2],
  timeout_s: 300,
  dry_run: "plan",
  dry_run_example: { args: ["--props", "{fixture}/props.json", "--out", "{tmp}/out/promo.mp4", "--dry-run"], expect: "\\[promo\\] --dry-run: рендер не выполнен" },
};
const USAGE = CONTRACT.usage;

let flags;
try {
  ({ flags } = parseStation(CONTRACT));
} catch (e) { die(e, USAGE); }

const propsFile = str(flags, "props");
const dry = Boolean(flags["dry-run"]);
const precheck = !flags["no-precheck"];
if (!precheck) console.error(PRECHECK_BYPASS);
const out = resolve(str(flags, "out", join(ROOT, "out", "promo", "promo.mp4")));

// шов исходников композиций — до рендера
let srcDir;
try { srcDir = promoSrcDir(); } catch (e) { die(e, USAGE); }

let props = null;
try {
  if (propsFile) {
    props = precheck ? readPromoProps(propsFile) : JSON.parse(readFileSync(resolve(propsFile), "utf8"));
  }
  else throw new UsageError("нужен --props <json>");
} catch (e) { die(e, USAGE); }

// нормализация: ровно 3 мысли (и в плане: план, который рендер не пропустит, не печатается)
if (precheck && (!dry || propsFile)) {
  try { requireClean(checkPromo(props, propsFile)); } catch (e) { die(e, USAGE); }
} else if (props && (!Array.isArray(props.thoughts) || props.thoughts.length !== 3)) {
  die(new SoftError(`thoughts должно быть ровно 3 (получено ${props.thoughts?.length})`), USAGE);
}

// remotion render Promo --props=props.json out.mp4
const propsPath = join(dirname(out), "props.json");
let rc;
try { rc = remotionCommand(PROMO, ["render", "Promo", out, `--props=${propsPath}`]); } catch (e) { die(e, USAGE); }
const swapped = remotionSubstitution();
const sidecar = siblingPath(out, ".json"); // не replace(/\.mp4$/): --out x.mov / X.MP4 затирал ролик JSON'ом

// Структура композиции (promo/src/Composition.tsx): хук, три мысли и финал по 4 с = 20 с. Склейка хук→первая мысль — на 4 с;
// вершина — середина финала (16 + 2 с): к ней анимация финала уже села.
const SCENE_S = PROMO_SCENE_S;
const SEAM_S = SCENE_S;
const PEAK_S = SCENE_S * 4 + SCENE_S / 2;
const base = sheetBase(out);

// читаемость надписей на 390 px — до рендера и до первой записи
const checkLegibility = () => {
  legibilityReport({ composition: "promo", props, srcDir, tag: "promo" });
};

if (dry) {
  if (swapped) console.error(substitutionBanner(swapped));
  console.log("[promo] --dry-run: рендер не выполнен, ничего не записано, в сеть не ходили");
  console.log(`[promo] props (в ${propsPath} не записаны):\n${JSON.stringify(props, null, 2)}`);
  checkLegibility();
  console.log(`[promo] команда рендера (cwd ${PROMO}):\n  ${describeCommand(rc)}`);
  console.log(`[promo] sidecar: ${sidecar}`);
  console.log(`[promo] ${sheetPlan(base, { seam: SEAM_S })}`);
} else {
  checkLegibility();
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(propsPath, JSON.stringify(props, null, 2));

  if (swapped) console.error(substitutionBanner(swapped));
  console.log(`[promo] render → ${out}`);
  const r = spawnSync(rc.cmd, rc.args, rc.options);
  if (r.status !== 0) die(new SoftError(`remotion render exit ${r.status ?? r.error?.message ?? r.signal}`), USAGE);
  markVideo(out, { synthetic: true, station: "make-promo" });

  // лист кадров и стоп-кадры приёма рядом с роликом: провал листа громкий, но ролик у него не отнимает
  const sheet = frameSheetOrWarn({ video: out, base, peak: PEAK_S, seam: SEAM_S });
  if (sheet.ok) console.log(`[promo] ${sheetSummary(sheet)}`);

  writeSidecar(sidecar, {
    kind: "promo", engine: "remotion", synthetic: true,
    ...(swapped ? { render_substituted: swapped } : {}),
    title: props.outroTitle ?? "", description: props.outroSubtitle ?? "",
    source: `props:${propsFile}`,
    props, output: out, frame_sheet: sheetRecord(sheet), at: new Date().toISOString(),
  });
  console.log(`[promo] OK ${out} (+ sidecar, synthetic:true)`);
}
