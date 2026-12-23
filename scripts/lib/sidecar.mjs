// sidecar.mjs — одна дверь к sidecar ролика. Сборка и запись sidecar клипа сидели инлайн в
// cut.mjs; теперь они здесь, с проверкой по config/schemas/sidecar.schema.json. Дальше эту дверь берёт каждая задача,
// которая меняет sidecar (поля заказа, признак товарного, метки призыва…): добавляет поле в схему и пишет через
// writeSidecar / updateSidecar, а не `writeFileSync(JSON.stringify(...))` мимо двери.
import { readFileSync } from "node:fs";
import { resolve, parse, join } from "node:path";
import { SoftError } from "./args.mjs";
import { writeJsonAtomic, updateJson } from "./atomic-json.mjs";
import { assertValid, SchemaError } from "./schema.mjs";
import { CTA_TYPES } from "./clip-labels.mjs";
import { rightsFields } from "./rights.mjs";

const SCHEMA = "sidecar";
const DEFS = { core: undefined, clip: "clip" };
const defOf = (kind = "core") => {
  if (!Object.hasOwn(DEFS, kind)) throw new Error(`вид sidecar «${kind}»: есть ${Object.keys(DEFS).join(", ")}`);
  return DEFS[kind];
};

export function buildClipSidecar({ clip: c, source, layout, cropX = null, loudness, measured, cta, ctaType, sourceUnit,
  headBoxes, sourceSubtitleBand, vocabMask, splitRanges, rights, speakerCuts, punchIn, follow, hookBehind }) {
  return {
    title: c.title ?? "", hook: c.hook ?? "", description: c.description ?? "",
    tags: Array.isArray(c.tags) ? c.tags : [], score: c.score ?? null,
    start: c.start, end: c.end, source: resolve(source),
    synthetic: false,
    layout,
    ...(splitRanges?.length ? { split_ranges: splitRanges } : {}),
    ...(speakerCuts?.length ? { speaker_cuts: speakerCuts } : {}),
    ...(punchIn?.length ? { punch_in: punchIn } : {}),
    ...(follow != null ? { follow } : cropX != null ? { crop_x: cropX } : {}),
    ...(headBoxes?.length ? { head_bbox: headBoxes } : {}),
    ...(hookBehind ? { hook_behind: true } : {}),
    ...(sourceSubtitleBand != null ? { source_subtitle_band: sourceSubtitleBand } : {}),
    loudness,
    ...(measured != null ? { measured } : {}),
    ...(cta != null ? { cta } : {}),
    ...(ctaType !== undefined ? { cta_type: ctaType } : {}),
    ...(sourceUnit !== undefined ? { source_unit: sourceUnit } : {}),
    ...(vocabMask != null ? { vocab_mask: vocabMask } : {}),
    ...(rights != null ? rightsFields(rights) : {}),
  };
}

/** Путь sidecar рядом с роликом: `<каталог>/<имя без расширения>.json` (`rec.tight.mp4` → `rec.tight.json`). */
export function sidecarPath(mediaFile) {
  const { dir, name } = parse(mediaFile);
  return join(dir, `${name}.json`);
}

/**
 * synthetic выхода станции, получившей ролик на вход (jumpcut, speedup), и откуда он взят → {synthetic, synthetic_basis, assumed}.
 * sidecar входа назвал synthetic — выход наследует (синтетика остаётся синтетикой при любой правке темпа); sidecar входа нет
 * или поле в нём не объявлено — false, как у cut, основание это говорит, а assumed
 * (true только в этих случаях) просит станцию сказать о допущении в stderr: публикация по такому ролику иначе не узнает,
 * что поле не объявлено, а принято. assumed уходит в sidecar как synthetic_assumed (buildDerivedSidecar), и следующая станция
 * цепочки (jumpcut → speedup) читает его: sidecar входа с synthetic_assumed:true даёт то же допущение с основанием, в которое
 * вложено прежнее, — предупреждение и основание не пропадают после первого шага. Битый sidecar входа — отказ: без него
 * неизвестно, синтетика ли вход (как в intro-body). Поля чужого sidecar (title, start, loudness) не копируются: у выхода
 * другая длина и громкость.
 */
export function inheritSynthetic(inputFile) {
  const file = sidecarPath(inputFile);
  let raw;
  try { raw = readFileSync(file, "utf8"); }
  catch (e) {
    if (e.code === "ENOENT") return { synthetic: false, assumed: true, synthetic_basis: `у входа нет sidecar (${parse(file).base}): станция работает с живой записью, как cut` };
    throw new SoftError(`sidecar входа ${file} не читается: ${e.message} — почини файл: без него неизвестно, синтетика ли вход`);
  }
  let data;
  try { data = JSON.parse(raw); }
  catch (e) { throw new SoftError(`sidecar входа ${file} не JSON (${e.message}) — почини файл: без него неизвестно, синтетика ли вход`); }
  if (typeof data?.synthetic === "boolean") {
    // вход сам несёт допущение прошлой станции — оно идёт дальше, а не становится знанием
    if (data.synthetic_assumed === true) {
      const was = typeof data.synthetic_basis === "string" && data.synthetic_basis ? data.synthetic_basis : "основание допущения в sidecar не записано";
      return { synthetic: data.synthetic, assumed: true, synthetic_basis: `sidecar входа ${parse(file).base}: synthetic ${data.synthetic} принят прошлой станцией, не объявлен — ${was}` };
    }
    return { synthetic: data.synthetic, assumed: false, synthetic_basis: `sidecar входа ${parse(file).base}: synthetic ${data.synthetic}` };
  }
  return { synthetic: false, assumed: true, synthetic_basis: `в sidecar входа ${parse(file).base} synthetic не объявлен: станция работает с живой записью, как cut` };
}

/** Строка предупреждения станции о допущении synthetic (inheritSynthetic: assumed) или null, если допущения нет. */
export function syntheticAdvisory(origin) {
  return origin?.assumed ? `synthetic принят ${origin.synthetic}: ${origin.synthetic_basis}` : null;
}

/**
 * Sidecar выхода станции, получившей ролик на вход (jumpcut, speedup): synthetic и его основание (inheritSynthetic),
 * исходник и замер готового файла; допущение (assumed) уходит в synthetic_assumed — ключа нет, пока допущения не было.
 * Ядро схемы (kind core): title и прочее станция не выдумывает.
 */
export function buildDerivedSidecar({ source, synthetic, synthetic_basis, assumed = false, measured }) {
  return { synthetic, synthetic_basis, ...(assumed ? { synthetic_assumed: true } : {}), source: resolve(source), measured };
}

/** Проверить sidecar по схеме и вернуть его же; негодный — SchemaError. what — как назвать его в сообщении. */
export function assertSidecar(sidecar, { kind, what = "sidecar" } = {}) {
  return assertValid(SCHEMA, sidecar, what, { def: defOf(kind) });
}

/** Записать sidecar в file: сперва проверка (негодный не пишется), затем атомарная запись. */
export function writeSidecar(file, sidecar, { kind } = {}) {
  assertSidecar(sidecar, { kind, what: file });
  writeJsonAtomic(file, sidecar);
}

/** Прочитать sidecar с проверкой: не JSON и не по схеме — SchemaError с именем файла; нет файла — ENOENT как есть. */
export function readSidecar(file, { kind, onInvalidCtaType } = {}) {
  const raw = readFileSync(file, "utf8");
  let data;
  try { data = JSON.parse(raw); }
  catch (e) { throw new SchemaError(`${file}: не JSON (${e.message}) — файл не тронут, почини или убери`); }
  // pack может пропустить некорректную метку, сохраняя проверку остальных полей sidecar.
  if (onInvalidCtaType && data?.cta_type !== undefined && !CTA_TYPES.includes(data.cta_type)) {
    delete data.cta_type;
    onInvalidCtaType();
  }
  return assertSidecar(data, { kind, what: file });
}

/**
 * Дописать поля в готовый sidecar под замком файла: change — объект (накладывается поверх прочитанного) или функция
 * (прочитанный → новый). Итог проверяется до записи; негодная правка файл не трогает.
 * Здесь repack дописывает pro_suggested, сохраняя остальные поля основы.
 */
export function updateSidecar(file, change, { kind } = {}) {
  return updateJson(file, null, (cur) => {
    if (cur == null) throw new Error(`${file}: sidecar нет — обновлять нечего`);
    const next = typeof change === "function" ? change(cur) : { ...cur, ...change };
    return assertSidecar(next, { kind, what: file });
  });
}
