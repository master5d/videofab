import assert from "node:assert/strict";
import { test } from "node:test";
import { CompareError, compareFacts, formatClock, formatNumber, pickVersions } from "../scripts/lib/version-compare.mjs";

const versions = Object.freeze([1, 4, 9, 15].map((version) => {
  const file = version === 1 ? "clip-01.mp4" : `clip-01-v${version}.mp4`;
  return Object.freeze({ version, file, path: `out/run/${file}` });
}));
const [v1, v4, v9, latest] = versions;

test("выбор пары использует существующие версии, включая пропуски в нумерации", () => {
  for (const [query, a, b] of [
    [undefined, v9, latest],
    [{ b: "9" }, v4, v9],
    [{ a: "1" }, v1, latest],
    [{ a: "1", b: "9" }, v1, v9],
  ]) {
    const result = pickVersions(versions, query);
    assert.equal(result.a, a);
    assert.equal(result.b, b);
    assert.equal(result.latest, latest);
  }
});

function expectCompareError(list, query, status, message = /[а-я]/iu) {
  assert.throws(() => pickVersions(list, query), (error) => {
    assert.ok(error instanceof CompareError);
    assert.equal(error.status, status);
    if (typeof message === "string") assert.equal(error.message, message);
    else assert.match(error.message, message);
    return true;
  });
}

test("номера проверяются как строки из адреса, ошибки возвращают статус 400", () => {
  for (const value of ["", "0", "01", "-1", "+1", "1.0", "1e0", " 1", "1\n", "1234567", 1, null]) {
    expectCompareError(versions, { a: value }, 400);
    expectCompareError(versions, { b: value }, 400);
  }
  expectCompareError(versions, { a: "999999" }, 404, "нет версии v999999");
});

test("отсутствие запрошенной версии или предшественника возвращает 404", () => {
  expectCompareError(versions, { a: "2" }, 404, "нет версии v2");
  expectCompareError(versions, { b: "2" }, 404, "нет версии v2");
  expectCompareError(versions, { b: "1" }, 404);
  expectCompareError([v1], undefined, 404, "нечего сравнивать: у клипа одна версия");
  expectCompareError([], undefined, 404);
});

test("обратный порядок, равные номера и выбор последней версии как a возвращают 400", () => {
  expectCompareError(versions, { a: "9", b: "4" }, 400);
  expectCompareError(versions, { a: "4", b: "4" }, 400);
  expectCompareError(versions, { a: "15" }, 400);
  expectCompareError([v1], { a: "1" }, 400);
});

test("обычная пара сравнивает шесть параметров и границы по отображаемому тексту", () => {
  const sideA = Object.freeze({ sidecar: Object.freeze({
    layout: "crop", crop_x: 0.3333, loudness: Object.freeze({ lufs: -14.03 }),
    measured: Object.freeze({ lufs: -18, duration_s: 29.0291 }), start: 1, end: 10,
  }) });
  const sideB = Object.freeze({ sidecar: Object.freeze({
    layout: "crop", follow: Object.freeze({
      knots: Object.freeze([Object.freeze({ t: 0, x: 0.2 }), Object.freeze({ t: 2, x: 0.6 })]),
      travel: 0.432, found: 145, samples: 145,
    }),
    measured: Object.freeze({ lufs: -14.0301 }), start: 2, end: 29,
  }) });
  assert.deepEqual(compareFacts(sideA, sideB), [
    { key: "layout", label: "Раскладка", a: "crop 0,333", b: "crop · слежение", state: "changed" },
    { key: "knots", label: "Узлов траектории", a: "—", b: "2", state: "changed" },
    { key: "travel", label: "Ход окна", a: "—", b: "0,432", state: "changed" },
    { key: "found", label: "Лицо найдено", a: "—", b: "145 из 145", state: "changed" },
    { key: "lufs", label: "Громкость, LUFS", a: "−14,03", b: "−14,03", state: "same" },
    { key: "duration", label: "Длительность, с", a: "29,029", b: "27", state: "changed" },
    { key: "bounds", label: "Границы клипа, с", a: "1–10", b: "2–29", state: "changed" },
  ]);
});

test("пересборка добавляет в таблицу факты из sidecar новой версии", () => {
  const repacked = {
    removed_s: 0, seams: 0, zoom: { base: 1.06, seam: 0.04 }, vignette: true,
    titles: ["первая", "Дорога", "мосту", "берега", "остальное"].map(word => ({ word })),
  };
  const rows = compareFacts({ sidecar: {} }, { sidecar: { repacked, tightened: { removed_s: 2 } } });
  assert.deepEqual(rows.slice(7), [
    { key: "removed", label: "Вырезано пауз, с", a: "—", b: "0", state: "changed" },
    { key: "seams", label: "Склеек", a: "—", b: "0", state: "changed" },
    { key: "zoom", label: "Кадр", a: "—", b: "×1,06 · наезд 0,04", state: "changed" },
    { key: "vignette", label: "Виньетка", a: "—", b: "есть", state: "changed" },
    { key: "titles", label: "Титры", a: "—", b: "5: первая, Дорога, мосту, берега, остальное", state: "changed" },
  ]);
});

test("данные tighten слева открывают блок пересборки и сохраняют статус отсутствующей стороны", () => {
  const left = { sidecar: { start: 0.125, end: 10, tightened: { removed_s: 1.2000000000000028 } } };
  for (const [side, message] of [[{ absent: true }, "нет sidecar"], [{ error: "сбой" }, "НЕ ПРОВЕРЕНО"]]) {
    const rows = compareFacts(left, side);
    assert.deepEqual(rows.slice(6).map(row => row.a), ["0,125–10", "1,2", "—", "—", "—", "—"]);
    assert.ok(rows.every(row => row.b === message && row.state === "unknown"));
  }
});

test("поля пересборки различают некорректные данные и выключенные эффекты", () => {
  const invalid = { removed_s: "1", seams: 1.5, zoom: { base: "1", seam: 0 }, vignette: 0, titles: {} };
  const off = { vignette: false, titles: [] };
  const rows = compareFacts({ sidecar: { repacked: invalid } }, { sidecar: { repacked: off } });
  assert.deepEqual(rows.slice(7).map(row => row.a), ["—", "—", "—", "—", "—"]);
  assert.deepEqual(rows.slice(7).map(row => row.b), ["—", "—", "—", "нет", "нет"]);
});

test("проверенное пустое поле, отсутствие sidecar и ошибка чтения различимы", () => {
  const sides = [
    [{ sidecar: {} }, "—"],
    [{ absent: true }, "нет sidecar"],
    [{ error: "<ошибка чтения>" }, "НЕ ПРОВЕРЕНО"],
  ];
  for (const [sideA, a] of sides) {
    for (const [sideB, b] of sides) {
      const rows = compareFacts(sideA, sideB);
      assert.equal(rows.length, 7);
      for (const row of rows) {
        assert.equal(row.a, a);
        assert.equal(row.b, b);
        assert.equal(row.state, a === "—" && b === "—" ? "same" : "unknown");
      }
    }
  }
});

test("поля sidecar читаются защитно и сохраняют числовой ноль", () => {
  const bad = { sidecar: {
    layout: 42, crop_x: "0.33", follow: { knots: { length: 2 }, travel: Infinity, found: "0", samples: 1 },
    loudness: { lufs: "-14" }, measured: { lufs: NaN, duration_s: "10" }, start: "1", end: 10,
  } };
  const zero = { sidecar: {
    follow: { knots: [], travel: 0, found: 0, samples: 0 },
    loudness: { lufs: null }, measured: { lufs: 0, duration_s: null }, start: 0, end: 0,
  } };
  const rows = compareFacts(bad, zero);
  assert.deepEqual(rows.map(({ a }) => a), ["слежение", "—", "—", "—", "—", "—", "—"]);
  assert.deepEqual(rows.map(({ b }) => b), ["слежение", "0", "0", "0 из 0", "0", "0", "0–0"]);
  assert.equal(compareFacts({ sidecar: { layout: "crop", crop_x: 0 } }, zero)[0].a, "crop 0");
});

test("formatNumber округляет, убирает хвостовые нули и печатает русский разделитель и минус", () => {
  for (const [value, expected, maxDigits] of [
    [-14.03, "−14,03"], [0.432, "0,432"], [145, "145"], [29.0291, "29,029"],
    [2, "2", 2], [1.235, "1,24", 2], [1234.5678, "1234,568"],
    [-0, "0"], [-0.0004, "0"], [0.0004, "0"], [-0.0006, "−0,001"],
    [NaN, "—"], [Infinity, "—"], [-Infinity, "—"], ["2", "—"], [null, "—"],
  ]) {
    assert.equal(formatNumber(value, maxDigits), expected);
  }
});

test("formatClock выводит минуты и целые секунды с ведущим нулём", () => {
  for (const [seconds, expected] of [
    [6, "0:06"], [29.4, "0:29"], [59.9, "0:59"], [125, "2:05"], [3600, "60:00"],
    [-1, "0:00"], [NaN, "0:00"], [Infinity, "0:00"], ["6", "0:00"],
  ]) {
    assert.equal(formatClock(seconds), expected);
  }
});
