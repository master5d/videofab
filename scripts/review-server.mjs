// review-server.mjs — смотровая: просмотр клипов и вердикты в браузере.
// usage: node scripts/review-server.mjs  → http://localhost:4300
// Zero deps (stdlib). UI = смотровая над файлами out/: рендерит из segments.json +
// verdicts.json + clips/ на каждый запрос; вердикты пишет в out/<run>/verdicts.json.
// Publish-очередь читает ТОЛЬКО approved. Кнопки «publish all» не существует.
//
// Контракты по схеме: segments.json и verdicts.json читаются и пишутся только годными.
// На старте каждый прогон проверяется — не по схеме или не JSON → станция не встаёт, rc 2 (человек правит файл, а не
// смотрит страницу поверх мусора). Запись вердикта проверяет и файл до дописи, и результат: негодный verdicts.json
// под работающей смотровой — 500 с путём ошибки, файл не тронут (процесс не умирает от одного запроса).
//
// Замечания: к клипу можно оставить замечание {t, text} — t секунды клипа (необязательно), text непустая
// строка; это задача АГЕНТУ, станок её не исполняет. /api/verdict принимает notes: [{t?, text}] рядом с вердиктом или без него
// (замечание вердиктом не становится). Формат и запись знает только lib/verdicts.mjs — единственная дверь замечаний: карточка
// читает их из verdicts.json при КАЖДОМ показе страницы, поэтому замечание, дописанное мимо этой смотровой (агентом, второй
// смотровой), видно без перезапуска. Запись вердикта замечаний не трогает, запись замечания не трогает вердикты и history.
import { createServer } from "node:http";
import { existsSync, readdirSync, readFileSync, statSync, createReadStream, realpathSync } from "node:fs";
import { join, resolve, relative, isAbsolute, extname, dirname, basename } from "node:path";
import { FILTERS, summarize, summaryText, filterLabel, rowBadge, countOpenRequests, positionText, positionLabel, tabLabel, RUN_SUMMARY_CLIENT } from "./lib/run-summary.mjs";
import { cssVars } from "./lib/tokens.mjs";
import { readJsonChecked, SchemaError } from "./lib/schema.mjs";
import { clipFingerprint, selectApproved, sha256File } from "./lib/select.mjs";
import { readLedger } from "./lib/ledger.mjs";
import { readSidecar, sidecarPath } from "./lib/sidecar.mjs";
import { listClipVersions } from "./lib/clip-versions.mjs";
import { CompareError, compareFacts, formatClock, formatNumber, pickVersions } from "./lib/version-compare.mjs";
import {
  notesOf, parseNotes, readVerdictDocument, writeOwnerReview, writePartReview, NoteError, ReviewConflict, resultDigest, INCOMPLETE_REQUEST,
} from "./lib/verdicts.mjs";
import { readVariations, partFingerprint, partMediaPath } from "./lib/variations.mjs";
import { die, UsageError } from "./lib/args.mjs";
import { parseStation } from "./lib/contract.mjs";
import { EXIT } from "./lib/exit-codes.mjs";

const ROOT = join(import.meta.dirname, "..");
// REVIEW_OUT — шов для тестов через живой сервер (временный out/), в бою не задаётся.
// REVIEW_PORT=0 — порт выдаёт ОС, фактический печатается в строке запуска (так поднимают тесты).
const OUT = resolve(process.env.REVIEW_OUT || join(ROOT, "out"));
const PORT = Number(process.env.REVIEW_PORT || 4300);
const LEDGER = process.env.VF_LEDGER || join(ROOT, "data", "publish-ledger.json");
const PUBLISH_MIN_SCORE = 55;

const CONTRACT = {
  station: "review-server",
  title: "смотровая S1: review/gate клипов в браузере над файлами out/ (демон, живёт до остановки)",
  usage: "usage: node scripts/review-server.mjs   (без аргументов; порт и каталог — env REVIEW_PORT, REVIEW_OUT)",
  kind: "daemon",
  inputs: [
    { name: "REVIEW_PORT", kind: "env", required: false, description: "порт; 0 — порт выдаёт ОС (так поднимают тесты); по умолчанию 4300" },
    { name: "REVIEW_OUT", kind: "env", required: false, description: "каталог прогонов вместо out/ (шов тестов)" },
    { name: "REVIEW_ALLOWED_HOSTS", kind: "env", required: false, description: "имена хоста через запятую, которым верим помимо петли (имя узла за обратным прокси, чтобы открыть смотровую с телефона); без масок и портов, пусто по умолчанию; негодная запись — отказ 2" },
    { name: "VF_LEDGER", kind: "env", required: false, description: "леджер публикаций вместо data/publish-ledger.json: только чтение, для строки «причина selectApproved» в сыром JSON (шов тестов)" },
    { name: "out", kind: "dir", required: true, description: "out/<run>/segments.json, clips/, verdicts.json" },
  ],
  outputs: [
    { name: "смотровая", kind: "server", path: "http://127.0.0.1:4300", description: "http://127.0.0.1:<порт> (только петля); печатает «смотровая: http://localhost:<порт>»" },
    { name: "вердикты", kind: "file", path: "out/<run>/verdicts.json", description: "approve/reject по клипу + history[] (время, вердикт, причина, отпечаток каждого вердикта) и notes — замечания {t, text} к клипам (задачи агенту, пишет lib/verdicts.mjs); публикация читает ТОЛЬКО approved, замечание вердиктом не становится" },
    { name: "сравнение версий", kind: "server", path: "/compare/<run>/<clip>", description: "Два плеера с общей шкалой и отличия из sidecar. Страница сама ничего не пишет. Решение владельца на последнюю версию записывается через /api/verdict." },
  ],
  flags: [],
  exit_codes: [1, 2],
  timeout_s: null,
  dry_run: "n/a",
};
const USAGE = CONTRACT.usage;
// Демон без флагов, но контракт и отказ на незнакомый флаг — как у остальных станций: опечатка не должна поднимать сервер.
try {
  const { positionals } = parseStation(CONTRACT);
  if (positionals.length) throw new UsageError(`лишний аргумент «${positionals[0]}»: смотровая запускается без аргументов`);
} catch (e) { die(e, USAGE); }

const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const ALLOWED_HOSTS = new Set();
try {
  for (const raw of (process.env.REVIEW_ALLOWED_HOSTS ?? "").split(",")) {
    const name = raw.trim().toLowerCase();
    if (!name) continue;
    if (!HOST_NAME.test(name)) throw new UsageError(`REVIEW_ALLOWED_HOSTS: «${raw.trim()}» — не имя хоста (нужны имена через запятую, без масок, схемы и порта)`);
    ALLOWED_HOSTS.add(name);
  }
} catch (e) { die(e, USAGE); }
const hostName = (h) => String(h ?? "").toLowerCase().replace(/:\d+$/, "");
const namedHost = (h) => ALLOWED_HOSTS.has(hostName(h));

// Вердикт — единственная дверь к публикации, и её умела открыть ЧУЖАЯ страница: простой POST
// (text/plain) идёт без preflight, Host при этом свой — гвард п.10 пропускал. Пускаем только same-origin (или запрос без Sec-Fetch-Site — curl/скрипт с петли) и
// только application/json (JSON с чужого origin браузер сам остановит на preflight — CORS
// мы не отвечаем).
const verdictAllowed = (h) => {
  const site = h["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") return false;
  if (h.origin !== undefined && h.origin !== `http://${h.host}` && !(namedHost(h.host) && h.origin === `https://${h.host}`)) return false;
  return (h["content-type"] ?? "").split(";")[0].trim().toLowerCase() === "application/json";
};

// Смотровая слушает только петлю, но браузер может прийти по чужому имени, которое резолвится
// в 127.0.0.1 (DNS-rebinding) — тогда чужая страница получила бы доступ к артефактам. Пускаем
// только локальные Host'ы.
const hostAllowed = (h) => !h || /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(h) || namedHost(h);

// Путь обязан лежать ВНУТРИ out/. Проверка через relative, а не startsWith: строковый префикс
// пропускал сиблинг-каталог `out-*` — гвард отчитывался о защите, которой не давал.
const insideOut = (p) => {
  const rel = relative(OUT, p);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const manifestOf = (run) => join(OUT, run, "variations.json");
const runs = () => (existsSync(OUT) ? readdirSync(OUT).filter((d) =>
  existsSync(join(OUT, d, "segments.json")) || existsSync(manifestOf(d))) : []);
const readPack = (run) => existsSync(manifestOf(run)) ? readVariations(manifestOf(run)) : null;
const partsOf = (pack) => pack ? [pack.body, ...pack.intros] : [];
// Чтение с проверкой по схеме (lib/schema.mjs): нет файла — умолчание; файл не JSON или не по схеме — SchemaError.
const readChecked = (p, schema, dflt) => (existsSync(p) ? readJsonChecked(p, schema) : dflt);
const readSegments = (run) => readChecked(join(OUT, run, "segments.json"), "segments", { clips: [] });
const readVerdicts = (run) => readVerdictDocument(join(OUT, run, "verdicts.json"));

function whySelected({ run, id, clips, entry, ledger, hashOf }) {
  if (!entry) return { publish: false, why: "вердикта нет — к публикации идёт только approve" };
  if (ledger.error) return { publish: false, why: `не проверено: леджер не прочитан (${ledger.error})` };
  try {
    const r = selectApproved({ verdicts: { [id]: entry }, clips, runDir: join(OUT, run), ledger: ledger.rows, minScore: PUBLISH_MIN_SCORE, hashOf });
    return r.publish.length
      ? { publish: true, why: `пройдёт отбор: approve, отпечаток совпал, score не ниже порога ${PUBLISH_MIN_SCORE}, в леджере нет` }
      : { publish: false, why: r.skipped[0]?.why ?? "не пройдёт отбор" };
  } catch (e) {
    return { publish: false, why: `не проверено: ${e?.message ?? e}` };
  }
}

/**
 * Сырой JSON карточки: segment, verdict (запись целиком, с history), notes, sidecar (как лежит на диске), ТЕКУЩИЙ отпечаток клипа и причина selectApproved. Сбой чтения одной части называется
 * в самой части ({error}), страницу не роняет.
 * Отпечаток — sha256 mp4 на КАЖДЫЙ показ страницы: клипы шортсов — десятки МБ, секунды хватает на прогон; кэша по размеру и
 * mtime нет намеренно — отпечаток, который врёт про перерезанный в тот же размер файл, хуже медленной страницы.
 */
function rawOf({ run, id, clip, clips, entry, notes, ledger, latest }) {
  const mp4 = latest?.path ?? join(OUT, run, "clips", `${id}.mp4`);
  let sidecar = null;
  const sc = sidecarPath(mp4);
  if (latest?.version > 1 || existsSync(sc)) {
    try { sidecar = latest?.version > 1 ? readSidecar(sc) : JSON.parse(readFileSync(sc, "utf8")); }
    catch (e) { sidecar = { error: `sidecar ${sc} не прочитан: ${e?.message ?? e}` }; }
  }
  let fp;
  try {
    const version = latest?.version > 1 ? latest.version : undefined;
    if (version && sidecar?.error) throw new Error(sidecar.error);
    fp = clipFingerprint(mp4, version ? sidecar : clip, { version });
  } catch (e) { fp = { error: e?.message ?? String(e) }; }
  const hashOf = (path) => path === mp4 && fp.sha256 ? fp.sha256 : sha256File(path);
  return { segment: clip, verdict: entry ?? null, notes, sidecar, fingerprint: fp, selectApproved: whySelected({ run, id, clips, entry, ledger, hashOf }) };
}

/** Старт: каждый прогон из out/ годен по схемам. Негодные файлы — одним отказом rc 2 со списком; не прочитанное — громко, но не отказ. */
function checkOut() {
  let names;
  try { names = runs(); } catch (e) {
    console.error(`смотровая: out/ не прочитан при старте (${e.message}) — схемы прогонов не проверены`);
    return;
  }
  const bad = [];
  for (const r of names) {
    for (const [read, file] of [[readSegments, "segments.json"], [readVerdicts, "verdicts.json"], [readPack, "variations.json"]]) {
      try { read(r); } catch (e) {
        if (e instanceof SchemaError || e instanceof UsageError) bad.push(e.message);
        else console.error(`смотровая: ${join(OUT, r, file)} не прочитан при старте (${e.message}) — схема не проверена`);
      }
    }
  }
  if (bad.length) die(new SchemaError(`смотровая не стартует: ошибки формата прогонов — поправь файлы или убери прогон из out/\n${bad.join("\n")}`), USAGE);
}

const CSS = `
:root{${cssVars({ includeStage: false })}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 system-ui,Segoe UI,sans-serif}
h1{font:600 18px/1 inherit;margin:0}.top{display:flex;gap:12px;align-items:baseline;padding:14px 18px;border-bottom:1px solid var(--bd)}
.top .dim{color:var(--dim);font-size:13px}a{color:var(--acc);text-decoration:none}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:14px;padding:16px}
.card{background:var(--card);border:2px solid var(--bd);border-radius:10px;overflow:hidden}
.card.sel{border-color:var(--ink)}.card.approve{border-color:var(--ok)}.card.reject{border-color:var(--acc)}
video{width:100%;aspect-ratio:9/16;background:#000;display:block}
video[hidden]{display:none}
.meta{padding:10px 12px}.meta .t{font-weight:600}.meta .h{color:var(--dim);font-size:13px;margin:4px 0}
.meta .r{font-size:12px;color:var(--dim)}.tag{font-size:11px;color:var(--dim)}
.acts{display:flex;gap:8px;padding:0 12px 12px}
button{flex:1;padding:6px 0;border-radius:6px;border:1px solid var(--bd);background:transparent;color:var(--ink);cursor:pointer;font:13px inherit}
button:hover{border-color:var(--ink)}.list{padding:24px;display:grid;gap:8px}
kbd{background:var(--card);border:1px solid var(--bd);border-radius:4px;padding:0 5px;font-size:12px}
.raw{padding:0 12px 12px;font-size:12px}.raw summary{cursor:pointer;color:var(--dim)}
.raw pre{margin:6px 0 0;max-height:260px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font:11px/1.4 ui-monospace,Consolas,monospace}
.notes{padding:0 12px 10px;font-size:13px}.notes ul{margin:0 0 6px;padding:0;list-style:none}
.notes li{padding:3px 0;border-top:1px solid var(--bd);overflow-wrap:anywhere}.notes li[data-t]{cursor:pointer}.notes li b{color:var(--acc);font-weight:600}
form.note{display:flex;gap:6px}form.note input{min-width:0;padding:5px 6px;border-radius:6px;border:1px solid var(--bd);background:transparent;color:var(--ink);font:inherit;font-size:13px}
form.note input[name=t]{width:58px;flex:none}form.note input[name=text]{flex:1}form.note button{flex:none;padding:5px 9px}`;

/** Одно замечание в списке карточки: с таймкодом — секунды жирным и data-t (по клику плеер идёт на секунду); текст — только через esc(). */
function noteItem(note) {
  const time = note.t == null ? "" : ` data-t="${esc(note.t)}"`;
  const label = note.t == null ? "" : `<button type=button>${esc(note.t)} с</button> `;
  return `<li${time}>${label}${esc(note.text)}</li>`;
}
function noteDecision(note, index) {
  const closed = note.closed || (note.requests?.length && note.requests.every((r) => r.status === "closed"));
  if (closed) return `<li>Замечание ${index + 1} закрыто</li>`;
  if (note.requests?.length) return "";
  return `<li><button type=button data-decision=close data-note="${index}">Закрыть замечание ${index + 1}</button></li>`;
}
const clipMedia = (run, file) => `/media/${encodeURIComponent(run)}/clips/${file}`;
const compareUrl = (run, clip) => `/compare/${encodeURIComponent(run)}/${encodeURIComponent(clip)}`;

const COMPARE_CSS = `
:root{${cssVars()};color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 system-ui,sans-serif;overflow-wrap:anywhere}
nav,.stage,.transport,.sound{display:flex;flex-wrap:wrap;align-items:center}
nav,.transport{gap:8px 16px;padding:12px clamp(16px,3vw,36px)}
nav{border-bottom:1px solid var(--bd)}
h1,.version{font:400 24px/1.2 Georgia,serif;margin:0}
a{display:inline-flex;align-items:center;color:var(--acc)}
a,button,input{min-height:44px;max-width:100%}
:focus-visible{outline:3px solid var(--ink);outline-offset:2px}
.stage{background:var(--stage);border-bottom:1px solid var(--bd);align-items:flex-start;justify-content:center;gap:24px;padding:20px clamp(16px,3vw,36px)}
figure,aside{margin:0;min-width:0;flex:1 1 250px;max-width:400px}
figcaption{display:flex;align-items:baseline;justify-content:space-between;gap:4px 12px;flex-wrap:wrap;margin-bottom:8px}
.version{font-size:20px}
small,.badge,p,label,th{color:var(--dim)}
.badge{flex-basis:100%;font-size:13px}
[data-state=approve]{color:var(--ok)}
[data-state=reject],.diff{color:var(--acc)}
.diff{margin-inline-start:.4em}
video{display:block;width:100%;max-width:100%;aspect-ratio:9/16;object-fit:contain;background:var(--bg);border:1px solid var(--bd);border-radius:12px}
aside{flex-basis:290px}
h2{margin:0 0 8px;font-size:15px}
table{width:100%;table-layout:fixed;border-collapse:collapse;text-align:left;font-size:14px}
td,th{border-bottom:1px solid var(--bd);padding:8px 4px;vertical-align:top;overflow-wrap:anywhere}
th[scope=row]{width:38%;font-weight:400;overflow-wrap:normal;hyphens:none}
.sr{position:absolute;width:1px;height:1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.decision{display:grid;gap:8px;margin-top:20px}
button,input{font:inherit;color:var(--ink);background:var(--card);border:1px solid var(--bd);border-radius:8px}
button{cursor:pointer;padding:6px 12px}
input{min-width:0;padding:6px 10px}
button:disabled{opacity:.65;cursor:wait}
button[aria-pressed=true]{background:var(--raised);border-color:var(--ink)}
button[data-verdict]{font-weight:650}
button[data-verdict=approve]{background:var(--ok);color:var(--bg)}
button[data-verdict=reject]{border-color:var(--acc);color:var(--acc)}
aside p{font-size:13px}
.timeline{flex:1 1 240px;min-width:0;padding:0 12px}
.timeline input{display:block;width:100%;margin:0;padding:0;accent-color:var(--ink)}
.marks{position:relative;margin:0 8px}
.marks:has(.mark){height:44px;margin-top:-22px;pointer-events:none}
.mark{position:absolute;transform:translateX(-50%);display:grid;place-items:center;min-width:44px;min-height:44px;border:0;background:none;padding:0;pointer-events:auto}
.mark::before{content:"";width:12px;height:12px;border-radius:50%;background:var(--acc)}
.sound{gap:6px}
output{font:14px/1.4 ui-monospace,Consolas,monospace}
[role=status]{margin:0;color:var(--ink);overflow-wrap:anywhere}
@media(max-width:600px){
  .stage{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px 8px}
  figure,aside{width:100%;max-width:none}
  aside{grid-column:1/-1}
  .transport{position:sticky;bottom:0;z-index:1;background:var(--bg);border-top:1px solid var(--bd);gap:4px 8px}
  .timeline{flex-basis:100%;order:1}
  #play-status{order:2}
}`;

const COMPARE_SCRIPT = `
const formatClock = ${formatClock};
const byId = id => document.getElementById(id);
const a = byId('video-a'), b = byId('video-b');
const slider = byId('seek'), play = byId('play');
const marks = document.querySelectorAll('.mark');
function duration() {
  return Number.isFinite(a.duration) && Number.isFinite(b.duration) ? Math.min(a.duration, b.duration) : 0;
}
function showTime() {
  slider.value = Math.min(a.currentTime, duration());
  byId('clock').textContent = formatClock(Number(slider.value)) + ' / ' + formatClock(duration());
}
function seek(t) {
  a.currentTime = b.currentTime = Math.max(0, Math.min(t, duration()));
  showTime();
}
function metadata() {
  const end = duration();
  slider.max = end;
  slider.disabled = !end;
  for (const mark of marks) {
    mark.disabled = !end;
    mark.style.left = (end ? Math.min(Number(mark.dataset.t) / end, 1) * 100 : 0) + '%';
  }
  showTime();
}
function pauseBoth() {
  a.pause();
  b.pause();
  play.textContent = 'Играть';
  play.setAttribute('aria-label', 'Играть оба видео');
}
async function togglePlay() {
  if (!a.paused || !b.paused) return pauseBoth();
  if ((duration() && a.currentTime >= duration()) || a.ended || b.ended) seek(0);
  byId('play-status').textContent = '';
  try {
    await Promise.all([a.play(), b.play()]);
    if (!a.paused && !b.paused) {
      play.textContent = 'Пауза';
      play.setAttribute('aria-label', 'Приостановить оба видео');
    }
  } catch (error) {
    pauseBoth();
    byId('play-status').textContent = 'Воспроизведение остановлено: ' + error.message;
  }
}
for (const video of [a, b]) {
  video.addEventListener('durationchange', metadata);
  video.addEventListener('ended', pauseBoth);
}
metadata();
a.addEventListener('timeupdate', () => {
  showTime();
  if (duration() && Math.abs(a.currentTime - b.currentTime) > 0.2) {
    b.currentTime = Math.min(a.currentTime, duration());
  }
});
slider.addEventListener('input', () => seek(Number(slider.value)));
for (const mark of marks) mark.addEventListener('click', () => seek(Number(mark.dataset.t)));
play.addEventListener('click', togglePlay);
document.addEventListener('keydown', event => {
  if (event.code !== 'Space' || event.target.closest('input,button,a,textarea,select')) return;
  event.preventDefault();
  if (!event.repeat) togglePlay();
});
const sounds = document.querySelectorAll('[data-sound]');
for (const button of sounds) button.addEventListener('click', () => {
  a.muted = button.dataset.sound !== 'a';
  b.muted = !a.muted;
  for (const option of sounds) option.setAttribute('aria-pressed', String(option === button));
});

const decision = document.querySelector('.decision[data-version]');
const buttons = document.querySelectorAll('[data-verdict]');
for (const button of buttons) button.addEventListener('click', async () => {
  const { run, clip, version } = decision.dataset;
  const verdict = button.dataset.verdict;
  const reason = byId('reason').value;
  const status = byId('verdict-status');
  for (const action of buttons) action.disabled = true;
  status.textContent = '';
  try {
    const response = await fetch('/api/verdict', {
      method: 'POST', headers: {'content-type': 'application/json'}, signal: AbortSignal.timeout(15000),
      body: JSON.stringify({run, clip, version: Number(version), verdict, reason}),
    });
    if (!response.ok) {
      status.textContent = await response.text() || 'Не записано: HTTP ' + response.status;
      return;
    }
    const label = verdict === 'approve' ? 'одобрена' : 'отклонена';
    byId('badge-a').textContent = 'без решения';
    byId('badge-a').dataset.state = '';
    byId('badge-b').textContent = label + (reason ? ' · ' + reason : '');
    byId('badge-b').dataset.state = verdict;
    status.textContent = 'Записано: v' + version + ' ' + label;
  } catch (error) {
    status.textContent = 'Не записано: ' + error.message;
  } finally {
    for (const action of buttons) action.disabled = false;
  }
});`;

function comparisonSide(version) {
  try { return { sidecar: readSidecar(sidecarPath(version.path)) }; }
  catch (e) { return e.code === "ENOENT" ? { absent: true } : { error: e.message }; }
}

function comparisonPlayer(run, version, entry, side) {
  const isBase = side === "a";
  const saved = (entry?.version ?? 1) === version.version ? entry : null;
  const label = saved ? (saved.verdict === "approve" ? "одобрена" : "отклонена") : "без решения";
  return `<figure><figcaption><span class="version">v${esc(version.version)}</span><small>${isBase ? "основа" : "новая версия"}</small>
<span class="badge" id="badge-${side}" data-state="${esc(saved?.verdict)}">${label}${saved?.reason ? " · " + esc(saved.reason) : ""}</span></figcaption>
<video preload="metadata" id="video-${side}" src="${esc(clipMedia(run, version.file))}" playsinline${isBase ? "" : " muted"}></video></figure>`;
}

function comparisonTable(a, b) {
  const left = comparisonSide(a), right = comparisonSide(b);
  const rows = compareFacts(left, right).map(row => {
    const mark = row.state === "changed" ? '<span class="diff" aria-hidden="true">≠</span><span class="sr"> изменилось</span>' : "";
    return `<tr><th scope="row">${esc(row.label)}</th><td>${esc(row.a)}</td><td>${esc(row.b)}${mark}</td></tr>`;
  });
  const warnings = [[a, left], [b, right]].filter(([, side]) => side.error)
    .map(([v, side]) => `<p>НЕ ПРОВЕРЕНО: sidecar v${esc(v.version)}: ${esc(side.error)}</p>`);
  return `<h2>Что изменилось</h2><table><caption class="sr">Параметры версий v${a.version} и v${b.version}</caption>
<thead><tr><th scope="col">Параметр</th><th scope="col">v${a.version}</th><th scope="col">v${b.version}</th></tr></thead>
<tbody>${rows.join("")}</tbody></table>${warnings.join("")}`;
}

function comparisonDecision(run, clip, version, latest) {
  if (version !== latest) return `<div class="decision">Решение принимается на последней версии v${latest}
<a href="${esc(compareUrl(run, clip))}?b=${latest}">Перейти к сравнению с v${latest}</a></div>`;
  return `<div class="decision" data-run="${esc(run)}" data-clip="${esc(clip)}" data-version="${esc(version)}">
<label for="reason">Причина (необязательно)</label><input id="reason" maxlength="200" placeholder="Одно слово, копится датасет">
<button type="button" data-verdict="approve">Принять v${version}</button>
<button type="button" data-verdict="reject">Отклонить v${version}</button>
<p id="verdict-status" role="status" aria-live="polite"></p></div>
<p>Станция ничего не принимает за вас. Решение записывается на версию v${version} и отпечаток её файла. Отклонение не возвращает прежнюю версию: оно только отмечает v${version}.</p>`;
}

function pageCompare(url) {
  let parts;
  try { parts = url.pathname.slice("/compare/".length).split("/").map(decodeURIComponent); }
  catch { throw new CompareError(400, "некорректная кодировка пути"); }
  const [run, clip] = parts;
  if (parts.length !== 2 || !runs().includes(run) || !/^clip-\d+$/.test(clip) || readPack(run) !== null) {
    throw new CompareError(404, "сравнение не найдено");
  }
  const versions = listClipVersions(join(OUT, run, "clips"), clip);
  if (!versions.length) throw new CompareError(404, `нет клипа ${clip}`);
  const { a, b, latest } = pickVersions(versions, {
    a: url.searchParams.get("a") ?? undefined, b: url.searchParams.get("b") ?? undefined,
  });
  const clipTitle = readSegments(run).clips[Number(clip.slice(5)) - 1]?.title || clip;
  const doc = readVerdicts(run);
  const entry = doc.clips?.[clip];
  const marks = notesOf(doc, clip).filter(note => Number.isFinite(note.t)).map(note => {
    const label = esc(`замечание ${formatClock(note.t)} — ${note.text}`);
    return `<button type="button" class="mark" data-t="${esc(note.t)}" title="${label}" aria-label="${label}"></button>`;
  });
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Сравнение версий · ${esc(clip)} · ${esc(run)}</title><style>${COMPARE_CSS}</style></head><body>
<header><nav aria-label="Путь"><a href="/run/${esc(encodeURIComponent(run))}">${esc(run)}</a><span>${esc(clipTitle)}</span><h1>Сравнение версий</h1></nav></header>
<main><div class="stage">${comparisonPlayer(run, a, entry, "a")}${comparisonPlayer(run, b, entry, "b")}
<aside>${comparisonTable(a, b)}${comparisonDecision(run, clip, b.version, latest.version)}</aside></div>
<section class="transport" aria-label="Общая шкала"><button type="button" id="play" aria-label="Играть оба видео">Играть</button>
<output id="clock" aria-live="off">0:00 / 0:00</output>
<div class="timeline"><input type="range" id="seek" aria-label="Общая позиция видео" min="0" max="0" step="any" value="0"><div class="marks">${marks.join("")}</div></div>
<div class="sound" role="group" aria-label="Источник звука"><span>Звук</span>
<button type="button" data-sound="a" aria-pressed="true">Слева</button><button type="button" data-sound="b" aria-pressed="false">Справа</button></div>
<p id="play-status" role="status" aria-live="polite"></p></section></main><script>${COMPARE_SCRIPT}</script></body></html>`;
}

function repackProposal(latest, side, hashOf = sha256File) {
  if (!latest) return;
  try {
    if (side?.repacked && side.replaces) {
      const base = readSidecar(join(dirname(latest.path), sidecarPath(side.replaces.file)));
      const proposal = base.pro_suggested;
      if (proposal?.file !== latest.file) return;
      let valid = false;
      try { valid = hashOf(latest.path) === proposal.sha256; }
      catch (e) { if (e.code !== "ENOENT") throw e; }
      return { proposal, before: side.replaces.file, valid };
    }
    const proposal = side?.pro_suggested;
    if (proposal && !existsSync(join(dirname(latest.path), proposal.file))) return { proposal, valid: false };
  } catch (e) {
    if (e.code !== "ENOENT" && !(e instanceof SchemaError)) throw e;
  }
}

function repackBlock(run, { proposal, before, valid }) {
  const name = proposal.file.slice(0, -4);
  const heading = `<div class=meta><strong>Пересборка «говорящей головы» предложена: ${esc(name)}</strong>`;
  if (!valid) return `${heading}<div>НЕ ПРОВЕРЕНО: файл предложения изменился</div></div>`;
  const titles = proposal.titles.map(({ word }) => esc(word)).join(", ");
  return `${heading}
<div>Вырезано ${esc(proposal.removed_s)} с · склеек ${esc(proposal.seams)}${titles ? ` · титры: ${titles}` : ""}</div>
${proposal.vignette ? "<div>Виньетка по рамке головы — приближение</div>" : ""}
<button type=button class=compare data-before="${clipMedia(run, before)}" data-after="${clipMedia(run, proposal.file)}">Сравнить</button><video controls hidden preload=none></video>
<div class=acts><button data-act=approve>Принять пересборку</button><button data-act=reject data-repack-reject>Отклонить пересборку</button></div></div>`;
}

const staleComparison = "сравнение устарело: файлы изменились";

// Один снимок на POST. Перед записью под замком сверяется stat каждого файла, чей хэш использован.
function reviewFiles() {
  const files = new Map();
  return {
    exists: (path) => files.has(path) || existsSync(path),
    hashOf(path) {
      if (!files.has(path)) {
        const { size, mtimeMs } = statSync(path);
        files.set(path, { size, mtimeMs, sha256: sha256File(path) });
      }
      return files.get(path).sha256;
    },
    checkFiles() {
      for (const [path, saved] of files) {
        const stat = statSync(path, { throwIfNoEntry: false });
        if (stat?.size !== saved.size || stat.mtimeMs !== saved.mtimeMs) throw new ReviewConflict(staleComparison);
      }
    },
  };
}

function readComparison(versions, { base, result }, resultSha256, hashOf = sha256File) {
  const before = versions.find((v) => v.version === base.version);
  const after = versions.find((v) => v.version === result.version);
  if (!before || !after) throw new ReviewConflict(staleComparison);
  try {
    const side = readSidecar(sidecarPath(after.path));
    if (side.replaces?.file !== before.file || side.replaces?.sha256 !== base.sha256 ||
        hashOf(before.path) !== base.sha256 || hashOf(after.path) !== resultSha256) throw new ReviewConflict(staleComparison);
    return { before, after, side };
  } catch (e) {
    if (e instanceof ReviewConflict) throw e;
    throw new ReviewConflict(e.code === "ENOENT" ? staleComparison : `не проверено: ${e.message}`);
  }
}

function requestItems(run, notes, versions) {
  return notes.flatMap((note, noteIndex) => (note.requests ?? []).map((request) => {
    const { id, move, status, result, at } = request;
    const label = `<b>${esc(id)} · ${esc(move)}</b> · ${esc(status)}`;
    if (status !== "addressed") return `<li>${label}</li>`;
    const digest = resultDigest(note, id);
    if (!digest) return `<li>${label} · ${esc(INCOMPLETE_REQUEST)}</li>`;
    const reopen = `<button type=button data-decision=reopen data-note="${noteIndex}" data-request="${id}" data-version="${result.version}">Вернуть</button>`;
    let before, after, side;
    try { ({ before, after, side } = readComparison(versions, request, digest)); }
    catch (e) { return `<li>${label} · ${esc(e.message)} ${reopen}</li>`; }
    const media = (v) => clipMedia(run, v.file);
    const point = at.t === undefined ? "" : `#t=${at.t}`;
    let comparison = `<a href="${media(before)}${point}">v${before.version}</a> → <a href="${media(after)}${point}">v${after.version}</a>`;
    if (result.after === "awaiting_owner" && side.tightened) {
      const beforeSlice = `${media(before)}#t=${at.from},${at.to}`;
      const afterSlice = `${media(after)}#t=${at.from},${Math.max(at.from, at.to - side.tightened.removed_s)}`;
      comparison = `<a href="${beforeSlice}">До</a> → <a href="${afterSlice}">После</a>
<button type=button class=compare data-before="${beforeSlice}" data-after="${afterSlice}">Сравнить</button><video controls hidden preload=none></video>`;
    }
    return `<li>${label} · ${comparison}
<button type=button data-decision=close data-note="${noteIndex}" data-request="${id}" data-version="${result.version}">Закрыть</button>
${reopen}</li>`;
  })).join("");
}

function pageIndex() {
  const items = runs().map((r) => {
    const link = `<a href="/run/${esc(encodeURIComponent(r))}">${esc(r)}</a>`;
    let pack;
    try { pack = readPack(r); }
    catch (e) { return `${link} — ${esc(e.message)}`; }
    if (pack) {
      const parts = partsOf(pack);
      const verdicts = readVerdicts(r).parts ?? {};
      const done = parts.filter(({ id }) => Object.hasOwn(verdicts, id)).length;
      return `${link} — ${parts.length} частей, вердиктов: ${done}`;
    }
    const seg = readSegments(r);
    const v = readVerdicts(r);
    const done = Object.keys(v.clips || {}).length;
    return `<a href="/run/${esc(r)}">${esc(r)}</a> — ${seg.clips.length} клипов, вердиктов: ${done}`;
  });
  return `<!doctype html><meta charset=utf8><title>video-fab · смотровая</title><style>${CSS}</style>
<div class=top><h1>video-fab · смотровая</h1><span class=dim>прогоны из out/</span></div>
<div class=list>${items.map((i) => `<div>${i}</div>`).join("") || "<div class=dim>прогонов нет</div>"}</div>`;
}

function partCard(run, part, label, doc) {
  let fingerprint, unavailable;
  try { fingerprint = partFingerprint(part); }
  catch (e) { unavailable = e.message; }
  const entry = Object.hasOwn(doc.parts ?? {}, part.id) ? doc.parts[part.id] : undefined;
  const state = fingerprint && fingerprint.sha256 === entry?.sha256
    ? (entry.verdict === "approved" ? "approve" : "reject") : "";
  const src = `/part-media?${new URLSearchParams({ run, part: part.id })}`;
  return `<div class="card ${state}" data-id="${esc(part.id)}" data-part="${esc(part.id)}" data-sha256="${fingerprint?.sha256 ?? ""}" tabindex="0">
${fingerprint ? `<video controls preload="metadata" src="${esc(src)}"></video>` : `<div class=meta>НЕ ПРОВЕРЕНО: ${esc(unavailable)}</div>`}
<div class=meta><div class=t>${label} · ${esc(part.id)}</div>${state ? `<div class=r>${esc(entry.reason)}</div>` : ""}</div>
${fingerprint ? '<div class=acts><button data-act=approve>✓ approve <kbd>A</kbd></button><button data-act=reject>✗ reject <kbd>R</kbd></button></div>' : ""}</div>`;
}

// Диалог причины отклонения вместо window.prompt.
// У prompt «Отмена» возвращает null, а `|| ''` превращал её в вердикт «отклонён» без причины. Здесь «Отмена», Escape и тап по
// затемнению закрывают диалог без запроса к серверу (askReason → null); без поддержки <dialog> остаётся prompt, но null — тоже отмена.
const REASON_DIALOG = `<dialog class="reason-dialog" data-reason-dialog aria-labelledby="reason-title">
<form method="dialog"><p class="reason-title" id="reason-title" data-reason-title>Отклонить</p>
<label for="reason-input">Причина — одно слово, копится датасет (можно пусто)</label>
<input id="reason-input" name="reason" maxlength="200" autocomplete="off" enterkeyhint="done">
<div class="reason-actions"><button type="button" data-reason-cancel>Отмена</button><button type="submit" data-reason-ok>Отклонить</button></div></form></dialog>`;

const REASON_SCRIPT = `
function askReason(label) {
  const dialog = document.querySelector('[data-reason-dialog]');
  if (!dialog || typeof dialog.showModal !== 'function') {
    const text = prompt('причина (одно слово, копится датасет):');
    return Promise.resolve(text === null ? null : text.trim());
  }
  if (dialog.open) return Promise.resolve(null);
  const input = dialog.querySelector('input');
  const opener = document.activeElement;
  let answer = null;
  let pressedOnDialog = false;
  dialog.querySelector('[data-reason-title]').textContent = label ? 'Отклонить · ' + label : 'Отклонить';
  input.value = '';
  dialog.querySelector('form').onsubmit = event => { event.preventDefault(); answer = input.value.trim(); dialog.close(); };
  dialog.querySelector('[data-reason-cancel]').onclick = () => dialog.close();
  // Автоповтор клавиши, которой диалог открыли (Enter на кнопке или «r»), приходит уже в поле: без этого он сам отправит пустую
  // причину (Enter) или напечатает «rrr» (r).
  dialog.onkeydown = event => { if (event.repeat && (event.key === 'Enter' || event.key.toLowerCase() === 'r')) event.preventDefault(); };
  dialog.onpointerdown = event => { pressedOnDialog = event.target === dialog; };
  dialog.onclick = event => { if (event.target === dialog && pressedOnDialog) dialog.close(); };
  return new Promise(resolve => {
    dialog.addEventListener('close', () => { opener?.focus?.({preventScroll:true}); resolve(answer); }, {once:true});
    dialog.showModal();
    input.focus();
  });
}`;

const REASON_CSS = `
.reason-dialog{width:min(420px,calc(100% - 24px));max-width:none;margin:10vh auto auto;padding:0;border:1px solid var(--bd);border-radius:12px;background:var(--card);color:var(--ink)}
.reason-dialog::backdrop{background:rgba(0,0,0,.6)}
.reason-dialog form{display:grid;gap:10px;padding:16px}
.reason-title{margin:0;font:400 22px/1.2 Georgia,serif}
.reason-dialog label{color:var(--dim);font-size:13px}
.reason-dialog input,.reason-dialog button{font:inherit;color:var(--ink);min-height:44px;max-width:100%;border:1px solid var(--bd);border-radius:8px;background:var(--bg);padding:6px 12px}
.reason-dialog input{width:100%;font-size:16px}
.reason-actions{display:flex;gap:8px}
.reason-actions button{flex:1 1 0;min-height:48px;font-weight:650;cursor:pointer}
.reason-actions [data-reason-ok]{border-color:var(--acc);color:var(--acc)}
.reason-dialog :focus-visible{outline:3px solid var(--ink);outline-offset:2px}`;

const RUN_CSS = `
:root{${cssVars()};color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 system-ui,sans-serif;overflow-wrap:anywhere}
[hidden]{display:none!important}
a,button,input,summary,li[data-t]{min-height:44px}
a,button,input{max-width:100%}
a{display:inline-flex;align-items:center;color:var(--acc)}
button,input{font:inherit;color:var(--ink);border:1px solid var(--bd);border-radius:8px;background:var(--card);padding:6px 12px}
button,summary,li[data-t]{cursor:pointer}
:focus-visible{outline:3px solid var(--ink);outline-offset:2px}
header,.sheets{display:flex;align-items:center;flex-wrap:wrap;gap:8px 24px;padding:12px 20px;border-bottom:1px solid var(--bd)}
header nav,.filters,.acts,.facts,.versions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
header nav{gap:12px}
h1,h2,.row-title{font:400 24px/1.15 Georgia,serif;margin:0}
h2{font-size:clamp(26px,2.6vw,40px)}
h3{margin:0 0 6px;font-size:16px}
.progress{height:6px;background:var(--bd);border-radius:4px;overflow:hidden;margin-top:4px}
.progress span{display:block;height:100%;background:var(--ok)}
.filters{margin-inline-start:auto;gap:4px}
.filters button[aria-pressed=true]{background:var(--raised);border-color:var(--ink);font-weight:650}
.workspace{display:grid;grid-template-columns:clamp(212px,23vw,300px) minmax(0,1fr);align-items:start}
aside{position:sticky;top:0;max-height:100vh;overflow:auto;padding:14px;display:grid;gap:8px}
[data-row]{display:grid;grid-template-columns:auto minmax(0,1fr);gap:10px;align-items:start;background:var(--card);border:2px solid var(--bd);border-radius:10px;color:var(--ink);text-decoration:none;padding:12px}
.number,kbd{font:13px/1.4 ui-monospace,Consolas,monospace}
.number{color:var(--dim)}
.row-title{display:block;font-size:18px}
.row-facts,.reason,.hint,.r,.keys{display:block;font-size:13px;color:var(--dim);margin:4px 0}
.badge,.tag{display:inline-block;border:1px solid var(--bd);border-radius:12px;padding:2px 8px;font-size:12px}
.badge{color:var(--dim)}
[data-kind=approve]{border-color:var(--ok)}
[data-kind=approve] .badge{color:var(--ok);border-color:var(--ok)}
[data-kind=approve] .badge::before{content:'✓ '}
[data-kind=reject]{border-color:var(--acc)}
[data-kind=reject] .badge{color:var(--acc);border-color:var(--acc)}
[data-kind=reject] .badge::before{content:'✗ '}
[data-kind=unverified]{border-style:dashed}
[data-kind=unverified] .badge::before{content:'! '}
[data-kind=request] .badge::before{content:'◷ '}
[data-kind=repack] .badge::before{content:'↗ '}
[data-row].sel{border-color:var(--ink);background:var(--raised)}
.reason:empty,.r:empty{display:none}
.card{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,min(50%,520px));min-width:0}
.stage{display:flex;align-items:flex-start;justify-content:center;min-width:0;background:var(--stage);padding:clamp(10px,2vw,28px)}
video{display:block;width:100%;max-width:420px;aspect-ratio:9/16;object-fit:contain;border-radius:12px;background:var(--stage)}
.stage video{width:min(100%,420px,47.8vh)}
.decision{min-width:0;padding:clamp(12px,1.6vw,24px);display:grid;align-content:start;gap:16px}
.meta .h{margin:6px 0;color:var(--dim)}
.facts{gap:6px}
.acts button{min-height:52px;flex:1 1 140px;font-weight:650}
[data-act=approve]{background:var(--ok);color:var(--bg)}
[data-act=reject]{border-color:var(--acc);color:var(--acc)}
kbd{border:1px solid var(--bd);border-radius:4px;padding:1px 4px}
.hint{margin-top:8px}
.notes,.versions,.raw{padding-top:12px;border-top:1px solid var(--bd)}
.versions h3{width:100%;margin:0}
.notes ul{list-style:none;padding:0;margin:0}
.notes li{padding:4px 0}
.notes li[data-t] button{color:var(--acc)}
form.note{display:grid;grid-template-columns:4.5em auto minmax(0,1fr) auto;gap:4px}
form.note input{min-width:0;width:100%;padding-inline:6px}
form.note button{min-width:44px}
.raw summary{padding-block:10px}
.raw pre{max-height:260px;overflow:auto;white-space:pre-wrap}
[data-empty]{padding:16px}
.phone-only,.toast{display:none}
.dock-tabs{display:none}
@media(max-width:760px){
  body{display:flex;flex-direction:column;height:100vh;height:100dvh;overflow:hidden}
  header{flex:none;display:grid;grid-template-columns:minmax(0,1fr) 44px auto 44px;height:56px;gap:4px;padding:0 6px}
  header nav{grid-row:1;grid-column:1;min-width:0;flex-wrap:nowrap;gap:4px}
  header nav a{flex:0 0 44px;height:44px;justify-content:center;font-size:0;color:var(--ink);text-decoration:none}
  header nav a::before{content:'←';content:'←' / '';font-size:24px}
  header nav span{display:none}
  h1{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:20px}
  .phone-only{display:inline-flex;align-items:center;justify-content:center;min-width:44px;height:44px;border:0;background:transparent;padding:0}
  .pos{grid-row:1;grid-column:3;font:13px ui-monospace,Consolas,monospace;color:var(--dim);white-space:nowrap}
  .step{font-size:28px}
  .step[data-step="-1"]{grid-row:1;grid-column:2}
  .step[data-step="1"]{grid-row:1;grid-column:4}
  .step[aria-disabled=true]{color:var(--dim);opacity:.6}
  header>div,.filters,.sheets,aside,.keys{display:none}
  .workspace{display:flex;flex-direction:column;align-items:stretch;flex:1;min-height:0}
  main,.card{display:flex;flex-direction:column;flex:1;min-height:0}
  main{overflow:hidden}
  .stage{order:0;flex:1 1 0;min-height:28dvh;padding:0;align-items:center}
  .stage video{height:100%;width:auto;max-width:100%;border-radius:0}
  .decision{display:contents}
  .decision>.meta,.notes,.versions,.raw{display:none;order:1;flex:0 1 auto;min-height:0;max-height:60dvh;overflow:auto;
    background:var(--card);border-top:1px solid var(--bd);padding:12px}
  .raw{order:2}
  .card[data-panel=notes] .notes,.card[data-panel=facts] .decision>.meta,.card[data-panel=facts] .raw{display:block}
  .card[data-panel=versions] .versions{display:flex}
  .dock-tabs{order:3;flex:none;display:flex;gap:8px;padding:8px 12px 0;background:var(--bg)}
  .dock-tabs button{flex:1;min-width:0;min-height:44px;padding-inline:4px;border:1px solid var(--bd);border-radius:8px;background:transparent;font-size:14px}
  .dock-tabs button[aria-expanded=true]{background:var(--raised);border-color:var(--ink)}
  .verdict{order:4;flex:none;padding:8px 12px 12px;background:var(--bg);max-height:42dvh;overflow:auto}
  .acts{flex-direction:row;flex-wrap:nowrap;align-items:stretch}
  .acts button{flex:1;min-height:52px}
  .verdict .meta .acts{position:sticky;bottom:0;background:var(--bg)}
  .hint,.acts kbd{display:none}
  [data-verdict-state]{font-size:13px;color:var(--dim)}
  .card.approve [data-verdict-state]{color:var(--ok)}
  .card.reject [data-verdict-state]{color:var(--acc)}
  html[data-view=list] header{height:auto;grid-template-rows:55px auto auto;padding-bottom:8px}
  html[data-view=list] header>div{display:block;grid-column:1/-1}
  html[data-view=list] .filters{display:flex;margin:0}
  html[data-view=list] .sheets{display:flex;max-height:25vh;overflow:auto}
  html[data-view=list] aside{display:grid;align-content:start;flex:1;position:static;max-height:none;overflow:auto}
  html[data-view=list] aside:not(:has([data-row]:not([hidden]))){flex:none;padding:0}
  html[data-view=list] .card{display:none}
  html[data-view=list] main{flex:none}
  .toast{display:block;position:fixed;top:64px;left:50%;transform:translateX(-50%);z-index:1;
    width:max-content;max-width:90%;margin:0;padding:8px 14px;background:var(--raised);border:1px solid var(--bd);border-radius:8px;pointer-events:none}
  .toast:empty{display:none}
}
${REASON_CSS}`;

function verdictText(state, reason) {
  if (state === "approve") return "Одобрен";
  if (state === "reject") return reason ? "Отклонён: " + reason : "Отклонён";
  return "Без вердикта";
}

const RUN_SCRIPT = `
${RUN_SUMMARY_CLIENT}
${verdictText}
${REASON_SCRIPT}
const cards = [...document.querySelectorAll('.card')];
const rows = [...document.querySelectorAll('[data-row]')];
const list = document.querySelector('aside');
const filters = document.querySelectorAll('[data-filter]');
const empty = document.querySelector('[data-empty]');
const phone = matchMedia('(max-width:760px)');
const position = document.querySelector('[data-pos]');
const steps = document.querySelectorAll('[data-step]');
const toast = document.querySelector('[data-toast]');
let filter = 'all', current = -1;
let toastTimer;

function showToast(text) {
  toast.textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.textContent = ''; }, 3000);
}

function pauseCurrent() {
  cards[current]?.querySelectorAll('video').forEach(video => video.pause());
}

function scrollRow(row) {
  if (!row) return;
  const top = list.getBoundingClientRect().top + list.clientTop;
  const bounds = row.getBoundingClientRect();
  if (bounds.top < top) list.scrollTop += bounds.top - top;
  else if (bounds.bottom > top + list.clientHeight) list.scrollTop += bounds.bottom - (top + list.clientHeight);
}

function setView(name) {
  const showList = name === 'list' && phone.matches;
  position.setAttribute('aria-expanded', String(showList));
  if (showList) {
    clearTimeout(toastTimer);
    toast.textContent = '';
    pauseCurrent();
    document.documentElement.dataset.view = 'list';
    const row = rows[current];
    scrollRow(row);
    row?.focus({preventScroll:true});
  } else {
    delete document.documentElement.dataset.view;
  }
}

function refreshPosition() {
  const visible = rows.filter(row => !row.hidden);
  const index = visible.indexOf(rows[current]) + 1;
  const count = visible.length;
  position.textContent = positionText(index, count);
  position.setAttribute('aria-label', positionLabel(index, count) + ' · список клипов');
  for (const button of steps) {
    const target = index + Number(button.dataset.step);
    if (!index || target < 1 || target > count) button.setAttribute('aria-disabled', 'true');
    else button.removeAttribute('aria-disabled');
  }
}

function setPanel(card, name) {
  if (name) card.dataset.panel = name;
  else card.removeAttribute('data-panel');
  for (const tab of card.querySelectorAll('[data-tab]')) {
    tab.setAttribute('aria-expanded', String(tab.dataset.tab === name));
  }
}

position.addEventListener('click', () => setView(document.documentElement.dataset.view === 'list' ? 'player' : 'list'));
phone.addEventListener('change', () => {
  if (!phone.matches) {
    setView('player');
    if (cards[current]?.dataset.panel) setPanel(cards[current], '');
  }
});
for (const button of steps) button.addEventListener('click', () => {
  if (!button.hasAttribute('aria-disabled')) move(Number(button.dataset.step));
});

function select(index, afterVerdict = false) {
  const focusRow = document.activeElement.matches('[data-row]');
  const focusCard = cards[current]?.contains(document.activeElement);
  if (current !== index) {
    pauseCurrent();
    if (cards[current]?.dataset.panel) setPanel(cards[current], '');
  }
  rows.forEach((row, i) => {
    const selected = i === index;
    row.classList.toggle('sel', selected);
    if (selected) row.setAttribute('aria-current', 'true');
    else row.removeAttribute('aria-current');
    cards[i].hidden = !selected;
    cards[i].classList.toggle('sel', selected);
  });
  empty.hidden = index !== -1;
  current = index;
  const row = rows[current];
  if (focusRow) (row ?? (phone.matches ? position : null))?.focus({preventScroll:true});
  if (focusCard && !cards[current]?.contains(document.activeElement)) {
    const card = cards[current];
    const action = afterVerdict && card ? card.querySelector('[data-act=approve]') ?? card.querySelector('[data-act]') : null;
    (action ?? card ?? (phone.matches ? position : document.querySelector('[aria-pressed=true]'))).focus({preventScroll:true});
  }
  scrollRow(row);
  const hash = row ? '#' + row.dataset.row : '';
  if (location.hash !== hash) history.replaceState(null, '', location.pathname + location.search + hash);
  refreshPosition();
}

function applyFilter() {
  for (const button of filters) button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
  for (const row of rows) row.hidden = !matchesFilter(filter, row.dataset.state);
  refreshPosition();
}

function fromHash() {
  const id = location.hash.slice(1);
  const index = rows.findIndex(row => row.dataset.row === id);
  if (rows[index]?.hidden) {
    filter = 'all';
    applyFilter();
  }
  select(index >= 0 ? index : rows.findIndex(row => !row.hidden));
}
rows.forEach((row, index) => row.addEventListener('click', event => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  select(index);
  if (phone.matches) {
    setView('player');
    cards[index].focus({preventScroll:true});
  }
}));
for (const button of filters) button.addEventListener('click', () => {
  filter = button.dataset.filter;
  applyFilter();
  if (!rows[current] || rows[current].hidden) select(rows.findIndex(row => !row.hidden));
});
window.addEventListener('hashchange', fromHash);
fromHash();

function refreshSummary() {
  const summary = summarize(rows.map(row => row.dataset.state));
  document.querySelector('[data-summary]').textContent = summaryText(summary);
  const progress = document.querySelector('.progress');
  progress.setAttribute('aria-label', 'Решено ' + summary.decided + ' из ' + summary.total);
  progress.firstElementChild.style.width = summary.percent + '%';
  for (const button of filters) button.textContent = filterLabel(button.dataset.filter, summary);
}

function move(step, afterVerdict = false) {
  for (let i = current + step; i >= 0 && i < rows.length; i += step) {
    if (!rows[i].hidden) { select(i, afterVerdict); return; }
  }
  if (rows[current]?.hidden) select(rows.findIndex(row => !row.hidden), afterVerdict);
}

cards.forEach((card, i) => {
  for (const tab of card.querySelectorAll('[data-tab]')) tab.addEventListener('click', () => {
    const name = card.dataset.panel === tab.dataset.tab ? '' : tab.dataset.tab;
    setPanel(card, name);
    if (name) {
      const sheet = document.getElementById(tab.getAttribute('aria-controls').split(' ')[0]);
      sheet.tabIndex = -1;
      sheet.focus({preventScroll:true});
    } else tab.focus({preventScroll:true});
  });
  const actions = card.querySelectorAll('[data-act]');
  let busy = false;
  for (const button of actions) button.addEventListener('click', async () => {
    if (busy) return;
    const state = button.dataset.act;
    let reason = '';
    if (state === 'reject') {
      if (button.hasAttribute('data-repack-reject')) reason = 'пересборка: отклонена';
      else {
        busy = true;
        reason = await askReason(card.dataset.id);
        busy = false;
        if (reason === null) return;
      }
    }
    busy = true;
    for (const action of actions) action.setAttribute('aria-disabled', 'true');
    try {
      const response = await fetch('/api/verdict', {
        method:'POST', headers:{'content-type':'application/json'}, signal:AbortSignal.timeout(15000),
        body:JSON.stringify({run:document.querySelector('main').dataset.run, clip:card.dataset.id,
          version:Number(card.dataset.version), verdict:state, reason}),
      });
      if (!response.ok) { alert(await response.text()); return; }
      showToast(card.dataset.id + ' · ' + verdictText(state, reason));
      card.classList.remove('approve', 'reject');
      card.classList.add(state);
      card.querySelector('[data-verdict-state]').textContent = verdictText(state, reason);
      const row = rows[i];
      row.dataset.state = state;
      const badge = rowBadge({state, reason, unverified:row.hasAttribute('data-unverified')});
      row.dataset.kind = badge.kind;
      row.querySelector('.badge').textContent = badge.text;
      row.querySelector('.reason').textContent = badge.detail;
      refreshSummary();
      applyFilter();
      if (current === i) move(1, true);
      else if (current === -1) select(rows.findIndex(row => !row.hidden));
    } catch (error) { alert(error.message); }
    finally {
      busy = false;
      for (const action of actions) action.removeAttribute('aria-disabled');
    }
  });
});
document.addEventListener('keydown', event => {
  if (document.querySelector('dialog[open]')) return;
  if (event.key === 'Escape' && document.documentElement.dataset.view === 'list') {
    event.preventDefault();
    setView('player');
    position.focus({preventScroll:true});
    return;
  }
  const openCard = event.target.closest('.card[data-panel]');
  if (event.key === 'Escape' && openCard) {
    event.preventDefault();
    const tab = openCard.querySelector('[data-tab][aria-expanded=true]');
    setPanel(openCard, '');
    tab.focus({preventScroll:true});
    return;
  }
  if (event.target.closest('input,textarea') || event.altKey || event.ctrlKey || event.metaKey) return;
  if (current < 0) return;
  const key = event.key.toLowerCase();
  if (document.documentElement.dataset.view === 'list' && ['a', 'r', ' '].includes(key)) return;
  const card = cards[current];
  switch (key) {
    case 'j': move(1); break;
    case 'k': move(-1); break;
    case ' ':
      if (event.target.closest('button,a,summary')) return;
      event.preventDefault();
      const video = card.querySelector('.stage video');
      if (video && !event.repeat) video.paused ? video.play().catch(error => alert(error.message)) : video.pause();
      break;
    case 'a': if (!event.repeat) card.querySelector('[data-act=approve]')?.click(); break;
    case 'r':
      event.preventDefault(); // иначе «r» попадёт в поле причины, куда диалог только что увёл фокус
      if (!event.repeat) card.querySelector('[data-act=reject]')?.click();
      break;
  }
});`;

function clipRow({ id, title, state, facts, badge, unverified }, selected) {
  return `<a href="#${esc(id)}" data-row="${esc(id)}" data-state="${esc(state)}" data-kind="${esc(badge.kind)}"${unverified ? " data-unverified" : ""}${selected ? ' class="sel" aria-current="true"' : ""}>
<span class="number">${esc(id.slice(5))}</span><span><span class="row-title">${esc(title)}</span>
<span class="row-facts">${esc(facts.join(" · "))}</span><span class="badge">${esc(badge.text)}</span>
<span class="reason">${esc(badge.detail)}</span></span></a>`;
}

function renderClips(run, items) {
  const summary = summarize(items.map(item => item.state));
  const position = items.length ? 1 : 0;
  const filters = FILTERS.map(({ id }) => `<button type="button" data-filter="${esc(id)}" aria-pressed="${id === "all"}">${esc(filterLabel(id, summary))}</button>`);
  const sheets = shotSheetLinks(run);
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(run)} · смотровая</title><style>${RUN_CSS}</style></head><body>
<header><nav aria-label="Путь"><a href="/">все прогоны</a><span aria-hidden="true">/</span><h1>${esc(run)}</h1></nav>
<button type="button" class="phone-only pos" data-pos aria-expanded="false" aria-label="${esc(positionLabel(position, items.length) + " · список клипов")}">${esc(positionText(position, items.length))}</button>
<button type="button" class="phone-only step" data-step="-1" aria-label="Предыдущий клип" aria-disabled="true">‹</button>
<button type="button" class="phone-only step" data-step="1" aria-label="Следующий клип"${items.length < 2 ? ' aria-disabled="true"' : ""}>›</button>
<div><strong data-summary>${esc(summaryText(summary))}</strong>
${summary.total ? `<div class="progress" role="img" aria-label="Решено ${summary.decided} из ${summary.total}"><span style="width:${summary.percent}%"></span></div>` : ""}</div>
<div class="filters" role="group" aria-label="Фильтр клипов">${filters.join("")}</div></header>
${sheets.length ? `<nav class="sheets">${sheets.join(" · ")}</nav>` : ""}
<div class="workspace"><aside aria-label="Клипы прогона">${items.map((item, i) => clipRow(item, i === 0)).join("")}
<p class="keys"><kbd>J</kbd> / <kbd>K</kbd> следующий / предыдущий клип<br><kbd>Space</kbd> играть / пауза<br><kbd>A</kbd> / <kbd>R</kbd> одобрить / отклонить</p></aside>
<main data-run="${esc(run)}">${items.map(item => item.card).join("")}
<p data-empty role="status"${items.length ? " hidden" : ""}>Нет клипов в этом фильтре</p></main></div>
<p class="toast" data-toast role="status" aria-live="polite"></p>
<script>${RUN_SCRIPT}
${noteScript("document.querySelector('main').dataset.run", false)}</script>
${REASON_DIALOG}</body></html>`;
}

function pageRun(run) {
  const pack = readPack(run);
  if (pack) {
    const doc = readVerdicts(run);
    const cards = partsOf(pack).map((part) => partCard(run, part, part === pack.body ? "Тело" : "Вступление", doc));
    return renderPack(run, cards);
  }
  const seg = readSegments(run);
  // verdicts.json читается на КАЖДЫЙ показ страницы: замечания, дописанные мимо смотровой, видны без перезапуска
  const vdoc = readVerdicts(run);
  const verdicts = vdoc.clips || {};
  // леджер читается один раз на страницу; не прочитался — это видно в строке «причина selectApproved», страница стоит
  let ledger;
  try { ledger = { rows: readLedger(LEDGER) }; } catch (e) { ledger = { error: e?.message ?? String(e) }; }
  const items = seg.clips.map((c, i) => {
    const id = `clip-${String(i + 1).padStart(2, "0")}`;
    const versions = listClipVersions(join(OUT, run, "clips"), id);
    const latest = versions.at(-1);
    const file = latest?.file ?? `${id}.mp4`;
    const has = existsSync(join(OUT, run, "clips", file));
    const entry = verdicts[id];
    const version = latest?.version ?? 1;
    const st = (entry?.version ?? 1) === version ? entry?.verdict || "" : "";
    const notes = notesOf(vdoc, id);
    const raw = rawOf({ run, id, clip: c, clips: seg.clips, entry, notes, ledger, latest });
    const repack = repackProposal(latest, raw.sidecar, path => raw.fingerprint.sha256 ?? sha256File(path));
    const bounds = version > 1 ? raw.sidecar : c;
    const validBounds = Number.isFinite(bounds?.start) && Number.isFinite(bounds?.end);
    const span = validBounds ? `${formatNumber(bounds.start)}–${formatNumber(bounds.end)} с` : "границы не проверены";
    const score = c.score == null ? "" : `score ${c.score}`;
    const facts = [validBounds && `${formatNumber(bounds.end - bounds.start, 1)} с`, score, version > 1 && `v${version}`].filter(Boolean);
    const unverified = !has || Boolean(raw.fingerprint.error) || repack?.valid === false;
    const badge = rowBadge({ state: st, reason: entry?.reason, requests: countOpenRequests(notes), repack: Boolean(repack), unverified });
    const previous = versions.slice(0, -1).map(v => `<a href="${esc(clipMedia(run, v.file))}">v${esc(v.version)}</a>`);
    const card = `<div class="card ${esc(st)}" data-id="${esc(id)}" data-version="${esc(version)}" tabindex="0"${i ? " hidden" : ""}>
<div class="stage">${has ? `<video controls preload="metadata" src="${esc(clipMedia(run, file))}"></video>` : `<div class=meta>нет файла ${esc(file)}</div>`}</div>
<section class="decision" aria-label="Решение по клипу"><div class=meta id="facts-${esc(id)}"><h2>${esc(c.title || id)}</h2><p class=h>${esc(c.hook)}</p>
<p class=r>${esc(c.rationale)}</p><div class="facts"><span class=tag>${esc(span)}</span>${score ? `<span class=tag>${esc(score)}</span>` : ""}</div></div>
<div class="dock-tabs" role="group" aria-label="Сведения о клипе">
<button type="button" data-tab="notes" aria-expanded="false" aria-controls="notes-${esc(id)}">${esc(tabLabel("notes", notes.length))}</button>
<button type="button" data-tab="versions" aria-expanded="false" aria-controls="versions-${esc(id)}">${esc(tabLabel("versions"))}</button>
<button type="button" data-tab="facts" aria-expanded="false" aria-controls="facts-${esc(id)} raw-${esc(id)}">${esc(tabLabel("facts"))}</button></div>
<div class="verdict">${repack ? repackBlock(run, repack) : `<div class=acts>${has ? "<button data-act=approve>✓ Одобрить <kbd>A</kbd></button>" : ""}<button data-act=reject>✗ Отклонить <kbd>R</kbd></button></div>`}
<p class="hint">Вердикт привязан к версии и отпечатку файла: перерезанный клип придётся посмотреть заново.</p>
<strong data-verdict-state role="status" aria-live="polite">${esc(verdictText(st, entry?.reason))}</strong></div>
<div class=notes id="notes-${esc(id)}"><h3>Замечания</h3><ul class=nl>${notes.map(noteItem).join("")}</ul>
${notes.length ? `<ul>${notes.map(noteDecision).join("")}${requestItems(run, notes, versions)}</ul>` : ""}
<form class=note aria-label="Замечание к клипу"><input name=t type=number min=0 step=any placeholder="с" aria-label="секунда клипа"><button type=button class=now aria-label="Взять секунду из плеера" title="Взять секунду из плеера">⏱</button><input name=text maxlength=2000 placeholder="замечание" aria-label="замечание агенту"><button type=submit aria-label="Добавить замечание">+</button></form></div>
<div class="versions" id="versions-${esc(id)}"><h3>Версии</h3>v${esc(version)}${previous.length ? ` · ${previous.join(" · ")} · <a href="${esc(compareUrl(run, id))}">Сравнить версии</a>` : ""}</div>
<details class=raw id="raw-${esc(id)}"><summary>сырой JSON</summary><pre>${esc(JSON.stringify(raw, null, 2))}</pre></details></section></div>`;
    return { id, title: c.title || id, state: st, badge, facts, card, unverified };
  });
  return renderClips(run, items);
}

const isShotSheet = (file) => file.endsWith(".sheet.html");

function shotSheetLinks(run) {
  return readdirSync(join(OUT, run), { withFileTypes: true })
    .filter((entry) => entry.isFile() && isShotSheet(entry.name))
    .map(({ name }) => `<a href="/media/${encodeURIComponent(run)}/${encodeURIComponent(name)}">Лист шотов — ${esc(name)}</a>`);
}

function noteScript(runJson, pack) {
  return `document.querySelectorAll('[data-decision]').forEach(button=>button.addEventListener('click',async ev=>{
 ev.stopPropagation();const {note,request,version,decision}=button.dataset;
 const r=await fetch('/api/verdict',{method:'POST',headers:{'content-type':'application/json'},signal:AbortSignal.timeout(15000),body:JSON.stringify({
  run:${runJson},clip:button.closest('.card').dataset.id,
  requestDecision:{noteIndex:Number(note),id:request,version:version===undefined?undefined:Number(version),action:decision}})});
 if(r.ok)location.reload();else alert(await r.text())}));
document.querySelectorAll('.compare').forEach(button=>button.addEventListener('click',ev=>{
 ev.stopPropagation();const v=button.nextElementSibling;v.hidden=false;v.src=button.dataset.before;
 const end=Number(v.src.split(',').at(-1));
 const advance=()=>{v.ontimeupdate=null;v.onended=null;v.src=button.dataset.after;v.play().catch(()=>{})};
 v.ontimeupdate=()=>{if(v.currentTime>=end-0.05)advance()};v.onended=advance;v.play().catch(()=>{})}));
// замечание {t, text}: секунда — из плеера (⏱) или рукой; без секунды — замечание ко всему клипу. Пишет /api/verdict без вердикта.
cards.forEach(c=>{const f=c.querySelector('form.note'),ul=c.querySelector('ul.nl'),v=c.querySelector('video');if(!f)return;
 f.addEventListener('click',ev=>ev.stopPropagation());
 f.querySelector('.now').addEventListener('click',()=>{if(v)f.elements.t.value=Math.round(v.currentTime*10)/10});
 ul.addEventListener('click',ev=>{const li=ev.target.closest('li[data-t]');if(li&&v)v.currentTime=Number(li.dataset.t)});
 f.addEventListener('submit',async ev=>{ev.preventDefault();const text=f.elements.text.value.trim();if(!text)return;
  const note={text},tv=f.elements.t.value.trim();if(tv!=='')note.t=Number(tv);
  const r=await fetch('/api/verdict',{method:'POST',headers:{'content-type':'application/json'},${pack ? "" : "signal:AbortSignal.timeout(15000),"}
   body:JSON.stringify({run:${runJson},clip:c.dataset.id,notes:[note]})});
  if(!r.ok){alert('замечание не записано: '+await r.text());return}
  const li=document.createElement('li');
  if(note.t!==undefined){li.dataset.t=note.t;const b=document.createElement('${pack ? "b" : "button"}');${pack ? "" : "b.type='button';"}b.textContent=note.t+' с';li.append(b,' ')}
  li.append(note.text);ul.append(li);${pack ? "" : `
  const tab = c.querySelector('[data-tab=notes]');
  if (tab && typeof tabLabel === 'function') tab.textContent = tabLabel('notes', ul.children.length);
  `}f.reset()})});`;
}

function renderPack(run, cards) {
  const runJson = JSON.stringify(run).replaceAll("<", "\\u003c");
  const sheets = shotSheetLinks(run);
  return `<!doctype html><meta charset=utf8><title>${esc(run)} · смотровая</title><style>${CSS}${REASON_CSS}</style>
<div class=top><h1>${esc(run)}</h1><span class=dim>${cards.length} частей · <kbd>J</kbd>/<kbd>K</kbd> навигация · <kbd>Space</kbd> play · <kbd>A</kbd>/<kbd>R</kbd> вердикт · <a href="/">все прогоны</a></span></div>
${sheets.length ? `<nav class=top>${sheets.join(" · ")}</nav>` : ""}
<div class=grid>${cards.join("")}</div>
${REASON_DIALOG}
<script>
${REASON_SCRIPT}
const cards=[...document.querySelectorAll('.card')];let cur=0;
const sel=i=>{cards[cur]?.classList.remove('sel');cur=Math.max(0,Math.min(cards.length-1,i));
 cards[cur].classList.add('sel');cards[cur].scrollIntoView({block:'center',behavior:'smooth'})};
const io=new IntersectionObserver(es=>es.forEach(e=>{if(!e.isIntersecting)e.target.querySelector('video')?.pause()}),{threshold:.2});
cards.forEach((c,i)=>{io.observe(c);c.addEventListener('click',()=>sel(i));
 c.querySelectorAll('button[data-act]').forEach(b=>b.addEventListener('click',ev=>{ev.stopPropagation();verdict(i,b.dataset.act)}))});
async function verdict(i,act){const id=cards[i].dataset.id;let reason='';
 if(!cards[i].dataset.sha256)return;
 if(act==='approve' && !cards[i].querySelector('[data-act=approve]'))return;
 if(act==='reject'){reason=await askReason(id);if(reason===null)return}
 const r=await fetch('/api/verdict',{method:'POST',headers:{'content-type':'application/json'},signal:AbortSignal.timeout(15000),
  body:JSON.stringify({run:${runJson},part:id,sha256:cards[i].dataset.sha256,verdict:act,reason})});
 if(r.ok){cards[i].classList.remove('approve','reject');cards[i].classList.add(act);sel(i+1)}else alert(await r.text())}
${noteScript(runJson, true)}
document.addEventListener('keydown',e=>{if(e.target.tagName==='INPUT'||document.querySelector('dialog[open]')||e.ctrlKey||e.metaKey||e.altKey)return;
 if(e.key==='j'||e.key==='J')sel(cur+1);else if(e.key==='k'||e.key==='K')sel(cur-1);
 else if(e.key===' '){e.preventDefault();const v=cards[cur].querySelector('video');v&&(v.paused?v.play():v.pause())}
 else if(e.key==='a'||e.key==='A')verdict(cur,'approve');else if(e.key==='r'||e.key==='R'){e.preventDefault();verdict(cur,'reject')}});
sel(0);
</script>`;
}

function serveMedia(req, res, p, { shotSheets = false } = {}) {
  if (!insideOut(p) || !existsSync(p) || !statSync(p).isFile()) { res.writeHead(404); return res.end(); }
  const sheet = shotSheets && isShotSheet(p);
  if (sheet) {
    const target = relative(realpathSync(OUT), realpathSync(p));
    if (!target || target.startsWith("..") || isAbsolute(target)) { res.writeHead(404); return res.end(); }
    res.setHeader("Content-Security-Policy", "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'");
  }
  const size = statSync(p).size;
  const extension = extname(p).toLowerCase();
  const type = sheet ? "text/html; charset=utf-8"
    : ({ ".mp4": "video/mp4", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg" }[extension]
      ?? "application/octet-stream");
  const range = req.headers.range?.match(/bytes=(\d+)-(\d*)/);
  if (range) {
    const start = Number(range[1]), end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    // start за концом файла: createReadStream бросал синхронно ПОСЛЕ writeHead(206) → второй
    // writeHead в catch → ERR_HTTP_HEADERS_SENT, процесс мёртв.
    if (start >= size || start > end) { res.writeHead(416, { "Content-Range": `bytes */${size}` }); return res.end(); }
    res.writeHead(206, { "Content-Type": type, "Content-Range": `bytes ${start}-${end}/${size}`, "Accept-Ranges": "bytes", "Content-Length": end - start + 1 });
    createReadStream(p, { start, end }).on("error", () => res.destroy()).pipe(res);
  } else {
    res.writeHead(200, { "Content-Type": type, "Content-Length": size, "Accept-Ranges": "bytes" });
    createReadStream(p).on("error", () => res.destroy()).pipe(res);
  }
}

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (!hostAllowed(req.headers.host)) { res.writeHead(403); return res.end("host not allowed"); }
  try {
    if (req.method === "POST" && url.pathname === "/api/verdict") {
      if (!verdictAllowed(req.headers)) { res.writeHead(403); return res.end("verdict: same-origin json only"); }
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        // колбэк живёт вне try диспетчера — битый JSON ронял процесс
        let run, clip, part, sha256, verdict, reason, notes, version, requestDecision;
        try {
          ({ run, clip, part, sha256, verdict, reason, notes, version, requestDecision } = JSON.parse(body));
        } catch (e) {
          res.writeHead(400); return res.end(String(e?.message ?? e));
        }
        try {
          const knownRun = runs().includes(run);
          const pack = knownRun ? readPack(run) : null;
          if (part !== undefined || pack) {
            const media = partsOf(pack).find((p) => p.id === part);
            if (!media || [clip, version, notes, requestDecision].some((v) => v !== undefined) ||
                !["approve", "reject"].includes(verdict) || (reason != null && typeof reason !== "string") ||
                typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
              throw new NoteError("нужны часть пакета, её sha256 и вердикт approve или reject");
            }
            writePartReview(join(OUT, run, "verdicts.json"), part, {
              verdict: verdict === "approve" ? "approved" : "rejected", reason: reason ?? "", sha256,
              readFingerprint: () => {
                try { return partFingerprint(media); }
                catch (e) { throw new ReviewConflict(`НЕ ПРОВЕРЕНО: часть ${part}: ${e.message}`); }
              },
            });
            res.writeHead(200, { "Content-Type": "application/json" });
            return res.end('{"ok":true}');
          }
          // Проверка run читает out/ (readdirSync) — внутри try: out/ не читается как каталог
          // (ENOTDIR/EACCES/EMFILE) → 500 с причиной, а не смерть процесса.
          // reason — только строка: число в нём — ошибка запроса (400), а не негодный verdicts.json (500) ниже.
          // verdict можно опустить, если пришло замечание: замечание — не вердикт; reason без вердикта — ошибка запроса.
          if (!knownRun || typeof clip !== "string" || !/^clip-\d+$/.test(clip) || (verdict !== undefined && !["approve", "reject"].includes(verdict))
            || (reason != null && typeof reason !== "string") || (verdict === undefined && reason != null)) { res.writeHead(400); return res.end(); }
          // Замечания {t, text} проверяются ДО хэша клипа и замка (lib/verdicts.mjs): негодное — 400 с причиной, файл не тронут.
          const fresh = notes === undefined ? [] : parseNotes(notes);
          if (verdict === undefined && !fresh.length && requestDecision === undefined) { res.writeHead(400); return res.end("нужен verdict, notes или requestDecision"); }
          if (requestDecision !== undefined && (!requestDecision || typeof requestDecision !== "object" || Array.isArray(requestDecision))) {
            throw new NoteError("requestDecision — объект");
          }
          if (requestDecision !== undefined && !req.headers.origin) { res.writeHead(403); return res.end("нужен Origin смотровой"); }
          if (version !== undefined && (verdict === undefined || !Number.isSafeInteger(version) || version < 1)) {
            throw new NoteError("version — номер версии вердикта");
          }
          // Отпечаток клипа: sha256 mp4 + границы сегмента. selectApproved
          // откажет, если клип после вердикта перерезан/перекурирован под тем же номером.
          // При совместном закрытии и вердикте сначала проверяются оба файла сравнения.
          const files = reviewFiles();
          const readEntry = (comparison) => {
            if (verdict === undefined) return null;
            const dir = join(OUT, run, "clips");
            let mp4 = join(dir, `${clip}.mp4`);
            let facts = readSegments(run).clips?.[Number(clip.slice(5)) - 1];
            if (comparison && comparison.after.version === version) {
              mp4 = comparison.after.path;
              facts = comparison.side;
            } else if (version > 1) {
              mp4 = listClipVersions(dir, clip).find((v) => v.version === version)?.path;
              if (!mp4) throw new NoteError(verdict === "approve" ? "файла версии нет — одобрять нечего" : "версия клипа не найдена");
              try {
                facts = readSidecar(sidecarPath(mp4));
              } catch (e) {
                if (e.code === "ENOENT") throw new NoteError(`нет sidecar версии v${version}`);
                throw e;
              }
            }
            if (version > 1 && (!Number.isFinite(facts.start) || !Number.isFinite(facts.end))) throw new NoteError("нет границ версии клипа");
            if (version > 1 && facts.repacked && repackProposal({ path: mp4, file: basename(mp4) }, facts, files.hashOf)?.valid === false) {
              throw new ReviewConflict("НЕ ПРОВЕРЕНО: файл предложения изменился");
            }
            const entry = { verdict, reason: reason || "", at: new Date().toISOString(),
              ...clipFingerprint(mp4, facts, { version: version ?? 1, exists: files.exists, hashOf: files.hashOf }) };
            if (verdict === "approve" && !entry.sha256) throw new NoteError("файла версии нет — одобрять нечего");
            if (version > 1 && !entry.sha256) throw new NoteError("файл версии больше недоступен");
            return entry;
          };
          const noteAt = new Date().toISOString();
          const vFile = join(OUT, run, "verdicts.json");
          writeOwnerReview(vFile, clip, { readEntry, requestDecision, notes: fresh, at: noteAt, checkFiles: files.checkFiles,
            readComparison: (request, digest) => readComparison(listClipVersions(join(OUT, run, "clips"), clip), request, digest, files.hashOf) });
          res.writeHead(200, { "Content-Type": "application/json" });
          // замечания в ответе — то, что легло в файл (с at); ответ на обычный вердикт прежний
          res.end(fresh.length ? JSON.stringify({ ok: true, notes: fresh.map((n) => ({ ...n, at: noteAt })) }) : '{"ok":true}');
        } catch (e) {
          if (e instanceof ReviewConflict) { res.writeHead(409); return res.end(e.message); }
          if (e instanceof NoteError) { res.writeHead(400); return res.end(e.message); }
          // out/ не читается, замок занят, битый verdicts.json на диске — не вина запроса: 500 с причиной
          console.error(`смотровая: вердикт ${run}/${clip} не записан: ${e?.message ?? e}`);
          res.writeHead(500); res.end(String(e?.message ?? e));
        }
      });
      return;
    }
    if (url.pathname === "/part-media" && req.method === "GET") {
      const run = url.searchParams.get("run");
      const pack = runs().includes(run) ? readPack(run) : null;
      const part = partsOf(pack).find((p) => p.id === url.searchParams.get("part"));
      if (!part) { res.writeHead(404); return res.end(); }
      res.setHeader("Cache-Control", "no-store");
      return serveMedia(req, res, partMediaPath(part));
    }
    if (url.pathname.startsWith("/media/")) {
      return serveMedia(req, res, resolve(join(OUT, decodeURIComponent(url.pathname.slice("/media/".length)))), { shotSheets: true });
    }
    if (req.method === "GET" && url.pathname.startsWith("/compare/")) {
      const html = pageCompare(url);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(html);
    }
    if (url.pathname.startsWith("/run/")) {
      const run = decodeURIComponent(url.pathname.slice(5));
      if (!runs().includes(run)) { res.writeHead(404); return res.end("no such run"); }
      const html = pageRun(run);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(html);
    }
    // Страница собирается ДО заголовков: сбой сборки (out/ не читается, битый segments.json)
    // после writeHead(200) давал второй writeHead в catch → ERR_HTTP_HEADERS_SENT, процесс
    // мёртв от одного GET.
    const html = pageIndex();
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  } catch (e) {
    if (res.headersSent) return res.destroy();
    if (e instanceof CompareError) {
      res.writeHead(e.status, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end(e.message);
    }
    res.writeHead(500); res.end(String(e?.message ?? e));
  }
}).on("error", (e) => {
  // занятый порт — ожидаемое состояние (ship.json: 4300 делит с inbox-pilot), не стек
  console.error(e.code === "EADDRINUSE" ? `порт ${PORT} занят — REVIEW_PORT=<другой>` : `смотровая: ${e.message}`);
  process.exit(1);
});
// REVIEW_PORT=0 — порт выдаёт ОС; строка запуска называет ФАКТИЧЕСКИЙ порт (раньше печатался
// заданный, «:0»), тесты с живым сервером читают адрес из неё — случайных портов в тестах нет.
// Прогоны проверяются после того, как порт взят: занятый порт — прежний отказ (1) без проверки out/, негодные файлы —
// отказ 2 ДО строки запуска (тесты и владелец ждут её как «смотровая готова»).
server.listen(PORT, "127.0.0.1", () => {
  checkOut();
  console.log(`смотровая: http://localhost:${server.address().port}`);
});
