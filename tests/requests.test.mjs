import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { applyRequest } from "../scripts/lib/requests.mjs";
import { addNote, addNotes, readNotes, updateAgentRequest } from "../scripts/lib/verdicts.mjs";
import { planClipVersion, writeClipVersion } from "../scripts/lib/clip-versions.mjs";
import { clipFingerprint, selectApproved } from "../scripts/lib/select.mjs";
import { sidecarPath, writeSidecar } from "../scripts/lib/sidecar.mjs";
import { assertBytesEqual } from "./helpers/bytes.mjs";

const clip = "clip-01";
const shift = { id: "r1", move: "shift_start", at: { t: 0 }, args: { by: -2 }, not_asked: ["layout", "hook"], status: "open" };
const tighten = { ...shift, move: "tighten_pauses", at: { from: 3, to: 8 }, args: {}, not_asked: ["bounds", "layout", "captions"] };
const loudness = { ...shift, move: "fix_loudness", at: { whole: true }, args: {} };

function fixture(t, request, extra = {}, extraRequests = []) {
  const runDir = mkdtempSync(join(tmpdir(), "vf-requests-"));
  t.after(() => rmSync(runDir, { recursive: true, force: true }));
  const dir = join(runDir, "clips");
  mkdirSync(dir);
  const mp4 = join(dir, "clip-01.mp4");
  const side = { synthetic: false, source: join(runDir, "source.mp4"), start: 10, end: 40, layout: "fit", hook: "hook", ...extra };
  writeFileSync(mp4, "original");
  writeSidecar(sidecarPath(mp4), side);
  const segments = [{ start: 10, end: 40, score: 80 }];
  writeFileSync(join(runDir, "segments.json"), JSON.stringify({ clips: segments }));
  const vFile = join(runDir, "verdicts.json");
  addNote(vFile, clip, { text: "нужна правка", requests: [request, ...extraRequests] });
  return {
    runDir, dir, mp4, side, vFile, segments,
    read: () => readNotes(vFile, clip)[0].requests[0],
    apply: (deps, requestId = "r1") => applyRequest({ runDir, clip, noteIndex: 0, requestId }, deps),
    render: (change, bytes = "edited") => {
      const part = join(dir, "test.part.mp4");
      writeFileSync(part, bytes);
      return writeClipVersion(planClipVersion(dir, clip), { part, sidecar: { ...side, ...change } });
    },
  };
}

test("закрытый список, область, аргументы и защищённые аспекты проверяются при записи", (t) => {
  const f = fixture(t, shift);
  for (const change of [
    { move: "invent" }, { at: { from: 0, to: 1 } }, { args: {} },
    { args: { by: -2, extra: true } }, { not_asked: [] }, { not_asked: ["bounds"] },
    { status: "closed" },
  ]) assert.throws(() => addNote(f.vFile, clip, { text: "x", requests: [{ ...shift, ...change }] }), { exitCode: 2 });
  assert.equal(readNotes(f.vFile, clip).length, 1);
  assert.throws(() => updateAgentRequest(f.vFile, clip, 0, shift, { ...shift, status: "closed" }), { exitCode: 2 });
  assert.equal(f.read().status, "open");
});

test("зелёная проверка до правки возвращает 2 и не вызывает станцию", (t) => {
  const f = fixture(t, { ...shift, args: { by: 0.05 } });
  const before = readFileSync(f.vFile, "utf8");
  assert.throws(() => f.apply({ runStation: () => assert.fail("станция вызвана") }), { exitCode: 2 });
  assert.equal(readFileSync(f.vFile, "utf8"), before);
});

test("после красной проверки создаётся соседняя версия, вердикт остаётся на выбранных байтах", (t) => {
  const f = fixture(t, shift);
  const v1 = { verdict: "approve", ...clipFingerprint(f.mp4, f.side, { version: 1 }) };
  const result = f.apply({ runStation: (file, args) => {
    assert.equal(file, "scripts/cut.mjs");
    assert.deepEqual(args, [join(f.runDir, "segments.json"), f.side.source, "--only", "01", "--new-version", "--start", "8"]);
    assert.equal(f.read().base.sha256, v1.sha256);
    f.render({ start: 8 });
  } });
  assert.equal(result.code, 0);
  assert.match(result.warnings.join(" "), /не проверено: граница по транскрипту/);
  assert.equal(readFileSync(f.mp4, "utf8"), "original");
  assert.deepEqual(f.read().result, { before: "fail", after: "pass", version: 2 });
  const v2 = { verdict: "approve", ...clipFingerprint(join(f.dir, "clip-01-v2.mp4"), { start: 8, end: 40 }, { version: 2 }) };
  const select = (entry) => selectApproved({ runDir: f.runDir, clips: f.segments, verdicts: { [clip]: entry } });
  assert.equal(select(v1).publish[0].mp4, f.mp4);
  assert.equal(select(v2).publish[0].mp4, join(f.dir, "clip-01-v2.mp4"));
  assert.equal(select({ ...v2, sha256: v1.sha256 }).publish.length, 0);
});

test("изменение защищённых фактов сохраняет новую версию для разбора и оставляет просьбу открытой", (t) => {
  const f = fixture(t, shift);
  assert.throws(() => f.apply({ runStation: () => f.render({ start: 8, layout: "none" }) }), { exitCode: 1 });
  assert.equal(f.read().status, "open");
  assert.equal(readFileSync(join(f.dir, "clip-01-v2.mp4"), "utf8"), "edited");
  assert.equal(f.read().base.version, 1);
  assert.throws(() => f.apply({ runStation: () => assert.fail("станция вызвана") }),
    { exitCode: 2, message: /основа просьбы уже не последняя версия/ });
});

test("клип на подпись возвращает 4 и хранит отпечаток основы и номер новой версии", (t) => {
  const f = fixture(t, tighten);
  const result = f.apply({ runStation: (file, args) => {
    assert.equal(file, "scripts/jumpcut.mjs");
    assert.deepEqual(args, [f.mp4, "--new-version", "--from", "3", "--to", "8"]);
    f.render({ tightened: { from: 3, to: 8, removed_s: 1 } });
  } });
  assert.equal(result.code, 4);
  assert.equal(f.read().status, "addressed");
  assert.deepEqual(f.read().result, { before: "fail", after: "awaiting_owner", version: 2 });
  assert.throws(() => updateAgentRequest(f.vFile, clip, 0, f.read(), { ...f.read(), status: "closed" }), { exitCode: 2 });
  assert.equal(f.read().status, "addressed");
});

test("одинаковый sha256 при сравнении для владельца оставляет просьбу открытой", (t) => {
  const f = fixture(t, tighten);
  assert.throws(() => f.apply({ runStation: () => f.render({}, "original") }), { exitCode: 1 });
  assert.equal(f.read().status, "open");
});

for (const { name, side, measure, error } of [
  { name: "громкость в допуске", measure: () => ({ i: -14 }), error: { exitCode: 2, message: /уже зелёная/ } },
  ...["ffmpeg", "ffprobe"].map((tool) => ({
    name: `нет ${tool}`,
    measure: () => { throw Error(`${tool} отсутствует`); },
    error: { exitCode: 3, message: new RegExp(tool) },
  })),
  {
    name: "loudness.skipped",
    side: { loudness: { target_lufs: -14, skipped: "no_audio" } },
    measure: () => assert.fail("замер вызван"),
    error: { exitCode: 2, message: /loudness\.skipped/ },
  },
]) {
  test(`отказ до рендера сохраняет verdicts.json: ${name}`, (t) => {
    const f = fixture(t, loudness, side);
    const before = readFileSync(f.vFile, "utf8");
    assert.throws(() => f.apply({ runStation: () => assert.fail("станция вызвана"), measure }), error);
    assert.equal(readFileSync(f.vFile, "utf8"), before);
  });
}

test("shift_end и reframe передают аргументы станции и проверяют sidecar результата", (t) => {
  for (const [request, args, change] of [
    [{ ...shift, move: "shift_end" }, ["--end", "38"], { end: 38 }],
    [{ ...shift, move: "reframe", at: { whole: true }, args: { layout: "crop", crop_x: 0.4 }, not_asked: ["bounds"] },
      ["--layout", "crop", "--crop-x", "0.4"], { layout: "crop", crop_x: 0.408 }],
  ]) {
    const f = fixture(t, request);
    assert.equal(f.apply({ runStation: (file, argv) => {
      assert.equal(file, "scripts/cut.mjs");
      assert.deepEqual(argv.slice(5), args);
      f.render(change);
    } }).code, 0);
  }
});

test("fix_loudness замеряет заново обе версии и адресует отклонение от цели", (t) => {
  const f = fixture(t, loudness);
  const measured = [];
  const result = f.apply({
    runStation: (file, argv) => {
      assert.equal(file, "scripts/cut.mjs");
      assert.equal(argv.at(-1), "--new-version");
      f.render({});
    },
    measure: (file, { target }) => {
      measured.push(file);
      return { i: file === f.mp4 ? target.I - target.tolerance - 4 : target.I };
    },
  });
  assert.deepEqual(measured, [f.mp4, join(f.dir, "clip-01-v2.mp4")]);
  assert.equal(result.code, 0);
  assert.equal(f.read().result.after, "pass");
});

test("предыдущая открытая просьба блокирует замер и рендер", (t) => {
  const f = fixture(t, shift, {}, [{ ...loudness, id: "r2" }]);
  const before = readFileSync(f.vFile, "utf8");
  assert.throws(() => f.apply({
    measure: () => assert.fail("замер вызван"),
    runStation: () => assert.fail("станция вызвана"),
  }, "r2"), { exitCode: 2, message: /сначала обработайте предыдущую открытую просьбу/ });
  assert.equal(readFileSync(f.vFile, "utf8"), before);
});

for (const { field, text, change, warning } of [
  { field: "start", text: "продолжение, дальше", change: { start: 8 }, warning: "mid_start" },
  { field: "end", text: "продолжение, дальше", change: { end: 38 }, warning: "mid_end" },
  { field: "start", text: "Конец.", change: { start: 8 } },
]) {
  test(`граница ${field} по транскрипту: ${warning ?? "чистая"}`, (t) => {
    const f = fixture(t, { ...shift, move: `shift_${field}` });
    const segments = [{ start: 0, end: 8, text }, { start: 8, end: 45, text: "Новая фраза, продолжение" }];
    writeFileSync(join(f.runDir, "transcript.json"), JSON.stringify({ segments }));
    const result = f.apply({ runStation: () => f.render(change) });
    assert.equal(result.code, 0);
    assert.deepEqual(result.warnings, warning ? [`${warning}: граница может быть внутри фразы`] : []);
  });
}

test("громкость вне допуска после рендера оставляет просьбу открытой", (t) => {
  const f = fixture(t, loudness);
  assert.throws(() => f.apply({
    runStation: () => f.render({}),
    measure: (_path, { target }) => ({ i: target.I - target.tolerance - 4 }),
  }), { exitCode: 1, message: /проверка новой версии/ });
  assert.equal(f.read().status, "open");
  assert.equal(readFileSync(join(f.dir, "clip-01-v2.mp4"), "utf8"), "edited");
});

test("reframe с совпадающими layout и crop_x отклоняется до рендера", (t) => {
  const args = { layout: "crop", crop_x: 0.4 };
  const f = fixture(t, { ...shift, move: "reframe", at: { whole: true }, args, not_asked: ["bounds"] }, args);
  assert.throws(() => f.apply({ runStation: () => assert.fail("станция вызвана") }),
    { exitCode: 2, message: /проверка reframe уже зелёная/ });
});

test("пустой VF_AUDIO_CONFIG использует штатную цель", (t) => {
  const prior = process.env.VF_AUDIO_CONFIG;
  t.after(() => {
    if (prior === undefined) delete process.env.VF_AUDIO_CONFIG;
    else process.env.VF_AUDIO_CONFIG = prior;
  });
  process.env.VF_AUDIO_CONFIG = "";
  const f = fixture(t, loudness);
  assert.throws(() => f.apply({
    measure: (_path, { target }) => {
      assert.equal(target.I, -14);
      return { i: -14 };
    },
    runStation: () => assert.fail("станция вызвана"),
  }), { exitCode: 2, message: /проверка fix_loudness уже зелёная/ });
});

test("импорт просьб не требует файла review-moves.json", () => {
  const moduleUrl = new URL("../scripts/lib/requests.mjs", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const read = fs.readFileSync;
    fs.readFileSync = (file, ...args) => {
      if (String(file).endsWith("review-moves.json")) throw Object.assign(Error("конфиг отсутствует"), { code: "ENOENT" });
      return read(file, ...args);
    };
    syncBuiltinESMExports();
    await import(${JSON.stringify(moduleUrl)});
  `], { encoding: "utf8", timeout: 10_000 });
  assert.equal(child.status, 0, child.error?.message ?? child.stderr);
});

test("агентские пути сохраняют замечание и просьбу без подписи владельца", (t) => {
  for (const outcome of ["pass", "fail", "station-error"]) {
    const f = fixture(t, shift);
    const closed = { by: "owner", at: new Date().toISOString() };
    for (const note of [{ text: "x", closed }, { text: "x", requests: [{ ...shift, closed }] }]) {
      assert.throws(() => addNote(f.vFile, clip, note), { exitCode: 2 });
      assert.throws(() => addNotes(f.vFile, clip, [note]), { exitCode: 2 });
    }
    assert.throws(() => updateAgentRequest(f.vFile, clip, 0, shift, { status: "closed", closed }), { exitCode: 2 });
    const apply = () => f.apply({ runStation: () => {
      if (outcome === "station-error") throw Error("ошибка станции");
      f.render({ start: outcome === "pass" ? 8 : 9 });
    } });
    if (outcome === "pass") assert.equal(apply().code, 0);
    else assert.throws(apply, outcome === "fail" ? /проверка новой версии/ : /ошибка станции/);
    const [note] = readNotes(f.vFile, clip);
    assert.equal(note.closed, undefined);
    assert.equal(note.requests[0].closed, undefined);
    assert.equal(note.requests[0].status, outcome === "pass" ? "addressed" : "open");
  }
});

test("явная v1 требует полного отпечатка, исторический approve без version читается", (t) => {
  const f = fixture(t, shift);
  const fp = clipFingerprint(f.mp4, f.side, { version: 1 });
  const select = (fields) => {
    writeFileSync(f.vFile, JSON.stringify({ clips: { [clip]: { verdict: "approve", ...fields } } }));
    return selectApproved({ runDir: f.runDir, clips: f.segments, verdicts: JSON.parse(readFileSync(f.vFile, "utf8")).clips });
  };
  for (const key of ["sha256", "start", "end"]) {
    const r = select({ ...fp, [key]: null });
    assert.equal(r.publish.length, 0, key);
    assert.match(r.skipped[0].why, /нет отпечатка версии/);
  }
  assert.equal(select({ size: 8, start: 10, end: 40 }).publish[0].mp4, f.mp4);
});

test("неполная addressed-просьба сообщает причину до повторного рендера", (t) => {
  const f = fixture(t, shift);
  f.apply({ runStation: () => f.render({ start: 8 }) });
  const doc = JSON.parse(readFileSync(f.vFile, "utf8"));
  delete doc.notes[clip][0].result_sha256;
  const before = Buffer.from(JSON.stringify(doc));
  writeFileSync(f.vFile, before);
  assert.throws(() => f.apply({ runStation: () => assert.fail("повторный рендер") }),
    { exitCode: 2, message: /запись просьбы неполная: результат без отпечатка — создайте просьбу заново/ });
  assertBytesEqual(readFileSync(f.vFile), before);
});

test("ходы cut поверх укороченной версии отказывают до проверки и рендера", (t) => {
  const reframe = { ...shift, move: "reframe", at: { whole: true }, args: { layout: "none" }, not_asked: ["pace"] };
  for (const request of [shift, { ...shift, move: "shift_end" }, loudness, reframe]) {
    const f = fixture(t, request, { tightened: { from: 0, to: 4, removed_s: 1 } });
    assert.throws(() => f.apply({ runStation: () => assert.fail("рендер вызван"), measure: () => assert.fail("замер вызван") }),
      { exitCode: 2, message: /пересборка станцией cut вернула бы паузы/ });
    assert.deepEqual(f.read(), request);
  }
});

test("просьба принимает v3 от v1 после оборванной v2", (t) => {
  const f = fixture(t, shift);
  writeFileSync(join(f.dir, "clip-01-v2.json"), "след обрыва");
  assert.equal(f.apply({ runStation: () => f.render({ start: 8 }) }).request.result.version, 3);
});

test("tighten_pauses называет успешный поиск без пауз, просьба остаётся открытой", (t) => {
  const f = fixture(t, tighten);
  assert.throws(() => f.apply({ runStation: () => {} }), { exitCode: 1, message: /вырезать нечего/ });
  assert.equal(f.read().status, "open");
});
