import { whereOf } from "../storyboard.mjs";

const PACE_BY_RUBRIC = new Map([
  ["misconception", null],
  ["mistake", "explain"],
  ["process", "explain"],
  ["question", null],
  ["story", "story"],
  ["takeaway", null],
]);

export function check(sb) {
  const found = [];
  const { project, shots } = sb;
  const projectPace = project?.fields.pace;
  const pace = typeof projectPace === "string" ? projectPace.trim() : projectPace;
  for (const node of [project, ...shots]) {
    const rubric = node?.fields.rubric;
    if (rubric === undefined) continue;

    const where = whereOf(node, "rubric");
    const expected = PACE_BY_RUBRIC.get(rubric);
    if (expected === undefined) {
      found.push({
        level: "error",
        where,
        detail: `rubric допускает только ${[...PACE_BY_RUBRIC.keys()].join(", ")}`,
      });
    } else if (expected && pace && pace !== expected) {
      found.push({ level: "warn", where, detail: `rubric «${rubric}» согласуется с pace: ${expected}` });
    }
  }
  return found;
}
