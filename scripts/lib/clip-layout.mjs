// clip-layout.mjs — раскладка клипа в кадре 9:16

import { followExpr } from "./follow-path.mjs";

export const LAYOUTS = ["auto", "crop", "fit", "split", "none"];
export const SPLIT_SEAM_Y = 960;

const faceArea = ({ bbox: [x1, y1, x2, y2] }) => (x2 - x1) * (y2 - y1);

function splitPairs(clip) {
  const probes = clip?.frames?.faces;
  if (!Array.isArray(probes)) return [];
  return probes.flatMap((faces) => {
    if (!Array.isArray(faces)) return [];
    const valid = faces.filter((f) => Number.isFinite(f?.cx) && f.cx >= 0 && f.cx <= 1 &&
      Array.isArray(f.bbox) && f.bbox.length === 4 && f.bbox.every((v) => Number.isFinite(v) && v >= 0 && v <= 1) &&
      f.bbox[2] > f.bbox[0] && f.bbox[3] > f.bbox[1]);
    const pair = valid.sort((a, b) => faceArea(b) - faceArea(a)).slice(0, 2).sort((a, b) => a.cx - b.cx);
    return pair.length === 2 && pair[0].cx < pair[1].cx ? [pair] : [];
  });
}

/** Рамки двух лиц на общем плане, усреднённые по пробам для замера движения. */
export function speakerFaces(clip, aspect) {
  const pairs = splitPairs(clip);
  if (!pairs.length) return [];
  return [0, 1].map((i) => {
    const faces = pairs.map((pair) => pair[i]);
    return {
      bbox: faces[0].bbox.map((_, k) => faces.reduce((sum, face) => sum + face.bbox[k], 0) / faces.length),
      crop_x: speakerCenter(faces.map(({ cx }) => cx), aspect),
    };
  });
}

/** Причина, по которой сцена не годится для автоматической раскладки SPLIT. */
export function splitCondition(clip) {
  const probes = clip?.frames?.faces;
  if (!Array.isArray(probes) || !probes.some((faces) => Array.isArray(faces) && faces.length)) {
    return "нет рамок лиц в пробах";
  }
  const count = splitPairs(clip).length;
  return count * 2 >= probes.length ? null : `два лица в одном кадре только в ${count} из ${probes.length} проб (нужно не меньше половины)`;
}

/** Окна 9:8 в пикселях исходника с учётом SAR и срезанной полосы. */
export function splitWindows(clip, { width, height, keptHeight, chromaX, chromaY }, aspect) {
  const pairs = splitPairs(clip);
  const sar = aspect == null ? 1 : aspect * height / width;
  const ratio = (1080 / SPLIT_SEAM_Y) / sar;
  const w = Math.max(chromaX, chromaX * Math.floor(Math.min(width, keptHeight * ratio) / chromaX));
  const h = Math.max(chromaY, chromaY * Math.floor(Math.min(keptHeight, width / ratio) / chromaY));
  const offset = (center, size, extent, step) =>
    step * Math.floor(Math.max(0, Math.min(extent - size, center - size / 2)) / step);
  return [0, 1].map((i) => {
    const mean = (coord) => pairs.reduce((sum, pair) => sum + coord(pair[i]), 0) / pairs.length;
    const cx = pairs.length ? mean((face) => face.cx) : (i * 2 + 1) / 4;
    const cy = pairs.length ? mean(({ bbox }) => (bbox[1] + bbox[3]) / 2) : 0.5;
    return { w, h, x: offset(width * cx, w, width, chromaX), y: offset(height * cy, h, keptHeight, chromaY) };
  });
}

/** Рамки во всех окнах, где соответствующая часть исходника видна. */
export function splitHeadBoxes(boxes, windows, { width, height }) {
  const unit = (v) => Math.max(0, Math.min(1, v));
  return windows.flatMap(({ x, y, w, h }, i) => boxes.map(([x1, y1, x2, y2]) => [
    unit((x1 * width - x) / w), (i + unit((y1 * height - y) / h)) / 2,
    unit((x2 * width - x) / w), (i + unit((y2 * height - y) / h)) / 2,
  ]).filter(([x1, y1, x2, y2]) => x1 < x2 && y1 < y2));
}

export function promoteFit(clip, layout, splitAuto) {
  return splitAuto && layout === "fit" && splitCondition(clip) == null ? "split" : layout;
}

// Запас от края окна до центра головы, доля ширины исходника: полголовы на общем плане ≈ 0,02–0,05.
export const SPEAKER_MARGIN = 0.04;

const r3 = (x) => Math.round(x * 1000) / 1000;
const frac = (aspect) => Math.min(1, (9 / 16) / aspect);

/** Доля ширины исходника, которую занимает окно 9:16 (16:9 → 0.316, 4:3 → 0.422, вертикальный → 1). */
export function windowFrac(aspect) {
  return r3(frac(aspect));
}

/**
 * Центр окна 9:16 (доля ширины исходника) по центрам головы спикера в кадрах клипа.
 * Середина размаха, а не медиана: так в окне все замеренные кадры. Окно не выходит за край кадра.
 * null — позиций нет или размах шире окна минус поля (спикер ходит, в кадре несколько людей).
 */
export function speakerCenter(xs, aspect = 16 / 9) {
  if (!Array.isArray(xs) || !xs.length) return null;
  const w = frac(aspect);
  const lo = Math.min(...xs), hi = Math.max(...xs);
  if (hi - lo > w - 2 * SPEAKER_MARGIN) return null;
  return r3(Math.min(1 - w / 2, Math.max(w / 2, (lo + hi) / 2)));
}

/** Центр окна для раскладки crop: позиция спикера, если она есть и окно его удержит; иначе null (центр кадра). */
export function cropCenter(clip, aspect = 16 / 9) {
  const f = clip?.frames;
  if (!f || f.no_face !== false) return null;
  return speakerCenter(f.speaker_x, aspect);
}

/**
 * Лицо есть, позиция замерена, но неподвижное окно 9:16 спикера не удержит (размах шире окна минус поля).
 * Ровно это условие уводит auto в fit; при cut --follow окно двигается, и повод для fit пропадает.
 */
export function speakerWalks(clip, aspect = 16 / 9) {
  const f = clip?.frames;
  return Boolean(f && f.no_face === false && Array.isArray(f.speaker_x) && f.speaker_x.length
    && speakerCenter(f.speaker_x, aspect) == null);
}

/**
 * @param {{frames?: {no_face?: boolean, onscreen_text?: boolean, speaker_x?: number[]}}} clip  элемент segments.json
 * @param {"auto"|"crop"|"fit"|"split"|"none"} mode
 * @param {{aspect?: number, splitAuto?: boolean}} opts  aspect — ширина/высота исходника (DAR), см. parseAspect
 * @returns {"crop"|"fit"|"split"|"none"}
 */
export function chooseLayout(clip, mode = "auto", { aspect = 16 / 9, splitAuto = false } = {}) {
  if (!LAYOUTS.includes(mode)) throw new Error(`неизвестный layout «${mode}» (есть: ${LAYOUTS.join(", ")})`);
  if (mode !== "auto") return mode;
  if (aspect < 1) return "none";
  const f = clip?.frames;
  if (!f || f.error) return "crop";
  if (f.no_face === true && f.onscreen_text === true) return promoteFit(clip, "fit", splitAuto);
  // лицо есть и позиция замерена, но окно спикера не удержит — кадр целиком, а не кроп мимо лица
  if (speakerWalks(clip, aspect)) return promoteFit(clip, "fit", splitAuto);
  // лицо без позиции (старый segments.json) и пустая сцена — прежний центральный кроп
  return "crop";
}

/**
 * SAR, который даёт статичный `crop=ih*9/16:ih,scale=1080:1920` на кадре высотой `height`: crop округляет ширину окна и
 * выравнивает её по chroma (чётная — для 720 это 404 вместо 405), а scale сохраняет пиксели, а не пропорцию, поэтому у
 * выхода SAR ≠ 1 (720p: 404:405). Станция intro-body склеивает части только при равном SAR, так что follow-клип, у которого
 * после подпиксельной цепочки SAR вышел бы другой (5120:5121 от округления `scale=-2`), перестал бы клеиться с клипами
 * статичного crop и со своими же клипами, откатившимися на статичный crop. Вернуть тот же SAR — совместимость, а не точность.
 */
export function staticCropSar(height) {
  if (!Number.isInteger(height) || height < 2) throw new RangeError("staticCropSar: нужна целая высота кадра ≥ 2");
  const window = Math.round(height * 9 / 16) & ~1;
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  const num = window * 16, den = height * 9, g = gcd(num, den);
  return `${num / g}/${den / g}`;
}

/**
 * Цепочка -vf для раскладки (до субтитров и хука).
 * @param {"crop"|"fit"|"split"|"none"} layout
 * @param {{cx?: number|null, windows?: object[], speakerCuts?: object[], follow?: {t: number, x: number, v?: number}[], srcHeight?: number}} opts
 *   cx — центр окна crop в долях ширины (cropCenter); null — центр кадра;
 *   follow — узлы траектории камеры (v — скорость в долях ширины в секунду, кубический Эрмит; без v — ломаная);
 *   srcHeight — высота кадра на входе цепочки: с ней follow-цепочка заканчивается `setsar`, как у статичного crop (staticCropSar)
 */
export function layoutFilter(layout, { cx = null, windows, speakerCuts, follow, srcHeight } = {}) {
  if (follow != null) {
    if (layout !== "crop" || speakerCuts != null) throw new Error("follow требует crop без speakerCuts");
    const chain = `scale=-2:1920:flags=lanczos,crop=1080:1920:x='round(iw*(${followExpr(follow)})-ow/2)':y=0:exact=1`;
    // max=10000: по умолчанию setsar режет дробь до 100 и 404/405 превращается в 1:1 (как в punch-in cut.mjs)
    return srcHeight == null ? chain : `${chain},setsar=${staticCropSar(srcHeight)}:max=10000`;
  }
  if (layout === "crop") {
    if (speakerCuts?.length) {
      const center = speakerCuts.reduceRight((rest, { to, crop_x }) =>
        rest == null ? String(crop_x) : `if(lt(t,${to}),${crop_x},${rest})`, null);
      return `crop=ih*9/16:ih:x='iw*(${center})-ow/2':y=0,scale=1080:1920`;
    }
    if (cx == null) return "crop=ih*9/16:ih,scale=1080:1920";
    // x вне кадра ffmpeg crop сам прижимает к краю; cx уже прижат в speakerCenter
    return `crop=ih*9/16:ih:x=iw*${r3(cx)}-ow/2:y=0,scale=1080:1920`;
  }
  if (layout === "none") return "";
  if (layout === "split") {
    // Контактный лист precheck вызывает фильтр без координат окон.
    const crops = [0, 1].map((i) => {
      const w = windows?.[i];
      const crop = w ? `${w.w}:${w.h}:${w.x}:${w.y}`
        : `'min(iw,ih*9/8/sar)':'min(ih,iw*sar*8/9)':iw*${(i * 2 + 1) / 4}-ow/2:(ih-oh)/2`;
      return `[ls${i}]crop=${crop},scale=1080:${SPLIT_SEAM_Y},setsar=1[lp${i}];`;
    });
    return `split=2[ls0][ls1];${crops.join("")}[lp0][lp1]vstack`;
  }
  if (layout === "fit") {
    return "split=2[lbg][lfg];"
      // фон размывается на копии 270×480 и растягивается: на полных 1080×1920 boxblur стоил >10 мин на 7 клипов
      + "[lbg]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=6:2,eq=brightness=-0.12,scale=1080:1920[lb];"
      + "[lfg]scale=1080:-2[lf];"
      // кадр чуть ниже центра: сверху хук-титр до 5 строк (200–600 px), снизу под кадром — субтитры
      + "[lb][lf]overlay=(W-w)/2:(H-h)/2+80";
  }
  throw new Error(`layoutFilter: layout «${layout}» должен быть разрешён chooseLayout`);
}

/**
 * Строка ffprobe `-show_entries stream=width,height,sample_aspect_ratio -of csv=p=0` → DAR исходника.
 * SAR N/A или 0:1 — квадратный пиксель. Мусор — ошибка: тихие 16:9 поставили бы окно мимо спикера.
 */
export function parseAspect(csv) {
  const [w, h, sar = ""] = String(csv).trim().split(/[\r\n]+/)[0].split(",");
  const W = Number(w), H = Number(h);
  if (!(W > 0) || !(H > 0)) throw new Error(`aspect: ffprobe не дал размер кадра («${String(csv).slice(0, 40)}»)`);
  const m = sar.match(/^(\d+):(\d+)$/);
  const sn = m ? Number(m[1]) : 0, sd = m ? Number(m[2]) : 0;
  return sn > 0 && sd > 0 ? (W * sn) / (H * sd) : W / H;
}
