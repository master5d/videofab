// intro-body.mjs — станция «вступление + тело»: склейка N вступлений с ОДНИМ телом
// без перерендера. Вход — вступления и тело, выход — N роликов `<вступление>+<тело>` и по sidecar на каждый.
//
// Склейка — concat-демультиплексор ffmpeg с `-c copy`: пакеты частей переезжают в новый контейнер как есть. Это
// возможно, только если у частей совпадают кодек, профиль, размер, частота кадров и параметры звука: иначе пакеты тела
// пришлось бы переписать, а «без перерендера» — смысл станции. Поэтому первое дело станции — чистая проверка
// совместимости (`incompatibilities`): несовместимая часть — отказ с ИМЕНЕМ поля, а не молчаливый перекод.
//
// Что проверено на ffmpeg 9.1: после склейки вступления с телом число пакетов видео и
// звука равно сумме по частям, данные пакетов те же (слайсы и AAC-кадры совпадают по хешу); единственное отличие —
// mp4-мультиплексор кладёт копию SPS/PPS из avcC в первый ключевой пакет каждой части (+35 байт, кадры не тронуты).
// Длительность контейнера больше суммы на один кадр звука (~23 мс: прайминг AAC сдвигает старт видео), поэтому допуск
// `DURATION_TOLERANCE_S` — доли секунды.
//
// Список concat идёт в ffmpeg через stdin (`-i -`): временного файла нет, и `--dry-run` не нужно учить его не создавать.
// Путь части — с протоколом `file:`: абсолютный путь без него ffmpeg дописывает к адресу списка (`fd:/tmp/…`) и не открывает.
// Копируются только первое видео и первый звук (`-map 0:v:0 -map 0:a:0?`): раскладка частей сравнивается по ним же.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, join, parse, resolve } from "node:path";
import { SoftError, UsageError } from "./args.mjs";
import { EXIT } from "./exit-codes.mjs";
import { writeJsonAtomic } from "./atomic-json.mjs";

export const SCHEMA = "intro-body/v1";

/** Допуск длительности склейки против суммы частей, с: один кадр звука на шов (~23 мс), а потерянная часть — секунды. */
export const DURATION_TOLERANCE_S = 0.1;

const PROBE_TIMEOUT_MS = 60_000;
const JOIN_TIMEOUT_MS = 600_000;

/** Поля, которые обязаны совпасть у тела и вступления. Порядок — порядок находок в отказе. */
export const COMPAT_FIELDS = Object.freeze([
  "video", "streams",
  "video.codec", "video.profile", "video.level", "video.width", "video.height", "video.pix_fmt", "video.fps", "video.sar",
  "audio.codec", "audio.profile", "audio.sample_rate", "audio.channels",
]);
const VIDEO_FIELDS = COMPAT_FIELDS.filter((f) => f.startsWith("video."));
const AUDIO_FIELDS = COMPAT_FIELDS.filter((f) => f.startsWith("audio."));

// ── факты ffprobe ────────────────────────────────────────────────────────────────────────────────

const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));

/** "50/2" → "25/1"; "0/0", "N/A" и мусор → null. Дробь не считается числом: 30000/1001 остаётся точной. */
export function parseRate(raw) {
  const m = /^(\d+)\/(\d+)$/.exec(String(raw ?? "").trim());
  if (!m) return null;
  const n = Number(m[1]), d = Number(m[2]);
  if (!n || !d) return null;
  const g = gcd(n, d);
  return `${n / g}/${d / g}`;
}

const num = (x) => { const n = Number(x); return x !== undefined && x !== null && x !== "" && Number.isFinite(n) ? n : null; };
// SAR неизвестен (нет поля или 0:1) — плееры считают квадратный пиксель; не путать «не указан» с расхождением
const sar = (raw) => { const s = String(raw ?? "").trim(); return !s || s === "N/A" || s === "0:1" ? "1:1" : s; };

/**
 * Ответ `ffprobe -count_packets -show_streams -show_format -of json` → факты о части. Раскладка (`streams`) — только
 * первое видео и первый звук: их и копирует станция.
 */
export function factsFromProbe(probe) {
  const streams = Array.isArray(probe?.streams) ? probe.streams : [];
  const v = streams.find((s) => s.codec_type === "video") ?? null;
  const a = streams.find((s) => s.codec_type === "audio") ?? null;
  return {
    streams: [v && "video", a && "audio"].filter(Boolean).join("+"),
    duration_s: num(probe?.format?.duration),
    video: v && {
      codec: v.codec_name ?? null, profile: v.profile ?? null, level: num(v.level), width: num(v.width), height: num(v.height),
      pix_fmt: v.pix_fmt ?? null, fps: parseRate(v.r_frame_rate), sar: sar(v.sample_aspect_ratio), packets: num(v.nb_read_packets),
    },
    audio: a && {
      codec: a.codec_name ?? null, profile: a.profile ?? null, sample_rate: num(a.sample_rate), channels: num(a.channels),
      packets: num(a.nb_read_packets),
    },
  };
}

const has = (x) => (x ? "есть" : "нет");
const get = (facts, field) => {
  if (field === "streams") return facts.streams;
  const [kind, key] = field.split(".");
  return facts[kind]?.[key];
};

/**
 * Совместимость тела (`ref`) и вступления (`part`) для склейки копированием потоков. Чистая функция:
 * [] — совместимы, иначе список `{field, body, part}` с ИМЕНЕМ поля. Длительность и число пакетов — не совместимость.
 */
export function incompatibilities(ref, part) {
  const out = [];
  if (!ref.video || !part.video) out.push({ field: "video", body: has(ref.video), part: has(part.video) });
  if (ref.streams !== part.streams) out.push({ field: "streams", body: ref.streams, part: part.streams });
  if (ref.video && part.video) {
    for (const f of VIDEO_FIELDS) if (get(ref, f) !== get(part, f)) out.push({ field: f, body: get(ref, f), part: get(part, f) });
  }
  if (ref.audio && part.audio) {
    for (const f of AUDIO_FIELDS) if (get(ref, f) !== get(part, f)) out.push({ field: f, body: get(ref, f), part: get(part, f) });
  }
  return out;
}

/** Отказ несовместимости одной строкой на вступление: «<имя>: поле (тело X, вступление Y); …». */
export function describeIncompat(items) {
  const lines = items.map(({ name, list }) =>
    `${name}: ${list.map((x) => `${x.field} (тело ${x.body}, вступление ${x.part})`).join("; ")}`);
  return `части несовместимы для склейки без перекодирования — ${lines.join(" | ")}`;
}

export class IncompatibleParts extends SoftError {}

// ── имена и план ─────────────────────────────────────────────────────────────────────────────────

/** `<вступление>+<тело><расширение тела>`: суффикс вставляется всегда, расширения тела нет — .mp4. */
export function joinedName(introPath, bodyPath) {
  return `${parse(introPath).name}+${parse(bodyPath).name}${parse(bodyPath).ext || ".mp4"}`;
}

const norm = (p) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));

/**
 * N вступлений → N заданий `{intro, output, part, sidecar}`. Отказ до работы: нет вступлений (использование), два
 * вступления с одним именем выхода, выход/черновик/sidecar на месте любого входа.
 */
export function planJoins({ body, intros, outDir }) {
  if (!intros.length) throw new UsageError("нужно хотя бы одно вступление");
  const inputs = new Set([body, ...intros].map(norm));
  const seen = new Map();
  return intros.map((intro) => {
    const output = join(outDir, joinedName(intro, body));
    const { dir, name, ext } = parse(output);
    const job = { intro, output, part: join(dir, `${name}.part${ext}`), sidecar: join(dir, `${name}.json`) };
    if (seen.has(norm(output))) {
      throw new SoftError(`два вступления дают один выход ${basename(output)}: ${seen.get(norm(output))} и ${intro} — переименуй одно`);
    }
    seen.set(norm(output), intro);
    for (const p of [job.output, job.part, job.sidecar]) {
      if (inputs.has(norm(p))) throw new SoftError(`отказ: ${p} совпал с входом — это перезаписало бы сырьё`);
    }
    return job;
  });
}

// ── ffmpeg ───────────────────────────────────────────────────────────────────────────────────────

/** Список входов concat-демультиплексора. Путь — в одинарных кавычках, апостроф — `'\''`; перевод строки в имени — отказ.
 * `file:` обязателен: список приходит со stdin (`fd:`), и `/tmp/a.mp4` без протокола стал бы `fd:/tmp/a.mp4`. */
export function concatList(paths, { slashes = process.platform === "win32" } = {}) {
  return paths.map((p) => {
    if (/[\r\n]/.test(p)) throw new SoftError(`перевод строки в имени файла порвал бы список склейки: ${JSON.stringify(p)}`);
    return `file 'file:${(slashes ? p.replaceAll("\\", "/") : p).replaceAll("'", "'\\''")}'\n`;
  }).join("");
}

/** Аргументы склейки: список — со stdin, потоки копируются (`-c copy`), фильтров и кодеков нет. */
export function joinArgs(out) {
  return [
    "-hide_banner", "-nostats", "-loglevel", "error", "-y",
    "-f", "concat", "-safe", "0", "-protocol_whitelist", "file,pipe,fd", "-i", "-",
    "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", out,
  ];
}

const tail = (text, n = 8) => String(text ?? "").trim().split(/\r?\n/).slice(-n).join("\n");

/** Внешний инструмент. Нет в PATH — отказ с именем, срок вышел — код 12, а не стек. */
function runTool(cmd, args, { input, timeoutMs, run = spawnSync } = {}) {
  const r = run(cmd, args, { encoding: "utf8", input, timeout: timeoutMs, maxBuffer: 64 << 20, windowsHide: true });
  if (r.error) {
    if (r.error.code === "ENOENT") throw new SoftError(`${cmd} не запустился: нет ${cmd} в PATH`);
    if (r.error.code === "ETIMEDOUT") throw new SoftError(`${cmd}: не уложился в ${timeoutMs / 1000} с`, { exitCode: EXIT.TIMEOUT });
    throw new SoftError(`${cmd} не запустился: ${r.error.message}`);
  }
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** Факты о файле: один проход ffprobe (с подсчётом пакетов — по ним проверяется, что склейка ничего не потеряла). */
export function probeFile(path, { run } = {}) {
  const r = runTool("ffprobe", ["-v", "error", "-count_packets", "-show_streams", "-show_format", "-of", "json", resolve(path)],
    { timeoutMs: PROBE_TIMEOUT_MS, run });
  if (r.status !== 0) throw new SoftError(`ffprobe не прочитал ${path}:\n${tail(r.stderr)}`);
  let json;
  try { json = JSON.parse(r.stdout); } catch { throw new SoftError(`ffprobe вернул не JSON на ${path}`); }
  return factsFromProbe(json);
}

/** sha256 файла потоком: тело может быть в гигабайты. */
export function sha256File(path) {
  const h = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let n = readSync(fd, buf, 0, buf.length, null); n > 0; n = readSync(fd, buf, 0, buf.length, null)) h.update(buf.subarray(0, n));
  } finally { closeSync(fd); }
  return h.digest("hex");
}

// ── сверка результата ────────────────────────────────────────────────────────────────────────────

const round3 = (x) => Math.round(x * 1000) / 1000;

/**
 * Постусловие склейки (чистая функция): длительность в допуске от суммы частей, пакеты видео и звука сошлись по счёту,
 * параметры результата те же, что у первой части (иначе был перекод). [] — склейка верна; поля с префиксом `out:` —
 * расхождение параметров результата.
 */
export function verifyJoin({ parts, out, tolerance = DURATION_TOLERANCE_S }) {
  const problems = [];
  const sum = parts.reduce((s, p) => s + (p.duration_s ?? NaN), 0);
  if (!Number.isFinite(sum) || out.duration_s === null || Math.abs(out.duration_s - sum) > tolerance) {
    problems.push({ field: "duration_s", expected: Number.isFinite(sum) ? round3(sum) : null, got: out.duration_s });
  }
  for (const kind of ["video", "audio"]) {
    if (!parts[0][kind]) continue;
    const expected = parts.reduce((s, p) => s + (p[kind]?.packets ?? NaN), 0);
    const got = out[kind]?.packets ?? null;
    if (!Number.isFinite(expected) || got !== expected) problems.push({ field: `${kind}.packets`, expected: Number.isFinite(expected) ? expected : null, got });
  }
  for (const d of incompatibilities(parts[0], out)) problems.push({ field: `out:${d.field}`, expected: d.body, got: d.part });
  return problems;
}

// ── synthetic и sidecar ──────────────────────────────────────────────────────────────────────────

export function mergeSynthetic(values) {
  if (values.some((v) => v === true)) return true;
  if (values.length && values.every((v) => v === false)) return false;
  return undefined;
}

/** synthetic части из её sidecar `<имя>.json`: нет файла — null («не знаем»); битый — отказ, а не тихое «не знаем». */
export function readPartSynthetic(path) {
  const side = join(parse(path).dir, `${parse(path).name}.json`);
  if (!existsSync(side)) return null;
  let data;
  try { data = JSON.parse(readFileSync(side, "utf8")); } catch (e) {
    throw new SoftError(`sidecar ${side} не читается: ${e.message} — почини файл: без него неизвестно, синтетика ли часть`);
  }
  return typeof data?.synthetic === "boolean" ? data.synthetic : null;
}

/** sidecar склейки: id и отпечаток тела, что изменено, отпечаток вступления, длительность и счёт пакетов результата. */
export function buildSidecar({ plan, job, outFacts, at }) {
  const body = plan.body, intro = job.intro;
  const synthetic = mergeSynthetic([intro.synthetic, body.synthetic]);
  return {
    schema: SCHEMA,
    output: basename(job.output),
    mode: "stream-copy",
    reencoded: false,
    body: {
      id: body.id, id_source: body.id_source, source: basename(body.path), sha256: body.sha256, size: body.size,
      duration_s: body.facts.duration_s,
    },
    intro: { source: basename(intro.path), sha256: intro.sha256, size: intro.size, duration_s: intro.facts.duration_s },
    changed: [{ part: "intro", what: "prepended", source: basename(intro.path), duration_s: intro.facts.duration_s }],
    unchanged: [{ part: "body", id: body.id }],
    streams: outFacts.streams,
    duration_s: round3(outFacts.duration_s),
    expected_duration_s: round3(intro.facts.duration_s + body.facts.duration_s),
    packets: { video: outFacts.video?.packets ?? null, audio: outFacts.audio?.packets ?? null },
    ...(synthetic === undefined ? {} : { synthetic }),
    synthetic_basis: { intro: intro.synthetic ?? null, body: body.synthetic ?? null },
    at,
  };
}

// ── исполнение ───────────────────────────────────────────────────────────────────────────────────

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** id тела: заданный флагом (проверен) или первые 16 символов sha256 файла. */
export function resolveBodyId(flag, sha) {
  if (flag === undefined || flag === null) return { id: sha.slice(0, 16), id_source: "sha256" };
  if (typeof flag !== "string" || !ID_RE.test(flag)) {
    throw new UsageError(`--body-id: латиница, цифры, «.», «_», «-», до 64 знаков, начинается с буквы или цифры; получено «${flag}»`);
  }
  return { id: flag, id_source: "flag" };
}

/**
 * Всё, что станция делает ДО записи (общее для настоящего прогона и --dry-run): файлы на месте, факты ffprobe, план
 * имён, совместимость, готовые выходы без --force, отпечатки. Ничего не пишет.
 * @returns {{body: object, jobs: object[], outDir: string}}
 */
export function prepare({ body, intros, outDir, bodyId, force = false, run }) {
  for (const p of [body, ...intros]) if (!existsSync(p)) throw new SoftError(`нет файла: ${p}`);
  const planned = planJoins({ body, intros, outDir });

  const bodyFacts = probeFile(body, { run });
  const jobs = planned.map((j) => ({ ...j, introFacts: probeFile(j.intro, { run }) }));
  const bad = jobs.map((j) => ({ name: basename(j.intro), list: incompatibilities(bodyFacts, j.introFacts) })).filter((x) => x.list.length);
  if (bad.length) throw new IncompatibleParts(describeIncompat(bad));

  const taken = jobs.filter((j) => existsSync(j.output)).map((j) => j.output);
  if (taken.length && !force) throw new SoftError(`уже есть: ${taken.join(", ")} — --force перезапишет`);

  const sha = sha256File(body);
  const bodyPart = {
    path: body, facts: bodyFacts, sha256: sha, size: statSync(body).size, ...resolveBodyId(bodyId, sha),
    synthetic: readPartSynthetic(body),
  };
  return {
    outDir,
    body: bodyPart,
    jobs: jobs.map(({ introFacts, ...j }) => ({
      ...j, intro: { path: j.intro, facts: introFacts, sha256: sha256File(j.intro), size: statSync(j.intro).size, synthetic: readPartSynthetic(j.intro) },
    })),
  };
}

/** Читаемый план для --dry-run. */
export function formatPlan(plan) {
  const b = plan.body;
  const lines = [`тело: ${basename(b.path)} · id ${b.id} (${b.id_source}) · ${b.facts.duration_s} с · ${b.facts.streams}`];
  for (const j of plan.jobs) {
    const total = round3(j.intro.facts.duration_s + b.facts.duration_s);
    lines.push(`  ${basename(j.intro.path)} (${j.intro.facts.duration_s} с) + тело → ${j.output} (≈ ${total} с, потоки копируются)`);
  }
  lines.push(`склеек: ${plan.jobs.length} → ${plan.outDir}`);
  return lines.join("\n");
}

/**
 * Одна склейка: ffmpeg `-c copy` в черновик → сверка результата → переименование → sidecar. Сбой ffmpeg — черновика нет;
 * склейка не прошла сверку — черновик `*.part*` остаётся для разбора, готового выхода и sidecar нет.
 * @returns {{output: string, sidecar: string, duration_s: number}}
 */
export function executeJoin(plan, job, { run, now = () => new Date() } = {}) {
  mkdirSync(plan.outDir, { recursive: true });
  const r = runTool("ffmpeg", joinArgs(job.part), {
    input: concatList([job.intro.path, plan.body.path].map((p) => resolve(p))), timeoutMs: JOIN_TIMEOUT_MS, run,
  });
  if (r.status !== 0) {
    rmSync(job.part, { force: true });
    throw new SoftError(`ffmpeg rc ${r.status} на ${basename(job.output)}:\n${tail(r.stderr)}`);
  }
  const outFacts = probeFile(job.part, { run });
  const problems = verifyJoin({ parts: [job.intro.facts, plan.body.facts], out: outFacts });
  if (problems.length) {
    throw new SoftError(`склейка ${basename(job.output)} не прошла сверку (${problems.map((p) => `${p.field}: ожидалось ${p.expected}, получено ${p.got}`).join("; ")}) — черновик ${job.part} оставлен для разбора`);
  }
  // sidecar прежнего прогона снимается до подмены: выход без sidecar виден, выход со старым sidecar — врёт
  rmSync(job.sidecar, { force: true });
  try { renameSync(job.part, job.output); } catch (e) { throw new SoftError(`черновик ${job.part} не стал ${job.output}: ${e.message}`); }
  writeJsonAtomic(job.sidecar, buildSidecar({ plan, job, outFacts, at: now().toISOString() }));
  return { output: job.output, sidecar: job.sidecar, duration_s: round3(outFacts.duration_s) };
}
