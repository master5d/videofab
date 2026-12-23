import { isAbsolute, relative, resolve, sep } from "node:path";
import { eventsOf } from "./storyboard.mjs";

const ROLES = ["first", "mid", "last"];
const EVENTS = { broll: "B-roll", title: "Титр", effect: "Эффект" };
const esc = (value) => String(value ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const display = (value) => {
  if (Array.isArray(value)) return `[${value.map(display).join(", ")}]`;
  if (value && typeof value === "object") {
    return `{ ${Object.entries(value).map(([key, item]) => `${key}: ${display(item)}`).join(", ")} }`;
  }
  return String(value ?? "");
};
const seconds = (value) => Number(value.toPrecision(15)).toString();

export function insideDirectory(directory, file) {
  const path = relative(directory, file);
  return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function frameOf(role, value, { directory, outputDirectory, exists }) {
  let note = "нет кадра";
  let url;
  if (typeof value === "string" && value) {
    const file = resolve(directory, value.replaceAll("\\", "/"));
    if (/^[\\/]|[:\x00-\x1f]/.test(value) || !insideDirectory(directory, file)) {
      note = "путь вне каталога раскадровки";
    } else if (exists(file)) {
      const path = relative(outputDirectory, file);
      if (!isAbsolute(path)) url = path.split(sep).map(encodeURIComponent).join("/");
    }
  }
  return {
    available: !!url,
    html: `<figure><figcaption>${role}</figcaption>${url
      ? `<img loading="lazy" src="${esc(url)}" alt="${role}">`
      : `<div class="missing">${note}</div>`}</figure>`,
  };
}

const sceneTitle = (id, scene) => id == null ? "Без сцены"
  : `Сцена ${id}${scene?.title ? ` — ${scene.title}` : ""}`;

const CSS = `
:root { color-scheme: light dark; --panel: #fff; --ink: #202935; --paper: #f1f3f6; --line: #cfd6df; }
@media (prefers-color-scheme: dark) {
  :root { --panel: #222b36; --ink: #e8edf2; --paper: #151b23; --line: #465466; }
}
body { margin: auto; max-width: 96rem; padding: 1rem; background: var(--paper); color: var(--ink);
  font: 1rem/1.45 system-ui, sans-serif; overflow-wrap: anywhere; }
h1, h2, h3, p { margin: 0 0 .55rem; }
section { margin-top: 1.25rem; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 24rem), 1fr)); gap: .75rem; }
article { min-width: 0; padding: .75rem; border: 1px solid var(--line); border-radius: .5rem; background: var(--panel); }
.frames { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: .35rem; }
figure { margin: 0; }
img, .missing { display: block; width: 100%; aspect-ratio: 1; object-fit: contain; background: var(--paper); }
.missing { display: grid; place-items: center; text-align: center; font-size: .8rem; }
.intent { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.timing { font-variant-numeric: tabular-nums; }
`;

export function buildStoryboardSheet(storyboard, { directory, outputDirectory = directory, exists }) {
  const scenes = new Map(storyboard.scenes.map((scene) => [scene.id, { scene, cards: [] }]));
  const counts = { rendered: 0, partial: 0, missing: 0 };
  let total = 0;
  let approximate = false;
  let sceneIndex = 0;
  for (const shot of storyboard.shots) {
    while (storyboard.scenes[sceneIndex]?.line < shot.line) sceneIndex++;
    const { duration, frames, status, camera, intent } = shot.fields;
    const id = shot.fields.scene || storyboard.scenes[sceneIndex - 1]?.id;
    if (!scenes.has(id)) scenes.set(id, { cards: [] });
    const group = scenes.get(id);
    const scene = esc(sceneTitle(id, group.scene));
    const start = total;
    const length = typeof duration === "string" && /^\d+(?:\.\d+)?s$/.test(duration)
      ? Number(duration.slice(0, -1)) : NaN;
    const known = Number.isFinite(length) && Number.isFinite(total + length);
    if (known) total += length;
    else approximate = true;
    const timing = `${seconds(start)}–${seconds(total)} с${approximate ? " (приблизительно)" : ""}`;
    const triplet = ROLES.map((role) => frameOf(role, frames?.[role], { directory, outputDirectory, exists }));
    const render = triplet[1].available ? "rendered" : triplet.some((frame) => frame.available) ? "partial" : "missing";
    counts[render]++;
    const state = { rendered: "отрендерен", partial: "частично", missing: "не отрендерен" }[render];
    const discrepancy = status === "rendered" && render !== "rendered"
      ? ` · поле говорит rendered, ${render === "missing" ? "файлов нет" : "файла mid нет"}`
      : "";
    const events = eventsOf(shot).events.map(({ kind, word, wordIndex }) =>
      `${EVENTS[kind]} → «${word}» (слово ${wordIndex})`).join(" · ");
    group.cards.push(`<article>
<h3>Шот ${esc(shot.id)}${shot.title ? ` — ${esc(shot.title)}` : ""}</h3>
<p>${scene}</p>
${intent ? `<p class="intent" title="${esc(display(intent))}">${esc(display(intent))}</p>` : ""}
${camera ? `<p>Камера: ${esc([camera.size, camera.angle, camera.move].map(display).join(" / "))}</p>` : ""}
<p class="timing">${known ? esc(duration) : "длительность не указана"} · ${timing}</p>
<p>Статус: ${esc(status || "—")} · Рендер: ${state}${discrepancy}</p>
${events ? `<p>${esc(events)}</p>` : ""}
<div class="frames">${triplet.map((frame) => frame.html).join("")}</div>
</article>`);
  }
  const summary = `${storyboard.shots.length} шотов · суммарно ${seconds(total)} с${approximate ? " (приблизительно)" : ""} · отрендерено ${counts.rendered} · частично ${counts.partial} · не отрендерено ${counts.missing}`;
  const fields = storyboard.project?.fields ?? {};
  const title = esc(fields.title || "Лист шотов");
  const project = Object.entries(fields).filter(([key]) => key !== "title")
    .map(([key, value]) => `${esc(key)}: ${esc(display(value))}`).join(" · ");
  const sections = Array.from(scenes, ([id, { scene, cards }]) =>
    `<section><h2>${esc(sceneTitle(id, scene))}</h2><div class="grid">${cards.join("\n")}</div></section>`);
  const html = `<!doctype html>
<html lang="ru"><head><meta charset=utf-8><meta name=viewport content="width=device-width, initial-scale=1">
<title>${title}</title><style>${CSS}</style></head><body>
<header><h1>${title}</h1>${project ? `<p>${project}</p>` : ""}<p>${summary}</p></header>
<main>${sections.join("\n")}</main></body></html>
`;
  return { html, summary };
}
