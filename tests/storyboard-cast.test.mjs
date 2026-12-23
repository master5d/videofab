// storyboard-cast.test.mjs — правило линта «паспорт персонажа в CAST».
//
// Правило смотрит только модель раскадровки: файлов на диске не открывает и сети не трогает. Раскадровки здесь
// собираются из строк — новых фикстур нет; каждый вход сначала проходит разборщик без находок, чтобы красное
// значило «правило», а не «опечатка во входе».
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseStoryboard, whereOf } from "../scripts/lib/storyboard.mjs";
import { lint, loadRules } from "../scripts/lib/storyboard-lint.mjs";
import { check, KINDS, ROLES } from "../scripts/lib/storyboard-rules/cast.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);

const tmps = [];
after(() => { for (const d of tmps) rmSync(d, { recursive: true, force: true }); });

/** Запись CAST из полей: `- id: …` и поля с отступом. */
const entry = (id, fields = {}) => [`- id: ${id}`, ...Object.entries(fields).map(([k, v]) => `  ${k}: ${v}`)].join("\n");
/** Раскадровка с реестром CAST из записей и одним шотом. */
const sbText = (...entries) => `## PROJECT\npace: explain\n\n## CAST\n${entries.join("\n")}\n\n### SHOT 1\nduration: 2s\n`;
/** Объект референса `{ file, role, sha256 }`; role null — без роли, sha null — без отпечатка. */
const ref = (role, { file = "refs/maya.png", sha = A } = {}) =>
  `{ file: ${file}${role === null ? "" : `, role: ${role}`}${sha === null ? "" : `, sha256: ${sha}`} }`;
const refs = (...items) => `[${items.join(", ")}]`;

const run = (text) => {
  const sb = parseStoryboard(text);
  assert.deepEqual(sb.findings, [], "вход разобран без находок");
  return [sb, check(sb, { file: null, dir: null })];
};
const levels = (found) => found.map((f) => f.level);

describe("правило cast: real без референса face и референс без роли", () => {
  test("real без refs вовсе — error на записи: нет референса роли face", () => {
    const [sb, found] = run(sbText(entry("maya", { kind: "real" })));
    assert.deepEqual(levels(found), ["error"]);
    assert.equal(found[0].where, whereOf(sb.cast[0]));
    assert.match(found[0].detail, /real/);
    assert.match(found[0].detail, /face/);
  });

  test("real с референсами только body и wardrobe — error на refs", () => {
    const [sb, found] = run(sbText(entry("maya", { kind: "real", refs: refs(ref("body"), ref("wardrobe", { file: "refs/coat.png", sha: B })) })));
    assert.deepEqual(levels(found), ["error"]);
    assert.equal(found[0].where, whereOf(sb.cast[0], "refs"));
    assert.match(found[0].detail, /face/);
  });

  test("real с референсом роли face — чисто; записи о согласии правило не просит", () => {
    const [, found] = run(sbText(entry("maya", { kind: "real", refs: refs(ref("face"), ref("body", { file: "refs/body.png", sha: B })) })));
    assert.deepEqual(found, []);
  });

  test("референс без роли — error на refs, и у real, и у fictional", () => {
    for (const kind of ["real", "fictional"]) {
      const [sb, found] = run(sbText(entry("maya", { kind, refs: refs(ref("face"), ref(null, { file: "refs/lost.png", sha: B })) })));
      assert.deepEqual(levels(found), ["error"], kind);
      assert.equal(found[0].where, whereOf(sb.cast[0], "refs"), kind);
      assert.match(found[0].detail, /role/, kind);
      assert.match(found[0].detail, /lost\.png/, "названо, какой именно референс без роли");
    }
  });

  test("референс с ролью — чисто: роль из словаря face|body|wardrobe|other", () => {
    for (const role of ROLES) {
      const [, found] = run(sbText(entry("maya", { kind: "fictional", refs: refs(ref(role)) })));
      assert.deepEqual(found, [], role);
    }
    assert.deepEqual([...ROLES], ["face", "body", "wardrobe", "other"]);
  });

  test("роль не из словаря — error; такой референс face не засчитывает", () => {
    const [sb, found] = run(sbText(entry("maya", { kind: "real", refs: refs(ref("hero")) })));
    assert.deepEqual(levels(found), ["error", "error"]);
    assert.ok(found.every((f) => f.where === whereOf(sb.cast[0], "refs")));
    assert.match(found[0].detail, /hero/);
    assert.match(found[1].detail, /face/);
  });

  test("fictional без референсов — чисто: его канон — утверждённый лист, а не фото", () => {
    const [, found] = run(sbText(entry("maya", { kind: "fictional", approved: `{ file: sheets/maya.png, sha256: ${A} }` })));
    assert.deepEqual(found, []);
  });
});

describe("правило cast: kind и форма записи", () => {
  test("запись прежнего формата (ref, lock, без kind и паспортных полей) — без находок", () => {
    const [, found] = run(sbText(entry("maya", { ref: "text-descriptor", lock: "face, wardrobe, proportions" })));
    assert.deepEqual(found, []);
  });

  test("kind не real и не fictional — error на kind", () => {
    const [sb, found] = run(sbText(entry("maya", { kind: "avatar" })));
    assert.deepEqual(levels(found), ["error"]);
    assert.equal(found[0].where, whereOf(sb.cast[0], "kind"));
    assert.match(found[0].detail, /avatar/);
    assert.deepEqual([...KINDS], ["real", "fictional"]);
  });

  test("паспортные поля без kind — error на записи: от kind зависит, что требуется", () => {
    for (const fields of [{ refs: refs(ref("face")) }, { reconstructed: "[затылок]" }, { approved: `{ file: sheets/maya.png, sha256: ${A} }` }]) {
      const [sb, found] = run(sbText(entry("maya", fields)));
      assert.deepEqual(levels(found), ["error"], Object.keys(fields)[0]);
      assert.equal(found[0].where, whereOf(sb.cast[0]));
      assert.match(found[0].detail, /kind/);
    }
  });

  test("refs не список объектов — одна находка, без второй «нет face» следом", () => {
    for (const bad of ["maya.png", "[maya.png]", "{ file: maya.png }"]) {
      const [sb, found] = run(sbText(entry("maya", { kind: "real", refs: bad })));
      assert.deepEqual(levels(found), ["error"], bad);
      assert.equal(found[0].where, whereOf(sb.cast[0], "refs"), bad);
    }
  });

  test("референс без file — error: пустой референс не даёт face", () => {
    const [, found] = run(sbText(entry("maya", { kind: "fictional", refs: `[{ role: face, sha256: ${A} }]` })));
    assert.deepEqual(levels(found), ["error"]);
    assert.match(found[0].detail, /file/);
  });

  test("sha256: не 64 hex — error, нет вовсе — warn (версия референса не закреплена)", () => {
    const [, bad] = run(sbText(entry("maya", { kind: "fictional", refs: refs(ref("face", { sha: "deadbeef" })) })));
    assert.deepEqual(levels(bad), ["error"]);
    assert.match(bad[0].detail, /sha256/);
    const [, none] = run(sbText(entry("maya", { kind: "fictional", refs: refs(ref("face", { sha: null })) })));
    assert.deepEqual(levels(none), ["warn"]);
    assert.match(none[0].detail, /sha256/);
    const [, upper] = run(sbText(entry("maya", { kind: "fictional", refs: refs(ref("face", { sha: A.toUpperCase() })) })));
    assert.deepEqual(upper, [], "hex любого регистра");
  });
});

describe("правило cast: образ (наряд) — под-запись персонажа", () => {
  const base = (extra = {}) => entry("maya", {
    kind: "real", voice: "lab-neutral", refs: refs(ref("face")),
    approved: `{ file: sheets/maya.png, sha256: ${A} }`, ...extra,
  });
  const outfit = (extra = {}) => entry("maya-coat", {
    outfit_of: "maya", wardrobe: "пальто цвета охры",
    approved: `{ file: sheets/maya-coat.png, sha256: ${B} }`, base_sha256: A, ...extra,
  });

  test("образ на лист базового, без своих kind и voice, — чисто; face у него не требуется", () => {
    const [, found] = run(sbText(base(), outfit()));
    assert.deepEqual(found, []);
  });

  test("база сменила лист (approved.sha256 ≠ base_sha256 образа) — warn «устарел» на base_sha256 образа", () => {
    const [sb, found] = run(sbText(base({ approved: `{ file: sheets/maya.png, sha256: ${C} }` }), outfit()));
    assert.deepEqual(levels(found), ["warn"]);
    assert.equal(found[0].where, whereOf(sb.cast[1], "base_sha256"));
    assert.match(found[0].detail, /устарел/);
    assert.match(found[0].detail, /maya/);
  });

  test("пересобрал лист образа от нового базового (base_sha256 = новый approved.sha256) — устаревание снято", () => {
    const [, found] = run(sbText(base({ approved: `{ file: sheets/maya.png, sha256: ${C} }` }), outfit({ base_sha256: C })));
    assert.deepEqual(found, []);
  });

  test("лист образа без base_sha256 или база без approved — warn: устаревание не отследить, молча «свежим» не считается", () => {
    const [sb, unpinned] = run(sbText(base(), outfit({ base_sha256: "" })));
    assert.deepEqual(levels(unpinned), ["warn"]);
    assert.equal(unpinned[0].where, whereOf(sb.cast[1], "approved"));
    assert.match(unpinned[0].detail, /base_sha256/);
    const [sb2, noBase] = run(sbText(entry("maya", { kind: "fictional" }), outfit()));
    assert.deepEqual(levels(noBase), ["warn"]);
    assert.equal(noBase[0].where, whereOf(sb2.cast[1], "base_sha256"));
    assert.match(noBase[0].detail, /approved/);
  });

  test("образ без своего листа — чисто: устаревать нечему", () => {
    const [, found] = run(sbText(base(), entry("maya-coat", { outfit_of: "maya", wardrobe: "пальто" })));
    assert.deepEqual(found, []);
  });

  test("свой voice или kind у образа — error: голос и происхождение общие с базовым", () => {
    const [sb, found] = run(sbText(base(), outfit({ voice: "other-voice", kind: "fictional" })));
    assert.deepEqual(levels(found), ["error", "error"]);
    assert.deepEqual(found.map((f) => f.where).sort(), [whereOf(sb.cast[1], "kind"), whereOf(sb.cast[1], "voice")].sort());
    assert.ok(found.every((f) => /maya/.test(f.detail)), "названо, у кого брать");
  });

  test("outfit_of на несуществующего, на образ или на локацию — error; пустой — тоже", () => {
    const loc = `## LOCATIONS\n- id: office\n  ref: text-descriptor\n`;
    const withLoc = (cast) => sbText(cast).replace("\n### SHOT 1", `\n${loc}\n### SHOT 1`);
    const cases = {
      "нет такого": [sbText(base(), outfit({ outfit_of: "nobody" })), /nobody/],
      "образ образа": [sbText(base(), outfit(), entry("maya-hat", { outfit_of: "maya-coat" })), /maya-coat/],
      "сам на себя": [sbText(entry("maya-coat", { outfit_of: "maya-coat" })), /maya-coat/],
      "локация, не CAST": [withLoc(outfit({ outfit_of: "office" })), /office/],
      "пустой": [sbText(base(), outfit({ outfit_of: '""' })), /outfit_of/],
    };
    for (const [what, [text, re]] of Object.entries(cases)) {
      const [, found] = run(text);
      const errs = found.filter((f) => f.level === "error");
      assert.equal(errs.length, 1, `${what}: ${JSON.stringify(found)}`);
      assert.match(errs[0].detail, re, what);
    }
  });

  test("референс без роли у образа — тот же error, что у базового", () => {
    const [, found] = run(sbText(base(), outfit({ refs: refs(ref(null, { file: "refs/coat.png", sha: B })) })));
    assert.deepEqual(levels(found), ["error"]);
    assert.match(found[0].detail, /role/);
  });
});

describe("правило cast подключено к станции", () => {
  const station = (text) => {
    const d = mkdtempSync(join(tmpdir(), "vf-cast-"));
    tmps.push(d);
    const p = join(d, "storyboard.md");
    writeFileSync(p, text);
    const r = spawnSync(process.execPath, [join("scripts", "storyboard-lint.mjs"), p], { cwd: ROOT, encoding: "utf8", timeout: 30_000 });
    return { ...r, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  };

  test("каталог по умолчанию отдаёт правило cast; каркас ставит находке rule «cast»", async () => {
    const rules = await loadRules();
    assert.ok(rules.some((r) => r.id === "cast" && r.check), "cast.mjs подхвачен каталогом");
    const sb = parseStoryboard(sbText(entry("maya", { kind: "real" })));
    const found = lint(sb, rules).filter((f) => f.rule === "cast");
    assert.deepEqual(levels(found), ["error"]);
  });

  test("real без face — rc 1 с находкой [cast]; с face — rc 0", () => {
    const bad = station(sbText(entry("maya", { kind: "real", refs: refs(ref("body")) })));
    assert.equal(bad.status, 1, bad.out);
    assert.match(bad.out, /error {2}CAST maya · refs \(строка \d+\):.*\[cast\]/);
    const good = station(sbText(entry("maya", { kind: "real", refs: refs(ref("face")) })));
    assert.equal(good.status, 0, good.out);
    assert.match(good.out, /error 0\b/);
  });

  test("референс без роли — rc 1", () => {
    const r = station(sbText(entry("maya", { kind: "fictional", refs: refs(ref(null)) })));
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /\[cast\]/);
  });
});

