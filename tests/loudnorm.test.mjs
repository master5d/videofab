// loudnorm.test.mjs — громкость клипа −14 LUFS, два прохода loudnorm.
// Чистые части без ffmpeg: разбор отчёта первого прохода (lib/measure.mjs — единственный разбор
// loudnorm в репо), сборка второго прохода и вердикт повторного замера (lib/loudnorm.mjs), цель
// из config/audio.json. Сквозные прогоны с настоящим ffmpeg — tests/cut-e2e.test.mjs.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, relative, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseLoudnormReport, measureLoudness, MeasureError } from "../scripts/lib/measure.mjs";
import { loadAudioConfig, secondPassFilter, linearBlocker, loudnessVerdict, AUDIO_CONFIG_PATH } from "../scripts/lib/loudnorm.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// stderr первого прохода, снятый с ffmpeg 9.1 (lavfi: тон 440 Гц, −30 dB; отрезок 1–5 с)
const REPORT = `Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'quiet.mp4':
  Duration: 00:00:06.00, start: 0.000000, bitrate: 95 kb/s
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz, mono, fltp, 50 kb/s (default)
Stream mapping:
  Stream #0:1 -> #0:0 (aac (native) -> pcm_s16le (native))
Output #0, null, to 'pipe:':
  Stream #0:0(und): Audio: pcm_s16le, 192000 Hz, mono, s16, 3072 kb/s (default)
[Parsed_loudnorm_0 @ 000000dfe2392380]
{
	"input_i" : "-51.75",
	"input_tp" : "-48.03",
	"input_lra" : "0.00",
	"input_thresh" : "-61.75",
	"output_i" : "-13.97",
	"output_tp" : "-10.24",
	"output_lra" : "0.10",
	"output_thresh" : "-23.97",
	"normalization_type" : "dynamic",
	"target_offset" : "-0.03"
}
[out#0/null @ 000000dfe241eb40] video:0KiB audio:1500KiB subtitle:0KiB other streams:0KiB global headers:0KiB muxing overhead: unknown
`;

const CFG = { I: -14, TP: -1, LRA: 11, tolerance: 1 };

describe("разбор отчёта первого прохода (lib/measure.mjs)", () => {
  test("input_* и target_offset — числа, normalization_type — режим прохода", () => {
    assert.deepEqual(parseLoudnormReport(REPORT), { i: -51.75, tp: -48.03, lra: 0, thresh: -61.75, targetOffset: -0.03, mode: "dynamic" });
  });

  test("отчёт второго прохода: linear читается тем же разбором; поля нет — mode null; чужое значение — отказ", () => {
    assert.equal(parseLoudnormReport(REPORT.replace('"dynamic"', '"linear"')).mode, "linear");
    assert.equal(parseLoudnormReport(REPORT.replace(/\t"normalization_type" : "dynamic",\n/, "")).mode, null);
    assert.throws(() => parseLoudnormReport(REPORT.replace('"dynamic"', '"adaptive"')),
      (e) => e instanceof MeasureError && e.code === "NO_REPORT" && /normalization_type/.test(e.message));
  });

  test("отчёт под -loglevel level+info (как его снимает рендер cut) разбирается так же", () => {
    const tagged = REPORT.replace("[Parsed_loudnorm_0 @ 000000dfe2392380]", "[Parsed_loudnorm_0 @ 000000dfe2392380] [info] ")
      .replace("Stream mapping:", "[info] Stream mapping:");
    assert.deepEqual(parseLoudnormReport(tagged), parseLoudnormReport(REPORT));
  });

  test("тишина: -inf/inf читаются как бесконечности, а не NaN", () => {
    const silent = REPORT.replace('"-51.75"', '"-inf"').replace('"-48.03"', '"-inf"').replace('"-0.03"', '"inf"');
    const m = parseLoudnormReport(silent);
    assert.equal(m.i, -Infinity);
    assert.equal(m.tp, -Infinity);
    assert.equal(m.targetOffset, Infinity);
  });

  test("нет отчёта loudnorm — отказ с кодом NO_REPORT, а не нули", () => {
    assert.throws(() => parseLoudnormReport("Invalid data found when processing input\n"),
      (e) => e instanceof MeasureError && e.code === "NO_REPORT");
  });

  test("мусор вместо числа — отказ, а не NaN вниз по трубе", () => {
    assert.throws(() => parseLoudnormReport(REPORT.replace('"-61.75"', '"abc"')),
      (e) => e instanceof MeasureError && e.code === "NO_REPORT" && /input_thresh/.test(e.message));
  });
});

describe("measureLoudness — один замер для первого прохода и для повторного", () => {
  test("отрезок клипа: -ss/-to до -i, только звук, loudnorm с целью и print_format=json", () => {
    let seen;
    const run = (cmd, args) => { seen = { cmd, args }; return { status: 0, stderr: REPORT }; };
    const m = measureLoudness("src.mp4", { start: 1, end: 5, target: CFG, run });
    assert.equal(m.i, -51.75);
    assert.equal(seen.cmd, "ffmpeg");
    const a = seen.args;
    assert.ok(a.indexOf("-ss") < a.indexOf("-i") && a.indexOf("-to") < a.indexOf("-i"), a.join(" "));
    assert.equal(a[a.indexOf("-ss") + 1], "1");
    assert.equal(a[a.indexOf("-to") + 1], "5");
    assert.equal(a[a.indexOf("-i") + 1], "src.mp4");
    assert.ok(a.includes("-vn"), "видео не декодируется");
    assert.equal(a[a.indexOf("-af") + 1], "loudnorm=I=-14:TP=-1:LRA=11:print_format=json");
    assert.deepEqual(a.slice(-3), ["-f", "null", "-"]);
  });

  test("готовый файл целиком: без -ss/-to", () => {
    let seen;
    measureLoudness("clip.mp4", { target: CFG, run: (cmd, args) => { seen = args; return { status: 0, stderr: REPORT }; } });
    assert.ok(!seen.includes("-ss") && !seen.includes("-to"), seen.join(" "));
  });

  test("в файле нет звуковой дорожки — код NO_AUDIO", () => {
    const run = () => ({ status: 234, stderr: "[out#0/null @ 0000] Output file does not contain any stream\nError opening output file -.\n" });
    assert.throws(() => measureLoudness("mute.mp4", { target: CFG, run }), (e) => e instanceof MeasureError && e.code === "NO_AUDIO");
  });

  test("ffmpeg упал или не запустился — код FFMPEG с хвостом stderr", () => {
    const bad = () => ({ status: 1, stderr: "a.mp4: Invalid data found when processing input\n" });
    assert.throws(() => measureLoudness("a.mp4", { target: CFG, run: bad }),
      (e) => e instanceof MeasureError && e.code === "FFMPEG" && /Invalid data/.test(e.message));
    const missing = () => ({ status: null, error: Object.assign(new Error("spawnSync ffmpeg ENOENT"), { code: "ENOENT" }), stderr: "" });
    assert.throws(() => measureLoudness("a.mp4", { target: CFG, run: missing }),
      (e) => e instanceof MeasureError && e.code === "FFMPEG" && /ENOENT/.test(e.message));
  });
});

describe("сборка второго прохода (lib/loudnorm.mjs)", () => {
  test("measured_* из первого прохода, offset, linear=true, цель I/TP/LRA, отчёт режима в JSON", () => {
    const m = parseLoudnormReport(REPORT);
    assert.equal(secondPassFilter(m, CFG),
      "loudnorm=I=-14:TP=-1:LRA=11:measured_I=-51.75:measured_TP=-48.03:measured_LRA=0.00:measured_thresh=-61.75:offset=-0.03:linear=true:print_format=json");
  });

  test("тишина (-inf) второй проход не собирает — нечего нормализовать", () => {
    assert.throws(() => secondPassFilter({ i: -Infinity, tp: -Infinity, lra: 0, thresh: -70, targetOffset: Infinity }, CFG), /measured_I/);
  });
});

describe("почему второй проход не linear (lib/loudnorm.mjs, linearBlocker)", () => {
  // замеры ступенчатого тона стенда cut-e2e, ffmpeg 9.1: отрезок 1–5 с, ступенька 8 dB
  const STEP = { i: -53.8, tp: -47.72, lra: 2, thresh: -63.8, targetOffset: -1.12 };

  test("LRA > 0, LRA ≤ цели, пик после усиления ≤ TP — препятствия нет", () => {
    assert.equal(linearBlocker(STEP, CFG), null);
  });

  test("ровный сигнал (LRA 0) — ffmpeg пропускает linear=true молча", () => {
    assert.match(linearBlocker(parseLoudnormReport(REPORT), CFG), /LRA отрезка 0/);
  });

  test("LRA отрезка шире цели", () => {
    assert.match(linearBlocker({ ...STEP, lra: 14.5 }, CFG), /LRA отрезка 14\.5 LU шире цели 11/);
  });

  test("пик после linear-усиления выше потолка TP (цель −5, TP −9 — фикстура audio-unreachable)", () => {
    assert.match(linearBlocker(STEP, { I: -5, TP: -9, LRA: 11 }), /пик после усиления 1\.08 dBTP выше потолка TP -9/);
  });
});

describe("цель громкости — config/audio.json", () => {
  test("в git: I=−14, TP=−1, LRA=11, допуск 1 LU", () => {
    const cfg = loadAudioConfig();
    assert.equal(AUDIO_CONFIG_PATH, join(ROOT, "config", "audio.json"));
    assert.deepEqual({ I: cfg.I, TP: cfg.TP, LRA: cfg.LRA, tolerance: cfg.tolerance }, CFG);
  });

  test("значение вне диапазона loudnorm или без допуска — отказ при чтении, а не тихий дефолт", () => {
    const dir = mkdtempSync(join(tmpdir(), "vf-audio-"));
    try {
      const write = (o) => { const p = join(dir, "a.json"); writeFileSync(p, JSON.stringify(o)); return p; };
      assert.throws(() => loadAudioConfig(write({ loudnorm: { I: -14, TP: -20, LRA: 11 }, tolerance_lu: 1 })), /TP/);
      assert.throws(() => loadAudioConfig(write({ loudnorm: { I: 0, TP: -1, LRA: 11 }, tolerance_lu: 1 })), /\bI\b/);
      assert.throws(() => loadAudioConfig(write({ loudnorm: { I: -14, TP: -1, LRA: 11 } })), /tolerance_lu/);
      assert.throws(() => loadAudioConfig(join(dir, "нет.json")), /audio/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("вердикт повторного замера", () => {
  test("в пределах допуска — ok; дальше 1 LU — отказ с расхождением", () => {
    assert.equal(loudnessVerdict({ i: -14.05 }, CFG).ok, true);
    assert.equal(loudnessVerdict({ i: -13.0 }, CFG).ok, true);
    const off = loudnessVerdict({ i: -12.69 }, CFG);
    assert.equal(off.ok, false);
    assert.equal(off.delta, 1.31);
    assert.equal(loudnessVerdict({ i: -Infinity }, CFG).ok, false);
  });
});

// «Второго разбора loudnorm/ebur128 в репо нет»: следы разбора отчёта — только в lib/measure.mjs.
// tests/ не в счёт (здесь живёт подложенный отчёт), node_modules и out/ — не код репо.
describe("один модуль замера громкости", () => {
  const SKIP = new Set(["node_modules", ".git", "out", "tests", "dist", "build"]);
  const CODE = new Set([".mjs", ".js", ".cjs", ".ts", ".tsx", ".py", ".ps1", ".sh"]);
  const TRACE = /ebur128|print_format\s*=|input_i\b|input_tp\b|Integrated loudness/;
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (SKIP.has(e.name) ? [] : walk(join(d, e.name))) : CODE.has(extname(e.name)) ? [join(d, e.name)] : []);

  test("разбор loudnorm/ebur128 есть только в scripts/lib/measure.mjs", () => {
    const hits = walk(ROOT).filter((f) => TRACE.test(readFileSync(f, "utf8"))).map((f) => relative(ROOT, f).replaceAll("\\", "/"));
    assert.deepEqual(hits, ["scripts/lib/measure.mjs"]);
  });

  test("cut.mjs берёт замер из lib/measure.mjs и второй проход из lib/loudnorm.mjs, своего фильтра не собирает", () => {
    const cut = readFileSync(join(ROOT, "scripts", "cut.mjs"), "utf8");
    assert.match(cut, /from "\.\/lib\/measure\.mjs"/);
    assert.match(cut, /from "\.\/lib\/loudnorm\.mjs"/);
    assert.doesNotMatch(cut.replace(/\/\/[^\n]*/g, ""), /loudnorm=/);
  });

});
