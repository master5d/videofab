// intro-body.mjs — станция «вступление + тело»: N вступлений × одно тело → N роликов `<вступление>+<тело>` склейкой
// копированием потоков, без перерендера. Перед склейкой проверяется совместимость частей (кодек, профиль, размер, fps, звук): несовместимая часть —
// отказ с именем поля, а не молчаливый перекод. Рядом с каждым роликом — sidecar `<имя>.json`: id тела, отпечатки частей,
// что изменено, длительность, synthetic (по частям). Логика — lib/intro-body.mjs.
//
// usage:
//   node scripts/intro-body.mjs <intro>... --body <body> [--body-id <id>] [--out <dir>] [--force] [--dry-run]
import { dirname, join, relative, resolve } from "node:path";
import { die, UsageError, SoftError, str } from "./lib/args.mjs";
import { parseStation } from "./lib/contract.mjs";
import { prepare, executeJoin, formatPlan } from "./lib/intro-body.mjs";
import { readVariations, requireApprovedPack } from "./lib/variations.mjs";
import { EXIT } from "./lib/exit-codes.mjs";

const CONTRACT = {
  station: "intro-body",
  title: "вступление + тело: склейка N вступлений с одним телом копированием потоков, без перерендера",
  usage: "usage: node scripts/intro-body.mjs <intro>... --body <body> [--body-id <id>] [--out <dir>] [--force] [--dry-run] [--require-approved <variations.json>]",
  kind: "oneshot",
  inputs: [
    { name: "intro", kind: "file", required: true, description: "одно или несколько вступлений (позиционные аргументы); у каждого рядом может лежать sidecar <имя>.json с synthetic" },
    { name: "body", kind: "file", required: true, description: "тело ролика (--body), общее для всех склеек; рядом может лежать sidecar <имя>.json с synthetic" },
  ],
  outputs: [
    { name: "ролик", kind: "file", path: "<out>/<intro>+<body>.<ext тела>", description: "по ролику на вступление; потоки скопированы, не перекодированы; пока идёт склейка — черновик <имя>.part.<ext>" },
    { name: "sidecar", kind: "file", path: "<out>/<intro>+<body>.json", description: "id и sha256 тела, sha256 вступления, что изменено, длительность и счёт пакетов, synthetic от частей; при --dry-run не пишется" },
    { name: "план", kind: "stdout", description: "строка на склейку; при --dry-run — план без записи файлов" },
  ],
  flags: [
    { name: "body", type: "path", required: true, description: "тело ролика, общее для всех вступлений" },
    { name: "require-approved", type: "path", description: "манифест variations.json: до склейки проверяет вердикты и отпечатки всех частей пакета" },
    { name: "body-id", type: "string", description: "id тела в sidecar (латиница, цифры, . _ -, до 64 знаков); по умолчанию — первые 16 знаков sha256 тела" },
    { name: "out", type: "path", description: "каталог выхода; по умолчанию <каталог тела>/intro-body" },
    { name: "force", type: "boolean", description: "перезаписать готовые выходы (без него готовый выход — отказ до работы)" },
    { name: "dry-run", type: "boolean", description: "план без записи файлов: части проверены (ffprobe), совместимость и имена выходов рассчитаны, склейка не выполняется" },
  ],
  exit_codes: [0, 1, 2, 3, 4, 12],
  timeout_s: 600, // склейка ffmpeg (ffprobe — 60 с); сети у станции нет
  dry_run: "plan",
  dry_run_example: { args: ["{media}", "--body", "{media}", "--dry-run"], expect: "\\[dry-run\\] склейка не выполнена" },
};
const USAGE = CONTRACT.usage;

try {
  const { flags, positionals: intros } = parseStation(CONTRACT);
  const body = str(flags, "body");
  if (!body) throw new UsageError("нужен --body <тело>");
  if (!intros.length) throw new UsageError("нужно хотя бы одно вступление (позиционные аргументы)");
  const outDir = resolve(str(flags, "out", join(dirname(resolve(body)), "intro-body")));
  const manifest = str(flags, "require-approved");
  let pack, fingerprints;
  if (manifest !== undefined) {
    pack = readVariations(manifest);
    fingerprints = requireApprovedPack(pack);
    if (relative(pack.body.path, resolve(body)) !== "") throw new UsageError(`--body должен указывать на часть ${pack.body.id}`);
    for (const intro of intros) {
      if (!pack.intros.some((part) => relative(part.path, resolve(intro)) === "")) {
        throw new UsageError(`вступление ${intro} отсутствует в пакете`);
      }
    }
  }

  // всё, что можно проверить без записи, — здесь: --dry-run проходит ровно тот же путь и останавливается перед ffmpeg
  const plan = prepare({ body, intros, outDir, bodyId: str(flags, "body-id"), force: flags.force === true });
  if (pack) {
    for (const media of [plan.body, ...plan.jobs.map((job) => job.intro)]) {
      const part = [pack.body, ...pack.intros].find((p) => relative(p.path, resolve(media.path)) === "");
      if (media.sha256 !== fingerprints.get(part.id).sha256) {
        throw new SoftError(`часть ${part.id}: sha256 изменился — нужен повторный просмотр`, { exitCode: EXIT.HUMAN });
      }
    }
  }

  if (flags["dry-run"] === true) {
    console.log(formatPlan(plan));
    console.log("[dry-run] склейка не выполнена, файлы не записаны");
  } else {
    let ok = 0;
    for (const job of plan.jobs) {
      try {
        const r = executeJoin(plan, job);
        ok++;
        console.log(`OK ${r.output} (${job.intro.facts.duration_s} с + ${plan.body.facts.duration_s} с = ${r.duration_s} с, потоки скопированы) + sidecar ${job.sidecar}`);
      } catch (e) {
        console.error(`FAIL ${job.output}: ${e.message}`);
        if (e.exitCode !== undefined && e.exitCode !== 1) throw e; // таймаут и подобное — класс ошибки не прячем
      }
    }
    console.log(`${ok}/${plan.jobs.length} склеек -> ${plan.outDir}`);
    if (ok !== plan.jobs.length) throw new SoftError(`склеено ${ok} из ${plan.jobs.length}`);
  }
} catch (e) { die(e, USAGE); }
