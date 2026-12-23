import { isDeepStrictEqual } from "node:util";
import { loadVocab, normalizeText } from "../camera-vocab.mjs";
import { whereOf } from "../storyboard.mjs";

const trimmed = (value) => typeof value === "string" ? value.trim() : "";

function termId(group, value) {
  if (typeof value !== "string") return value;
  const text = normalizeText(value);
  const entry = loadVocab()[group].find(({ id, term, aliases = [] }) =>
    [id, term, ...aliases].some((name) => normalizeText(name) === text));
  return entry?.id ?? text;
}

function cameraOf(value) {
  if (typeof value === "string") return trimmed(value);
  if (!value || !Object.keys(value).length) return null;
  const camera = { ...value };
  for (const field of ["size", "angle"]) {
    if (field in camera) camera[field] = termId(field, camera[field]);
  }
  if ("move" in camera) {
    const moves = Array.isArray(camera.move) ? camera.move : [camera.move];
    if (moves.every((move) => typeof move === "string")) {
      camera.move = [...new Set(moves.map((move) => termId("move", move)))].sort();
    }
  }
  return camera;
}

function locationOf(fields, scene, locations) {
  const subjects = Array.isArray(fields.subjects) ? fields.subjects : [];
  return trimmed(fields.location) || subjects.find((id) => locations.has(id)) ||
    trimmed(scene?.fields.location);
}

export function check(sb) {
  const found = [];
  const scenes = new Map(sb.scenes.map((scene) => [scene.id, scene]));
  const locations = new Set(sb.locations.map(({ id }) => id));
  const previousByScene = new Map();
  let sceneIndex = 0;
  let section;

  for (const shot of sb.shots) {
    while (sb.scenes[sceneIndex]?.line < shot.line) {
      section = sb.scenes[sceneIndex++];
    }
    const { fields } = shot;
    for (const field of ["state_before", "state_after"]) {
      if (field in fields && typeof fields[field] !== "string") {
        found.push({ level: "error", where: whereOf(shot, field), detail: `${field} — строка` });
      }
    }
    const sceneId = trimmed(fields.scene) || section?.id || "";
    const location = locationOf(fields, scenes.get(sceneId), locations);
    const previous = previousByScene.get(sceneId);
    const camera = cameraOf(fields.camera);
    previousByScene.set(sceneId, { shot, location, camera });
    const state = trimmed(previous?.shot.fields.state_after);

    if (state && location && location === previous.location && camera &&
        isDeepStrictEqual(camera, previous.camera) &&
        (!("state_before" in fields) || typeof fields.state_before === "string") &&
        trimmed(fields.state_before) !== state) {
      found.push({
        level: "error",
        where: whereOf(shot, "state_before"),
        detail: `укажи в state_before состояние после шота ${previous.shot.id}: «${state}»`,
      });
    }
  }
  return found;
}
