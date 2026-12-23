export const FILTERS = Object.freeze([
  { id: "all", label: "Все" },
  { id: "pending", label: "Без вердикта" },
  { id: "approve", label: "Одобрены" },
  { id: "reject", label: "Отклонены" },
]);

export function summarize(states) {
  const total = states.length;
  let approve = 0;
  let reject = 0;
  for (const state of states) {
    if (state === "approve") approve++;
    if (state === "reject") reject++;
  }
  const decided = approve + reject;
  const pending = total - decided;
  const percent = total === 0 ? 0 : Math.round(decided / total * 100);
  return { total, approve, reject, pending, decided, percent };
}

export function matchesFilter(filter, state) {
  switch (filter) {
    case "pending": return state !== "approve" && state !== "reject";
    case "approve":
    case "reject": return state === filter;
    default: return true;
  }
}

export function summaryText({ total, decided }) {
  return total === 0 ? "нет клипов" : `${decided} из ${total} решено`;
}

export function filterLabel(id, { total, pending, approve, reject }) {
  switch (id) {
    case "pending": return `Без вердикта · ${pending}`;
    case "approve": return `Одобрены · ${approve}`;
    case "reject": return `Отклонены · ${reject}`;
    default: return `Все · ${total}`;
  }
}

export function rowBadge({ state, reason, requests, repack, unverified }) {
  if (unverified) return { kind: "unverified", text: "НЕ ПРОВЕРЕНО", detail: "" };
  if (state === "approve") return { kind: "approve", text: "одобрен", detail: "" };
  if (state === "reject") {
    const detail = typeof reason === "string" ? reason.trim() : "";
    return { kind: "reject", text: "отклонён", detail };
  }
  if (requests > 0) {
    const text = requests === 1 ? "открытая просьба" : `открытых просьб: ${requests}`;
    return { kind: "request", text, detail: "" };
  }
  if (repack) return { kind: "repack", text: "есть пересборка", detail: "" };
  return { kind: "pending", text: "без вердикта", detail: "" };
}

export function countOpenRequests(notes) {
  let count = 0;
  for (const { requests = [] } of notes) {
    for (const { status } of requests) {
      if (status !== "closed") count++;
    }
  }
  return count;
}

export function positionText(index, count) {
  if (!Number.isInteger(count) || count <= 0) return "0 / 0";
  const selected = Number.isInteger(index) && index >= 1 && index <= count;
  return `${selected ? index : "–"} / ${count}`;
}

export function positionLabel(index, count) {
  if (!Number.isInteger(count) || count <= 0) return "Нет клипов";
  const selected = Number.isInteger(index) && index >= 1 && index <= count;
  return selected ? `Клип ${index} из ${count}` : `Клипов: ${count}, ни один не выбран`;
}

export function tabLabel(kind, count) {
  switch (kind) {
    case "notes": return Number.isInteger(count) && count > 0 ? `Замечания · ${count}` : "Замечания";
    case "versions": return "Версии";
    case "facts": return "Факты";
    default: return "";
  }
}

// Страница вставляет определения без модульной области видимости.
export const RUN_SUMMARY_CLIENT = [
  summarize, matchesFilter, summaryText, filterLabel, rowBadge,
  positionText, positionLabel, tabLabel,
].join("\n");
