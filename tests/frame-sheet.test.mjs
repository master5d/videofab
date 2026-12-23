// frame-sheet.test.mjs — лист кадров и стоп-кадры приёма и шов подмены рендера Remotion
// (lib/remotion.mjs, VF_REMOTION_CLI + tests/fixtures/fake-remotion.mjs).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { SoftError } from "../scripts/lib/args.mjs";
import {
  SHEET, SHEET_FILTER, sheetArgs, stillArgs, keyPoints, sheetBase, frameSheet, frameSheetOrWarn,
} from "../scripts/lib/frame-sheet.mjs";
import { remotionCommand, REMOTION_CLI_ENV, remotionSubstitution } from "../scripts/lib/remotion.mjs";
import { makeStand, runStation, snapshot, diffSnapshots, fetchLog } from "./fixtures/contract/_support/mirror.mjs";
import { needTool } from "./helpers/need-tool.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE = join(HERE, "fixtures", "fake-remotion.mjs");
const tmp = () => mkdtempSync(join(tmpdir(), "vf-fsheet-"));
const noFfmpeg = needTool("ffmpeg") || needTool("ffprobe");

const lavfi = (file, secs, size = "320x180") => {
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=25:duration=${secs}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", file], { encoding: "utf8" });
  assert.equal(r.status, 0, String(r.stderr));
};
const dims = (file) => spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", file], { encoding: "utf8" }).stdout.trim();

describe("лист кадров — аргументы ffmpeg", () => {
  test("фильтр листа — ровно fps=2, scale=384:-1, tile=6x10", () => {
    assert.equal(SHEET_FILTER, "fps=2,scale=384:-1,tile=6x10");
    assert.deepEqual({ fps: SHEET.fps, width: SHEET.width, cols: SHEET.cols, rows: SHEET.rows }, { fps: 2, width: 384, cols: 6, rows: 10 });
  });
  test("sheetArgs: вход, фильтр, число листов не больше предела, шаблон номеров последним", () => {
    const a = sheetArgs({ input: "in.mp4", pattern: "o.sheet-%02d.png", maxSheets: 3 });
    assert.equal(a[a.indexOf("-i") + 1], "in.mp4");
    assert.equal(a[a.indexOf("-vf") + 1], "fps=2,scale=384:-1,tile=6x10");
    assert.equal(a[a.indexOf("-frames:v") + 1], "3");
    assert.equal(a.at(-1), "o.sheet-%02d.png");
    assert.ok(a.indexOf("-i") < a.indexOf("-vf"), "фильтр — опция выхода, после -i");
  });
  test("stillArgs: -ss до -i (быстрый переход), один кадр, файл последним", () => {
    const a = stillArgs({ input: "in.mp4", t: 4.5, out: "o.still-mid.png" });
    assert.equal(a[a.indexOf("-ss") + 1], "4.500");
    assert.ok(a.indexOf("-ss") < a.indexOf("-i"), "-ss после -i переход бы декодировал весь ролик");
    assert.equal(a[a.indexOf("-frames:v") + 1], "1");
    assert.equal(a.at(-1), "o.still-mid.png");
  });
});

describe("keyPoints — стоп-кадры ключевых точек приёма", () => {
  test("начало, середина, вершина и кадр склейки; вершина по умолчанию — три четверти", () => {
    const p = keyPoints(8, { fps: 25, seam: 2.5 });
    assert.deepEqual(p.map((x) => x.label), ["start", "mid", "peak", "seam"]);
    assert.deepEqual(p.map((x) => x.t), [0, 4, 6, 2.5]);
  });
  test("станция, знающая структуру ролика, передаёт свою вершину; склейки нет — точки склейки нет", () => {
    const p = keyPoints(20, { peak: 18 });
    assert.deepEqual(p.map((x) => [x.label, x.t]), [["start", 0], ["mid", 10], ["peak", 18]]);
  });
  test("точка за концом ролика прижимается к последнему кадру: стоп-кадр не должен выходить пустым", () => {
    const p = keyPoints(2, { fps: 25, peak: 99, seam: -3 });
    assert.equal(p.find((x) => x.label === "peak").t, 1.94);
    assert.equal(p.find((x) => x.label === "seam").t, 0);
  });
  test("длительность не положительная — отказ, а не пустой список", () => {
    assert.throws(() => keyPoints(0), (e) => e instanceof SoftError && /длительност/.test(e.message));
  });
});

describe("шов подмены рендера Remotion — команда из env", () => {
  const promo = join("C:", "x", "promo");
  const real = (e) => /@remotion[\\/]cli[\\/]remotion-cli\.js$/.test(e);

  test("без переменной — прежняя команда: node + JS-вход CLI пакета (L13)", () => {
    const rc = remotionCommand(promo, ["render", "Promo", "o.mp4"], { env: {} });
    assert.equal(rc.cmd, process.execPath);
    assert.ok(real(rc.args[0]));
    assert.deepEqual(rc.args.slice(1), ["render", "Promo", "o.mp4"]);
    assert.equal(remotionSubstitution({}), null);
  });
  test("VF_REMOTION_CLI на JS-файл — тот же node, подменён только вход CLI; аргументы и cwd прежние", () => {
    const rc = remotionCommand(promo, ["render", "Promo", "o.mp4", "--props=p.json"], { env: { [REMOTION_CLI_ENV]: FAKE } });
    assert.equal(rc.cmd, process.execPath);
    assert.deepEqual(rc.args, [FAKE, "render", "Promo", "o.mp4", "--props=p.json"]);
    assert.equal(rc.options.cwd, promo);
    assert.equal(rc.options.shell, undefined, "без shell: путь с пробелом не должен разваливать команду");
    assert.equal(remotionSubstitution({ [REMOTION_CLI_ENV]: FAKE }), FAKE);
  });
  test("не JS-файл — исполняемый файл зовётся напрямую, без node и без shell", () => {
    const exe = join(tmpdir(), `vf-fake-remotion-${process.pid}.cmd`);
    writeFileSync(exe, "@echo off\r\n");
    try {
      const rc = remotionCommand(promo, ["still", "Thumbnail", "t.png"], { env: { [REMOTION_CLI_ENV]: exe } });
      assert.equal(rc.cmd, exe);
      assert.deepEqual(rc.args, ["still", "Thumbnail", "t.png"]);
    } finally { rmSync(exe, { force: true }); }
  });
  test("переменная указывает в пустоту — отказ с именем переменной, а не тихий откат на настоящий Remotion", () => {
    assert.throws(() => remotionCommand(promo, ["render"], { env: { [REMOTION_CLI_ENV]: join(tmpdir(), "zz-нет-такого-remotion.js") } }),
      (e) => e instanceof SoftError && e.message.includes(REMOTION_CLI_ENV));
  });
});

describe("frameSheet — настоящий ffmpeg", { skip: noFfmpeg }, () => {
  test("лист и стоп-кадры лежат рядом с роликом: <имя>.sheet-01.png, <имя>.still-<точка>.png", () => {
    const d = tmp();
    try {
      const mp4 = join(d, "clip.mp4");
      lavfi(mp4, 5);
      const res = frameSheet({ video: mp4, base: sheetBase(mp4), seam: 2, peak: 4 });
      assert.deepEqual(res.sheets, [join(d, "clip.sheet-01.png")]);
      assert.deepEqual(res.stills.map((s) => [s.label, s.t, basename(s.file)]), [
        ["start", 0, "clip.still-start.png"], ["mid", 2.5, "clip.still-mid.png"], ["peak", 4, "clip.still-peak.png"], ["seam", 2, "clip.still-seam.png"],
      ]);
      assert.equal(res.filter, SHEET_FILTER);
      // 10 кадров листа в плитке 6×10 по 384 px: лист добит до целой плитки, размер не зависит от длины ролика
      assert.equal(dims(res.sheets[0]), "2304,2160");
      for (const s of res.stills) assert.equal(dims(s.file), "320,180", `${s.label}: стоп-кадр в размере ролика`);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  test("ролик длиннее 30 с даёт несколько листов по 60 кадров; предел числа листов срезает остаток", () => {
    const d = tmp();
    try {
      const mp4 = join(d, "long.mp4");
      lavfi(mp4, 35, "160x90");
      const all = frameSheet({ video: mp4, base: sheetBase(mp4) });
      assert.deepEqual(all.sheets.map((f) => basename(f)), ["long.sheet-01.png", "long.sheet-02.png"]);
      const capped = frameSheet({ video: mp4, base: sheetBase(mp4), maxSheets: 1 });
      assert.deepEqual(capped.sheets.map((f) => basename(f)), ["long.sheet-01.png"]);
      assert.ok(!existsSync(join(d, "long.sheet-02.png")), "лист сверх предела от прежнего прогона не должен остаться");
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  test("следы прежнего прогона убираются: лишний лист и чужой стоп-кадр не вводят в заблуждение; соседний sidecar не тронут", () => {
    const d = tmp();
    try {
      const mp4 = join(d, "clip.mp4");
      lavfi(mp4, 3);
      for (const f of ["clip.sheet-07.png", "clip.still-old.png"]) writeFileSync(join(d, f), "прежний");
      writeFileSync(join(d, "clip.json"), "{}");
      writeFileSync(join(d, "other.sheet-01.png"), "чужой ролик");
      frameSheet({ video: mp4, base: sheetBase(mp4) });
      assert.deepEqual(readdirSync(d).filter((f) => /\.(sheet|still)/.test(f)).sort(),
        ["clip.sheet-01.png", "clip.still-mid.png", "clip.still-peak.png", "clip.still-start.png", "other.sheet-01.png"]);
      assert.equal(readFileSync(join(d, "clip.json"), "utf8"), "{}");
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  test("«%» в пути ролика не ломает шаблон номеров листа", () => {
    const d = join(tmp(), "50% готово");
    mkdirSync(d);
    try {
      const mp4 = join(d, "clip.mp4");
      lavfi(mp4, 2);
      const res = frameSheet({ video: mp4, base: sheetBase(mp4) });
      assert.deepEqual(res.sheets, [join(d, "clip.sheet-01.png")]);
      assert.ok(existsSync(res.sheets[0]));
    } finally { rmSync(dirname(d), { recursive: true, force: true }); }
  });

  test("не видео — frameSheet отказывает SoftError, frameSheetOrWarn не бросает и громко говорит, что лист НЕ собран", () => {
    const d = tmp();
    try {
      const bad = join(d, "bad.mp4");
      writeFileSync(bad, "не видео");
      assert.throws(() => frameSheet({ video: bad, base: sheetBase(bad) }), (e) => e instanceof SoftError && /bad\.mp4/.test(e.message));
      const said = [];
      const r = frameSheetOrWarn({ video: bad, base: sheetBase(bad) }, (m) => said.push(m));
      assert.equal(r.ok, false);
      assert.ok(r.error, "причина названа");
      assert.match(said.join("\n"), /лист кадров.*НЕ собран/);
      assert.ok(!readdirSync(d).some((f) => /\.(sheet|still)/.test(f)), "от провала не осталось полу-листов");
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});

// ---- станции Remotion сквозным прогоном: подменён рендер, настоящий ffmpeg ----

function standFor(fixture) {
  const stand = makeStand({ fixture });
  mkdirSync(join(stand.repo, "promo"), { recursive: true }); // каталог проекта Remotion: cwd рендера
  return stand;
}
const remotionLog = (stand) => join(stand.dir, "_log", "remotion.jsonl");
const fakeEnv = (stand, extra = {}) => ({ [REMOTION_CLI_ENV]: FAKE, FAKE_REMOTION_LOG: remotionLog(stand), ...extra });
const calls = (stand) => (existsSync(remotionLog(stand)) ? readFileSync(remotionLog(stand), "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []);
const sidecarOf = (file) => JSON.parse(readFileSync(file, "utf8"));
const names = (d, re) => readdirSync(d).filter((f) => re.test(f)).sort();

describe("make-promo — лист и стоп-кадры через подменённый рендер", { skip: noFfmpeg }, () => {
  const run = (stand, extra = {}, args = []) => runStation(stand, "make-promo", ["--props", join(stand.fixture, "props.json"), "--out", join(stand.dir, "out", "promo.mp4"), ...args], { env: fakeEnv(stand, extra) });

  test("лист и четыре стоп-кадра рядом с sidecar; sidecar называет их и признаёт подмену рендера", () => {
    const stand = standFor("make-promo");
    try {
      const r = run(stand);
      assert.equal(r.status, 0, r.out);
      const outDir = join(stand.dir, "out");
      assert.deepEqual(names(outDir, /^promo\./), [
        "promo.json", "promo.mp4", "promo.sheet-01.png", "promo.still-mid.png", "promo.still-peak.png", "promo.still-seam.png", "promo.still-start.png",
      ]);
      assert.equal(dims(join(outDir, "promo.sheet-01.png")).split(",")[0], "2304");
      const side = sidecarOf(join(outDir, "promo.json"));
      assert.equal(side.synthetic, true);
      assert.deepEqual(side.frame_sheet.sheets, ["promo.sheet-01.png"]);
      // структура ролика: хук 4 с, три мысли по 4 с, финал 4 с (promo/src/Composition.tsx) — склейка хук→мысль, вершина — середина финала
      assert.deepEqual(side.frame_sheet.stills.map((s) => [s.label, s.t, s.file]), [
        ["start", 0, "promo.still-start.png"], ["mid", 10, "promo.still-mid.png"], ["peak", 18, "promo.still-peak.png"], ["seam", 4, "promo.still-seam.png"],
      ]);
      assert.equal(side.frame_sheet.filter, "fps=2,scale=384:-1,tile=6x10");
      assert.equal(side.render_substituted, FAKE, "ролик с подменённым рендером обязан признаться в sidecar");
      assert.match(r.stderr, /рендер подменён/);
    } finally { stand.cleanup(); }
  });

  test("рендер зовётся через шов: композиция Promo, выход, props.json рядом — и props те же, что на входе", () => {
    const stand = standFor("make-promo");
    try {
      const r = run(stand);
      assert.equal(r.status, 0, r.out);
      const [c, ...more] = calls(stand);
      assert.equal(more.length, 0, "один рендер, не больше");
      const out = join(stand.dir, "out", "promo.mp4");
      assert.equal(c.sub, "render");
      assert.equal(c.comp, "Promo");
      assert.equal(basename(c.cwd), "promo", "рендер идёт из каталога проекта Remotion");
      assert.deepEqual(c.args.slice(0, 3), ["render", "Promo", out]);
      assert.ok(c.args.includes(`--props=${join(stand.dir, "out", "props.json")}`));
      assert.deepEqual(c.propsSeen, JSON.parse(readFileSync(join(stand.fixture, "props.json"), "utf8")));
    } finally { stand.cleanup(); }
  });

  test("лист не собрался (ffmpeg упал) — ролик и sidecar остаются, но станция громко говорит об этом и sidecar называет причину", () => {
    const stand = standFor("make-promo");
    try {
      const r = run(stand, { VF_INJECT_FFMPEG_FAIL: "234" });
      assert.equal(r.status, 0, r.out);
      assert.match(r.stderr, /лист кадров.*НЕ собран/);
      const outDir = join(stand.dir, "out");
      assert.ok(existsSync(join(outDir, "promo.mp4")) && existsSync(join(outDir, "promo.json")));
      assert.deepEqual(names(outDir, /\.(sheet|still)/), [], "полу-листов нет");
      const side = sidecarOf(join(outDir, "promo.json"));
      assert.match(side.frame_sheet.error, /234/);
      assert.equal(side.frame_sheet.sheets, undefined);
    } finally { stand.cleanup(); }
  });

  test("рендер упал — код 1, sidecar и лист не пишутся (иначе остался бы ролик, которого нет)", () => {
    const stand = standFor("make-promo");
    try {
      const r = run(stand, { FAKE_REMOTION_FAIL: "7" });
      assert.equal(r.status, 1, r.out);
      assert.match(r.stderr, /remotion render exit 7/);
      assert.deepEqual(names(join(stand.dir, "out"), /^promo\.(json|sheet|still)/), []);
    } finally { stand.cleanup(); }
  });
});

describe("подмена рендера в пустоту — отказ станции до первой записи", () => {
  const CASES = [
    ["make-promo", () => {}, (s) => ["--props", join(s.fixture, "props.json"), "--out", join(s.dir, "out", "promo.mp4")]],
  ];
  for (const [station, prepare, args] of CASES) {
    test(`${station}: VF_REMOTION_CLI на несуществующий файл — код 1 с именем переменной, ничего не записано`, () => {
      const stand = standFor(station);
      try {
        prepare(stand);
        const before = snapshot(stand);
        const r = runStation(stand, station, args(stand), { env: { [REMOTION_CLI_ENV]: join(stand.dir, "zz-нет-remotion.js") } });
        assert.equal(r.status, 1, r.out);
        assert.ok(r.stderr.includes(REMOTION_CLI_ENV), r.stderr);
        assert.deepEqual(diffSnapshots(before, snapshot(stand)), [], "откат на настоящий Remotion или запись до проверки команды");
      } finally { stand.cleanup(); }
    });
  }
});

describe("--dry-run станций Remotion — props и команда без запуска", () => {
  const promoArgs = (stand, ...more) => ["--props", join(stand.fixture, "props.json"), "--out", join(stand.dir, "out", "promo.mp4"), "--dry-run", ...more];

  test("make-promo: печатает props и команду рендера; Remotion не запущен, ничего не записано, сети нет", () => {
    const stand = standFor("make-promo");
    try {
      const before = snapshot(stand);
      const r = runStation(stand, "make-promo", promoArgs(stand), { env: fakeEnv(stand) });
      assert.equal(r.status, 0, r.out);
      assert.match(r.stdout, /"hookLine1": "Почему мысли путаются\?"/, "props в плане");
      assert.ok(r.stdout.includes(`render Promo ${join(stand.dir, "out", "promo.mp4")} --props=${join(stand.dir, "out", "props.json")}`), r.stdout);
      assert.ok(r.stdout.includes(FAKE), "в плане видна подмена: команда та, что реально пойдёт");
      assert.deepEqual(diffSnapshots(before, snapshot(stand)), []);
      assert.deepEqual(fetchLog(stand), []);
      assert.equal(existsSync(remotionLog(stand)), false, "подмена не вызывалась: рендер не запускали");
    } finally { stand.cleanup(); }
  });

  test("make-promo: props с двумя мыслями — отказ кодом 1 и в плане: план, который рендер не пропустит, не печатается", () => {
    const stand = standFor("make-promo");
    try {
      const bad = join(stand.fixture, "bad.json");
      const props = JSON.parse(readFileSync(join(stand.fixture, "props.json"), "utf8"));
      writeFileSync(bad, JSON.stringify({ ...props, thoughts: props.thoughts.slice(0, 2) }));
      const r = runStation(stand, "make-promo", ["--props", bad, "--out", join(stand.dir, "out", "promo.mp4"), "--dry-run", "--json"], { env: fakeEnv(stand) });
      assert.equal(r.status, 1, r.out);
      assert.match(JSON.parse(r.stdout).error.message, /thoughts должно быть ровно 3/);
    } finally { stand.cleanup(); }
  });

});
