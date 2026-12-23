// clip-layout.test.mjs — раскладка клипа в 9:16 по отметкам кадров. Чистые функции, без ffmpeg.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  chooseLayout, layoutFilter, staticCropSar, LAYOUTS, windowFrac, speakerCenter, speakerWalks, SPEAKER_MARGIN, cropCenter, parseAspect, splitHeadBoxes, splitWindows,
} from "../scripts/lib/clip-layout.mjs";

const slide = { start: 0, end: 30, frames: { no_face: true, onscreen_text: true } };
const head = { start: 0, end: 30, frames: { no_face: false, onscreen_text: false } };
const headWithSlide = { start: 0, end: 30, frames: { no_face: false, onscreen_text: true } };
const blank = { start: 0, end: 30, frames: { no_face: true, onscreen_text: false } };

test("crop переключает центр жёстко по времени и сохраняет прежнюю цепочку без плана", () => {
  assert.equal(layoutFilter("crop", { cx: 0.5 }), "crop=ih*9/16:ih:x=iw*0.5-ow/2:y=0,scale=1080:1920");
  assert.equal(layoutFilter("crop", { cx: 0.5, speakerCuts: [{ to: 2, crop_x: 0.25 }, { to: 4, crop_x: 0.75 }] }),
    "crop=ih*9/16:ih:x='iw*(if(lt(t,2),0.25,0.75))-ow/2':y=0,scale=1080:1920");
});

describe("chooseLayout", () => {
  test("auto: нет лица и много текста на экране → слайд целиком (fit)", () => {
    assert.equal(chooseLayout(slide, "auto"), "fit");
  });
  test("auto: говорящая голова → прежний центральный кроп", () => {
    assert.equal(chooseLayout(head, "auto"), "crop");
  });
  test("auto: лицо есть, слайд тоже — кроп (лицо важнее, решение — вторая проба)", () => {
    assert.equal(chooseLayout(headWithSlide, "auto"), "crop");
  });
  test("auto: нет лица и нет текста — кроп", () => {
    assert.equal(chooseLayout(blank, "auto"), "crop");
  });
  test("auto без отметок кадров (старый segments.json) — прежнее поведение, кроп", () => {
    assert.equal(chooseLayout({ start: 0, end: 30 }, "auto"), "crop");
    assert.equal(chooseLayout({ start: 0, end: 30, frames: { error: "vision-pool молчит" } }, "auto"), "crop");
  });
  test("явный режим сильнее отметок", () => {
    assert.equal(chooseLayout(slide, "crop"), "crop");
    assert.equal(chooseLayout(head, "fit"), "fit");
    assert.equal(chooseLayout(slide, "none"), "none");
  });
  test("неизвестный режим — ошибка, а не тихий кроп", () => {
    assert.throws(() => chooseLayout(slide, "zoom"), /layout/);
  });
  test("перечень режимов", () => {
    assert.deepEqual(LAYOUTS, ["auto", "crop", "fit", "split", "none"]);
  });
});

describe("speakerWalks — повод auto для fit", () => {
  const walking = (xs, noFace = false) => ({ start: 0, end: 30, frames: { no_face: noFace, onscreen_text: false, speaker_x: xs } });
  test("размах шире окна 9:16 — ходит, и ровно это уводит auto в fit", () => {
    const wide = walking([0.2, 0.8]);
    assert.equal(speakerWalks(wide, 16 / 9), true);
    assert.equal(chooseLayout(wide, "auto", { aspect: 16 / 9 }), "fit");
  });
  test("размах в пределах окна, одна позиция, нет позиций, нет лица, нет отметок — не ходит", () => {
    for (const clip of [walking([0.45, 0.55]), walking([0.5]), walking([]), walking([0.2, 0.8], true),
      { start: 0, end: 30 }, { start: 0, end: 30, frames: { error: "vision-pool молчит" } }, null]) {
      assert.equal(speakerWalks(clip, 16 / 9), false, JSON.stringify(clip));
    }
    assert.equal(chooseLayout(walking([0.45, 0.55]), "auto", { aspect: 16 / 9 }), "crop");
  });
  test("граница: размах равно окну минус поля ещё удерживается, чуть шире — нет", () => {
    const limit = windowFrac(16 / 9) - 2 * SPEAKER_MARGIN;
    const edge = 0.5 - limit / 2;
    assert.equal(speakerWalks(walking([edge, edge + limit]), 16 / 9), false);
    assert.equal(speakerWalks(walking([edge - 0.01, edge + limit]), 16 / 9), true);
  });
});

test("SPLIT повышает только fit за флагом и считает лица в одной пробе", () => {
  const left = { bbox: [0.15, 0.2, 0.25, 0.4], cx: 0.2 };
  const right = { bbox: [0.75, 0.2, 0.85, 0.4], cx: 0.8 };
  const scene = (pairs, speaker_x = [0.2, 0.8]) => ({
    frames: { no_face: false, speaker_x, faces: Array.from({ length: 10 }, (_, i) =>
      i < pairs ? [left, right] : [i % 2 ? left : right]) },
  });
  const opts = { splitAuto: true };
  assert.equal(chooseLayout(scene(6), "auto", opts), "split");
  assert.equal(chooseLayout(scene(5), "auto", opts), "split");
  assert.equal(chooseLayout(scene(4), "auto", opts), "fit");
  assert.equal(chooseLayout(scene(0), "auto", opts), "fit");
  assert.equal(chooseLayout(scene(6), "auto"), "fit");
  assert.equal(chooseLayout(scene(6, [0.2, 0.21]), "auto", opts), "crop");
  assert.equal(chooseLayout({}, "split"), "split");
});

test("SPLIT: окна по средним центрам двух крупнейших лиц и проекция рамок в обе половины", () => {
  const geometry = { width: 1600, height: 400, keptHeight: 400, chromaX: 1, chromaY: 1 };
  const face = (cx) => ({ cx, bbox: [cx - 0.0625, 0.25, cx + 0.0625, 0.75] });
  const extra = { cx: 0.5, bbox: [0.48, 0.4, 0.52, 0.5] };
  const clip = { frames: { faces: [
    [extra, face(0.8125), face(0.1875)],
    [extra, face(0.375), face(0.625)],
  ] } };
  const windows = splitWindows(clip, geometry, 4);
  assert.deepEqual(windows, [{ w: 450, h: 400, x: 225, y: 0 }, { w: 450, h: 400, x: 925, y: 0 }]);
  assert.deepEqual(splitWindows({}, geometry, 4), [
    { w: 450, h: 400, x: 175, y: 0 }, { w: 450, h: 400, x: 975, y: 0 },
  ]);
  assert.deepEqual(splitHeadBoxes([face(0.71875).bbox, face(0.28125).bbox], windows, geometry), [
    [125 / 450, 0.125, 325 / 450, 0.375],
    [125 / 450, 0.625, 325 / 450, 0.875],
  ]);
});

const sp = (xs, extra = {}) => ({ start: 0, end: 30, frames: { no_face: false, onscreen_text: false, speaker_x: xs, ...extra } });

describe("окно 9:16 за спикером", () => {
  test("windowFrac: доля ширины исходника под окно 9:16", () => {
    assert.equal(windowFrac(16 / 9), 0.316);
    assert.equal(windowFrac(4 / 3), 0.422);
    assert.equal(windowFrac(9 / 16), 1); // вертикальный исходник — окно во всю ширину
  });
  test("speakerCenter: середина размаха центров (все кадры в окне), не центр кадра", () => {
    assert.equal(speakerCenter([0.334, 0.336, 0.398], 16 / 9), 0.366);
  });
  test("speakerCenter: окно не вылезает за край кадра", () => {
    assert.equal(speakerCenter([0.05, 0.08], 16 / 9), 0.158);
    assert.equal(speakerCenter([0.97], 16 / 9), 0.842);
  });
  test("speakerCenter: размах шире окна минус поля — null (спикер ходит, окно его не удержит)", () => {
    assert.equal(speakerCenter([0.867, 0.437, 0.462], 16 / 9), null); // в кадре несколько людей
    assert.equal(speakerCenter([0.2, 0.45], 16 / 9), null); // 0.25 > 0.316 − 2·0.04
  });
  test("speakerCenter: тот же размах в 4:3 помещается (окно шире)", () => {
    assert.equal(speakerCenter([0.2, 0.45], 4 / 3), 0.325);
  });
  test("speakerCenter: пусто или нет массива — null", () => {
    assert.equal(speakerCenter([], 16 / 9), null);
    assert.equal(speakerCenter(undefined, 16 / 9), null);
  });
  test("auto: лицо есть, спикер в окне → crop, окно за ним", () => {
    assert.equal(chooseLayout(sp([0.338, 0.37, 0.222]), "auto", { aspect: 16 / 9 }), "crop");
    assert.equal(cropCenter(sp([0.338, 0.37, 0.222]), 16 / 9), 0.296);
  });
  test("auto: лицо есть, спикер ходит шире окна → fit, а не кроп мимо лица", () => {
    assert.equal(chooseLayout(sp([0.867, 0.437, 0.462]), "auto", { aspect: 16 / 9 }), "fit");
  });
  test("auto: лицо есть, позиции нет (старый segments.json) → прежний центральный кроп", () => {
    assert.equal(chooseLayout(head, "auto", { aspect: 16 / 9 }), "crop");
    assert.equal(cropCenter(head, 16 / 9), null);
  });
  test("cropCenter: без лица позицию не берём — центр", () => {
    assert.equal(cropCenter({ frames: { no_face: true, onscreen_text: false, speaker_x: [0.2] } }, 16 / 9), null);
  });
  test("auto по умолчанию считает исходник 16:9", () => {
    assert.equal(chooseLayout(sp([0.2, 0.45])), "fit");
  });
  test("явный crop при размахе шире окна — центр (null), раскладку не подменяем", () => {
    assert.equal(chooseLayout(sp([0.867, 0.437]), "crop"), "crop");
    assert.equal(cropCenter(sp([0.867, 0.437]), 16 / 9), null);
  });
});

describe("parseAspect — ffprobe width,height,sample_aspect_ratio", () => {
  test("квадратный пиксель", () => {
    assert.equal(parseAspect("1280,720,1:1"), 1280 / 720);
  });
  test("SAR не задан (N/A, 0:1) — пиксель квадратный", () => {
    assert.equal(parseAspect("960,720,N/A\n"), 960 / 720);
    assert.equal(parseAspect("960,720,0:1"), 960 / 720);
  });
  test("анаморф: DAR = w·sarN / (h·sarD)", () => {
    assert.equal(parseAspect("720,576,64:45"), (720 * 64) / (576 * 45));
  });
  test("мусор — ошибка, а не тихие 16:9", () => {
    assert.throws(() => parseAspect(""), /aspect/);
    assert.throws(() => parseAspect("x,y,1:1"), /aspect/);
  });
});

describe("layoutFilter", () => {
  test("следящее окно задаёт линейную координату только в crop и без speakerCuts", () => {
    const follow = [{ t: 0, x: 0.3 }, { t: 2, x: 0.5 }];
    // Подпиксельная камера: растянуть кадр до 1920 по высоте, потом резать окно по целому пикселю выхода без chroma-выравнивания.
    assert.equal(layoutFilter("crop", { follow }),
      "scale=-2:1920:flags=lanczos,crop=1080:1920:x='round(iw*(if(lt(t,2),0.3+(t-0)*0.1,0.5))-ow/2)':y=0:exact=1");
    assert.throws(() => layoutFilter("crop", { follow, speakerCuts: [{ to: 2, crop_x: 0.4 }] }), /follow/);
    assert.throws(() => layoutFilter("fit", { follow }), /follow/);
  });
  test("follow с высотой источника кончается setsar, как у статичного crop (intro-body склеивает только равный SAR)", () => {
    const follow = [{ t: 0, x: 0.3 }, { t: 2, x: 0.5 }];
    assert.equal(layoutFilter("crop", { follow, srcHeight: 720 }),
      layoutFilter("crop", { follow }) + ",setsar=404/405:max=10000");
  });
  test("staticCropSar: ширина окна crop=ih*9/16 округляется и выравнивается по chroma, SAR = окно / (ih*9/16)", () => {
    // 720: окно 405 → 404; 1080: 607.5 → 608; 2160: 1215 → 1214; 768: 432 (чётное, SAR 1)
    assert.equal(staticCropSar(720), "404/405");
    assert.equal(staticCropSar(1080), "1216/1215");
    assert.equal(staticCropSar(2160), "1214/1215");
    assert.equal(staticCropSar(768), "1/1");
    for (const bad of [0, 1, 719.5, NaN, "720", undefined]) assert.throws(() => staticCropSar(bad), RangeError);
  });
  test("crop с центром спикера — окно сдвинуто по x, y=0", () => {
    assert.equal(layoutFilter("crop", { cx: 0.366 }), "crop=ih*9/16:ih:x=iw*0.366-ow/2:y=0,scale=1080:1920");
  });
  test("crop с cx=null — прежний центральный граф", () => {
    assert.equal(layoutFilter("crop", { cx: null }), "crop=ih*9/16:ih,scale=1080:1920");
  });
  test("crop — байт в байт прежний граф станка", () => {
    assert.equal(layoutFilter("crop"), "crop=ih*9/16:ih,scale=1080:1920");
  });
  test("fit — кадр целиком поверх размытого фона 1080×1920, без центрального кропа", () => {
    const g = layoutFilter("fit");
    assert.doesNotMatch(g, /crop=ih\*9\/16/);
    assert.match(g, /^split=2\[/);
    assert.match(g, /scale=1080:-2/);
    assert.match(g, /boxblur=/);
    // слайд ниже центра: хук-титр сверху (до 5 строк, ~200–600 px) не должен наезжать на заголовок слайда
    // субтитры остаются ниже слайда
    assert.match(g, /overlay=\(W-w\)\/2:\(H-h\)\/2\+80$/);
    // фон размывается на копии 270×480 и растягивается обратно: размытие на полных 1080×1920 стоило
    // >10 мин на 7 клипов, на фоне детали не нужны
    assert.match(g, /scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=/);
    assert.match(g, /scale=1080:1920\[lb\]/);
  });
  test("none — без преобразования кадра", () => {
    assert.equal(layoutFilter("none"), "");
  });
  test("auto в фильтр не попадает — его разрешает chooseLayout", () => {
    assert.throws(() => layoutFilter("auto"), /layout/);
  });
});

test("портрет в auto сохраняет кадр при отметках для fit", () => {
  assert.equal(chooseLayout(slide, "auto", { aspect: 9 / 16 }), "none");
  assert.equal(chooseLayout(sp([0.02, 0.98]), "auto", { aspect: 0.6 }), "none");
});
