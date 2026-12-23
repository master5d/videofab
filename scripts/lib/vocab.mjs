import { readFileSync } from "node:fs";
import { UsageError } from "./args.mjs";

const TOKEN = /[\p{L}\p{M}\p{N}_]+/gu;
const WORD = /^[\p{L}\p{M}\p{N}_]+$/u;
const normalized = (word) => word.normalize("NFC").toLowerCase();

export function loadVocab(nameOrPath) {
  const file = /^[\w-]+$/.test(nameOrPath)
    ? new URL(`../../config/vocab/${nameOrPath}.json`, import.meta.url) : nameOrPath;
  const fail = (message) => { throw new UsageError(`словарь ${nameOrPath}: ${message}`); };
  let data;
  try { data = JSON.parse(readFileSync(file, "utf8")); }
  catch (e) { fail(e.code ?? e.message); }

  for (const key of ["name", "language", "purpose"]) {
    if (typeof data?.[key] !== "string" || !data[key].trim()) fail(`нужно поле ${key}`);
  }
  if (!Array.isArray(data.units) || !data.units.length) fail("нужен непустой список units");

  const byForm = new Map();
  const units = data.units.map((entry, i) => {
    const forms = entry?.forms ?? [entry?.word];
    if (!Array.isArray(forms) || !forms.length || !forms.every((form) => typeof form === "string" && WORD.test(form))) {
      fail(`units[${i}]: нужны слово или словоформы`);
    }
    if (!Number.isFinite(entry?.weight) || entry.weight < 0) fail(`units[${i}]: нужен неотрицательный вес weight`);
    if (entry.note !== undefined && typeof entry.note !== "string") fail(`units[${i}]: note должна быть строкой`);
    const unit = { ...entry, forms };
    for (const form of forms) {
      const key = normalized(form);
      if (byForm.has(key) && byForm.get(key) !== unit) fail(`словоформа «${form}» есть в разных единицах`);
      byForm.set(key, unit);
    }
    return unit;
  });
  return { ...data, units, byForm };
}

export function matchVocab(vocab, text) {
  const matches = [];
  for (const { 0: form, index } of text.matchAll(TOKEN)) {
    const unit = vocab.byForm.get(normalized(form));
    if (unit) matches.push({ form, index, unit });
  }
  return matches;
}

export function maskVocab(vocab, text, matches = matchVocab(vocab, text)) {
  let result = "", cursor = 0;
  for (const { form, index } of matches) {
    result += text.slice(cursor, index) + "*".repeat([...form].length);
    cursor = index + form.length;
  }
  return result + text.slice(cursor);
}

export function vocabSignal(vocab, segments, { start, end }) {
  const hits = new Map();
  for (const segment of segments) {
    if (segment.end <= start || segment.start >= end) continue;
    for (const { form, unit } of matchVocab(vocab, segment.text)) {
      if (!hits.has(unit)) hits.set(unit, { forms: new Set(), count: 0 });
      const hit = hits.get(unit);
      hit.forms.add(form);
      hit.count++;
    }
  }
  const why = [...hits].map(([unit, hit]) => ({
    unit: unit.forms[0], forms: [...hit.forms], count: hit.count, weight: unit.weight,
  }));
  return { name: vocab.name, weight: why.reduce((sum, hit) => sum + hit.count * hit.weight, 0), why };
}
