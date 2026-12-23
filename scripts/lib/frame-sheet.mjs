// frame-sheet.mjs — лист кадров и стоп-кадры приёма до полного осмотра.
//
//   <имя>.sheet-01.png … <имя>.sheet-NN.png   листы по 60 кадров (ролик длиннее 30 с — несколько, не больше SHEET.maxSheets)
//   <имя>.still-start|mid|peak|seam.png       стоп-кадры в размере ролика
//
// Лист — СОВЕТУЮЩАЯ помощь осмотру, не заслон: ролик к этому моменту уже отрендерен и проверен. Поэтому провал листа не
// отнимает у ролика его имя, но не бывает тихим:
// frameSheetOrWarn печатает «лист кадров НЕ собран» и возвращает причину, которую станция кладёт в sidecar (frame_sheet.error).
import { spawnSync } from "node:child_process";
import { readdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, parse } from "node:path";
import { SoftError } from "./args.mjs";
import { probeMedia } from "./measure.mjs";

/** Параметры листа: 2 кадра в секунду, ширина кадра 384 px, плитка 6 столбцов × 10 строк (60 кадров = 30 с на лист). */
export const SHEET = Object.freeze({ fps: 2, width: 384, cols: 6, rows: 10, maxSheets: 6 });

/** Видеофильтр листа. */
export const sheetFilter = ({ fps, width, cols, rows } = SHEET) => `fps=${fps},scale=${width}:-1,tile=${cols}x${rows}`;
export const SHEET_FILTER = sheetFilter();

/** Метки стоп-кадров в порядке приёма. */
export const STILL_LABELS = Object.freeze(["start", "mid", "peak", "seam"]);

/** Основа имён листа и стоп-кадров: путь ролика без расширения (`out/promo/p.mp4` → `out/promo/p`). */
export function sheetBase(video) {
  const { dir, name } = parse(video);
  return join(dir, name);
}

const sec = (t) => t.toFixed(3);

/** ffmpeg для листа: фильтр — опция выхода (после -i); число листов режет -frames:v, пока ролик не кончился. */
export function sheetArgs({ input, pattern, maxSheets = SHEET.maxSheets }) {
  return ["-v", "error", "-y", "-i", input, "-an", "-vf", SHEET_FILTER, "-frames:v", String(maxSheets), "-fps_mode", "passthrough", pattern];
}

/** ffmpeg для стоп-кадра: -ss ДО -i — переход по ключевым кадрам, а не декодирование всего ролика до точки. */
export function stillArgs({ input, t, out }) {
  return ["-v", "error", "-y", "-ss", sec(t), "-i", input, "-an", "-frames:v", "1", out];
}

/**
 * Ключевые точки приёма ролика длительностью durationS: start (0), mid (середина), peak (вершина), seam (склейка, если дана).
 * Точка за пределами ролика прижимается к последнему кадру (полтора кадра до конца): стоп-кадр точно по концу выходит пустым.
 * @returns {Array<{label: string, t: number}>}
 */
export function keyPoints(durationS, { fps = 25, peak, seam } = {}) {
  if (!(durationS > 0)) throw new SoftError(`стоп-кадры: длительность ролика ${durationS} — нужно положительное число секунд`);
  const last = Math.max(0, durationS - 1.5 / (fps > 0 ? fps : 25));
  const at = (t) => Math.round(Math.min(Math.max(0, t), last) * 1000) / 1000;
  const points = [
    { label: "start", t: 0 },
    { label: "mid", t: at(durationS / 2) },
    { label: "peak", t: at(peak ?? durationS * 0.75) },
  ];
  if (seam != null) points.push({ label: "seam", t: at(seam) });
  return points;
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Убрать листы и стоп-кадры прошлого прогона этого ролика: лишний `sheet-07` сбил бы осмотр, чужой ролик не трогается. */
function clearOld(base) {
  const dir = dirname(base);
  const mine = new RegExp(`^${escape(basename(base))}\\.(sheet-\\d+|still-[a-z0-9-]+)\\.png$`);
  let names = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const f of names) if (mine.test(f)) rmSync(join(dir, f), { force: true });
}

function ffmpegFailure(what, r) {
  const why = r.error ? r.error.message : `ffmpeg вернул ${r.status}${r.signal ? ` (${r.signal})` : ""}`;
  const tail = String(r.stderr ?? "").trim().split(/\r?\n/).slice(-2).join(" | ");
  return new SoftError(`${what}: ${why}${tail ? `: ${tail}` : ""}`);
}

/**
 * Лист кадров и стоп-кадры готового ролика. Длительность и частота — по ffprobe (lib/measure.mjs), не по ожиданию станции.
 * @param {object} o
 * @param {string} o.video   готовый ролик
 * @param {string} [o.base]  основа имён (по умолчанию — путь ролика без расширения)
 * @param {number} [o.peak]  секунда вершины (по умолчанию три четверти ролика)
 * @param {number} [o.seam]  секунда кадра склейки; нет склейки — не передавать
 * @param {number} [o.maxSheets]
 * @param {Function} [o.run]  шов для тестов (сигнатура spawnSync)
 * @returns {{filter: string, duration_s: number, sheets: string[], stills: Array<{label: string, t: number, file: string}>}}
 * @throws {SoftError} ролик не читается, ffmpeg не собрал лист или стоп-кадр
 */
export function frameSheet({ video, base = sheetBase(video), peak, seam, maxSheets = SHEET.maxSheets, ffmpeg = "ffmpeg", ffprobe = "ffprobe", run = spawnSync } = {}) {
  let facts;
  try { facts = probeMedia(video, { run, ffprobe }); } catch (e) { throw new SoftError(`лист кадров ${video}: ${e.message}`); }
  if (!(facts.duration_s > 0) || facts.width == null) throw new SoftError(`лист кадров ${video}: ffprobe не нашёл видео положительной длины`);
  const points = keyPoints(facts.duration_s, { fps: facts.fps ?? 25, peak, seam });

  clearOld(base);
  const dir = dirname(base);
  const mine = new RegExp(`^${escape(basename(base))}\\.sheet-(\\d+)\\.png$`);
  // «%» в пути для image2 — спецсимвол шаблона: каталог «50%» без удвоения сломал бы имя листа
  const sheet = run(ffmpeg, sheetArgs({ input: video, pattern: `${base.replaceAll("%", "%%")}.sheet-%02d.png`, maxSheets }), { encoding: "utf8", timeout: 300_000, maxBuffer: 16 << 20 });
  if (sheet.status !== 0) { clearOld(base); throw ffmpegFailure(`лист кадров ${video}`, sheet); }
  const sheets = readdirSync(dir).map((f) => ({ f, m: mine.exec(f) })).filter((x) => x.m)
    .sort((a, b) => Number(a.m[1]) - Number(b.m[1])).map((x) => join(dir, x.f));
  if (!sheets.length || sheets.some((f) => statSync(f).size === 0)) { clearOld(base); throw new SoftError(`лист кадров ${video}: ffmpeg не оставил ни одного непустого листа`); }

  const stills = [];
  for (const p of points) {
    const file = `${base}.still-${p.label}.png`;
    const r = run(ffmpeg, stillArgs({ input: video, t: p.t, out: file }), { encoding: "utf8", timeout: 60_000, maxBuffer: 16 << 20 });
    if (r.status !== 0) { clearOld(base); throw ffmpegFailure(`стоп-кадр «${p.label}» (${sec(p.t)} с) ${video}`, r); }
    let size = 0;
    try { size = statSync(file).size; } catch { /* нет файла — ниже */ }
    if (!size) { clearOld(base); throw new SoftError(`стоп-кадр «${p.label}» (${sec(p.t)} с) ${video}: ffmpeg не оставил файла`); }
    stills.push({ ...p, file });
  }
  return { filter: SHEET_FILTER, duration_s: facts.duration_s, sheets, stills };
}

/**
 * frameSheet для станции: провал — не отказ станции, а громкое предупреждение (лист — помощь осмотру, ролик уже годен).
 * @returns {{ok: true, filter, duration_s, sheets, stills} | {ok: false, error: string}}
 */
export function frameSheetOrWarn(opts, warn = (m) => console.error(m)) {
  try {
    return { ok: true, ...frameSheet(opts) };
  } catch (e) {
    const error = e instanceof SoftError ? e.message : (e?.stack ?? String(e));
    warn(`ВНИМАНИЕ: лист кадров и стоп-кадры НЕ собраны — осмотр кадров приёма делается руками (ffmpeg -vf "${SHEET_FILTER}"): ${error}`);
    return { ok: false, error };
  }
}

/** Запись для sidecar: имена файлов рядом с ним (не абсолютные пути — sidecar переезжает вместе с роликом). */
export function sheetRecord(res) {
  if (!res.ok) return { error: res.error };
  return {
    filter: res.filter,
    sheets: res.sheets.map((f) => basename(f)),
    stills: res.stills.map((s) => ({ label: s.label, t: s.t, file: basename(s.file) })),
  };
}

/** Что станция напечатает о листе после рендера (одна строка). */
export function sheetSummary(res) {
  return res.ok
    ? `лист кадров: ${res.sheets.map((f) => basename(f)).join(", ")}; стоп-кадры: ${res.stills.map((s) => `${s.label} ${s.t} с`).join(", ")}`
    : `лист кадров НЕ собран: ${res.error}`;
}

/** План листа для --dry-run: что будет собрано после рендера (без вызова ffmpeg). */
export function sheetPlan(base, { seam } = {}) {
  const labels = seam != null ? STILL_LABELS : STILL_LABELS.filter((l) => l !== "seam");
  return `после рендера: ${basename(base)}.sheet-NN.png (ffmpeg -vf "${SHEET_FILTER}") и стоп-кадры ${labels.map((l) => `${basename(base)}.still-${l}.png`).join(", ")}`;
}
