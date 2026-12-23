// Готовый MP4 — признак версии. Черновики и ассеты сами по себе в список не входят.
import { lstatSync, mkdtempSync, readdirSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { withLock } from "./atomic-json.mjs";
import { SoftError, UsageError } from "./args.mjs";
import { sha256File } from "./select.mjs";
import { writeSidecar } from "./sidecar.mjs";

/** Имя клипа без номера версии, или null для файла другого вида. */
export function clipIdOf(file) {
  const match = /^(clip-\d{2,})(?:-v([1-9]\d*))?\.mp4$/.exec(file);
  if (!match || (match[2] && !(Number(match[2]) >= 2 && Number.isSafeInteger(Number(match[2]))))) return null;
  return match[1];
}

function filesIn(dir) {
  try { return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name); }
  catch (e) { if (e.code === "ENOENT") return []; throw e; }
}

/** Версии клипа по возрастанию, каждая с номером, именем и путём MP4. */
export function listClipVersions(dir, clipId, files = filesIn(dir)) {
  return files.filter((file) => clipIdOf(file) === clipId)
    .map((file) => ({
      version: file === `${clipId}.mp4` ? 1 : Number(file.slice(clipId.length + 2, -4)),
      file,
      path: join(dir, file),
    }))
    .sort((a, b) => a.version - b.version);
}

export function latestClipVersion(dir, clipId) {
  return listClipVersions(dir, clipId).at(-1);
}

/** План пригоден для dry-run. Если передан expectedFile, он должен быть последней версией. */
export function planClipVersion(dir, clipId, { expectedFile } = {}) {
  const files = filesIn(dir);
  const ready = listClipVersions(dir, clipId, files);
  const base = ready.at(-1);
  if (!base) throw new UsageError(`нет версии-основы для ${clipId}`);
  if (expectedFile && base.file !== expectedFile) throw new UsageError(`основа ${clipId} — последняя версия ${base.file}`);
  const complete = new Set(ready.map((v) => v.version));
  const orphans = new Map();
  let highest = base.version;
  for (const file of files) {
    if (!file.startsWith(clipId + "-v")) continue;
    const match = /^([1-9]\d*)[.-]/.exec(file.slice(clipId.length + 2));
    if (!match) continue;
    const k = Number(match[1]);
    highest = Math.max(highest, k);
    if (k < 2 || complete.has(k)) continue;
    if (!orphans.has(k)) orphans.set(k, []);
    orphans.get(k).push(file);
  }
  for (const [k, names] of orphans) console.warn(`осиротевшие файлы версии v${k} без mp4: ${names.join(", ")}`);
  const version = highest + 1;
  if (!Number.isSafeInteger(version)) throw new UsageError(`номер следующей версии ${clipId} вне диапазона`);
  return { dir, clipId, name: `${clipId}-v${version}`, base: { ...base, sha256: sha256File(base.path) } };
}

/** cut собирает клип из исходника и не умеет повторить уже вырезанные jumpcut паузы. */
export function assertCutBase(side) {
  if (side.tightened) throw new UsageError("основа получена ходом tighten_pauses: пересборка станцией cut вернула бы паузы; ход поверх укороченной версии не поддерживается");
}

/** Черновик и файлы фильтров изолированы от других запусков и готовых клипов. */
export function withClipVersionStage({ dir, name }, render) {
  const stage = mkdtempSync(join(dir, `.${name}-`));
  try { return render(stage); }
  finally {
    for (const file of readdirSync(stage)) unlinkSync(join(stage, file));
    rmdirSync(stage);
  }
}

function occupied(path) {
  try { lstatSync(path); return true; }
  catch (e) { if (e.code === "ENOENT") return false; throw e; }
}

/**
 * Станция рендерит в отдельном каталоге рядом с основой. assets — суффиксы готовых файлов
 * от имени версии. Под общим замком сверяем основу и занятость имён. MP4 появляется последним.
 */
export function writeClipVersion(plan, { part, sidecar, kind, stage, assets = [] }) {
  const { dir, clipId, name, base } = plan;
  const output = join(dir, `${name}.mp4`);
  const side = join(dir, `${name}.json`);
  const files = assets.map((suffix) => `${name}${suffix}`);
  return withLock(join(dir, `${clipId}.versions`), () => {
    if (latestClipVersion(dir, clipId)?.file !== base.file || sha256File(base.path) !== base.sha256) {
      throw new UsageError(`основа ${clipId} изменилась за время рендера`);
    }
    if ([output, side, ...files.map((file) => join(dir, file))].some(occupied)) {
      throw new SoftError(`путь версии ${name} занят`);
    }
    const written = [];
    try {
      writeSidecar(side, { ...sidecar, replaces: { file: base.file, sha256: base.sha256 } }, { kind });
      written.push(side);
      for (const file of files) {
        const dest = join(dir, file);
        renameSync(join(stage, file), dest);
        written.push(dest);
      }
      renameSync(part, output);
    } catch (e) {
      for (const file of written.reverse()) unlinkSync(file);
      throw e;
    }
    return output;
  });
}
