// mirror.mjs — гермо-стенд для запуска станций (tests/contract.test.mjs, tests/select.test.mjs).
//
// Станция берёт корень репо от своего файла (import.meta.dirname/..): out/, data/, promo/public —
// всё относительно него. Поэтому станцию запускают не из репо, а из КОПИИ исходников во временном каталоге:
// любая запись «в корень» видна снимку, живой леджер и out/ не затрагиваются, а у каталога, из которого
// запущена станция (cwd), нет ни одного файла.
//
//   <tmp>/repo     — копия scripts/, config/audio.json, config/schemas/, design/tokens.json, package.json
//   <tmp>/cwd      — пустой каталог запуска
//   <tmp>/fixture  — копия tests/fixtures/contract/<станция>/ (станция может писать в свою копию, не в репо)
//   <tmp>/media    — сюда ложится сгенерированный lavfi-файл ({media} в примере вызова)
//   <tmp>/_log     — журнал запросов подмены fetch; в снимок не входит
//   <tmp>/*        — всё остальное прямо в каталоге стенда (например леджер {tmp}/ledger.json) снимок видит
//
// Подмена fetch (fake-fetch.mjs) включается NODE_OPTIONS=--import и доходит до дочерних процессов станции. Так же
// подключён inject.mjs — внедрение сбоев и мутантов в процесс снаружи (спит без своей VF_INJECT_*). absentCall выводит
// вызов «нет входа» из примера вызова в контракте: отдельного списка таких вызовов в тесте нет.
import { cpSync, mkdtempSync, mkdirSync, readdirSync, statSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn, spawnSync } from "node:child_process";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = join(HERE, "..", "..", "..", "..");
export const FIXTURES = join(REPO, "tests", "fixtures", "contract");
const PRELOAD = pathToFileURL(join(HERE, "fake-fetch.mjs")).href;
const INJECT = pathToFileURL(join(HERE, "inject.mjs")).href; // спит, пока не задана своя VF_INJECT_*

const COPY = [
  ["scripts", "scripts"], 
  ["config/audio.json", "config/audio.json"], ["design/tokens.json", "design/tokens.json"], ["package.json", "package.json"],
  ["config/camera-vocab.json", "config/camera-vocab.json"],
  ["config/schemas", "config/schemas"], // cut --dry-run проверяет segments.json по схеме до плана: без схем станция падает SchemaDefinitionError
];

/** Новый стенд. fixture — имя каталога в tests/fixtures/contract/ (нет каталога — пустой fixture/). */
export function makeStand({ fixture = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "vf-stand-"));
  const stand = {
    dir, repo: join(dir, "repo"), cwd: join(dir, "cwd"), fixture: join(dir, "fixture"), media: join(dir, "media"),
    log: join(dir, "_log", "fetch.log"), cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
  for (const d of [stand.repo, stand.cwd, stand.fixture, stand.media, dirname(stand.log)]) mkdirSync(d, { recursive: true });
  for (const [from, to] of COPY) {
    cpSync(join(REPO, from), join(stand.repo, to), { recursive: true, filter: (p) => !p.includes("__pycache__") });
  }
  const src = fixture ? join(FIXTURES, fixture) : null;
  if (src && existsSync(src)) cpSync(src, stand.fixture, { recursive: true });
  return stand;
}

/** {fixture} {tmp} {repo} {cwd} {media} в аргументе примера вызова → пути стенда. */
export function expandArg(value, stand) {
  return String(value)
    .replaceAll("{fixture}", stand.fixture).replaceAll("{tmp}", stand.dir)
    .replaceAll("{repo}", stand.repo).replaceAll("{cwd}", stand.cwd)
    .replaceAll("{media}", join(stand.media, "input.mp4"));
}

const PLACEHOLDER = /\{(fixture|tmp|repo|cwd|media)\}/g;

/**
 * Пример вызова из контракта (dry_run_example), у которого КАЖДЫЙ плейсхолдер указывает в несуществующее место стенда:
 * «нет входа» выводится из контракта, а не описывается в тесте вручную. env раскрывается так же. Станция получает те же флаги и те
 * же пути, что в плане, только файлов по ним нет.
 */
export function absentCall(example, stand) {
  const gone = (name) => join(stand.dir, "zz-absent", name === "media" ? join("media", "input.mp4") : name);
  const sub = (value) => String(value).replace(PLACEHOLDER, (_, name) => gone(name));
  return {
    args: example.args.map(sub),
    env: Object.fromEntries(Object.entries(example.env ?? {}).map(([k, v]) => [k, sub(v)])),
  };
}

/** Пустышки по списку (пути от fixture/): mp4 в git не идут (.gitignore), а станции нужен существующий файл. */
export function touchFiles(stand, list = []) {
  for (const rel of list) {
    const p = join(stand.fixture, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, Buffer.alloc(64, 7));
  }
}

/** Шесть секунд lavfi: картинка + звук с трёхсекундной тишиной (1–4 с). Нужен ffmpeg (тест зовёт needTool сам). */
export function makeMedia(stand) {
  const out = join(stand.media, "input.mp4");
  const r = spawnSync("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=25:duration=6",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=6,volume=0:enable='between(t,1,4)'",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", out,
  ], { encoding: "utf8", timeout: 60_000 });
  if (r.status !== 0 || !existsSync(out)) throw new Error(`не собрался lavfi-файл: ${String(r.stderr).slice(-300)}`);
  return out;
}

/**
 * Снимок ВСЕГО каталога стенда: путь → «d» | «f:размер:mtime». Любое добавление, правка и удаление видны разницей.
 * Обходится весь stand.dir, а не список подкаталогов: леджер публикации лежит прямо в нём ({tmp}/ledger.json), и список
 * его не видел. Единственное исключение — _log: журнал запросов подмены fetch пишет сама подмена.
 */
export function snapshot(stand) {
  const map = new Map();
  const walk = (root) => {
    for (const e of readdirSync(root, { withFileTypes: true })) {
      const p = join(root, e.name);
      const key = relative(stand.dir, p).replaceAll("\\", "/");
      if (key === "_log") continue;
      if (e.isDirectory()) { map.set(key, "d"); walk(p); }
      else { const s = statSync(p); map.set(key, `f:${s.size}:${s.mtimeMs}`); }
    }
  };
  walk(stand.dir);
  return map;
}

export function diffSnapshots(before, after) {
  const out = [];
  for (const [k, v] of after) {
    if (!before.has(k)) out.push(`добавлено: ${k}`);
    else if (before.get(k) !== v) out.push(`изменено: ${k}`);
  }
  for (const k of before.keys()) if (!after.has(k)) out.push(`удалено: ${k}`);
  return out;
}

/** Запросы fetch, замеченные подменой (строки «METHOD url»). */
export function fetchLog(stand) {
  return existsSync(stand.log) ? readFileSync(stand.log, "utf8").split(/\r?\n/).filter(Boolean) : [];
}

function envFor(stand, env) {
  const prior = process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : "";
  return {
    ...process.env, GATEWAY_API_KEY: "", GATEWAY_URL: "", VF_FAKE_FETCH_LOG: stand.log,
    NODE_OPTIONS: `${prior}--import ${PRELOAD} --import ${INJECT}`, ...env,
  };
}

/** Станция из копии стенда, синхронно. */
export function runStation(stand, station, args, { env = {}, timeout = 60_000 } = {}) {
  const r = spawnSync(process.execPath, [join(stand.repo, "scripts", `${station}.mjs`), ...args], {
    cwd: stand.cwd, encoding: "utf8", timeout, env: envFor(stand, env),
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", out: `${r.stdout ?? ""}${r.stderr ?? ""}`, error: r.error };
}

/** Станция из РЕАЛЬНОГО репо, асинхронно (обход всех станций пулом, без записи: --contract и отказы разбора argv). */
export function runRepoStation(station, args, { env = {}, timeout = 20_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(REPO, "scripts", `${station}.mjs`), ...args], {
      cwd: REPO, env: { ...process.env, GATEWAY_API_KEY: "", GATEWAY_URL: "", ...env }, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => child.kill(), timeout);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr, out: `${stdout}${stderr}` }); });
    child.on("error", (error) => { clearTimeout(timer); resolve({ status: null, stdout, stderr, out: `${stdout}${stderr}`, error }); });
  });
}

/** Пул: задачи (функции → Promise) по n штук разом; результаты в порядке задач. */
export async function pool(tasks, n = 8) {
  const results = new Array(tasks.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, tasks.length) }, async () => {
    while (next < tasks.length) { const i = next++; results[i] = await tasks[i](); }
  }));
  return results;
}
