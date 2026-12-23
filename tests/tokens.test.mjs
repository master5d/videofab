import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { COLORS, assColor, rgba, cssVars } from "../scripts/lib/tokens.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = (p) => readFileSync(join(ROOT, p), "utf8");
const HEX = /#[0-9a-f]{6}\b/gi;

describe("один источник цветов", () => {

  test("ASS-цвет выводится из hex (AABBGGRR)", () => {
    assert.equal(assColor("#FF6B5B"), "&H005B6BFF");
    assert.equal(assColor(COLORS.accent), "&H005B6BFF");
  });

  test("rgba выводится из hex", () => {
    assert.equal(rgba("#1B1A1F", 0.5), "rgba(27, 26, 31, 0.5)");
  });

  test("CSS-переменные смотровой — из канона", () => {
    const css = cssVars();
    assert.match(css, /--acc:#ff6b5b/);
    assert.match(css, /--bg:#1b1a1f/);
  });

  test("поверхности страницы сравнения экспортируются из палитры", () => {
    assert.equal(COLORS.surfaceRaised, "#2d2a33");
    assert.equal(COLORS.stage, "#141317");
    assert.ok(cssVars().split(";").includes(`--raised:${COLORS.surfaceRaised}`));
    assert.ok(cssVars().split(";").includes(`--stage:${COLORS.stage}`));
  });

  test("потребители не держат своих hex-литералов", () => {
    for (const p of ["promo/src/tokens.ts", "promo/src/Composition.tsx", "scripts/review-server.mjs", "scripts/cut.mjs"]) {
      const hexes = src(p).replace(/\/\/[^\n]*/g, "").match(HEX) ?? [];
      assert.deepEqual(hexes.filter((h) => h.toLowerCase() !== "#000000"), [], `${p}: hex мимо токенов: ${hexes}`);
    }
    assert.doesNotMatch(src("scripts/cut.mjs"), /&H005B6BFF/); // чёрные &H00000000 обводки — не бренд
    assert.match(src("promo/src/tokens.ts"), /design\/tokens\.json/);
  });
});
