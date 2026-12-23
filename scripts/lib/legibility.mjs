// legibility.mjs — читаемость надписи в кадре на ширине 390 px.
//
// «Текст в кадре проверяется уменьшением кадра до 390 px по ширине: что не читается там, не читается на телефоне.»
// Здесь это считается БЕЗ рендера: кадр ужимается до 390 px по ширине, а надпись — вместе с ним (размер × 390 / ширина
// кадра). Мельче порога — замечание. Рендер не нужен: размер шрифта и ширина кадра лежат в исходнике композиции Remotion.
//
// Откуда числа. Размеры шрифта и ширина кадра читаются из ИСХОДНИКА композиции (promo/src/Composition.tsx) — так же, как tests/tokens.test.mjs читает promo/src/tokens.ts: копии этих чисел здесь нет.
// Поменяли шрифт в композиции — отчёт поменялся сам. Какие надписи бывают и какая из них «основная», а какая
// «второстепенная», — таблица ниже (роли, не размеры). Исходник, который разбор не понимает (переписали форму `const size`,
// переименовали надпись, убрали `width={…}`), — LegibilityError, а не тихое «ок»: станция в этом случае печатает
// «НЕ ПРОВЕРЕНА». Проверка советующая:
// замечание рендер не останавливает.
//
// Шов VF_PROMO_SRC: каталог исходников композиций вместо promo/src (тесты и машины, где композиции лежат в другом месте).
// Указывает в пустоту — отказ, а не тихий откат на настоящие исходники (как VF_REMOTION_CLI в lib/remotion.mjs).
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { SoftError } from "./args.mjs";

/** Ширина кадра, до которой ужимается проверка: экран телефона. */
export const TARGET_W = 390;

/** Порог читаемости и откуда он взят. */
export const THRESHOLD = Object.freeze({
  target_w: TARGET_W,
  reference: Object.freeze({ frame_w: 1920, frame_h: 1080, primary_px: 54, secondary_px: 38 }),
  own: null,
  source: "опорный ориентир для кадра 1920×1080: основная надпись около 54 px, второстепенная около 38 px"
    + "; порог на ширине 390 px = опорный размер × 390 / 1920; "
    + "это ориентир, а не замер",
});

/** Имя переменной окружения шва: каталог исходников композиций. */
export const SRC_ENV = "VF_PROMO_SRC";

const DEFAULT_SRC = resolve(import.meta.dirname, "..", "..", "promo", "src");
const EPS = 1e-9;

/** Исходник композиции не читается или не понят: проверить нельзя. SoftError — станция печатает причину одной строкой. */
export class LegibilityError extends SoftError {}

/** Порог читаемости на ширине targetW для роли надписи: primary (основная) или secondary (второстепенная). */
export function minPx(role, targetW = TARGET_W) {
  const d = THRESHOLD.reference;
  const reference = role === "primary" ? d.primary_px : role === "secondary" ? d.secondary_px : null;
  if (reference === null) throw new Error(`неизвестная роль надписи «${role}» (primary | secondary)`);
  return (reference * targetW) / d.frame_w;
}

/** Размер надписи после ужатия кадра шириной frameW до targetW. */
export const scaledPx = (sizePx, frameW, targetW = TARGET_W) => (sizePx * targetW) / frameW;

/** Каталог исходников композиций: шов VF_PROMO_SRC или promo/src репо. Шов в пустоту — SoftError. */
export function promoSrcDir({ env = process.env } = {}) {
  const v = env[SRC_ENV];
  if (typeof v === "string" && v.trim()) {
    if (!existsSync(v) || !statSync(v).isDirectory()) throw new SoftError(`${SRC_ENV} указывает на несуществующий каталог: ${v}`);
    return v;
  }
  return DEFAULT_SRC;
}

// ---- таблица композиций: файл, надписи (роли, не размеры) ------------------------------------------------------------

const filled = (v) => typeof v === "string" && v.trim() !== "";

/** Надпись композиции: id (путь в props), имя для замечания, роль, имя выражения в JSX (`{expr}`) и текст из props. */
const label = (id, name, role, expr, text) => ({ id, name, role, expr, text });

const COMPOSITIONS = {
  promo: {
    file: "Composition.tsx",
    labels: (p) => [
      label("hookLine1", "хук, строка 1", "primary", "l1", p.hookLine1),
      label("hookLine2", "хук, строка 2", "primary", "l2", p.hookLine2),
      ...(Array.isArray(p.thoughts) ? p.thoughts : []).flatMap((t, i) => [
        label(`thoughts[${i}].text`, `мысль ${i + 1}`, "primary", "text", t?.text),
        label(`thoughts[${i}].accent`, `мысль ${i + 1}, акцент`, "secondary", "accent", t?.accent),
      ]),
      label("outroTitle", "финал, заголовок", "primary", "title", p.outroTitle),
      label("outroSubtitle", "финал, подзаголовок", "secondary", "subtitle", p.outroSubtitle),
      label("outroUrl", "финал, адрес", "secondary", "url", p.outroUrl),
    ],
    vars: () => ({}),
  },
};

// ---- разбор исходника -------------------------------------------------------------------------------------------------

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const NUM = /^\d+(?:\.\d+)?$/;
const IDENT = "[A-Za-z_$][\\w$]*";

/** Выражение размера шрифта → число: литерал или цепочка `x.length > N ? A : x.length > M ? B : C`. */
function evalSize(expr, vars, where) {
  let rest = expr.trim();
  for (;;) {
    if (NUM.test(rest)) return Number(rest);
    const m = new RegExp(`^(${IDENT})\\.length\\s*>\\s*(\\d+)\\s*\\?\\s*(\\d+(?:\\.\\d+)?)\\s*:\\s*([\\s\\S]+)$`).exec(rest);
    if (!m) throw new LegibilityError(`${where}: выражение размера «${expr.trim()}» разбор не понимает (число или цепочка «x.length > N ? A : B»)`);
    if (!(m[1] in vars)) throw new LegibilityError(`${where}: размер зависит от «${m[1]}», которого в props надписи нет`);
    if (vars[m[1]].length > Number(m[2])) return Number(m[3]);
    rest = m[4].trim();
  }
}

/** Размер шрифта надписи `{expr}`: fontSize в открывающем теге элемента, чьим единственным содержимым она является. */
function sizeOfLabel(src, file, def, vars) {
  const re = new RegExp(`<([A-Za-z][\\w.]*)\\b([^<]*?)>\\s*\\{\\s*${escapeRe(def.expr)}\\s*\\}\\s*</\\1>`, "g");
  const sizes = [];
  for (const m of src.matchAll(re)) {
    const fs = new RegExp(`fontSize:\\s*(${IDENT}|\\d+(?:\\.\\d+)?)`).exec(m[2]);
    if (!fs) continue;
    const token = fs[1];
    if (NUM.test(token)) { sizes.push(Number(token)); continue; }
    const decl = new RegExp(`\\bconst\\s+${escapeRe(token)}\\s*=\\s*([^;]+);`).exec(src);
    if (!decl) throw new LegibilityError(`${file}: надпись ${def.id}: fontSize: ${token} — определения «const ${token} = …;» в файле нет`);
    sizes.push(evalSize(decl[1], vars, `${file}: надпись ${def.id}, const ${token}`));
  }
  if (!sizes.length) {
    throw new LegibilityError(`${file}: не нашла надпись ${def.id} (${def.name}): элемент с fontSize, чьё содержимое — {${def.expr}}`);
  }
  return Math.min(...sizes); // несколько таких элементов — берётся худший случай
}

/** Ширина кадра из `<Composition … width={N | ИМЯ}>`; имя — `const ИМЯ = N;` в том же файле. */
function frameWidth(src, file) {
  const m = new RegExp(`<Composition\\b[\\s\\S]*?\\bwidth=\\{\\s*(${IDENT}|\\d+)\\s*\\}`).exec(src);
  if (!m) throw new LegibilityError(`${file}: в <Composition> нет width={…} — ширину кадра не прочитать`);
  if (/^\d+$/.test(m[1])) return Number(m[1]);
  const c = new RegExp(`\\bconst\\s+${escapeRe(m[1])}\\s*=\\s*(\\d+)\\s*;`).exec(src);
  if (!c) throw new LegibilityError(`${file}: ширина кадра width={${m[1]}} — определения «const ${m[1]} = N;» в файле нет, ширину не прочитать`);
  return Number(c[1]);
}

const fmt = (n) => n.toFixed(1).replace(".", ",");
const clip = (s, n = 40) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Расчёт читаемости без рендера.
 * @param {{composition: "promo", props: object, srcDir: string}} o
 * @returns {{composition: string, file: string, frame_w: number, target_w: number, threshold: object,
 *   labels: Array<{id, name, role, text, size_px, scaled_px, min_px, ok}>, warnings: string[]}}
 * @throws {LegibilityError} исходник не найден или не понят
 */
export function checkLegibility({ composition, props = {}, srcDir }) {
  const spec = COMPOSITIONS[composition];
  if (!spec) throw new LegibilityError(`неизвестная композиция «${composition}» (${Object.keys(COMPOSITIONS).join(" | ")})`);
  const path = join(srcDir, spec.file);
  if (!existsSync(path)) throw new LegibilityError(`${spec.file} не найден в ${srcDir}`);
  const src = readFileSync(path, "utf8");

  const frameW = frameWidth(src, spec.file);
  const vars = spec.vars(props);
  const labels = spec.labels(props).filter((d) => filled(d.text)).map((d) => {
    const size = sizeOfLabel(src, spec.file, d, vars);
    const scaled = scaledPx(size, frameW);
    const min = minPx(d.role);
    return { id: d.id, name: d.name, role: d.role, text: d.text, size_px: size, scaled_px: scaled, min_px: min, ok: !(scaled < min - EPS) };
  });

  const reference = THRESHOLD.reference;
  const warnings = labels.filter((l) => !l.ok).map((l) => {
    const kind = l.role === "primary" ? "основной" : "второстепенной";
    const referencePx = l.role === "primary" ? reference.primary_px : reference.secondary_px;
    return `${l.name} «${clip(l.text)}»: ${fmt(l.scaled_px)} px на ширине ${TARGET_W} (шрифт ${l.size_px} px на кадре ${frameW}); `
      + `порог ${kind} надписи ${fmt(l.min_px)} px = опорные ${referencePx} px на ${reference.frame_w} — мельче порога, на телефоне не прочитать`;
  });
  return { composition, file: spec.file, frame_w: frameW, target_w: TARGET_W, threshold: THRESHOLD, labels, warnings };
}

/**
 * Проверка + печать для станции: итог — в log (stdout), каждое замечание — в warn (stderr) с «⚠», перед рендером.
 * Исходник не прочитан — «НЕ ПРОВЕРЕНА» в warn: молчание не означает, что текст читается. Не бросает LegibilityError.
 * @returns {{ok: true, result: object} | {ok: false, error: string}}
 */
export function legibilityReport({ composition, props, srcDir, tag, log = console.log, warn = console.error }) {
  let result;
  try {
    result = checkLegibility({ composition, props, srcDir });
  } catch (e) {
    if (!(e instanceof LegibilityError)) throw e;
    warn(`[${tag}] ⚠ читаемость ${TARGET_W} px НЕ ПРОВЕРЕНА: ${e.message} — рендер идёт, но отсутствие замечаний здесь не значит, что текст читается`);
    return { ok: false, error: e.message };
  }
  const limits = `порог основной ${fmt(minPx("primary"))}, второстепенной ${fmt(minPx("secondary"))} px; ориентир, а не замер`;
  if (result.warnings.length === 0) {
    log(`[${tag}] читаемость ${TARGET_W} px: ок — ${result.labels.map((l) => `${l.name} ${fmt(l.scaled_px)} px`).join(", ")} (${limits})`);
  } else {
    log(`[${tag}] читаемость ${TARGET_W} px: замечаний ${result.warnings.length} из ${result.labels.length} (${limits})`);
    for (const w of result.warnings) warn(`[${tag}] ⚠ читаемость ${TARGET_W} px: ${w}`);
  }
  return { ok: true, result };
}
