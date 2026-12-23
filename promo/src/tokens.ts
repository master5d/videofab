import tokens from "../../design/tokens.json";

const c = tokens.colors;
export const BG = c.bg;
export const SURFACE = c.surface;
export const TEXT = c.text;
export const TEXT_SECONDARY = c.textSecondary;
export const CINNABAR = c.accent;
export const RULE = c.rule;

export const SERIF = tokens.fonts.serif;
export const SANS = tokens.fonts.sans;
export const MONO = tokens.fonts.mono;

/** rgba из hex-токена — для скримов поверх картинок вместо копии цвета цифрами */
export const withAlpha = (hex: string, alpha: number): string => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
};
