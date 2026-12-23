import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildClipSidecar, writeSidecar, readSidecar, updateSidecar, assertSidecar } from "../scripts/lib/sidecar.mjs";
import { SchemaError, check } from "../scripts/lib/schema.mjs";

const LOUDNESS = { target_lufs: -14, source_lufs: -41.2, lufs: -14.1, true_peak: -1.4, mode: "linear" };
const CLIP = { start: 1, end: 5, title: "тон", hook: "крючок", description: "суть", tags: ["a", "b"], score: 90 };

const follow = { detector: "file", fps: 5, samples: 20, found: 19, knots: [{ t: 0, x: 0.5 }],
  dead_zone: 0.035, max_speed: 0.12, travel: 0, max_dev: 0 };
test("sidecar хранит траекторию вместо статичного центра", () => {
  const side = buildClipSidecar({ clip: CLIP, source: "src.mp4", layout: "crop", cropX: 0.4, follow, loudness: LOUDNESS });
  assert.deepEqual(assertSidecar(side, { kind: "clip" }).follow, follow);
  assert.ok(!("crop_x" in side));
});
test("схема проверяет координаты, частоту, число узлов и состав follow", () => {
  for (const change of [
    { knots: [{ t: -1, x: 0.5 }] }, { knots: [{ t: 0, x: 1.1 }] }, { knots: [{ t: 0, x: -0.1 }] },
    { knots: [] }, { knots: Array(81).fill({ t: 0, x: 0.5 }) }, { fps: 0.9 }, { tol: 0.003 },
    // скорость узла (кубический Эрмит) — число в пределах ±1 ширины/с; чужие поля узла по-прежнему отвергаются
    { knots: [{ t: 0, x: 0.5, v: 1.5 }] }, { knots: [{ t: 0, x: 0.5, v: -1.5 }] }, { knots: [{ t: 0, x: 0.5, v: "0" }] },
    { knots: [{ t: 0, x: 0.5, w: 0 }] },
  ]) {
    assert.throws(() => assertSidecar({ synthetic: false, follow: { ...follow, ...change } }), SchemaError);
  }
});
test("узлы со скоростью v и без неё (прежние sidecar) проходят схему и сохраняются как есть", () => {
  const knots = [{ t: 0, x: 0.4, v: 0 }, { t: 1.5, x: 0.45, v: 0.02 }, { t: 3, x: 0.46, v: -0.01 }];
  assert.deepEqual(assertSidecar({ synthetic: false, follow: { ...follow, knots } }).follow.knots, knots);
  const old = [{ t: 0, x: 0.4 }, { t: 3, x: 0.46 }];
  assert.deepEqual(assertSidecar({ synthetic: false, follow: { ...follow, knots: old } }).follow.knots, old);
});

describe("buildClipSidecar: формат cut прежний, поле в поле", () => {
  test("полный клип: те же поля, тот же порядок, synthetic:false, источник — абсолютный путь", () => {
    const sc = buildClipSidecar({ clip: CLIP, source: "src.mp4", layout: "crop", cropX: 0.4, loudness: LOUDNESS });
    assert.deepEqual(sc, {
      title: "тон", hook: "крючок", description: "суть", tags: ["a", "b"], score: 90, start: 1, end: 5,
      source: resolve("src.mp4"), synthetic: false, layout: "crop", crop_x: 0.4, loudness: LOUDNESS,
    });
    assert.deepEqual(Object.keys(sc), ["title", "hook", "description", "tags", "score", "start", "end", "source", "synthetic", "layout", "crop_x", "loudness"]);
  });

  test("пустой клип: тексты — пустые строки, tags — [], score — null; без позиции спикера нет crop_x", () => {
    const sc = buildClipSidecar({ clip: { start: 0, end: 20 }, source: "/x/s.mp4", layout: "fit", cropX: null, loudness: { target_lufs: -14, skipped: "no_audio" } });
    assert.deepEqual(sc, {
      title: "", hook: "", description: "", tags: [], score: null, start: 0, end: 20, source: resolve("/x/s.mp4"), synthetic: false,
      layout: "fit", loudness: { target_lufs: -14, skipped: "no_audio" },
    });
    assert.ok(!("crop_x" in sc));
  });

  test("title/hook/description null (куратор не дал) — пустые строки, как и прежде", () => {
    const sc = buildClipSidecar({ clip: { start: 0, end: 20, title: null, hook: null, description: null, tags: null }, source: "s.mp4", layout: "none", loudness: LOUDNESS });
    assert.deepEqual([sc.title, sc.hook, sc.description, sc.tags], ["", "", "", []]);
  });

  test("любой клип, прошедший схему segments, даёт sidecar, прошедший схему (две схемы согласованы)", () => {
    const clips = [
      { start: 0, end: 20 }, CLIP, { ...CLIP, score: null }, { ...CLIP, title: null, tags: [] },
      { ...CLIP, frames: { no_face: false, onscreen_text: false, speaker_x: [0.5], looked: 3, of: 3 }, mid_start: null, start_curated: 0.5 },
    ];
    for (const c of clips) {
      assert.deepEqual(check("segments", { clips: [c] }), [], JSON.stringify(c));
      const sc = buildClipSidecar({ clip: c, source: "s.mp4", layout: "crop", cropX: 0.5, loudness: LOUDNESS });
      assert.deepEqual(check("sidecar", sc, { def: "clip" }), [], JSON.stringify(sc));
    }
  });
});

describe("дверь: запись и чтение по схеме", () => {
  let dir;
  before(() => { dir = mkdtempSync(join(tmpdir(), "vf-sidecar-")); });
  after(() => rmSync(dir, { recursive: true, force: true }));
  const good = () => buildClipSidecar({ clip: CLIP, source: "s.mp4", layout: "crop", cropX: 0.4, loudness: LOUDNESS });
  const names = () => readdirSync(dir).sort();

  test("sidecar переносит вид и источник прав, дата остаётся только в rights.json", () => {
    const file = join(dir, "rights-clip.json");
    const rights = { rights: "public-domain", rights_source: "https://example.test/film", rights_checked: "2026-11-29" };
    const sc = buildClipSidecar({ clip: CLIP, source: "s.mp4", layout: "crop", loudness: LOUDNESS, rights });
    writeSidecar(file, sc, { kind: "clip" });
    assert.deepEqual(readSidecar(file, { kind: "clip" }), {
      ...buildClipSidecar({ clip: CLIP, source: "s.mp4", layout: "crop", loudness: LOUDNESS }),
      rights: rights.rights, rights_source: rights.rights_source,
    });
  });

  test("поля прав проверяются схемой ядра и клипа", () => {
    for (const kind of ["core", "clip"]) {
      assertSidecar({ ...good(), rights: "own", rights_source: null }, { kind });
      assert.throws(() => assertSidecar({ ...good(), rights: "unknown" }, { kind }), /\/rights\b/);
      assert.throws(() => assertSidecar({ ...good(), rights_source: 42 }, { kind }), /\/rights_source\b/);
    }
  });

  test("writeSidecar кладёт JSON с отступом в 2 пробела и не оставляет временных файлов", () => {
    const f = join(dir, "clip-01.json");
    writeSidecar(f, good(), { kind: "clip" });
    assert.equal(readFileSync(f, "utf8"), JSON.stringify(good(), null, 2));
    assert.deepEqual(names().filter((n) => /\.tmp$|\.lock/.test(n)), []);
  });

  test("негодный sidecar — SchemaError с кодом 2, файла нет, а прежний на месте нетронут", () => {
    const fresh = join(dir, "fresh.json");
    const bad = { ...good(), synthetic: "false" };
    assert.throws(() => writeSidecar(fresh, bad, { kind: "clip" }), (e) => e instanceof SchemaError && e.exitCode === 2 && /\/synthetic/.test(e.message) && e.message.includes(fresh));
    assert.ok(!existsSync(fresh), "негодный sidecar лёг на диск");

    const old = join(dir, "old.json");
    writeSidecar(old, good(), { kind: "clip" });
    const before = readFileSync(old, "utf8");
    assert.throws(() => writeSidecar(old, { title: "без synthetic" }), SchemaError);
    assert.equal(readFileSync(old, "utf8"), before, "прежний sidecar затёрт негодным");
  });

  test("вид clip требует поля cut; ядро (для других станций) — только synthetic", () => {
    const f = join(dir, "other.json");
    const { start, ...noStart } = good();
    assert.throws(() => writeSidecar(f, noStart, { kind: "clip" }), /\/start/);
    writeSidecar(f, { kind: "promo", engine: "remotion", synthetic: true });
    assert.equal(JSON.parse(readFileSync(f, "utf8")).kind, "promo", "чужие поля дверь не режет");
  });

  test("NaN в громкости — отказ, а не «null» в файле", () => {
    const sc = { ...good(), loudness: { ...LOUDNESS, lufs: Number.NaN } };
    assert.throws(() => assertSidecar(sc, { kind: "clip", what: "sidecar clip-01" }), /sidecar clip-01.*\/loudness\/lufs/);
  });

  test("readSidecar: годный читается, не JSON и не по схеме — SchemaError", () => {
    const f = join(dir, "r.json");
    writeSidecar(f, good(), { kind: "clip" });
    assert.deepEqual(readSidecar(f, { kind: "clip" }), good());
    const junk = join(dir, "junk.json");
    writeFileSync(junk, "{ not json");
    assert.throws(() => readSidecar(junk), (e) => e instanceof SchemaError && e.message.includes(junk));
    const wrong = join(dir, "wrong.json");
    writeFileSync(wrong, JSON.stringify({ title: "t" }));
    assert.throws(() => readSidecar(wrong), /\/synthetic/);
  });

  test("updateSidecar: поля дописываются поверх прочитанного, итог проверяется; негодная правка файл не трогает", () => {
    const f = join(dir, "u.json");
    writeSidecar(f, good(), { kind: "clip" });
    updateSidecar(f, { order_id: "ord-1", reviewed_by_owner: true }, { kind: "clip" });
    const now = JSON.parse(readFileSync(f, "utf8"));
    assert.equal(now.order_id, "ord-1");
    assert.equal(now.title, "тон", "прежние поля на месте");

    const before = readFileSync(f, "utf8");
    assert.throws(() => updateSidecar(f, { synthetic: "no" }, { kind: "clip" }), /\/synthetic/);
    assert.equal(readFileSync(f, "utf8"), before);

    updateSidecar(f, (sc) => ({ ...sc, score: 55 }), { kind: "clip" });
    assert.equal(JSON.parse(readFileSync(f, "utf8")).score, 55);
    assert.deepEqual(names().filter((n) => /\.tmp$|\.lock/.test(n)), [], "следы записи под замком убраны");
  });
});

test("метки клипа проходят обе схемы и отсутствуют без параметров", () => {
  const args = { clip: CLIP, source: "source.mp4", layout: "none", loudness: LOUDNESS };
  const plain = buildClipSidecar(args);
  const labeled = buildClipSidecar({ ...args, cta: "Вопрос?", ctaType: "question", sourceUnit: "Урок 3" });
  for (const field of ["cta_type", "source_unit"]) assert.equal(Object.hasOwn(plain, field), false);
  assert.equal(labeled.cta_type, "question");
  assert.equal(labeled.source_unit, "Урок 3");
  for (const kind of ["core", "clip"]) {
    assert.equal(assertSidecar(labeled, { kind }), labeled);
    for (const [field, value] of [["cta_type", "other"], ["source_unit", ""], ["source_unit", "а".repeat(121)]]) {
      assert.throws(() => assertSidecar({ ...labeled, [field]: value }, { kind }), {
        exitCode: 2, message: new RegExp(field),
      });
    }
  }
});

test("sidecar проверяет факты пересборки и атомарно дописывает предложение", t => {
  const dir = mkdtempSync(join(tmpdir(), "vf-repack-side-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "clip-01.json");
  const facts = { removed_s: 1, seams: 2, zoom: { base: 1.06, seam: 0.04 }, vignette: true, titles: [] };
  const suggestion = { ...facts, file: "clip-01-v2.mp4", sha256: "a".repeat(64), at: new Date(0).toISOString() };
  writeSidecar(file, { synthetic: false });
  updateSidecar(file, { pro_suggested: suggestion });
  assert.deepEqual(readSidecar(file).pro_suggested, suggestion);
  assertSidecar({ synthetic: false, repacked: facts });
  for (const patch of [{ removed_s: -1 }, { file: "../other.mp4" }, { sha256: "a" }]) {
    assert.throws(() => updateSidecar(file, { pro_suggested: { ...suggestion, ...patch } }), SchemaError);
  }
  assert.deepEqual(readSidecar(file).pro_suggested, suggestion);
  assert.throws(() => assertSidecar({ synthetic: false, repacked: { ...facts, removed_s: -1 } }), SchemaError);
});
