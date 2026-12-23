// Геометрия ASS в координатах PlayRes 1080 × 1920.
export const DEFAULT_HOOK_TOP = 200;
const PLAY_HEIGHT = 1920;
const SAFE_BOTTOM = 1500;

export function chooseHookTop(boxes, titleHeight, { subtitleTop = 1 } = {}) {
  if (!boxes.length) return DEFAULT_HOOK_TOP;
  const bottom = Math.min(SAFE_BOTTOM, Math.floor(subtitleTop * PLAY_HEIGHT));
  let best = DEFAULT_HOOK_TOP;
  let least = Infinity;
  for (let top = DEFAULT_HOOK_TOP; top + titleHeight <= bottom; top++) {
    const overlap = boxes.reduce((sum, [x1, y1, x2, y2]) => {
      const width = Math.max(0, Math.min(x2, 1010 / 1080) - Math.max(x1, 70 / 1080));
      const height = Math.max(0, Math.min(top + titleHeight, y2 * PLAY_HEIGHT) - Math.max(top, y1 * PLAY_HEIGHT));
      return sum + width * height;
    }, 0);
    if (overlap < least) {
      best = top;
      least = overlap;
    }
    if (least === 0) break;
  }
  return best;
}

const unit = (n) => Math.round(Math.max(0, Math.min(1, n)) * 10_000) / 10_000;

/** Рамки в долях выходного кадра, с отсечением областей за его краями. */
export function outputHeadBoxes(boxes, { layout, cx, width, height, keptHeight, chromaX = 2, chromaY = 2 }) {
  const fitHeight = 2 * Math.round((1080 * keptHeight / width) / 2);
  const fitTop = chromaY * Math.floor(((PLAY_HEIGHT - fitHeight) / 2 + 80) / chromaY);
  const cropWidth = chromaX * Math.floor(keptHeight * 9 / 16 / chromaX);
  const cropLeft = chromaX * Math.floor(Math.max(0, Math.min(width - cropWidth,
    width * (cx ?? 0.5) - cropWidth / 2)) / chromaX);
  const x = (value) => unit(layout === "crop" ? (value * width - cropLeft) / cropWidth : value);
  const y = (value) => {
    const keptY = Math.min(1, value * height / keptHeight);
    return unit(layout === "fit" ? (fitTop + keptY * fitHeight) / PLAY_HEIGHT : keptY);
  };
  return boxes.map(([x1, y1, x2, y2]) => [x(x1), y(y1), x(x2), y(y2)])
    .filter(([x1, y1, x2, y2]) => x1 < x2 && y1 < y2);
}

/** Верх полосы округляется к началу строки хромы, чтобы целиком убрать полосу. */
export function heightAboveBand(height, top, chromaY) {
  return chromaY * Math.floor(height * top / chromaY);
}
