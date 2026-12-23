import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseHookTop, outputHeadBoxes } from "../scripts/lib/hook-place.mjs";

test("хук сохраняет прежний отступ при равенстве и без рамок", () => {
  assert.equal(chooseHookTop([], 100), 200);
  assert.equal(chooseHookTop([[0, 0.5, 1, 0.6]], 100), 200);
});

test("хук уходит с лица и не входит в зону субтитров", () => {
  const top = chooseHookTop([[0.3, 0, 0.7, 0.4]], 100, { subtitleTop: 0.5 });
  assert.ok(top >= 768 && top + 100 <= 960, top);
});

test("рамки отображаются через кроп полосы, окно спикера и fit", () => {
  const box = [[0.25, 0.2, 0.5, 0.4]];
  assert.deepEqual(outputHeadBoxes(box, { layout: "none", width: 640, height: 360, keptHeight: 288 }),
    [[0.25, 0.25, 0.5, 0.5]]);
  assert.deepEqual(outputHeadBoxes(box, { layout: "crop", cx: 0.4, width: 640, height: 360, keptHeight: 288 }),
    [[0, 0.25, 0.9012, 0.5]]);
  assert.deepEqual(outputHeadBoxes(box, { layout: "fit", width: 640, height: 360, keptHeight: 360 }),
    [[0.25, 0.4467, 0.5, 0.51]]);
});

test("fit отсекает часть рамки за срезом и исключает полностью срезанную рамку", () => {
  assert.deepEqual(outputHeadBoxes([[0.25, 0.4, 0.5, 1], [0.25, 0.85, 0.5, 1]],
    { layout: "fit", width: 640, height: 360, keptHeight: 288 }),
    [[0.25, 0.5411, 0.5, 0.6677]]);
});
