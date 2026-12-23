import { whereOf } from "../storyboard.mjs";

const PLACES = new Set([
  "top-left", "top-center", "top-right",
  "middle-left", "center", "middle-right",
  "bottom-left", "bottom-center", "bottom-right",
  "left-line", "right-line", "top-line", "bottom-line", "full",
]);
const nonempty = (value) => typeof value === "string" && value.trim() !== "";
const valid = (eye) => PLACES.has(eye?.place) && nonempty(eye.shape) && nonempty(eye.direction);
const same = (a, b) => a.place === b.place && a.shape.trim() === b.shape.trim() &&
  a.direction.trim() === b.direction.trim();

export function check(sb) {
  const found = [];
  const error = (shot, field, detail) => found.push({ level: "error", where: whereOf(shot, field), detail });
  let allCenter = sb.shots.length > 1;
  for (const [index, shot] of sb.shots.entries()) {
    const { eye_in: start, eye_out: end, eye_lead, eye_break } = shot.fields;
    for (const field of ["eye_in", "eye_out"]) {
      const eye = shot.fields[field];
      if (eye !== undefined && !valid(eye)) {
        error(shot, field, `${field} требует допустимое место place и непустые shape и direction`);
      }
    }
    if (valid(start) && valid(end) && !same(start, end) && !nonempty(eye_lead)) {
      error(shot, "eye_lead", "глаз меняет положение, форму или направление: укажи в eye_lead, что ведёт взгляд");
    }
    const next = sb.shots[index + 1];
    const nextStart = next?.fields.eye_in;
    if (valid(end) && valid(nextStart) && !same(end, nextStart) && !nonempty(eye_break)) {
      error(shot, "eye_out", `eye_out расходится с eye_in шота ${next.id}: укажи в eye_break, на какой акцент приходится разрыв взгляда`);
    }
    allCenter &&= valid(start) && valid(end) && start.place === "center" && end.place === "center";
  }
  if (allCenter) {
    found.push({ level: "warn", where: whereOf(sb.shots[0], "eye_in"), detail: "вся цепочка взгляда держится в центре" });
  }
  return found;
}
