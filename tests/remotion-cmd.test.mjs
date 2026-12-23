import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { remotionCommand } from "../scripts/lib/remotion.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("remotion без shell", () => {
  test("команда = process.execPath + JS-вход CLI, файл существует", () => {
    const { cmd, args, options } = remotionCommand(join(ROOT, "promo"), ["render", "Promo", "C:/path with space/o.mp4"]);
    assert.equal(cmd, process.execPath);
    assert.ok(existsSync(args[0]), `нет ${args[0]}`);
    assert.match(args[0], /@remotion[\\/]cli[\\/]remotion-cli\.js$/);
    assert.deepEqual(args.slice(1), ["render", "Promo", "C:/path with space/o.mp4"]);
    assert.equal(options.shell, undefined);
    assert.equal(options.cwd, join(ROOT, "promo"));
  });
});
