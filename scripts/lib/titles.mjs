// titles.mjs — титры
import { COLORS, assColor } from "./tokens.mjs";
import { assTime } from "./media.mjs";

/** Сколько последних секунд клипа держится призыв, если --cta-dur не задан. */
export const CTA_DUR_S = 3;

const HEADER = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
`;

/** Одна строка текста для поля Text события: переводы строк в пробел, фигурные скобки (теги override) убраны. */
const clean = (text) => String(text).replace(/[\r\n]+/g, " ").replace(/\{|\}/g, "").trim();

/**
 * Текст призыва для libass: то же, что clean, и ещё литералы переноса и жёсткого пробела \N \n \h (вне фигурных скобок libass
 * исполняет их как команды) — пробел вместо них. Слова не меняются. У хука этой правки нет: его ASS байт в байт прежний.
 */
const cleanCta = (text) => clean(text).replace(/\s*\\[Nnh]\s*/g, " ").trim(); // сперва скобки: «\{}N» после них стало бы «\N»

/** ASS с одним стилем и одним событием; Encoding 204 — кириллица. */
function titleAss({ style, color, alignment, marginV, marginLR = 70, start, end, text }) {
  return `${HEADER}Style: ${style},Georgia,66,${color},&H00000000,&H00000000,1,1,4,0,${alignment},${marginLR},${marginLR},${marginV},204

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,${assTime(start)},${assTime(end)},${style},,0,0,0,,${clean(text)}
`;
}

/** Хук-титр: киноварь в бренде, вверху по центру, одно событие 0…hookSeconds. */
export function hookAss(text, hookSeconds) {
  return titleAss({ style: "Hook", color: assColor(COLORS.accent), alignment: 8, marginV: 200, start: 0, end: hookSeconds, text });
}

/**
 * Текст призыва клипа: поле cta, очищенное так же, как его рисует ctaAss (одна строка, без скобок и \N), или null — тогда
 * титра нет. Возвращает именно тот текст, что окажется в кадре: его же cut пишет в sidecar (поле cta — «вжатый в ролик»).
 */
export function ctaText(clip) {
  const t = typeof clip?.cta === "string" ? cleanCta(clip.cta) : "";
  return t || null;
}

const nearCs = (x) => Math.round(x * 100) / 100;
const upCs = (x) => Math.ceil(x * 100 - 1e-6) / 100; // конец события не раньше конца клипа; 1e-6 — шум плавающей точки

/**
 * Окно призыва — последние ctaSeconds клипа: { start, end, whole }. Границы кратны сотой секунды (ASS считает сотыми:
 * дробная длина клипа иначе давала бы перенос «0:00:01.100»). whole: true — клип не длиннее призыва, титр идёт с нуля.
 */
export function ctaWindow(clipSeconds, ctaSeconds = CTA_DUR_S) {
  if (typeof clipSeconds !== "number" || !Number.isFinite(clipSeconds) || clipSeconds <= 0) throw new Error(`длина клипа ${String(clipSeconds)} с — нужно положительное число`);
  if (typeof ctaSeconds !== "number" || !Number.isFinite(ctaSeconds) || ctaSeconds <= 0) throw new Error(`длительность призыва (--cta-dur) ${String(ctaSeconds)} с — нужно положительное число`);
  return { start: nearCs(Math.max(0, clipSeconds - ctaSeconds)), end: upCs(clipSeconds), whole: clipSeconds <= ctaSeconds };
}

/** Верх призыва — на столько px ниже верхнего края кадра 1920 (Alignment 8). См. ctaAss. */
export const CTA_MARGIN_V = 520;

export function ctaAss(text, { clipSeconds, ctaSeconds = CTA_DUR_S } = {}) {
  const shown = cleanCta(text ?? "");
  if (!shown) throw new Error("текст призыва пуст — титр без текста из исходных данных не рисуется");
  const { start, end } = ctaWindow(clipSeconds, ctaSeconds);
  return titleAss({ style: "Cta", color: assColor(COLORS.text), alignment: 8, marginV: CTA_MARGIN_V, marginLR: 140, start, end, text: shown });
}
