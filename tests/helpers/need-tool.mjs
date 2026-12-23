// need-tool.mjs — пропуск теста без внешнего инструмента (ffmpeg, ffprobe, python) не должен
// читаться как «проверено». Пропуск на уровне describe node:test в итог `# skipped` не попадает:
// без ffmpeg сквозные блоки исчезали молча, а npm test оставался зелёным.
//
// needTool(name, probeArgs) → false, если инструмент отвечает (тест идёт), иначе строка причины
// для { skip }. При VF_REQUIRE_TOOLS=1 отсутствие — ПРОВАЛ (исключение при загрузке файла теста):
// так задача, чья приёмка требует настоящий инструмент, не примет пропуск за прогон.
import { spawnSync } from "node:child_process";
import { faceDetectorStatus } from "../../scripts/lib/face-local.mjs";

const cache = new Map();

export function hasTool(name, probeArgs = ["-version"]) {
  const key = `${name}\0${probeArgs.join("\0")}`;
  if (!cache.has(key)) {
    const r = spawnSync(name, probeArgs, { encoding: "utf8", timeout: 20_000 });
    cache.set(key, r.status === 0);
  }
  return cache.get(key);
}

export function needTool(name, probeArgs = ["-version"], { env = process.env } = {}) {
  if (hasTool(name, probeArgs)) return false;
  const why = `нет ${name} в PATH`;
  if (env.VF_REQUIRE_TOOLS === "1") {
    throw new Error(`VF_REQUIRE_TOOLS=1: ${why} — тест обязан выполниться, а не пропуститься`);
  }
  console.error(`НЕ ПРОВЕРЕНО: ${why} — блок пропущен (VF_REQUIRE_TOOLS=1 превратит это в провал)`);
  return why;
}

/** Первый из нескольких кандидатов, который отвечает (python / python3), либо null. */
export function firstTool(names, probeArgs = ["--version"]) {
  return names.find((n) => hasTool(n, probeArgs)) ?? null;
}

export function needFaceDetector({ env = process.env } = {}) {
  const status = faceDetectorStatus({ env });
  if (status.ok && !status.substituted) return false;
  const reason = env.VF_FACE_TRACK_FILE !== undefined ? "детектор подменён VF_FACE_TRACK_FILE" : status.reason;
  const why = `детектор лиц — ${reason}`;
  if (env.VF_REQUIRE_TOOLS === "1") {
    throw new Error(`VF_REQUIRE_TOOLS=1: ${why} — тест обязан выполниться, а не пропуститься`);
  }
  console.error(`НЕ ПРОВЕРЕНО: ${why} — блок пропущен (VF_REQUIRE_TOOLS=1 превратит это в провал)`);
  return why;
}
