import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import {
  FILTERS, summarize, matchesFilter, summaryText, filterLabel, rowBadge,
  countOpenRequests, RUN_SUMMARY_CLIENT,
} from "../scripts/lib/run-summary.mjs";
import * as runSummary from "../scripts/lib/run-summary.mjs";

const states = Object.freeze(["approve", "reject", "", "approved", null, undefined, 7]);

test("фильтры заморожены и идут в порядке кнопок", () => {
  assert.ok(Object.isFrozen(FILTERS));
  assert.deepEqual(FILTERS, [
    { id: "all", label: "Все" },
    { id: "pending", label: "Без вердикта" },
    { id: "approve", label: "Одобрены" },
    { id: "reject", label: "Отклонены" },
  ]);
});

test("сводка считает только точные вердикты, округляет процент и сохраняет вход", () => {
  for (const [input, expected] of [
    [[], { total: 0, approve: 0, reject: 0, pending: 0, decided: 0, percent: 0 }],
    [["", ""], { total: 2, approve: 0, reject: 0, pending: 2, decided: 0, percent: 0 }],
    [states, { total: 7, approve: 1, reject: 1, pending: 5, decided: 2, percent: 29 }],
    [["approve", "", ""], { total: 3, approve: 1, reject: 0, pending: 2, decided: 1, percent: 33 }],
    [["approve", "reject", ""], { total: 3, approve: 1, reject: 1, pending: 1, decided: 2, percent: 67 }],
    [["approve", "reject", "approve"], { total: 3, approve: 2, reject: 1, pending: 0, decided: 3, percent: 100 }],
  ]) {
    assert.deepEqual(summarize(Object.freeze(input)), expected);
  }
});

test("фильтры различают вердикты, неизвестный фильтр показывает все строки", () => {
  for (const [filter, expected] of [
    ["all", states],
    ["pending", states.slice(2)],
    ["approve", ["approve"]],
    ["reject", ["reject"]],
    ["typo", states],
  ]) {
    assert.deepEqual(states.filter((state) => matchesFilter(filter, state) === true), expected);
    assert.ok(states.every((state) => typeof matchesFilter(filter, state) === "boolean"));
  }
});

test("текст сводки для пустого, начатого и закрытого прогона", () => {
  assert.equal(summaryText({ total: 0, decided: 0 }), "нет клипов");
  assert.equal(summaryText({ total: 2, decided: 0 }), "0 из 2 решено");
  assert.equal(summaryText({ total: 3, decided: 3 }), "3 из 3 решено");
});

test("подписи фильтров совпадают со словарём и показывают свой счётчик", () => {
  const pending = { total: 2, pending: 2, approve: 0, reject: 0 };
  const mixed = { total: 9, pending: 4, approve: 3, reject: 2 };
  assert.deepEqual(FILTERS.map(({ id }) => filterLabel(id, pending)), [
    "Все · 2", "Без вердикта · 2", "Одобрены · 0", "Отклонены · 0",
  ]);
  assert.deepEqual(FILTERS.map(({ id }) => filterLabel(id, mixed)), [
    "Все · 9", "Без вердикта · 4", "Одобрены · 3", "Отклонены · 2",
  ]);
  for (const { id, label } of FILTERS) assert.ok(filterLabel(id, mixed).startsWith(label));
  assert.equal(filterLabel("toString", mixed), "Все · 9");
});

const badgeCases = [
  [{ unverified: true }, "unverified", "НЕ ПРОВЕРЕНО"],
  [{ state: "approve" }, "approve", "одобрен"],
  [{ state: "reject", reason: "  не тот кадр \n" }, "reject", "отклонён", "не тот кадр"],
  [{ state: "reject", reason: 7 }, "reject", "отклонён"],
  [{ state: "reject" }, "reject", "отклонён"],
  [{ requests: 1 }, "request", "открытая просьба"],
  [{ requests: 3 }, "request", "открытых просьб: 3"],
  [{ repack: true }, "repack", "есть пересборка"],
  [{}, "pending", "без вердикта"],
  [{ state: "approved", requests: 0 }, "pending", "без вердикта"],
];

test("бейдж строки возвращает вид, текст и причину из таблицы состояний", () => {
  for (const [input, kind, text, detail = ""] of badgeCases) {
    assert.deepEqual(rowBadge(input), { kind, text, detail });
  }
});

test("бейдж строки учитывает приоритет проверки, вердикта, просьбы и пересборки", () => {
  assert.equal(rowBadge({ state: "reject", requests: 1 }).kind, "reject");
  assert.equal(rowBadge({ state: "approve", requests: 1 }).kind, "approve");
  assert.equal(rowBadge({ unverified: true, state: "reject" }).kind, "unverified");
  assert.equal(rowBadge({ state: "reject", requests: 2, repack: true }).kind, "reject");
  assert.equal(rowBadge({ state: "approve", repack: true }).kind, "approve");
  assert.equal(rowBadge({ unverified: true, state: "approve" }).kind, "unverified");
  assert.equal(rowBadge({ requests: 1, repack: true }).kind, "request");
});

test("сервер считает незакрытые просьбы по всем замечаниям", () => {
  const note = { text: "замечание", at: "2026-12-01T00:00:00Z" };
  assert.equal(countOpenRequests([]), 0);
  assert.equal(countOpenRequests([note, { ...note, requests: [] }]), 0);
  assert.equal(countOpenRequests([
    note,
    { ...note, requests: [{ status: "open" }, { status: "closed" }] },
    { ...note, requests: [{ status: "addressed" }, { status: "open" }] },
    { ...note, requests: [{ status: "closed" }] },
  ]), 3);
});

const invalidNumbers = [null, undefined, 1.5, "1", NaN, -1, 0, Infinity];
const positionCases = [
  [[3, 12], "3 / 12", "Клип 3 из 12"],
  [[1, 1], "1 / 1", "Клип 1 из 1"],
  ...[...invalidNumbers, 13].map((index) =>
    [[index, 12], "– / 12", "Клипов: 12, ни один не выбран"]),
  ...invalidNumbers.map((count) => [[1, count], "0 / 0", "Нет клипов"]),
];
const tabCases = [
  [["notes", 2], "Замечания · 2"],
  ...invalidNumbers.map((count) => [["notes", count], "Замечания"]),
  [["versions", 2], "Версии"],
  [["facts", 2], "Факты"],
  [["unknown", 2], ""],
  [["toString", 2], ""],
  [[undefined, 2], ""],
];

test("счётчик показывает позицию клипа среди видимых", () => {
  for (const [input, expected] of positionCases) {
    assert.equal(runSummary.positionText(...input), expected);
  }
});

test("подпись счётчика сообщает позицию или отсутствие выбора", () => {
  for (const [input, , expected] of positionCases) {
    assert.equal(runSummary.positionLabel(...input), expected);
  }
});

test("подписи вкладок показывают число только для замечаний", () => {
  for (const [input, expected] of tabCases) {
    assert.equal(runSummary.tabLabel(...input), expected);
  }
});

test("клиентская строка определяет ровно восемь функций и даёт те же результаты в новом контексте", () => {
  assert.doesNotMatch(RUN_SUMMARY_CLIENT, /<\/script/i);
  const names = [
    "summarize", "matchesFilter", "summaryText", "filterLabel", "rowBadge",
    "positionText", "positionLabel", "tabLabel",
  ];
  const context = {};
  vm.runInNewContext(RUN_SUMMARY_CLIENT, context);
  const client = context;
  assert.deepEqual(Object.keys(context), names);
  for (const input of [[], ["", ""], states, ["approve", "reject", "approve"]]) {
    const summary = summarize(input);
    assert.deepEqual(structuredClone(client.summarize(input)), summary);
    assert.equal(client.summaryText(summary), summaryText(summary));
    for (const filter of [...FILTERS.map(({ id }) => id), "typo"]) {
      assert.equal(client.filterLabel(filter, summary), filterLabel(filter, summary));
      for (const state of states) {
        assert.equal(client.matchesFilter(filter, state), matchesFilter(filter, state));
      }
    }
  }
  for (const [input] of badgeCases) {
    assert.deepEqual(structuredClone(client.rowBadge(input)), rowBadge(input));
  }
  for (const [input] of positionCases) {
    assert.equal(client.positionText(...input), runSummary.positionText(...input));
    assert.equal(client.positionLabel(...input), runSummary.positionLabel(...input));
  }
  for (const [input] of tabCases) {
    assert.equal(client.tabLabel(...input), runSummary.tabLabel(...input));
  }
});

test("чистый модуль не содержит эмодзи и цветовых литералов", () => {
  const source = readFileSync(new URL("../scripts/lib/run-summary.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /[\p{Extended_Pictographic}\p{Regional_Indicator}]/u);
  assert.doesNotMatch(source, /^\s*import\b/m);
  assert.doesNotMatch(source, /#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i);
});
