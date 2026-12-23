// tokens.mjs — цвета станций из design/tokens.json.
// Смотровая, cut.mjs и Remotion (promo/src/tokens.ts) читают ОДИН файл: копии в трёх местах
// разъезжались молча (#e34234 vs #FF6B5B, rgba(27,26,31), &H005B6BFF).
import { readFileSync } from "node:fs";
import { join } from "node:path";

const tokens = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "design", "tokens.json"), "utf8"));
export const COLORS = tokens.colors;
export const FONTS = tokens.fonts;

const rgb = (hex) => {
  const m = /^#([0-9a-f]{6})$/i.exec(String(hex).trim());
  if (!m) throw new Error(`tokens: не hex-цвет «${hex}»`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

/** ASS/libass: &HAABBGGRR, альфа 00 = непрозрачно */
export function assColor(hex) {
  const [r, g, b] = rgb(hex);
  const h = (x) => x.toString(16).toUpperCase().padStart(2, "0");
  return `&H00${h(b)}${h(g)}${h(r)}`;
}

export function rgba(hex, alpha) {
  const [r, g, b] = rgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** :root-переменные смотровой */
export function cssVars({ includeStage = true } = {}) {
  const c = COLORS;
  const base = `--bg:${c.bg};--card:${c.surface};--ink:${c.text};--dim:${c.textSecondary};--acc:${c.accent};--ok:${c.ok};--bd:${c.rule}`;
  return includeStage ? `${base};--raised:${c.surfaceRaised};--stage:${c.stage}` : base;
}
