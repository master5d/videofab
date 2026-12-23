// need-tool.test.mjs — пропуск без инструмента виден, а под VF_REQUIRE_TOOLS=1 это провал.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasTool, needTool, firstTool, needFaceDetector } from "./helpers/need-tool.mjs";

const NOPE = "vf-no-such-tool-7f3a";

describe("needTool — пропуск или провал", () => {
  test("инструмента нет — строка причины для skip", () => {
    assert.equal(hasTool(NOPE), false);
    assert.match(needTool(NOPE, ["-version"], { env: {} }), /нет vf-no-such-tool-7f3a/);
  });

  test("VF_REQUIRE_TOOLS=1 — отсутствие бросает, а не пропускает", () => {
    assert.throws(() => needTool(NOPE, ["-version"], { env: { VF_REQUIRE_TOOLS: "1" } }), /VF_REQUIRE_TOOLS=1/);
  });

  test("инструмент есть — false, тест идёт (node отвечает всегда)", () => {
    assert.equal(needTool(process.execPath, ["--version"], { env: { VF_REQUIRE_TOOLS: "1" } }), false);
  });

  test("firstTool: первый отвечающий или null", () => {
    assert.equal(firstTool([NOPE, process.execPath]), process.execPath);
    assert.equal(firstTool([NOPE]), null);
  });
});

test("needFaceDetector различает отсутствие, подмену и настоящий детектор", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vf-need-face-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stderr = t.mock.method(console, "error", () => {});
  const env = { VF_FACE_HOME: dir };
  assert.match(needFaceDetector({ env }), /детектор лиц.*python/i);
  assert.match(stderr.mock.calls[0].arguments[0], /^НЕ ПРОВЕРЕНО: детектор лиц/);
  assert.throws(() => needFaceDetector({ env: { ...env, VF_REQUIRE_TOOLS: "1" } }), /VF_REQUIRE_TOOLS=1.*python/i);
  const file = join(dir, "track.json");
  writeFileSync(file, "{}");
  assert.match(needFaceDetector({ env: { ...env, VF_FACE_TRACK_FILE: file } }), /детектор подменён VF_FACE_TRACK_FILE/);
  assert.throws(() => needFaceDetector({ env: { VF_FACE_TRACK_FILE: file, VF_REQUIRE_TOOLS: "1" } }), /детектор подменён/);
});

const realDetector = needFaceDetector();
test("needFaceDetector с настоящим детектором возвращает false", { skip: realDetector }, () => {
  assert.equal(needFaceDetector(), false);
});
