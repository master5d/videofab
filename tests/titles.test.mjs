import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { ctaText, ctaWindow, ctaAss, hookAss, CTA_DUR_S, CTA_MARGIN_V } from "../scripts/lib/titles.mjs";
import { assColor, COLORS } from "../scripts/lib/tokens.mjs";
import { buildClipSidecar, assertSidecar } from "../scripts/lib/sidecar.mjs";
import { SchemaError, check } from "../scripts/lib/schema.mjs";

/** События ASS: строки Dialogue → {start, end (секунды), style, text}. */
function events(ass) {
  return ass.split(/\r?\n/).filter((l) => l.startsWith("Dialogue:")).map((l) => {
    const f = l.slice("Dialogue:".length).trim().split(",");
    const sec = (t) => { const m = /^(\d+):(\d\d):(\d\d)\.(\d\d)$/.exec(t); assert.ok(m, `время ASS «${t}»`); return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 100; };
    return { start: sec(f[1]), end: sec(f[2]), style: f[3], text: f.slice(9).join(",") };
  });
}
const styleOf = (ass, name) => ass.split(/\r?\n/).find((l) => l.startsWith(`Style: ${name},`)).slice("Style: ".length).split(",");

describe("ctaText — текст призыва только из поля cta", () => {
  test("поле cta со словами — текст как есть (без пробелов по краям)", () => {
    assert.equal(ctaText({ cta: "Ссылка в профиле" }), "Ссылка в профиле");
    assert.equal(ctaText({ cta: "  Ссылка в профиле \n" }), "Ссылка в профиле");
  });

  test("ctaText отдаёт ровно тот текст, что окажется в кадре: скобки и переводы строк убраны, литералы \\N \\n \\h — пробел", () => {
    assert.equal(ctaText({ cta: "Ссылка {в} профиле" }), "Ссылка в профиле");
    assert.equal(ctaText({ cta: "Ссылка\nв профиле" }), "Ссылка в профиле");
    assert.equal(ctaText({ cta: "Ссылка\\Nв профиле" }), "Ссылка в профиле");
    assert.equal(ctaText({ cta: "Ссылка \\n в \\hпрофиле" }), "Ссылка в профиле");
    assert.equal(ctaText({ cta: "Ссылка\\{}Nв профиле" }), "Ссылка в профиле", "скобки убраны первыми: «\\{}N» не должно стать «\\N» в кадре");
    // одни скобки или одни литералы переноса — текста нет, титра нет
    for (const cta of ["{}", "\\N", " \\n\\N "]) assert.equal(ctaText({ cta }), null, JSON.stringify(cta));
  });

  test("то, что ctaText вернул, и есть событие ASS: sidecar и ролик не расходятся", () => {
    for (const cta of ["Ссылка в профиле", "Ссылка {в} профиле", "Ссылка\r\nв профиле", "Ссылка\\Nв профиле", "жми, жми, жми"]) {
      const text = ctaText({ cta });
      const [e] = events(ctaAss(text, { clipSeconds: 10, ctaSeconds: 3 }));
      assert.equal(e.text, text, JSON.stringify(cta));
    }
  });

  test("без текста из исходных данных титра нет: поля нет, null, пусто, пробелы, не строка — null", () => {
    for (const c of [{}, { cta: null }, { cta: "" }, { cta: "   \n\t" }, { cta: 5 }, { cta: ["ссылка"] }, { cta: { text: "x" } }]) {
      assert.equal(ctaText(c), null, JSON.stringify(c));
    }
  });

  test("станок текст не сочиняет: title, hook, description, tags и rationale клипа в призыв не превращаются", () => {
    const c = { start: 1, end: 5, title: "Ссылка в профиле", hook: "Подпишись", description: "Ссылка в описании", tags: ["ссылка"], rationale: "почему", score: 90 };
    assert.equal(ctaText(c), null);
  });
});

describe("ctaWindow — последние N секунд клипа", () => {
  test("клип 4 с, призыв 3 с — окно 1…4", () => {
    assert.deepEqual(ctaWindow(4, 3), { start: 1, end: 4, whole: false });
  });

  test("клип короче призыва — окно с нуля до конца, whole: true (станция скажет об этом в stderr)", () => {
    assert.deepEqual(ctaWindow(2, 3), { start: 0, end: 2, whole: true });
    assert.deepEqual(ctaWindow(3, 3), { start: 0, end: 3, whole: true });
  });

  test("границы кратны сотой: дробная длина клипа не даёт 0:00:01.100 из переноса сотых", () => {
    const w = ctaWindow(14.996, 3);
    assert.deepEqual([w.start, w.end], [12, 15]);
    assert.deepEqual(Object.values(ctaWindow(0.999, 0.5)).slice(0, 2), [0.5, 1]);
  });

  test("N не положительное или не число — ошибка, а не окно NaN", () => {
    for (const n of [0, -1, NaN, "три", null]) assert.throws(() => ctaWindow(4, n), /cta-dur|длительность призыва/i, String(n));
    assert.throws(() => ctaWindow(0, 3), /длина клипа/i);
  });

  test("по умолчанию — 3 с", () => { assert.equal(CTA_DUR_S, 3); });
});

describe("ctaAss — одно событие ASS на последних N с", () => {
  test("клип 4 с, N 3 с: ровно одно событие 1.00…4.00, стиль Cta, текст дословно", () => {
    const ev = events(ctaAss("Ссылка в профиле", { clipSeconds: 4, ctaSeconds: 3 }));
    assert.deepEqual(ev, [{ start: 1, end: 4, style: "Cta", text: "Ссылка в профиле" }]);
  });

  test("N по умолчанию — CTA_DUR_S", () => {
    const [e] = events(ctaAss("Запишись", { clipSeconds: 20 }));
    assert.deepEqual([e.start, e.end], [20 - CTA_DUR_S, 20]);
  });

  test("конец события не раньше конца клипа даже при дробной длине (клип 14.996 с → 15.00)", () => {
    const [e] = events(ctaAss("Запишись", { clipSeconds: 14.996, ctaSeconds: 3 }));
    assert.ok(e.end >= 14.996 && e.end - 14.996 < 0.01, `end ${e.end}`);
    assert.ok(Math.abs(e.start - 12) < 1e-9, `start ${e.start}`);
  });

  test("фигурные скобки (теги override ASS) и переводы строк в тексте в событие не попадают — как у хука: слова те же, строка одна", () => {
    const [e] = events(ctaAss("Ссылка {в} профиле\nи тут\r\nтоже", { clipSeconds: 10, ctaSeconds: 3 }));
    assert.equal(e.text, "Ссылка в профиле и тут тоже");
    assert.doesNotMatch(e.text, /[{}]/);
  });

  test("запятые в тексте остаются в тексте (поле Text — последнее)", () => {
    const [e] = events(ctaAss("Ссылка в профиле, жми", { clipSeconds: 10, ctaSeconds: 3 }));
    assert.equal(e.text, "Ссылка в профиле, жми");
  });

  test("призыв вверху по центру под хуком, а не внизу над субтитрами", () => {
    const cta = styleOf(ctaAss("x", { clipSeconds: 10 }), "Cta");
    const hook = styleOf(hookAss("x", 2.5), "Hook");
    // Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
    assert.equal(cta[10], "8", "верх по центру (низ кадра занимают субтитры cut)");
    assert.equal(hook[10], "8");
    assert.equal(Number(cta[13]), CTA_MARGIN_V);
    assert.ok(Number(cta[13]) > Number(hook[13]) + 3 * 66, `призыв (MarginV ${cta[13]}) ниже хука (${hook[13]}) больше чем на три строки хука`);
    // пересечение с настоящими субтитрами и хуком мерит сквозной стенд: tests/cut-e2e.test.mjs, «призыв не накрывает …»
  });

  test("нет текста или не положительная длина клипа — ошибка: файл ASS без призыва станок не пишет", () => {
    assert.throws(() => ctaAss("", { clipSeconds: 10 }), /текст/i);
    assert.throws(() => ctaAss("   ", { clipSeconds: 10 }), /текст/i);
    assert.throws(() => ctaAss("x", { clipSeconds: 0 }), /длина клипа/i);
  });
});

describe("hookAss — хук-титр прежний, перенос из cut.mjs не изменил ни байта", () => {
  test("ASS хука 2.5 с: заголовок, стиль Hook (киноварь токенов, вверху по центру), одно событие 0…2.5", () => {
    const cinnabar = assColor(COLORS.accent);
    const expected = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Hook,Georgia,66,${cinnabar},&H00000000,&H00000000,1,1,4,0,8,70,70,200,204

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:02.50,Hook,,0,0,0,,Заголовок с разметкой
`;
    assert.equal(hookAss("Заголовок {с} разметкой\n", 2.5), expected);
  });

  test("длительность хука больше 10 с — время ASS остаётся валидным", () => {
    const [e] = events(hookAss("x", 12));
    assert.deepEqual([e.start, e.end], [0, 12]);
  });
});

describe("sidecar клипа несёт cta через дверь lib/sidecar.mjs", () => {
  const LOUDNESS = { target_lufs: -14 };
  const CLIP = { start: 1, end: 5, title: "тон", hook: "крючок", description: "суть", tags: ["a"], score: 90 };
  const build = (extra = {}) => buildClipSidecar({ clip: CLIP, source: "s.mp4", layout: "crop", loudness: LOUDNESS, ...extra });

  test("cta передан — поле в sidecar, схема клипа проходит; не передан — ключа нет, формат прежний", () => {
    const withCta = build({ cta: "Ссылка в профиле" });
    assert.equal(withCta.cta, "Ссылка в профиле");
    assert.deepEqual(check("sidecar", withCta, { def: "clip" }), []);
    assert.doesNotThrow(() => assertSidecar(withCta, { kind: "clip" }));
    for (const none of [build(), build({ cta: null }), build({ cta: undefined })]) {
      assert.ok(!("cta" in none), JSON.stringify(none));
    }
    assert.deepEqual(Object.keys(build()), ["title", "hook", "description", "tags", "score", "start", "end", "source", "synthetic", "layout", "loudness"]);
  });

  test("cta не строкой или пустой — схема sidecar отказывает (SchemaError), на диск такое не ляжет", () => {
    for (const bad of [5, ["x"], "", null]) {
      assert.throws(() => assertSidecar({ ...build(), cta: bad }, { kind: "clip" }), SchemaError, JSON.stringify(bad));
    }
  });

  test("segments.json: cta у клипа — строка или null (нет в данных), число — не по схеме", () => {
    assert.deepEqual(check("segments", { clips: [{ start: 1, end: 5, cta: "Ссылка в профиле" }, { start: 6, end: 9, cta: null }, { start: 10, end: 12 }] }), []);
    const bad = check("segments", { clips: [{ start: 1, end: 5, cta: 7 }] });
    assert.equal(bad.length, 1, JSON.stringify(bad));
    assert.match(JSON.stringify(bad), /clips\/0\/cta/);
  });
});
