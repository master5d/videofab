// clip-bounds.test.mjs — старт клипа с начала фразы
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { parseWords } from "../scripts/lib/words.mjs";
import { snapStart, snapEnd, MAX_BACK_S, MAX_FWD_S, MAX_BACK_END_S, MIN_BACK_END_LEN_S } from "../scripts/lib/clip-bounds.mjs";

const L = (start, end, text) => ({ start, end, text });

for (const source of ["строки", "слова"]) {
  for (const offset of [0.04, 0.06]) {
    test(`округление старта: ${source}, +${offset} с`, () => {
      const clip = { start: 304.1, end: 319 };
      const start = offset === 0.04 ? 304.14 : 304.16;
      const sentences = [L(298.5, 304, "Кадр."), L(start, 320, "Кадр")];
      const segments = source === "строки" ? sentences : [L(298.5, 320, "Кадр. Свет")];
      const words = parseWords({ words: source === "слова"
        ? sentences.map(({ text: word, start, end }) => ({ word, start, end }))
        : [{ word: "Первая", start: 298.5, end: 304 }] });
      const expected = offset === 0.04
        ? { start: 304.14, moved: -0.04, mid_start: false }
        : { start: 298.5, moved: 5.6, mid_start: false };
      if (source === "строки" && offset === 0.04) assert.deepEqual(snapStart(clip, segments), expected);
      assert.deepEqual(snapStart(clip, segments, { words }), expected);
    });
  }
  for (const end of [318.98, 318.94]) {
    test(`округление конца: ${source}, точка на ${end} с`, () => {
      const clip = { start: 304.1, end: 319 };
      const sentences = [L(304.14, end, "Кадр."), L(319.1, 323, "Кадр.")];
      const segments = source === "строки" ? sentences : [L(304.14, 323, "Кадр. Свет.")];
      const words = parseWords({ words: source === "слова"
        ? sentences.map(({ text: word, start, end }) => ({ word, start, end }))
        : [{ word: "Первая", start: 304.14, end }] });
      const expected = end === 318.98
        ? { end: 319, moved: 0, mid_end: false }
        : { end: 323, moved: 4, mid_end: false };
      if (source === "строки" && end === 318.98) assert.deepEqual(snapEnd(clip, segments), expected);
      assert.deepEqual(snapEnd(clip, segments, { words }), expected);
    });
  }
}

describe("границы по словам внутри строки", () => {
  const plain = "Мы нашли старую карту и решили идти прямо утром нас встретил проводник и показал дорогу до самой реки";
  const text = plain.replace("прямо утром", "прямо. Утром") + ".";
  const timed = (line, zero = []) => parseWords({ words: line.split(" ").map((word, i) => ({
    word, start: 30 + i * 0.6, end: 30 + i * 0.6 + (zero.includes(i) ? 0 : 0.5),
  })) });
  const tr = [L(30, 41, text)];
  const words = timed(text);
  const head = { start: 38, end: 60 };
  const tail = { start: 10, end: 36 };

  test("старт внутри строки из 18 слов встаёт на начало второго предложения", () => {
    assert.deepEqual(snapStart(head, tr, { words }), { start: 34.8, moved: 3.2, mid_start: false });
  });

  test("без знаков в строке и словах mid_start остаётся null", () => {
    assert.deepEqual(snapStart({ start: 40.5, end: 60 }, [L(30, 41, plain)], { words: timed(plain) }),
      { start: 40.5, moved: 0, mid_start: null });
  });

  test("нулевой старт второй фразы пропускается в пользу более ранней фразы", () => {
    const words = timed(text, [8]);
    assert.deepEqual(snapStart(head, [], { words }), { start: 30, moved: 8, mid_start: false });
  });

  test("конец во второй половине строки идёт к ближайшему концу предложения", () => {
    const words = timed(plain.replace("дорогу до", "дорогу. До") + ".");
    assert.deepEqual(snapEnd(tail, [L(30, 41, text)], { words }), { end: 38.9, moved: 2.9, mid_end: false });
    assert.deepEqual(snapEnd(tail, [L(30, 38, "Кадр.")], { words }), { end: 38, moved: 2, mid_end: false });
  });

  test("нулевой конец пропускается, затем возможен шаг назад к предыдущему слову с точкой", () => {
    const words = timed(text.replace("дорогу до", "дорогу. До"), [14, 17]);
    assert.deepEqual(snapEnd(tail, [L(30, 41, plain)], { words }), { end: 34.7, moved: -1.3, mid_end: false });
  });

  test("пределы старта учитывают слова и пунктуацию в них", () => {
    for (const opts of [{ maxBack: 3 }, { minStart: 35 }, { maxLen: 25 }]) {
      assert.deepEqual(snapStart(head, [L(30, 41, plain)], { words, ...opts }),
        { start: 38, moved: 0, mid_start: true });
    }
    assert.deepEqual(snapStart(head, [L(29, 37, "Кадр."), L(37, 41, plain)], { words }),
      { start: 37, moved: 1, mid_start: false });
  });

  test("пределы конца учитывают слова и пунктуацию в них", () => {
    const words = timed(plain.replace("проводник и", "проводник, и").replace("дорогу до", "дорогу. До") + ".");
    for (const opts of [{ maxFwd: 2 }, { maxEnd: 38 }, { maxLen: 28 }]) {
      assert.deepEqual(snapEnd(tail, [L(30, 41, plain)], { words, ...opts }),
        { end: 36, moved: 0, mid_end: true });
    }
    for (const opts of [{ maxBackEnd: 1 }, { minLen: 25 }]) {
      assert.deepEqual(snapEnd(tail, [L(30, 41, plain)], { words: timed(text, [17]), ...opts }),
        { end: 36, moved: 0, mid_end: true });
    }
  });

  test("undefined, null и пустой список слов сохраняют прежние результаты", () => {
    const startClip = { start: 1370.3, end: 1414 };
    const startTr = [L(1368.8, 1370.28, "Кадр."), L(1370.28, 1374.2, "Кадр свет звук окно линия берег, поле дорога утро.")];
    const endClip = { start: 10, end: 43 };
    const endTr = [L(30, 40, "Кадр свет звук."), L(40, 60, "кадр свет звук окно линия,")];
    for (const words of [undefined, null, []]) {
      assert.deepEqual(snapStart(startClip, startTr, { words }), snapStart(startClip, startTr));
      assert.deepEqual(snapEnd(endClip, endTr, { words }), snapEnd(endClip, endTr));
    }
  });
});

describe("snapStart — старт клипа к началу фразы", () => {
  test("предел сдвига назад — 10 с", () => {
    assert.equal(MAX_BACK_S, 10);
  });

  test("клип уже начат после точки — на месте (только к началу своей строки)", () => {
    const tr = [L(1368.8, 1370.28, "Кадр."), L(1370.28, 1374.2, "Кадр свет звук окно линия берег, поле дорога утро.")];
    assert.deepEqual(snapStart({ start: 1370.3, end: 1414 }, tr), { start: 1370.28, moved: 0.02, mid_start: false });
  });

  test("перед стартом запятая — назад к строке после точки", () => {
    const tr = [
      L(2262.24, 2264.14, "кадр свет звук окно линия."),
      L(2264.14, 2265.16, "Кадр свет,"),
      L(2265.16, 2265.48, "кадр свет звук,"),
      L(2265.48, 2265.92, "кадр свет,"),
    ];
    assert.deepEqual(snapStart({ start: 2265.2, end: 2309.4 }, tr), { start: 2264.14, moved: 1.06, mid_start: false });
  });

  test("старт внутри строки — к началу этой строки, если перед ней точка", () => {
    const tr = [L(900.7, 903.68, "Кадр свет, звук окно линия, берег 50, поле."), L(903.68, 910.34, "Кадр свет, звук окно линия берег поле дорога утро мост река.")];
    assert.deepEqual(snapStart({ start: 905, end: 945 }, tr), { start: 903.68, moved: 1.32, mid_start: false });
  });

  test("несколько строк назад в пределах 10 с", () => {
    const tr = [
      L(300.96, 302.78, "frame Light sound window line shore field road"),
      L(302.78, 304.14, "frame light sound window."),
      L(304.14, 307.5, "Frame, light sound window Line shore"),
      L(307.5, 309.4, "frame light sound window line shore field"),
      L(309.4, 310.5, "Frame light sound window line shore,"),
      L(310.5, 314.22, "frame Light, Sound, Window,"),
    ];
    assert.deepEqual(snapStart({ start: 310.5, end: 336.4 }, tr), { start: 304.14, moved: 6.36, mid_start: false });
  });

  test("точка с закрывающей кавычкой — конец фразы", () => {
    const tr = [L(1357.7, 1358.6, "«Кадр»."), L(1358.6, 1359.46, "кадр свет звук")];
    assert.equal(snapStart({ start: 1358.6, end: 1390 }, tr).mid_start, false);
  });

  test("первая строка записи — начало фразы", () => {
    const tr = [L(0, 3, "Кадр свет,"), L(3, 5, "кадр свет звук")];
    assert.deepEqual(snapStart({ start: 3, end: 40 }, tr), { start: 0, moved: 3, mid_start: false });
  });

  test("начало фразы дальше 10 с — на месте, mid_start true", () => {
    const tr = [L(0, 23.68, "Кадр свет звук окно линия берег поле. Дорога утро мост река лист город, ветер сцена план,")];
    assert.deepEqual(snapStart({ start: 18, end: 55 }, tr), { start: 18, moved: 0, mid_start: true });
  });

  test("кусок транскрипта без единого знака — не судим: на месте, mid_start null", () => {
    const tr = [
      // строка до окна сдвига: фикстура — середина записи, а не её начало (первая строка записи = начало фразы)
      L(1092.12, 1101.5, "frame light sound window line shore field road morning bridge river leaf town wind"),
      L(1101.5, 1102.56, "frame light sound window line shore"),
      L(1102.56, 1103.24, "frame light sound window line"),
      L(1103.24, 1104.18, "frame light sound window"),
      L(1104.18, 1105.24, "frame"),
      L(1105.24, 1106.68, "frame light sound window line shore"),
    ];
    assert.deepEqual(snapStart({ start: 1105.2, end: 1163.7 }, tr), { start: 1105.2, moved: 0, mid_start: null });
  });

  test("не заходит на предыдущий клип: начало фразы раньше minStart — на месте, mid_start true", () => {
    const tr = [L(10, 12, "Кадр."), L(12, 14, "Кадр свет,"), L(14, 16, "кадр свет звук,")];
    assert.deepEqual(snapStart({ start: 14, end: 50 }, tr, { minStart: 13 }), { start: 14, moved: 0, mid_start: true });
  });

  test("не раздувает клип сверх maxLen: на месте, mid_start true", () => {
    const tr = [L(0, 5, "Кадр."), L(5, 8, "Кадр свет,"), L(8, 10, "кадр свет звук,")];
    assert.deepEqual(snapStart({ start: 8, end: 126 }, tr, { maxLen: 120 }), { start: 8, moved: 0, mid_start: true });
  });

  test("пустой транскрипт или клип за его концом — на месте, mid_start null", () => {
    assert.deepEqual(snapStart({ start: 5, end: 30 }, []), { start: 5, moved: 0, mid_start: null });
    assert.deepEqual(snapStart({ start: 500, end: 530 }, [L(0, 3, "Кадр.")]), { start: 500, moved: 0, mid_start: null });
  });
});

describe("snapEnd — конец клипа на конце фразы", () => {
  test("предел сдвига вперёд — 5 с", () => {
    assert.equal(MAX_FWD_S, 5);
  });

  test("клип уже кончается точкой — на месте", () => {
    const tr = [L(2190.56, 2193, "Кадр?"), L(2193, 2194.2, "Кадр, свет звук окно."), L(2194.2, 2196.16, "Кадр свет, звук окно линия.")];
    assert.deepEqual(snapEnd({ start: 2149.9, end: 2194.2 }, tr), { end: 2194.2, moved: 0, mid_end: false });
  });

  test("конец за 40 мс до конца строки с точкой — до конца строки", () => {
    const tr = [L(1754.64, 1756.84, "кадр свет звук окно."), L(1756.84, 1762.9, "Кадр свет звук окно линия берег поле.")];
    assert.deepEqual(snapEnd({ start: 1719.8, end: 1756.8 }, tr), { end: 1756.84, moved: 0.04, mid_end: false });
  });

  test("конец внутри строки, которая кончается вопросом — до её конца", () => {
    const tr = [L(941.68, 948.98, "Кадр свет звук, окно линия берег поле дорога утро 10 мост 10 река лист город?"), L(952.12, 954.22, "Кадр свет 10 звук 10?")];
    assert.deepEqual(snapEnd({ start: 905, end: 945 }, tr), { end: 948.98, moved: 3.98, mid_end: false });
  });

  test("строка кончается тире — вперёд к следующей строке с точкой", () => {
    const tr = [
      L(2010.22, 2014.94, "Кадр свет звук окно линия берег поле дорога –"),
      L(2014.94, 2017.74, "кадр, свет, звук, окно линия берег поле."),
      L(2017.74, 2020.1, "Кадр свет звук окно."),
    ];
    assert.deepEqual(snapEnd({ start: 1958, end: 2014 }, tr), { end: 2017.74, moved: 3.74, mid_end: false });
  });

  test("конец фразы дальше 5 с, а точка назад дальше 3 с — на месте, mid_end true", () => {
    const tr = [
      L(440.5, 442.5, "frame light sound window line."), // точка в 5,8 с позади конца клипа — за пределом шага назад
      L(442.5, 445.84, "frame light sound window"),
      L(445.84, 448.26, "Frame light sound window"),
      L(448.26, 449.6, "frame light sound window"),
      L(449.6, 450.42, "frame light sound,"),
      L(450.42, 451.46, "frame light sound"),
      L(451.46, 452.72, "frame light sound window line,"),
      L(452.72, 454.28, "frame light sound,"),
      L(454.28, 455.32, "frame light sound window."),
    ];
    assert.deepEqual(snapEnd({ start: 432.9, end: 448.3 }, tr), { end: 448.3, moved: 0, mid_end: true });
  });

  test("конец внутри длинной строки, её конец дальше 5 с — на месте, mid_end true", () => {
    const tr = [L(53.2, 65.26, "Кадр свет звук окно линия берег. Field дорога утро мост река,")];
    assert.deepEqual(snapEnd({ start: 18, end: 55 }, tr), { end: 55, moved: 0, mid_end: true });
  });

  test("кусок без единого знака — не судим: на месте, mid_end null", () => {
    const tr = [
      L(1160.9, 1161.98, "frame light sound window"),
      L(1161.98, 1163.72, "frame"),
      L(1163.72, 1164.28, "frame"),
      L(1164.28, 1165.12, "frame light sound window"),
      L(1165.12, 1165.64, "frame"),
      L(1165.64, 1167.28, "frame light sound"),
      L(1167.28, 1169.42, "frame Light sound window line shore"),
    ];
    assert.deepEqual(snapEnd({ start: 1105.2, end: 1163.7 }, tr), { end: 1163.7, moved: 0, mid_end: null });
  });

  test("не заходит на следующий клип: конец фразы позже maxEnd — на месте, mid_end true", () => {
    const tr = [L(40, 44, "кадр свет звук окно –"), L(44, 47, "кадр."), L(47, 50, "Кадр.")];
    assert.deepEqual(snapEnd({ start: 10, end: 43 }, tr, { maxEnd: 45 }), { end: 43, moved: 0, mid_end: true });
  });

  test("не раздувает клип сверх maxLen — на месте, mid_end true", () => {
    const tr = [L(115, 119, "кадр свет звук окно –"), L(119, 122, "кадр.")];
    assert.deepEqual(snapEnd({ start: 0, end: 118 }, tr, { maxLen: 120 }), { end: 118, moved: 0, mid_end: true });
  });

  test("пустой транскрипт — на месте, mid_end null", () => {
    assert.deepEqual(snapEnd({ start: 5, end: 30 }, []), { end: 30, moved: 0, mid_end: null });
  });
});

describe("snapEnd — шаг назад: конец на точку предыдущего предложения", () => {
  test("предел шага назад — 3 с", () => {
    assert.equal(MAX_BACK_END_S, 3);
  });

  test("предел длины клипа после шага назад — 10 с", () => {
    assert.equal(MIN_BACK_END_LEN_S, 10);
  });

  test("точка в 2,4 с назад, клип становится 13,9 с — на точку", () => {
    const tr = [
      L(443.3, 445.9, "frame light sound window line shore field road morning."),
      L(445.9, 450.4, "Frame light sound window line shore field road morning bridge river,"),
      L(450.4, 452.7, "frame light sound window line shore field road,"),
      L(453.2, 456.7, "frame light sound, window line shore field. Road morning bridge river"),
    ];
    assert.deepEqual(snapEnd({ start: 431.98, end: 448.3 }, tr), { end: 445.9, moved: -2.4, mid_end: false });
  });

  test("конец на границе строк, предыдущая строка без знака, точка ещё на 2 с раньше — на точку", () => {
    const tr = [
      L(30, 38, "Кадр свет."),
      L(38, 41, "кадр свет звук"),
      L(41, 55, "кадр свет звук,"),
    ];
    assert.deepEqual(snapEnd({ start: 5, end: 41 }, tr), { end: 38, moved: -3, mid_end: false });
  });

  test("конец через 0,1 с после точки, дальше начатая фраза — на точку", () => {
    const tr = [
      L(1489.7, 1494.0, "frame light sound window line shore field road morning."),
      L(1494.0, 1498.4, "Frame light sound window, line shore, field road morning, bridge river,"),
      L(1499.1, 1505.2, "frame light sound window line shore field road"),
    ];
    assert.deepEqual(snapEnd({ start: 1457.1, end: 1494.1 }, tr), { end: 1494.0, moved: -0.1, mid_end: false });
  });

  test("после точки короткая фраза, конец внутри следующей строки — на точку", () => {
    const tr = [
      L(1159.7, 1160.9, "Frame, light sound?"),
      L(1160.9, 1162.0, "Frame light sound window."),
      L(1162.0, 1167.3, "Frame light, sound window line shore field road morning bridge,"),
      L(1167.3, 1172.6, "frame Light sound window line shore field road morning bridge river leaf town wind,"),
    ];
    assert.deepEqual(snapEnd({ start: 1105.2, end: 1163.7 }, tr), { end: 1162.0, moved: -1.7, mid_end: false });
  });

  test("вперёд в 5 с точка есть — идём вперёд, назад не смотрим", () => {
    const tr = [
      L(40, 42, "Кадр свет."),
      L(42, 44, "кадр свет звук окно,"),
      L(44, 47.5, "кадр свет звук окно."),
    ];
    assert.deepEqual(snapEnd({ start: 10, end: 43 }, tr), { end: 47.5, moved: 4.5, mid_end: false });
  });

  test("точка назад ровно в 3 с — ещё шаг назад", () => {
    const tr = [L(30, 40, "Кадр свет звук."), L(40, 60, "кадр свет звук окно линия,")];
    assert.deepEqual(snapEnd({ start: 10, end: 43 }, tr), { end: 40, moved: -3, mid_end: false });
  });

  test("точка назад в 3,2 с — за пределом: на месте, mid_end true", () => {
    const tr = [L(30, 39.8, "Кадр свет звук."), L(39.8, 60, "кадр свет звук окно линия,")];
    assert.deepEqual(snapEnd({ start: 10, end: 43 }, tr), { end: 43, moved: 0, mid_end: true });
  });

  test("ближайшая точка в 8,5 с позади — на месте, mid_end true", () => {
    const tr = [
      L(150, 155.9, "Frame light sound window."),
      L(155.9, 163.5, "frame light sound window line shore field road 100% morning. Bridge river leaf, town wind scene"),
      L(163.5, 171.2, "frame light sound. Window line shore field road morning bridge river leaf. Town, wind scene plan"),
    ];
    assert.deepEqual(snapEnd({ start: 116, end: 164.4 }, tr), { end: 164.4, moved: 0, mid_end: true });
  });

  test("не сжимает клип короче минимума: точка в 14 с от старта при minLen 15 — на месте, mid_end true", () => {
    const tr = [L(10, 14, "Кадр свет."), L(14, 25, "кадр свет звук окно линия,")];
    assert.deepEqual(snapEnd({ start: 0, end: 16 }, tr, { minLen: 15 }), { end: 16, moved: 0, mid_end: true });
  });

  test("минимум длины по умолчанию — 10 с: клип в 14 с после шага назад проходит", () => {
    const tr = [L(10, 14, "Кадр свет."), L(14, 25, "кадр свет звук окно линия,")];
    assert.deepEqual(snapEnd({ start: 0, end: 16 }, tr), { end: 14, moved: -2, mid_end: false });
  });

  test("минимум по умолчанию: ровно 10 с — шаг назад, 9,9 с — на месте, mid_end true", () => {
    const at = (pointEnd) => [L(pointEnd - 4, pointEnd, "Кадр свет."), L(pointEnd, 30, "кадр свет звук окно линия,")];
    assert.deepEqual(snapEnd({ start: 0, end: 12 }, at(10)), { end: 10, moved: -2, mid_end: false });
    assert.deepEqual(snapEnd({ start: 0, end: 12 }, at(9.9)), { end: 12, moved: 0, mid_end: true });
  });
});
