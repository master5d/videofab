// select.mjs — отбор клипов на публикацию
import { existsSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { findPublished } from "./ledger.mjs";
import { listClipVersions } from "./clip-versions.mjs";
import { readSidecar, sidecarPath } from "./sidecar.mjs";

/** sha256 содержимого файла кусками по 1 МБ — клип в сотни МБ не грузится в память целиком. */
export function sha256File(path) {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) hash.update(buf.subarray(0, n));
  } finally { closeSync(fd); }
  return hash.digest("hex");
}

/**
 * Отпечаток клипа для вердикта смотровой: sha256 mp4 + границы сегмента. Пишет его
 * review-server через эту функцию; сверяет changedSince ниже (поля те же, хэш — sha256File).
 * Нет mp4 — sha256 null.
 */
export function clipFingerprint(mp4, segment, { exists = existsSync, hashOf = sha256File, version } = {}) {
  return { sha256: exists(mp4) ? hashOf(mp4) : null, start: segment?.start ?? null, end: segment?.end ?? null,
    ...(version === undefined ? {} : { version }) };
}

/**
 * Отпечаток клипа на момент вердикта обязан совпасть с текущим состоянием. Новый формат —
 * sha256 содержимого: размер пропускал перерезку в тот же размер. Старый формат
 * сверяется по размеру, как раньше; вердикт без отпечатка
 * проходит как раньше. Повод: approve на clip-01 переживал curate→cut и уходил с ДРУГИМ
 * роликом — номер клипа не есть его содержимое.
 */
const changedSince = (v, clip, sizeOf, hashOf) => {
  if (v.sha256 != null) {
    const now = hashOf();
    if (v.sha256 !== now) return `sha256 ${String(v.sha256).slice(0, 12)}…→${String(now).slice(0, 12)}…`;
  } else if (v.size != null && v.size !== sizeOf()) return `размер ${v.size}→${sizeOf()}`;
  if (v.start != null && (v.start !== clip?.start || v.end !== clip?.end)) return `границы ${v.start}–${v.end}→${clip?.start}–${clip?.end}`;
  return null;
};

export function selectApproved({
  verdicts = {}, clips = [], runDir, ledger = [], minScore = 0, exists = existsSync,
  sizeOf = (p) => statSync(p).size, hashOf = sha256File,
} = {}) {
  const publish = [];
  const skipped = [];

  for (const [id, v] of Object.entries(verdicts)) {
    // ЕДИНСТВЕННАЯ дверь к публикации — явный approve владельца. Ничего «по умолчанию».
    if (v?.verdict !== "approve") { skipped.push({ id, why: `вердикт «${v?.verdict ?? "нет"}»` }); continue; }

    const idx = Number(String(id).replace("clip-", "")) - 1;
    const score = clips[idx]?.score ?? null;
    const dir = join(runDir, "clips");
    const explicit = Object.hasOwn(v, "version");
    const unverified = (why) => skipped.push({ id, unverified: true, why: `НЕ ПРОВЕРЕНО: ${why}` });
    const versioned = (v.version ?? 1) > 1;
    const mp4 = versioned
      ? listClipVersions(dir, id).find((candidate) => candidate.version === v.version)?.path
      : join(dir, `${id}.mp4`);

    if (!mp4 || !exists(mp4)) {
      if (explicit) unverified("нет mp4 одобренной версии");
      else skipped.push({ id, why: "нет mp4" });
      continue;
    }
    let facts = clips[idx];
    if (explicit && (!v.sha256 || !Number.isFinite(v.start) || !Number.isFinite(v.end))) {
      unverified("нет отпечатка версии — пересмотреть");
      continue;
    }
    let drift;
    try {
      if (versioned) facts = readSidecar(sidecarPath(mp4));
      if (explicit && (!Number.isFinite(facts?.start) || !Number.isFinite(facts?.end))) {
        unverified(`нет конечных start/end в ${versioned ? sidecarPath(mp4) : "segments.json"}`);
        continue;
      }
      drift = changedSince(v, facts, () => sizeOf(mp4), () => hashOf(mp4));
    } catch (e) {
      if (!explicit) throw e;
      unverified(e.message);
      continue;
    }
    if (drift) { skipped.push({ id, why: `клип изменился после вердикта (${drift}) — пересмотреть` }); continue; }
    // Порог включён — оценка обязательна: клип без score (нет segments.json / id вне массива)
    // раньше проходил как 0.
    if (minScore > 0 && score == null) { skipped.push({ id, why: `score отсутствует при пороге ${minScore}` }); continue; }
    if (minScore > 0 && score < minScore) {
      skipped.push({ id, why: `score ${score} < порога ${minScore}` });
      continue;
    }
    const dup = findPublished(ledger, mp4);
    if (dup) {
      skipped.push({ id, why: `уже опубликован ${dup.uploadedAt ?? ""} (${dup.videoId ?? "?"})` });
      continue;
    }
    publish.push({ id, mp4, score: score ?? 0 });
  }

  publish.sort((a, b) => b.score - a.score); // лучшие первыми
  skipped.sort((a, b) => a.id.localeCompare(b.id));
  return { publish, skipped };
}
