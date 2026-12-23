export class CompareError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "CompareError";
    this.status = status;
  }
}

function versionIndex(versions, value) {
  const index = versions.findIndex(({ version }) => version === Number(value));
  if (index < 0) throw new CompareError(404, `нет версии v${value}`);
  return index;
}

export function pickVersions(versions, { a, b } = {}) {
  for (const value of [a, b]) {
    if (value !== undefined && (typeof value !== "string" || !/^[1-9]\d{0,5}$/.test(value))) {
      throw new CompareError(400, "некорректный номер версии");
    }
  }

  const lastIndex = versions.length - 1;
  const bIndex = b === undefined ? lastIndex : versionIndex(versions, b);
  const aIndex = a === undefined ? bIndex - 1 : versionIndex(versions, a);
  if (aIndex < 0) {
    if (lastIndex < 0) throw new CompareError(404, "нечего сравнивать: у клипа нет версий");
    if (b === undefined) throw new CompareError(404, "нечего сравнивать: у клипа одна версия");
    throw new CompareError(404, `нет версии раньше v${b}`);
  }
  if (aIndex >= bIndex) throw new CompareError(400, "версия a должна быть раньше версии b");
  return { a: versions[aIndex], b: versions[bIndex], latest: versions[lastIndex] };
}

const missing = "—";

export function formatNumber(value, maxDigits = 3) {
  if (!Number.isFinite(value)) return missing;
  const formatted = Math.abs(value).toLocaleString("ru-RU", {
    useGrouping: false,
    maximumFractionDigits: maxDigits,
  });
  return value < 0 && formatted !== "0" ? `−${formatted}` : formatted;
}

export function formatClock(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function layoutText({ layout, crop_x, follow }) {
  if (typeof layout !== "string" || !layout) return isObject(follow) ? "слежение" : missing;
  const crop = Number.isFinite(crop_x) ? ` ${formatNumber(crop_x)}` : "";
  const tracking = isObject(follow) ? " · слежение" : "";
  return layout + crop + tracking;
}

function foundText({ follow }) {
  if (!Number.isFinite(follow?.found) || !Number.isFinite(follow?.samples)) return missing;
  return `${formatNumber(follow.found)} из ${formatNumber(follow.samples)}`;
}

function loudnessText({ loudness, measured }) {
  const lufs = loudness?.lufs;
  return formatNumber(Number.isFinite(lufs) ? lufs : measured?.lufs);
}

function durationText({ measured, start, end }) {
  if (Number.isFinite(measured?.duration_s)) return formatNumber(measured.duration_s);
  return Number.isFinite(start) && Number.isFinite(end) ? formatNumber(end - start) : missing;
}

const rows = [
  ["layout", "Раскладка", layoutText],
  ["knots", "Узлов траектории", ({ follow }) => Array.isArray(follow?.knots) ? formatNumber(follow.knots.length) : missing],
  ["travel", "Ход окна", ({ follow }) => formatNumber(follow?.travel)],
  ["found", "Лицо найдено", foundText],
  ["lufs", "Громкость, LUFS", loudnessText],
  ["duration", "Длительность, с", durationText],
  ["bounds", "Границы клипа, с", ({ start, end }) => Number.isFinite(start) && Number.isFinite(end)
    ? `${formatNumber(start)}–${formatNumber(end)}` : missing],
];

function zoomText({ repacked }) {
  const zoom = repacked?.zoom;
  if (!Number.isFinite(zoom?.base) || !Number.isFinite(zoom?.seam)) return missing;
  return `×${formatNumber(zoom.base)} · наезд ${formatNumber(zoom.seam)}`;
}

function titlesText({ repacked }) {
  const titles = repacked?.titles;
  if (!Array.isArray(titles) || !titles.every(title => typeof title?.word === "string")) return missing;
  if (!titles.length) return "нет";
  return `${titles.length}: ${titles.map(title => title.word).join(", ")}`;
}

const repackRows = [
  ["removed", "Вырезано пауз, с", ({ repacked, tightened }) =>
    formatNumber(Number.isFinite(repacked?.removed_s) ? repacked.removed_s : tightened?.removed_s, 2)],
  ["seams", "Склеек", ({ repacked }) => Number.isInteger(repacked?.seams) ? formatNumber(repacked.seams) : missing],
  ["zoom", "Кадр", zoomText],
  ["vignette", "Виньетка", ({ repacked }) =>
    typeof repacked?.vignette === "boolean" ? (repacked.vignette ? "есть" : "нет") : missing],
  ["titles", "Титры", titlesText],
];

function cellText(side, read) {
  if (isObject(side?.sidecar)) return read(side.sidecar);
  return side?.absent === true ? "нет sidecar" : "НЕ ПРОВЕРЕНО";
}

export function compareFacts(sideA, sideB) {
  const comparable = isObject(sideA?.sidecar) && isObject(sideB?.sidecar);
  const hasEdits = [sideA, sideB].some(side => isObject(side?.sidecar?.repacked) || isObject(side?.sidecar?.tightened));
  const visibleRows = hasEdits ? [...rows, ...repackRows] : rows;
  return visibleRows.map(([key, label, read]) => {
    const a = cellText(sideA, read);
    const b = cellText(sideB, read);
    const state = comparable ? (a === b ? "same" : "changed") : "unknown";
    return { key, label, a, b, state };
  });
}
