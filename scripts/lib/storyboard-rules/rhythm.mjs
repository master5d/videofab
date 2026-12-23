import { loadVocab, normalizeText } from "../camera-vocab.mjs";
import { whereOf } from "../storyboard.mjs";

const EFFECTS = ["whip-pan", "cross-dissolve", "wipe"];
const nonempty = (value) => typeof value === "string" && value.trim() !== "";
const termId = (ids, value) => typeof value === "string" ? ids.get(normalizeText(value)) : undefined;

function termIds(group) {
  return new Map(group.flatMap(({ id, term, aliases = [] }) =>
    [id, term, ...aliases].map((name) => [normalizeText(name), id])));
}

function movesOf(value, ids, max) {
  const values = Array.isArray(value) ? value : [value];
  const moves = [...new Set(values.map((name) => termId(ids, name)))];
  if (moves.includes(undefined) || moves.length === 0 || moves.length > max ||
      (moves.includes("static") && moves.length > 1)) return null;
  return moves.sort().join(", ");
}

function seconds(value) {
  if (typeof value !== "string" || !/^\d+(?:[.,]\d+)?\s*s?$/i.test(value)) return NaN;
  return Number(value.replace(",", ".").replace(/\s*s$/i, ""));
}

function paceIssue(fields, pace, move, duration, isLast) {
  if (!move || (pace !== "explain" && pace !== "story")) return null;
  const { motion_start: start, motion_end: end } = fields;
  if (move === "static") {
    if (pace === "story" && !(isLast && fields.end_card === "true")) {
      return "pace: story требует движения, кроме статичной финальной карточки";
    }
    return null;
  }
  if (start === undefined && end === undefined) return null;
  const from = seconds(start), to = seconds(end);
  if (!(from < to && to <= duration)) {
    return `pace: ${pace} требует границы motion_start и motion_end внутри duration по порядку`;
  }
  // Удержание ровно в секунду проходит и при дробной длительности (1,2 − 0,2).
  if (pace === "explain" && (from < 0.1 || from > 0.3 || duration - to < 1 - 1e-12)) {
    return "pace: explain требует задержку 0,1–0,3 с и удержание от 1 с";
  }
  if (pace === "story" && (from !== 0 || to !== duration)) {
    return "pace: story требует движения от начала до конца шота";
  }
  return null;
}

export function check(sb) {
  const vocab = loadVocab();
  const moveIds = termIds(vocab.move);
  const transitionIds = termIds(vocab.transition);
  const project = sb.project?.fields ?? {};
  const found = [];
  const add = (level, shot, field, detail) => found.push({ level, where: whereOf(shot, field), detail });
  let effects = 0;

  for (const [index, shot] of sb.shots.entries()) {
    const f = shot.fields;
    const duration = seconds(f.duration);
    if (project.dynamic === "true" && !(duration >= 1 && duration <= 2.5)) {
      add("warn", shot, "duration", "у динамичного шота duration должна быть от 1 до 2,5 с");
    }
    const isLast = index === sb.shots.length - 1;
    if (!isLast && EFFECTS.includes(termId(transitionIds, f.transition))) effects++;

    const declared = f.camera?.move;
    const move = declared === undefined ? null : movesOf(declared, moveIds, vocab.max_moves);
    if (declared !== undefined && !move) {
      add("error", shot, "camera", "camera.move должен содержать допустимое движение или пару из словаря");
    }
    if (move && move !== "static" && !nonempty(f.intent)) {
      add("error", shot, "intent", "движение camera.move требует непустого intent");
    }
    if (f.motion_intent !== undefined) {
      const intentMove = movesOf(f.motion_intent, moveIds, vocab.max_moves);
      if (!intentMove || intentMove !== move) {
        add("error", shot, "motion_intent", "motion_intent должен совпадать с camera.move по словарю");
      }
    }
    const issue = paceIssue(f, project.pace, move, duration, isLast);
    if (issue) add("warn", shot, "motion_start", issue);
  }

  if (effects > 3) {
    found.push({ level: "warn", where: sb.project ? whereOf(sb.project) : "файл",
      detail: `эффектных переходов ${effects}, на ролик рекомендуется не больше 3` });
  }
  return found;
}
