// entrypoints.test.mjs — гварды на класс «модуль ломается при загрузке/на боевом пути».
//
// Что ловится: top-level await останавливает выполнение тела модуля, и любые `const` ниже него остаются
// неинициализированными, пока команда работает (ReferenceError из-за temporal dead zone). Юнит-тесты этого
// не видят: они импортируют lib, а не точки входа.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPTS = join(ROOT, "scripts");
const entrypoints = readdirSync(SCRIPTS).filter((f) => f.endsWith(".mjs"));

// review-server.mjs — демон: слушает порт и не выходит, запускать его в тестах нельзя
const DAEMONS = new Set(["review-server.mjs"]);

const LEDGER = join(ROOT, "data", "publish-ledger.json");
const ledgerSnapshot = () => {
  try { return readFileSync(LEDGER, "utf8"); } catch { return null; }
};

describe("точки входа грузятся без ReferenceError", () => {
  for (const f of entrypoints.filter((f) => !DAEMONS.has(f))) {
    test(`${f} — внятный отказ, а не поломка модуля`, () => {
      const before = ledgerSnapshot();
      const r = spawnSync(process.execPath, [join("scripts", f)], {
        cwd: ROOT, encoding: "utf8", timeout: 30_000,
        env: { ...process.env, GATEWAY_API_KEY: "" },
      });

      // гвард на этот самый регресс: смок не имеет права трогать боевой леджер
      assert.equal(ledgerSnapshot(), before, `${f} изменил data/publish-ledger.json — смок лезет в живой API`);
      const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
      assert.doesNotMatch(out, /ReferenceError|is not defined|before initialization/,
        `модуль не догружается:\n${out.slice(0, 400)}`);
      assert.doesNotMatch(out, /TypeError: Cannot read/, `падение на загрузке:\n${out.slice(0, 400)}`);
      assert.equal(r.status, 2, `ожидался отказ использования rc=2:\n${out.slice(0, 400)}`);
      assert.match(out, /usage:/, `нет usage в отказе:\n${out.slice(0, 400)}`);
      assert.doesNotMatch(out, /^\s+at /m, `стек вместо отказа:\n${out.slice(0, 400)}`);
    });
  }
});

