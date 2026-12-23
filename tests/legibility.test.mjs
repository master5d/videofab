// legibility.test.mjs — читаемость надписи в кадре на ширине 390 px.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { needTool } from "./helpers/need-tool.mjs";
import { SoftError } from "../scripts/lib/args.mjs";
import { REMOTION_CLI_ENV } from "../scripts/lib/remotion.mjs";
import {
  THRESHOLD, TARGET_W, SRC_ENV, LegibilityError, minPx, scaledPx, checkLegibility, promoSrcDir,
} from "../scripts/lib/legibility.mjs";
import {
  REPO, makeStand, runStation, runRepoStation, snapshot, diffSnapshots, fetchLog,
} from "./fixtures/contract/_support/mirror.mjs";

const FAKE = join(REPO, "tests", "fixtures", "fake-remotion.mjs");
const REAL_SRC = join(REPO, "promo", "src");

// ---- фикстурные исходники композиций: свои числа, форма та же, что у настоящих файлов ----

const promoSrc = ({ w = 1000, hook = 60, thought = 60, accent = 30, title = 60, sub = 30, url = 30 } = {}) => [
  "const Hook = ({ l1, l2 }) => (",
  `  <Frame><div style={{ fontSize: ${hook}, color: TEXT }}>{l1}</div><div style={{ fontSize: ${hook}, marginTop: 24 }}>{l2}</div></Frame>`,
  ");",
  "const ThoughtScene = ({ index, text, accent }) => (",
  "  <Frame>",
  '    <div style={{ fontSize: 44, letterSpacing: 6 }}>{String(index).padStart(2, "0")}</div>',
  `    <div style={{ fontSize: ${thought}, lineHeight: 1.2 }}>{text}</div>`,
  "    {accent ? (",
  `      <div style={{ fontSize: ${accent}, marginTop: 40 }}>{accent}</div>`,
  "    ) : null}",
  "  </Frame>",
  ");",
  "const Outro = ({ title, subtitle, url }) => (",
  "  <Frame>",
  `    <div style={{ fontSize: ${title}, lineHeight: 1.2 }}>{title}</div>`,
  `    <div style={{ fontSize: ${sub}, marginTop: 20 }}>{subtitle}</div>`,
  `    <div style={{ fontSize: ${url}, padding: "34px 56px" }}>{url}</div>`,
  "  </Frame>",
  ");",
  "export const MyComposition = () => (",
  `  <Composition id="Promo" component={PromoVideo} durationInFrames={1} fps={30} width={${w}} height={1920} />`,
  ");",
].join("\n");

const T = mkdtempSync(join(tmpdir(), "vf-legib-"));
after(() => rmSync(T, { recursive: true, force: true }));
let seq = 0;
/** Каталог исходников из {имя: текст}. */
const srcDir = (files) => {
  const d = join(T, `src${seq++}`);
  mkdirSync(d, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(d, name), text);
  return d;
};
const flagged = (res) => res.labels.filter((l) => !l.ok).map((l) => l.id);

const PROMO_PROPS = {
  hookLine1: "Хук раз", hookLine2: "Хук два",
  thoughts: [{ text: "Мысль один", accent: "акцент" }, { text: "Мысль два" }, { text: "Мысль три", accent: "ещё акцент" }],
  outroTitle: "Финал", outroSubtitle: "подзаголовок финала", outroUrl: "example.org/x",
};

// ---------------------------------------------------------------------------------------------------------------

describe("порог: опорные 54 и 38 px на 1920×1080, пересчёт на 390 px", () => {
  test("порог записан с источником", () => {
    assert.deepEqual({ ...THRESHOLD.reference }, { frame_w: 1920, frame_h: 1080, primary_px: 54, secondary_px: 38 });
    assert.equal(THRESHOLD.target_w, 390);
    assert.equal(TARGET_W, 390);
    assert.match(THRESHOLD.source, /опорн/i);
    assert.equal(THRESHOLD.own, null, "своего замера нет — числа за него не выдумываются");
  });

  test("порог на ширине 390 px — опорный размер, пересчитанный по ширине кадра", () => {
    assert.equal(minPx("primary"), (54 * 390) / 1920);
    assert.equal(minPx("secondary"), (38 * 390) / 1920);
    assert.throws(() => minPx("tertiary"), /роль/);
  });

  test("надпись пересчитывается как размер × 390 / ширина кадра; опорный размер на опорном кадре — ровно порог", () => {
    assert.equal(scaledPx(54, 1920), minPx("primary"));
    assert.equal(scaledPx(130, 1300), 39);
  });
});

describe("промо: надписи берутся из props, размеры и ширина кадра — из Composition.tsx", () => {
  const check = (props, files) => checkLegibility({ composition: "promo", props, srcDir: srcDir({ "Composition.tsx": promoSrc(files) }) });

  test("все надписи роликов названы, у мысли без акцента акцента нет", () => {
    const res = check(PROMO_PROPS, {});
    assert.equal(res.frame_w, 1000);
    assert.deepEqual(res.labels.map((l) => l.id), [
      "hookLine1", "hookLine2",
      "thoughts[0].text", "thoughts[0].accent", "thoughts[1].text", "thoughts[2].text", "thoughts[2].accent",
      "outroTitle", "outroSubtitle", "outroUrl",
    ]);
    assert.deepEqual(res.labels.filter((l) => /accent|Subtitle|Url/.test(l.id)).map((l) => l.role), Array(4).fill("secondary"));
    assert.deepEqual(res.labels.filter((l) => /hook|text|outroTitle/.test(l.id)).map((l) => l.role), Array(6).fill("primary"));
  });

  test("мелкая надпись — замечание, крупные и порядок остальных — нет", () => {
    // кадр 1000: порог основной 28,1 px, второстепенной 19,8 px; мысли 27 — мельче, акцент 20 — на пределе, подзаголовок 19 — мельче
    const res = check(PROMO_PROPS, { thought: 27, accent: 20, sub: 19 });
    assert.deepEqual(flagged(res), ["thoughts[0].text", "thoughts[1].text", "thoughts[2].text", "outroSubtitle"]);
    assert.equal(res.warnings.length, 4);
    assert.deepEqual(flagged(check(PROMO_PROPS, {})), []);
  });

  test("ширина кадра — из width={…} композиции Promo: тот же шрифт на более узком кадре крупнее в пересчёте", () => {
    const wide = check(PROMO_PROPS, { w: 4000, thought: 100 });
    const narrow = check(PROMO_PROPS, { w: 1000, thought: 100 });
    assert.equal(wide.frame_w, 4000);
    assert.ok(wide.labels.find((l) => l.id === "thoughts[0].text").scaled_px < narrow.labels.find((l) => l.id === "thoughts[0].text").scaled_px);
    assert.ok(flagged(wide).includes("thoughts[0].text"));
    assert.ok(!flagged(narrow).includes("thoughts[0].text"));
  });
});

describe("настоящие исходники: числа идут из файла, а не из копии в lib", () => {
  const real = (name) => readFileSync(join(REAL_SRC, name), "utf8");
  const onPromo = (props, d) => checkLegibility({ composition: "promo", props, srcDir: d });

  test("промо на настоящем файле читается: каждый размер — число, которое есть в исходнике", () => {
    const promo = onPromo(PROMO_PROPS, REAL_SRC);
    const numbers = (text) => new Set((text.match(/\d+(?:\.\d+)?/g) ?? []).map(Number));
    for (const [res, file] of [[promo, "Composition.tsx"]]) {
      const known = numbers(real(file));
      assert.ok(res.labels.length > 0);
      for (const l of res.labels) assert.ok(known.has(l.size_px), `${file}: размер ${l.size_px} надписи ${l.id} не найден в исходнике`);
      assert.ok(known.has(res.frame_w), `${file}: ширина кадра ${res.frame_w} не найдена в исходнике`);
    }
  });

  // Переписываем настоящие файлы на лету: все размеры шрифта — одно число. Отчёт обязан за ним последовать.
  const rewrite = (text, n) => text
    .replace(/fontSize:\s*\d+(?:\.\d+)?/g, `fontSize: ${n}`)
    .replace(/(const\s+size\s*=\s*)[^;]+;/, `$1${n};`);

  for (const [n, verdict] of [[9, "все надписи мельче порога"], [999, "ни одна надпись не мельче порога"]]) {
    test(`все шрифты переписаны на ${n} — ${verdict}`, () => {
      const d = srcDir({ "Composition.tsx": rewrite(real("Composition.tsx"), n) });
      for (const res of [onPromo(PROMO_PROPS, d)]) {
        assert.ok(res.labels.every((l) => l.size_px === n), `размеры: ${res.labels.map((l) => l.size_px)}`);
        assert.equal(flagged(res).length, n === 9 ? res.labels.length : 0);
      }
    });
  }
});

describe("шов VF_PROMO_SRC: каталог исходников композиций", () => {
  test("не задан — promo/src репо; задан и существует — он", () => {
    assert.equal(promoSrcDir({ env: {} }), REAL_SRC);
    const d = srcDir({});
    assert.equal(promoSrcDir({ env: { [SRC_ENV]: d } }), d);
  });

  test("указывает в пустоту — отказ SoftError с именем переменной, без тихого отката на настоящие исходники", () => {
    assert.throws(() => promoSrcDir({ env: { [SRC_ENV]: join(T, "zz-нет-такого") } }), (e) => e instanceof SoftError && e.message.includes(SRC_ENV));
  });
});

// ---- станции сквозным прогоном: подменённый рендер, гермо-стенд контрактных тестов -----------------------------------

const SMALL = () => ({ "Composition.tsx": promoSrc({ w: 1000, thought: 27, accent: 20, sub: 19 }) });

function standFor(fixture = null) {
  const stand = makeStand({ fixture });
  mkdirSync(join(stand.repo, "promo"), { recursive: true }); // проект Remotion: cwd рендера
  return stand;
}
const remotionLog = (stand) => join(stand.dir, "_log", "remotion.jsonl");
const fakeEnv = (stand, extra = {}) => ({ [REMOTION_CLI_ENV]: FAKE, FAKE_REMOTION_LOG: remotionLog(stand), ...extra });
const WARN = /⚠ читаемость 390 px:/; // замечание; строка «НЕ ПРОВЕРЕНА» — другая: после «px» у неё нет двоеточия
const promoArgs = (stand, ...more) => ["--props", join(stand.fixture, "props.json"), "--out", join(stand.dir, "out", "promo.mp4"), ...more];

describe("исходник композиции не прочитан — станция говорит «не проверено», а не молчит и не падает", () => {
  for (const [station, args] of [
    ["make-promo", (s) => promoArgs(s, "--dry-run")],
  ]) {
    test(`${station}: в стенде нет promo/src — rc 0, громкое «НЕ ПРОВЕРЕНА»`, () => {
      const stand = standFor("make-promo");
      try {
        const r = runStation(stand, station, args(stand), { env: fakeEnv(stand) });
        assert.equal(r.status, 0, r.out);
        assert.match(r.stderr, /читаемость 390 px НЕ ПРОВЕРЕНА/);
        assert.doesNotMatch(r.stderr, WARN);
      } finally { stand.cleanup(); }
    });

    test(`${station}: VF_PROMO_SRC в пустоту — отказ кодом 1 с именем переменной, ничего не записано`, () => {
      const stand = standFor("make-promo");
      try {
        const before = snapshot(stand);
        const r = runStation(stand, station, args(stand), { env: fakeEnv(stand, { [SRC_ENV]: join(stand.dir, "zz-нет-src") }) });
        assert.equal(r.status, 1, r.out);
        assert.ok(r.stderr.includes(SRC_ENV), r.stderr);
        assert.deepEqual(diffSnapshots(before, snapshot(stand)), []);
      } finally { stand.cleanup(); }
    });
  }
});

describe("настоящие исходники репо: станция их читает (--dry-run ничего не пишет)", () => {
  test("make-promo на promo/src репо: разбор прошёл — «НЕ ПРОВЕРЕНА» нет", async () => {
    const out = mkdtempSync(join(T, "real-"));
    const props = join(REPO, "tests", "fixtures", "contract", "make-promo", "props.json");
    const promo = await runRepoStation("make-promo", ["--props", props, "--out", join(out, "p.mp4"), "--dry-run"]);
    assert.equal(promo.status, 0, promo.out);
    assert.match(promo.stdout, /читаемость 390 px/);
    assert.doesNotMatch(promo.stderr, /НЕ ПРОВЕРЕНА/, promo.stderr);
    assert.deepEqual(readdirSync(out), [], "--dry-run записал файлы");
  });
});

describe("замечание — ДО рендера и не отнимает рендер", () => {

  test("make-promo: рендер упал сразу — замечание уже напечатано, код 1", () => {
    const stand = standFor("make-promo");
    try {
      const r = runStation(stand, "make-promo", promoArgs(stand), { env: fakeEnv(stand, { [SRC_ENV]: srcDir(SMALL()), FAKE_REMOTION_FAIL: "7" }) });
      assert.equal(r.status, 1, r.out);
      assert.match(r.stderr, WARN);
      assert.match(r.stderr, /мысль/);
    } finally { stand.cleanup(); }
  });

});

const noFfmpeg = needTool("ffmpeg");

describe("станции через шов fake-remotion: рендер подменён, замечание не мешает ролику", { skip: noFfmpeg }, () => {

  test("make-promo: ролик и sidecar записаны, замечание названо с именем надписи", () => {
    const stand = standFor("make-promo");
    try {
      const r = runStation(stand, "make-promo", promoArgs(stand), { env: fakeEnv(stand, { [SRC_ENV]: srcDir(SMALL()) }) });
      assert.equal(r.status, 0, r.out);
      assert.match(r.stderr, WARN);
      assert.match(r.stderr, /мысль 1/);
      assert.ok(existsSync(join(stand.dir, "out", "promo.mp4")) && existsSync(join(stand.dir, "out", "promo.json")));
    } finally { stand.cleanup(); }
  });
});
