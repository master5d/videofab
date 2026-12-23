// atomic-json.mjs — JSON-файлы, которые правят несколько процессов: вердикты смотровой (out/<run>/verdicts.json)
// и леджер публикаций.
//
// Зачем: если читать, править и писать файл целиком без замка, второй процесс (например, вторая
// смотровая на том же out/) прочитает файл до чужой записи и затрёт её, а обрыв посреди writeFileSync
// оставит половину JSON, и следующий JSON.parse уронит всех читателей.
//
// Здесь: замок на файл (`<файл>.lock`, создаётся O_EXCL, внутри «pid токен»), чтение свежей
// версии ПОД замком, запись во временный файл рядом + fsync + rename поверх. Читатель видит
// прежнюю версию или новую целиком; обрыв оставляет прежнюю, а его следы рядом (полуфайл
// `*.tmp`, замок, забранный замок `*.lock.stale.*`) убирает под замком следующий писатель.
// Всё синхронно: вызывающие станции синхронные, а замок держится миллисекунды. Цена — в
// смотровой (HTTP-сервер): пока замок занят чужим процессом, ожидание (Atomics.wait, до
// timeoutMs) стоит в цикле событий, и GET из второй вкладки ждёт вместе с POST. Для смотровой
// одного владельца это осознанный выбор; понадобится — асинхронное ожидание замка рядом.
import { openSync, writeSync, closeSync, readFileSync, writeFileSync, renameSync, unlinkSync, statSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, basename, join } from "node:path";
import { randomBytes } from "node:crypto";

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Windows: rename поверх файла, который в этот миг открыт читателем (или антивирусом), и
// создание замка, который в этот миг удаляют (delete pending), отвечают EPERM/EACCES/EBUSY —
// это занятость, а не запрет: повтор с паузой до срока.
const BUSY = new Set(["EPERM", "EACCES", "EBUSY"]);

function renameRetry(from, to, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
    try { return renameSync(from, to); } catch (e) {
      if (!BUSY.has(e.code) || Date.now() > deadline) throw e;
      sleep(delay);
    }
  }
}

/** Записать JSON атомарно: временный файл рядом, fsync, rename поверх. Замка не берёт. */
export function writeJsonAtomic(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), { flush: true });
    renameRetry(tmp, path);
  } catch (e) {
    try { unlinkSync(tmp); } catch (u) {
      if (u.code !== "ENOENT") console.error(`atomic-json: временный ${tmp} не удалён (${u.code})`);
    }
    throw e;
  }
}

/** Прочитать JSON; нет файла — копия дефолта. Битый файл — отказ с именем, а не тихий дефолт. */
export function readJsonFile(path, dflt) {
  let raw;
  try { raw = readFileSync(path, "utf8"); } catch (e) {
    if (e.code === "ENOENT") return structuredClone(dflt);
    throw e;
  }
  try { return JSON.parse(raw); } catch (e) {
    throw new Error(`${path}: не JSON (${e.message}) — файл не перезаписан, разберите руками`);
  }
}

const pidAlive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } // EPERM — жив, но чужой
};

/**
 * Замок брошен? Держатель мёртв (pid из файла замка) или замок старше staleMs (держатель завис:
 * запись длится миллисекунды). true — пробовать захват снова сразу.
 *
 * Снятие — ЗАХВАТОМ, а не удалением: «перечитать и удалить» — два шага, и между
 * ними второй претендент, осудивший тот же брошенный замок, удалял уже свежий замок первого —
 * двое под одним замком. rename атомарен: забирает файл один претендент, и он сверяет, что
 * забрал осуждённое. Забрал чужой свежий (подменили между осуждением и rename) — возвращает
 * его на место через O_EXCL. Известные края (оба — после обрыва и только при трёх процессах в
 * одни микросекунды): замок успел взять третий — вернуть некуда, двое под замком, release
 * скажет об этом в stderr; держатель отпустил свой, пока тот был у нас, — возвращённый замок
 * живого pid держится до staleMs.
 */
function breakStale(lock, staleMs) {
  let owner, mtimeMs;
  try { owner = readFileSync(lock, "utf8"); ({ mtimeMs } = statSync(lock)); } catch (e) {
    return e.code === "ENOENT"; // замок только что отпустили
  }
  const pid = Number.parseInt(owner, 10);
  const dead = pid > 0 && !pidAlive(pid);
  if (!dead && Date.now() - mtimeMs < staleMs) return false;
  const seized = `${lock}.stale.${process.pid}.${randomBytes(4).toString("hex")}`;
  try { renameSync(lock, seized); } catch (e) {
    return e.code === "ENOENT"; // забрал другой претендент или отпустил держатель; занят (BUSY) — позже
  }
  let got = null;
  try { got = readFileSync(seized, "utf8"); } catch (e) {
    console.error(`atomic-json: забранный замок ${seized} не прочитан (${e.code}) — с осуждённым не сверен`);
  }
  if (got != null && got !== owner) restoreLock(lock, got);
  try { unlinkSync(seized); } catch (e) {
    if (e.code !== "ENOENT") console.error(`atomic-json: снятый замок ${seized} не удалён (${e.code})`);
  }
  if (got === owner) console.error(`atomic-json: снят брошенный замок ${lock} (${dead ? `процесс ${pid} мёртв` : `старше ${staleMs} мс`})`);
  return true;
}

/** Вернуть на место свежий замок, забранный по ошибке: O_EXCL — чужой новый замок не затирается. */
function restoreLock(lock, content) {
  let fd;
  try { fd = openSync(lock, "wx"); } catch (e) {
    console.error(`atomic-json: забран свежий замок ${lock} (${content}), вернуть не удалось (${e.code}) — запись могла разойтись`);
    return;
  }
  try { writeSync(fd, content); } finally { closeSync(fd); }
  console.error(`atomic-json: замок ${lock} подменён свежим в миг снятия брошенного — свежий возвращён на место`);
}

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function sweepLeftovers(path) {
  const dir = dirname(path);
  const re = new RegExp(`^${escRe(basename(path))}\\.(?:(\\d+)\\.[0-9a-f]{8}\\.tmp|lock\\.stale\\.(\\d+)\\.[0-9a-f]{8})$`);
  let names;
  try { names = readdirSync(dir); } catch (e) {
    console.error(`atomic-json: каталог ${dir} не прочитан для уборки (${e.code}) — следы умерших писателей не убраны`);
    return;
  }
  for (const name of names) {
    const m = name.match(re);
    if (!m) continue;
    const pid = Number(m[1] ?? m[2]);
    if (!(pid > 0) || pid === process.pid || pidAlive(pid)) continue;
    const p = join(dir, name);
    try {
      unlinkSync(p);
      console.error(`atomic-json: убран след умершего писателя ${p} (процесс ${pid})`);
    } catch (e) {
      if (e.code !== "ENOENT") console.error(`atomic-json: след умершего писателя ${p} не удалён (${e.code})`);
    }
  }
}

function release(lock, owner) {
  let now;
  try { now = readFileSync(lock, "utf8"); } catch (e) {
    console.error(`atomic-json: замок ${lock} пропал до освобождения (${e.code ?? e.message})`);
    return;
  }
  if (now === owner) unlinkSync(lock);
  else console.error(`atomic-json: замок ${lock} перехвачен другим процессом, пока был нашим — запись могла разойтись`);
}

/**
 * Выполнить fn под замком файла path (между процессами). Занят дольше timeoutMs — отказ
 * исключением: запись не выполняется, а не выполняется молча мимо замка.
 */
export function withLock(path, fn, { timeoutMs = 15_000, staleMs = 10_000 } = {}) {
  const lock = `${path}.lock`;
  const owner = `${process.pid} ${randomBytes(6).toString("hex")}`;
  mkdirSync(dirname(lock), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
    let fd;
    try { fd = openSync(lock, "wx"); } catch (e) {
      if (e.code !== "EEXIST" && !BUSY.has(e.code)) throw e;
      if (Date.now() > deadline) throw new Error(`замок ${lock} занят дольше ${timeoutMs} мс (${e.code}) — запись не выполнена`);
      sleep(breakStale(lock, staleMs) ? 1 : delay);
      continue;
    }
    try { writeSync(fd, owner); } catch (e) {
      closeSync(fd);
      unlinkSync(lock);
      throw e;
    }
    closeSync(fd);
    break;
  }
  try {
    sweepLeftovers(path);
    return fn();
  } finally { release(lock, owner); }
}

/**
 * Прочитать-изменить-записать под замком: mutate получает СВЕЖУЮ версию с диска (чужие правки,
 * сделанные после нашего прошлого чтения, на месте) и правит её на месте или возвращает новую.
 * Слияние по ключу — дело mutate: правит свой клип / дописывает свою запись, остальное не трогает.
 */
export function updateJson(path, dflt, mutate, opts) {
  return withLock(path, () => {
    const cur = readJsonFile(path, dflt);
    const next = mutate(cur) ?? cur;
    writeJsonAtomic(path, next);
    return next;
  }, opts);
}
