// cut-e2e.test.mjs — общий сквозной стенд cut.
// Стенд генерит lavfi-исходник (картинка + тон) и segments.json во временном каталоге, гоняет
// scripts/cut.mjs до рендера настоящим ffmpeg и читает клип (ffprobe, общий замер lib/measure.mjs)
// и sidecar. Каждая задача, меняющая выход cut, добавляет сюда свой случай — отдельным describe
// со ссылкой на задачу; помощники стенда (makeStand, runCut, probe, readSidecar) общие.
// Без ffmpeg/ffprobe — пропуск с «НЕ ПРОВЕРЕНО» (tests/helpers/need-tool.mjs), под VF_REQUIRE_TOOLS=1 провал.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, statSync, rmSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { needTool } from "./helpers/need-tool.mjs";
import { assertBytesEqual } from "./helpers/bytes.mjs";
import { hookAss } from "../scripts/lib/titles.mjs";
import { measureLoudness, probeMedia } from "../scripts/lib/measure.mjs";
import { loadAudioConfig } from "../scripts/lib/loudnorm.mjs";
import { check } from "../scripts/lib/schema.mjs";
import { buildClipSidecar } from "../scripts/lib/sidecar.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES = join(ROOT, "tests", "fixtures", "cut-e2e");
const noFfmpeg = needTool("ffmpeg") || needTool("ffprobe");

// ---- стенд -------------------------------------------------------------------------------------

/**
 * lavfi-исходник: testsrc2 (картинка) + тон 440 Гц. audio: "tone", "silence" (дорожка есть, цифровая
 * тишина), "none" (дорожки нет). Тон в окне клипа — ступенька: секунда toneDb, секунда toneDb − stepDb
 * (dB от штатной амплитуды sine 1/8). Ровный тон стенду не годится: у него LRA 0, и loudnorm ffmpeg 9.1
 * молча пропускает linear=true, а dynamic на тоне и так попадает в цель — один проход не отличить от двух.
 * Вне окна (до window[0] − 0.2 с и после window[1] + 0.2 с) уровень toneDb + outsideDb: замер всего файла
 * вместо отрезка даёт другое linear-усиление и уводит клип мимо цели.
 * audio: "clicks" — тихий ступенчатый тон и узкие щелчки почти на полной шкале (период 0.3 с, 0.2 мс): высокий
 * пик-фактор. После усиления до цели loudnorm уходит в dynamic, а AAC после его лимитера даёт true peak выше TP.
 * video: "black" — чёрный кадр вместо testsrc2: титр на нём виден счётом ярких пикселей (brightPixels).
 */
const CLICKS = "0.03*sin(2*PI*440*t)*(1+0.5*lt(mod(t,2),1))+0.99*lt(mod(t,0.3),0.0002)";
function makeSource(path, { seconds = 6, size = "640x360", rate = 25, audio = "tone", toneDb = 0, stepDb = 8,
  outsideDb = 14, window = [1, 5], video = "testsrc2" } = {}) {
  const picture = video === "two-colors"
    ? `color=c=red:duration=${seconds}:size=${size}:rate=${rate},drawbox=x=iw/2:w=iw/2:h=ih:color=blue:t=fill`
    : video === "black" ? `color=c=black:duration=${seconds}:size=${size}:rate=${rate}` : `testsrc2=duration=${seconds}:size=${size}:rate=${rate}`;
  const args = ["-v", "error", "-y", "-f", "lavfi", "-i", picture];
  if (audio === "clicks") {
    args.push("-f", "lavfi", "-i", `aevalsrc='${CLICKS}':d=${seconds}:s=48000`, "-c:a", "aac");
  } else if (audio !== "none") {
    const g = (db) => `pow(10,${db}/20)`;
    const outside = `lt(t,${window[0] - 0.2})+gt(t,${window[1] + 0.2})`;
    const tone = `volume='if(${outside},${g(toneDb + outsideDb)},if(lt(mod(t,2),1),${g(toneDb)},${g(toneDb - stepDb)}))':eval=frame`;
    args.push("-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}:sample_rate=48000`,
      "-af", audio === "silence" ? "volume=0" : tone, "-c:a", "aac");
  }
  args.push("-c:v", "libx264", "-pix_fmt", "yuv420p", "-shortest", path);
  const r = spawnSync("ffmpeg", args, { encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, `lavfi-исходник не собрался: ${r.stderr}`);
  return path;
}

/** Каталог прогона: исходник + segments.json (клипы cut режет в <dir>/clips). */
function makeStand(root, name, { source = {}, clips = [{ start: 1, end: 5, title: "тон", score: 90 }] } = {}) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const src = makeSource(join(dir, "source.mp4"), source);
  const seg = join(dir, "segments.json");
  writeFileSync(seg, JSON.stringify({ clips }, null, 2));
  return { dir, src, seg, clips: join(dir, "clips") };
}

/** cut.mjs как в проде (spawn точки входа). VF_AUDIO_CONFIG снаружи не наследуется. */
function runCut(stand, args = [], env = {}) {
  const r = spawnSync(process.execPath, [join(ROOT, "scripts", "cut.mjs"), stand.seg, stand.src, ...args], {
    cwd: ROOT, encoding: "utf8", timeout: 180_000,
    env: { ...process.env, GATEWAY_API_KEY: "", VF_AUDIO_CONFIG: "", ...env },
  });
  return { ...r, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

const readSidecar = (stand, name = "clip-01") => JSON.parse(readFileSync(join(stand.clips, `${name}.json`), "utf8"));

/** ffprobe клипа: размер видео и звук (null — дорожки нет). */
function probe(file) {
  const r = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height,sample_rate", "-of", "json", file],
    { encoding: "utf8", timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  const streams = JSON.parse(r.stdout).streams ?? [];
  const v = streams.find((s) => s.codec_type === "video");
  const a = streams.find((s) => s.codec_type === "audio");
  return { width: v?.width, height: v?.height, audio: a ? { codec: a.codec_name, rate: Number(a.sample_rate) } : null };
}

// ---- случаи --------------------------------------------------------------------------------------

describe("сквозной стенд cut (ffmpeg, lavfi-исходник)", { skip: noFfmpeg }, () => {
  let root;
  const cfg = loadAudioConfig();
  before(() => { root = mkdtempSync(join(tmpdir(), "vf-cut-e2e-")); });

  test("precheck cut собирает контактный лист раскладки экспорта до рендера", () => {
    const st = makeStand(root, "precheck-sheet", { source: { audio: "none" } });
    const sheet = join(st.dir, "50% preview.png");
    const r = spawnSync(process.execPath, [join(ROOT, "scripts", "precheck.mjs"), "cut", st.seg, st.src, "--sheet", sheet],
      { encoding: "utf8", timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    const { width, height } = probe(sheet);
    assert.equal(width, 2304);
    assert.ok(height > width, `лист портретной раскладки: ${width}×${height}`);
    assert.equal(existsSync(st.clips), false);
  });

  test("cut находит дыру до рендера, а --no-precheck объявляет обход", () => {
    const st = makeStand(root, "precheck-gap", { source: { audio: "none" }, clips: [{ start: 4, end: 8, score: 90 }] });
    const r = runCut(st);
    assert.equal(r.status, 1, r.out);
    assert.match(r.stderr, /PRECHECK GAP:.*clip-01/);
    assert.equal(existsSync(st.clips), false);
    const bypass = runCut(st, ["--no-precheck"]);
    assert.equal(bypass.status, 1, bypass.out);
    assert.match(bypass.stderr, /PRECHECK.*--no-precheck/);
    assert.ok(existsSync(join(st.clips, "clip-01.part.mp4")));
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  describe("маска по словарю", () => {
    function standWithVocab(name) {
      const st = makeStand(root, name, { source: { toneDb: -30 } });
      const vocab = join(st.dir, "animals.json");
      writeFileSync(vocab, JSON.stringify({ name: "animals", language: "ru", purpose: "тест",
        units: [{ forms: ["кошка", "кошки"], weight: 2 }] }));
      writeFileSync(join(st.dir, "transcript.json"), JSON.stringify({ segments: [
        { start: 1, end: 5, text: "У кошки, кошки и её соседей был дом." },
      ] }));
      return { st, vocab, mp4: join(st.clips, "clip-01.mp4") };
    }

    function audio(file, window = []) {
      const [start, end] = window;
      const output = start == null ? ["-c:a", "copy", "-f", "adts"]
        : ["-ss", String(start), "-to", String(end), "-f", "s16le"];
      const r = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-map", "0:a:0",
        ...output, "-"], { timeout: 30_000 });
      assert.equal(r.status, 0, String(r.stderr));
      assert.ok(r.stdout.length > 0);
      return r.stdout;
    }

    function peakDb(file, start, end) {
      const pcm = audio(file, [start, end]);
      let peak = 0;
      for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
      return 20 * Math.log10(peak / 32768);
    }

    test("без words.json маскирует SRT, сохраняет звук и отмечает причину в sidecar", () => {
      const { st, vocab, mp4 } = standWithVocab("vocab-no-words");
      const base = runCut(st, ["--no-crop"]);
      assert.equal(base.status, 0, base.out);
      assert.equal(readSidecar(st).vocab_mask, undefined);
      const aac = audio(mp4);
      const result = runCut(st, ["--no-crop", "--vocab", vocab, "--mask-audio"]);
      assert.equal(result.status, 0, result.out);
      assert.match(readFileSync(join(st.clips, "clip-01.srt"), "utf8"), /У \*{5}, \*{5} и её соседей был дом\./);
      assertBytesEqual(audio(mp4), aac);
      const sidecar = readSidecar(st);
      assert.deepEqual(sidecar.vocab_mask, {
        name: "animals", subtitle_matches: 2, audio: "no_words", muted_intervals: 0, zero_length: 0,
      });
      assert.deepEqual(check("sidecar", sidecar, { def: "clip" }), []);
    });

    test("глушит только длительную отметку по флагу, нулевую оставляет без изменения в звуке", () => {
      const { st, vocab, mp4 } = standWithVocab("vocab-words");
      writeFileSync(join(st.dir, "words.json"), JSON.stringify({ words: [
        { word: "кошки,", start: 2.2, end: 2.8, speaker: null },
        { word: "кошки", start: 3.3, end: 3.3, speaker: null },
      ] }));
      const args = ["--no-crop"];
      const base = runCut(st, args);
      assert.equal(base.status, 0, base.out);
      const aac = audio(mp4);
      args.push("--vocab", vocab);
      const off = runCut(st, args);
      assert.equal(off.status, 0, off.out);
      assertBytesEqual(audio(mp4), aac);
      assert.equal(readSidecar(st).vocab_mask.audio, "disabled");
      const on = runCut(st, [...args, "--mask-audio"]);
      assert.equal(on.status, 0, on.out);
      assert.ok(peakDb(mp4, 1.3, 1.7) < -60);
      assert.ok(peakDb(mp4, 0.7, 1.1) > -60);
      assert.ok(peakDb(mp4, 1.9, 2.1) > -60);
      assert.ok(peakDb(mp4, 2.25, 2.35) > -60);
      assert.match(readFileSync(join(st.clips, "clip-01.srt"), "utf8"), /У \*{5}, \*{5} и её соседей был дом\./);
      assert.deepEqual(readSidecar(st).vocab_mask, {
        name: "animals", subtitle_matches: 2, audio: "silence", muted_intervals: 1, zero_length: 1,
      });
    });
  });

  describe("громкость клипа −14 LUFS, два прохода loudnorm", () => {
    test("стенд различает отрезок и весь файл, а у отрезка LRA > 0 (иначе linear не включится)", () => {
      const st = makeStand(root, "self", { source: { toneDb: -30 } });
      const seg = measureLoudness(st.src, { start: 1, end: 5, target: cfg });
      const whole = measureLoudness(st.src, { target: cfg });
      assert.ok(seg.lra > 0 && seg.lra <= cfg.LRA, `LRA отрезка ${seg.lra}`);
      assert.ok(whole.i - seg.i > 5, `весь файл ${whole.i} LUFS, отрезок ${seg.i} LUFS — замер не того отрезка стенд не заметит`);
    });

    test("базовый случай: клип 9:16 со звуком, sidecar прежний + громкость на цели, второй проход linear", () => {
      const st = makeStand(root, "base", { source: { toneDb: -30 } });
      const r = runCut(st);
      assert.equal(r.status, 0, r.out);
      const mp4 = join(st.clips, "clip-01.mp4");
      assert.ok(existsSync(mp4), r.out);
      assert.ok(!existsSync(join(st.clips, "clip-01.part.mp4")), "черновик рендера убран");
      const p = probe(mp4);
      assert.deepEqual({ w: p.width, h: p.height }, { w: 1080, h: 1920 });
      assert.deepEqual(p.audio, { codec: "aac", rate: 48000 });
      const sc = readSidecar(st);
      assert.equal(sc.synthetic, false);
      assert.equal(sc.layout, "crop");
      assert.deepEqual([sc.start, sc.end], [1, 5]);
      assert.equal(sc.loudness.target_lufs, cfg.I);
      assert.ok(Math.abs(sc.loudness.lufs - cfg.I) <= cfg.tolerance, JSON.stringify(sc.loudness));
      assert.ok(sc.loudness.source_lufs < -40, `исходник тихий: ${JSON.stringify(sc.loudness)}`);
      assert.ok(Number.isFinite(sc.loudness.true_peak) && sc.loudness.true_peak <= 0, JSON.stringify(sc.loudness));
      // режим второго прохода — из отчёта самого ffmpeg: однопроходный loudnorm дал бы dynamic
      assert.equal(sc.loudness.mode, "linear", JSON.stringify(sc.loudness));
      assert.doesNotMatch(r.stderr, /dynamic|РЕЖИМ НЕИЗВЕСТЕН/, r.stderr);
    });

    test("тихий и громкий исходник дают клипы с разницей не больше 1 LU", () => {
      const quiet = makeStand(root, "quiet", { source: { toneDb: -30 } });
      const loud = makeStand(root, "loud", { source: { toneDb: 14, outsideDb: 3 } }); // вне окна −1 dBFS, без клиппинга
      const srcLufs = [quiet, loud].map((s) => measureLoudness(s.src, { start: 1, end: 5, target: cfg }).i);
      assert.ok(srcLufs[0] < cfg.I - 30 && srcLufs[1] > cfg.I + 2, `тихий ниже цели, громкий выше: ${srcLufs}`);
      for (const s of [quiet, loud]) { const r = runCut(s); assert.equal(r.status, 0, r.out); }
      const [q, l] = [quiet, loud].map((s) => measureLoudness(join(s.clips, "clip-01.mp4"), { target: cfg }).i);
      assert.ok(Math.abs(q - l) <= 1, `тихий ${q} LUFS, громкий ${l} LUFS — разница ${Math.abs(q - l).toFixed(2)} LU`);
      assert.ok(Math.abs(q - cfg.I) <= cfg.tolerance && Math.abs(l - cfg.I) <= cfg.tolerance, `цель ${cfg.I}: ${q}, ${l}`);
      assert.deepEqual([quiet, loud].map((s) => readSidecar(s).loudness.mode), ["linear", "linear"]);
    });

    test("повторный замер дальше 1 LU от цели — rc 1, клип не выдан за готовый", () => {
      const st = makeStand(root, "unreachable", { source: { toneDb: -30 } });
      const r = runCut(st, [], { VF_AUDIO_CONFIG: join(FIXTURES, "audio-unreachable.json") });
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, /VF_AUDIO_CONFIG/, "подменённый конфиг объявлен");
      // причина из _doc фикстуры: linear упирается в потолок TP, dynamic с лимитером −9 dBTP цели −5 не достаёт
      assert.match(r.stderr, /clip-01 — второй проход loudnorm ушёл в dynamic: пик после усиления [-\d.]+ dBTP выше потолка TP -9/, r.stderr);
      assert.match(r.out, /FAIL clip-01: расхождение с ожидаемым — lufs \(громкость, LUFS\): ожидали -5 ± 1, получили -?\d+(\.\d+)? \(разница -?\d+(\.\d+)?\)/, r.out);
      assert.ok(!existsSync(join(st.clips, "clip-01.mp4")), "негодный клип не лежит под именем готового");
      assert.ok(!existsSync(join(st.clips, "clip-01.json")), "sidecar на негодный клип не пишется");
      assert.ok(existsSync(join(st.clips, "clip-01.part.mp4")), "черновик оставлен для разбора");
    });

    test("FAIL после удачного прогона: прежний clip-01.mp4 не тронут, и строка FAIL говорит, что он не подтверждён", () => {
      const st = makeStand(root, "rerun", { source: { toneDb: -30 } });
      assert.equal(runCut(st).status, 0);
      const before = readFileSync(join(st.clips, "clip-01.mp4"));
      const r = runCut(st, [], { VF_AUDIO_CONFIG: join(FIXTURES, "audio-unreachable.json") });
      assert.equal(r.status, 1, r.out);
      assert.match(r.stderr, /FAIL clip-01: расхождение с ожидаемым — lufs .*прежний clip-01\.mp4 и его sidecar — от прошлого прогона, этим прогоном не подтверждены/, r.stderr);
      assert.ok(before.equals(readFileSync(join(st.clips, "clip-01.mp4"))), "прежний клип не перезаписан негодным");
      assert.equal(readSidecar(st).loudness.target_lufs, cfg.I, "sidecar прошлого прогона на месте");
    });

    test("исходник без звуковой дорожки: клип получает тихую дорожку, пропуск нормализации объявлен", () => {
      const st = makeStand(root, "mute", { source: { audio: "none" } });
      const r = runCut(st);
      assert.equal(r.status, 0, r.out);
      assert.match(r.stderr, /НЕТ ЗВУКА: clip-01/);
      assert.deepEqual(probe(join(st.clips, "clip-01.mp4")).audio, { codec: "aac", rate: 48000 });
      assertSilentStreams(join(st.clips, "clip-01.mp4"), readSidecar(st).measured);
      assert.deepEqual(readSidecar(st).loudness, { target_lufs: cfg.I, skipped: "no_audio" });
    });

    test("дорожка с цифровой тишиной: нормализовать нечего, пропуск объявлен", () => {
      const st = makeStand(root, "silence", { source: { audio: "silence" } });
      const r = runCut(st);
      assert.equal(r.status, 0, r.out);
      assert.match(r.stderr, /ТИШИНА: clip-01/);
      assert.ok(probe(join(st.clips, "clip-01.mp4")).audio, "дорожка осталась");
      assert.deepEqual(readSidecar(st).loudness, { target_lufs: cfg.I, skipped: "silence" });
    });
  });

  describe("segments на входе и sidecar на выходе — по схеме, одна дверь lib/sidecar.mjs", () => {
    const FULL_CLIP = {
      start: 1, end: 5, title: "тон", hook: "крючок", rationale: "почему", description: "суть", tags: ["a", "b"], score: 90,
      hook_score: 80, flow_score: 90, payoff_score: 100, start_curated: 0.8, mid_start: false, end_curated: 5, mid_end: null,
    };

    test("sidecar реального прогона проходит схему клипа cut и ядро, а поля segments, которых он не знает, не мешают", () => {
      const st = makeStand(root, "w3t1-ok", { source: { toneDb: -30 }, clips: [FULL_CLIP] });
      const r = runCut(st);
      assert.equal(r.status, 0, r.out);
      const sc = readSidecar(st);
      assert.deepEqual(check("sidecar", sc, { def: "clip" }), [], JSON.stringify(sc));
      assert.deepEqual(check("sidecar", sc), []);
      assert.deepEqual([sc.title, sc.hook, sc.description, sc.tags, sc.score], ["тон", "крючок", "суть", ["a", "b"], 90]);
      assert.equal(sc.synthetic, false);
      assert.deepEqual(sc, buildClipSidecar({ clip: FULL_CLIP, source: st.src, layout: sc.layout, cropX: sc.crop_x ?? null, loudness: sc.loudness, measured: sc.measured }),
        "sidecar на диске — ровно то, что собирает дверь");
      assert.deepEqual(readdirSync(st.clips).filter((n) => /\.tmp$|\.lock/.test(n)), [], "запись sidecar не оставила следов");
    });

    test("sidecar клипа без title, hook и tags (куратор не дал) — прежние пустые значения, схема проходит", () => {
      const st = makeStand(root, "w3t1-bare", { source: { toneDb: -30 }, clips: [{ start: 1, end: 5, score: 90 }] });
      const r = runCut(st);
      assert.equal(r.status, 0, r.out);
      const sc = readSidecar(st);
      assert.deepEqual([sc.title, sc.hook, sc.description, sc.tags], ["", "", "", []]);
      assert.deepEqual(check("sidecar", sc, { def: "clip" }), []);
    });

    for (const [name, segments, path] of [
      ["tags строкой", { clips: [{ start: 1, end: 5, title: "тон", score: 90, tags: "a, b" }] }, "/clips/0/tags"],
      ["start строкой", { clips: [{ start: "1", end: 5, title: "тон", score: 90 }] }, "/clips/0/start"],
      ["нет end", { clips: [{ start: 1, title: "тон", score: 90 }] }, "/clips/0/end"],
      ["score строкой", { clips: [{ start: 1, end: 5, title: "тон", score: "90" }] }, "/clips/0/score"],
      ["нет clips", { source: "x" }, "/clips"],
    ]) {
      test(`битый segments.json (${name}) — rc 2 до рендера: путь назван, ни клипа, ни каталога clips/`, () => {
        const st = makeStand(root, `w3t1-bad-${name.replace(/\W+/g, "-")}`, { source: { toneDb: -30 } });
        writeFileSync(st.seg, JSON.stringify(segments));
        const r = runCut(st);
        assert.equal(r.status, 2, r.out);
        assert.match(r.stderr, new RegExp(path.replaceAll("/", "\\/")), r.stderr);
        assert.match(r.stderr, /segments\.json/);
        assert.ok(!existsSync(st.clips), "станция успела завести clips/ на негодном входе");
      });
    }

    test("segments.json не JSON — тоже rc 2, а не стек", () => {
      const st = makeStand(root, "w3t1-notjson", { source: { toneDb: -30 } });
      writeFileSync(st.seg, '{"clips": [{"start": 1');
      const r = runCut(st);
      assert.equal(r.status, 2, r.out);
      assert.match(r.stderr, /не JSON/);
      assert.doesNotMatch(r.stderr, /^\s+at /m);
    });
  });

  describe("замер готового клипа (ffprobe + общий замер громкости) в sidecar, вердикт verified", () => {
    // ffmpeg рендера получает -r <VF_TEST_FORCE_FPS> перед выходным файлом: клип выходит с частотой, которой станция не ждала
    const preload = () => {
      const f = join(root, "force-fps.mjs");
      writeFileSync(f, [
        'import cp from "node:child_process";',
        'import { syncBuiltinESMExports } from "node:module";',
        "const real = cp.spawnSync;",
        "cp.spawnSync = (command, args, options) => {",
        '  if (command === "ffmpeg" && Array.isArray(args) && args.at(-1) !== "-" && process.env.VF_TEST_FORCE_FPS) {',
        '    return real(command, [...args.slice(0, -1), "-r", process.env.VF_TEST_FORCE_FPS, args.at(-1)], options);',
        "  }",
        "  return real(command, args, options);",
        "};",
        "syncBuiltinESMExports();",
      ].join("\n"));
      return pathToFileURL(f).href;
    };

    test("sidecar клипа несёт замер: длительность, размер файла, кадр, fps, кодеки, LUFS и true peak — всё совпадает с ffprobe, verified", () => {
      const st = makeStand(root, "w4t2-ok", { source: { toneDb: -30 } });
      const r = runCut(st);
      assert.equal(r.status, 0, r.out);
      const mp4 = join(st.clips, "clip-01.mp4");
      const sc = readSidecar(st);
      const m = sc.measured;
      assert.deepEqual(check("sidecar", sc, { def: "clip" }), [], JSON.stringify(sc));
      assert.equal(m.verified, true);
      assert.equal(m.size_bytes, statSync(mp4).size, "размер — размер файла на диске");
      const t = JSON.parse(spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name,width,height,r_frame_rate", "-of", "json", mp4], { encoding: "utf8" }).stdout);
      assert.ok(Math.abs(m.duration_s - Number(t.format.duration)) < 0.001, `${m.duration_s} / ${t.format.duration}`);
      assert.ok(Math.abs(m.duration_s - 4) <= 0.25, `клип 1–5 с: ${m.duration_s}`);
      assert.deepEqual([m.width, m.height, m.fps, m.video_codec, m.audio_codec], [1080, 1920, 25, "h264", "aac"]);
      assert.equal(m.lufs, sc.loudness.lufs, "громкость в замере — тот же замер, что в loudness (одна функция, один проход)");
      assert.equal(m.true_peak, sc.loudness.true_peak);
      assert.equal(m.lufs, measureLoudness(mp4, { target: cfg }).i, "и тот же, что даёт общая функция по готовому файлу");
      // ожидание станции — в записи: цель громкости из config/audio.json. Пик в вердикт не входит (его не обещает AAC после
      // лимитера): он в записи и в «ПИК» в stderr, когда выше TP цели + допуск — здесь клип чистый, предупреждения нет
      assert.deepEqual(m.expected.lufs, { target: cfg.I, tolerance: cfg.tolerance });
      assert.ok(!("true_peak" in m.expected), JSON.stringify(m.expected));
      assert.ok(Number.isFinite(m.true_peak) && m.true_peak <= cfg.TP + cfg.tolerance, `true_peak ${m.true_peak}`);
      assert.doesNotMatch(r.stderr, /ПИК:/, r.stderr);
      assert.deepEqual([m.expected.width, m.expected.height, m.expected.video_codec, m.expected.audio_codec], [1080, 1920, "h264", "aac"]);
      assert.equal(m.expected.fps.target, 25);
      assert.equal(m.expected.duration_s.target, 4);
    });

    test("true peak выше TP цели + допуск: станция говорит «ПИК: clip-01» в stderr, но клип выдан (rc 0, verified) — пик не в вердикте", () => {
      const st = makeStand(root, "w4t2-peak", { source: { audio: "clicks" } });
      const r = runCut(st);
      assert.equal(r.status, 0, r.out);
      const sc = readSidecar(st);
      // самопроверка стенда: источник и в самом деле даёт перелёт — иначе тест молчал бы вместо предупреждения
      const ceiling = cfg.TP + cfg.tolerance;
      assert.ok(sc.measured.true_peak > ceiling, `стенд не дал перелёта: true_peak ${sc.measured.true_peak}, потолок ${ceiling}`);
      assert.match(r.stderr, new RegExp(`^ПИК: clip-01 — true peak ${sc.measured.true_peak} dBTP выше ${ceiling} `, "m"), r.stderr);
      assert.equal(sc.measured.verified, true);
      assert.ok(!("true_peak" in sc.measured.expected), "пик не входит в ожидание станции");
      assert.ok(existsSync(join(st.clips, "clip-01.mp4")));
    });

    test("--layout none: ожидаемый размер — размер исходника, а не 1080×1920", () => {
      const st = makeStand(root, "w4t2-none", { source: { toneDb: -30 } });
      const r = runCut(st, ["--layout", "none"]);
      assert.equal(r.status, 0, r.out);
      const m = readSidecar(st).measured;
      assert.deepEqual([m.width, m.height, m.expected.width, m.expected.height, m.verified], [640, 360, 640, 360, true]);
    });

    test("--layout none, исходник с поворотом 90 (портретная запись телефона): ожидаемый размер — после автоповорота (360x640), а не кодированный", () => {
      const st = makeStand(root, "w4t2-none-rot", { source: { toneDb: -30 } });
      const rot = join(st.dir, "rot.mp4");
      const c = spawnSync("ffmpeg", ["-v", "error", "-y", "-display_rotation", "90", "-i", st.src, "-c", "copy", rot], { encoding: "utf8", timeout: 60_000 });
      assert.equal(c.status, 0, c.stderr);
      const side = JSON.parse(spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,width,height:stream_side_data=rotation", "-of", "json", rot], { encoding: "utf8" }).stdout);
      const v = side.streams.find((s) => s.codec_type === "video");
      assert.deepEqual([v.width, v.height, Math.abs(v.side_data_list?.[0]?.rotation)], [640, 360, 90], "самопроверка стенда: кодировано 640x360 и поворот 90");
      const r = runCut({ ...st, src: rot }, ["--layout", "none"]);
      assert.equal(r.status, 0, r.out);
      const m = readSidecar(st).measured;
      assert.deepEqual([m.width, m.height, m.expected.width, m.expected.height, m.verified], [360, 640, 360, 640, true]);
      assert.deepEqual([probe(join(st.clips, "clip-01.mp4")).width, probe(join(st.clips, "clip-01.mp4")).height], [360, 640]);
    });

    test("немой вход и цифровая тишина дают AAC без замеренной громкости", () => {
      const mute = makeStand(root, "w4t2-mute", { source: { audio: "none" } });
      assert.equal(runCut(mute).status, 0);
      const m = readSidecar(mute).measured;
      assert.equal(m.verified, true);
      assert.equal(m.audio_codec, "aac");
      assert.ok(!("lufs" in m) && !("true_peak" in m), JSON.stringify(m));
      assert.equal(m.expected.audio_codec, "aac");
      assert.ok(!("lufs" in m.expected), "громкость не ждали — не нормализовали");

      const silent = makeStand(root, "w4t2-silent", { source: { audio: "silence" } });
      assert.equal(runCut(silent).status, 0);
      const s = readSidecar(silent).measured;
      assert.equal(s.audio_codec, "aac");
      assert.ok(!("lufs" in s) && !("lufs" in s.expected), JSON.stringify(s));
    });

    test("подложенный клип с другим fps (ffmpeg отдал 30 к/с при 25 в исходнике) — rc 1, поле fps названо, клипа и sidecar нет, черновик остался", () => {
      const st = makeStand(root, "w4t2-fps", { source: { toneDb: -30 } });
      const r = runCut(st, [], { VF_TEST_FORCE_FPS: "30", NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${preload()}`.trim() });
      assert.equal(r.status, 1, r.out);
      assert.match(r.stderr, /FAIL clip-01: расхождение с ожидаемым — fps \(частота кадров\): ожидали 25 ± 0\.01, получили 30/, r.stderr);
      assert.ok(!existsSync(join(st.clips, "clip-01.mp4")), "негодный клип лёг под именем готового");
      assert.ok(!existsSync(join(st.clips, "clip-01.json")), "sidecar на негодный клип");
      assert.ok(existsSync(join(st.clips, "clip-01.part.mp4")), "черновик для разбора");
    });

    test("клип выходит за конец исходника: вместо 4 с получилось 2 — rc 1, поле duration_s названо", () => {
      const st = makeStand(root, "w4t2-tail", { source: { toneDb: -30 }, clips: [{ start: 4, end: 8, title: "хвост", score: 90 }] });
      const r = runCut(st);
      assert.equal(r.status, 1, r.out);
      assert.match(r.stderr, /FAIL clip-01: расхождение с ожидаемым — duration_s \(длительность, с\): ожидали 4 ± 0\.25, получили 2/, r.stderr);
      assert.ok(!existsSync(join(st.clips, "clip-01.json")));
    });

    test("два клипа, годный и негодный по длине: rc 1 в итоге, годный выдан со своим sidecar, негодный — без", () => {
      const st = makeStand(root, "w4t2-two", { source: { toneDb: -30 }, clips: [{ start: 1, end: 5, title: "ok", score: 90 }, { start: 4, end: 8, title: "хвост", score: 90 }] });
      const r = runCut(st);
      assert.equal(r.status, 1, r.out);
      assert.equal(readSidecar(st, "clip-01").measured.verified, true);
      assert.ok(existsSync(join(st.clips, "clip-01.mp4")));
      assert.ok(!existsSync(join(st.clips, "clip-02.json")) && !existsSync(join(st.clips, "clip-02.mp4")));
      assert.match(r.stdout, /1\/2 clips rendered/);
    });
  });

  describe("CTA-титр в хвосте клипа, выход клипов на час (654), --dry-run", () => {
    const FIXTURE_DIR = join(ROOT, "tests", "fixtures", "contract", "cut");
    const FIXTURE = JSON.parse(readFileSync(join(FIXTURE_DIR, "segments.json"), "utf8"));
    const CTA = "Ссылка в профиле";
    const BLACK = { video: "black", toneDb: -30 }; // титр на чёрном кадре виден счётом ярких точек

    /** Яркие точки кадра клипа в момент t: серая плоскость (format=gray), байт > 100; чёрный в TV-диапазоне — 16. */
    function brightPixels(file, t) {
      const r = spawnSync("ffmpeg", ["-v", "error", "-ss", String(t), "-i", file, "-frames:v", "1", "-vf", "format=gray", "-f", "rawvideo", "-"],
        { timeout: 30_000, maxBuffer: 16 << 20 });
      assert.equal(r.status, 0, String(r.stderr));
      assert.ok(r.stdout.length > 0, `кадр клипа на ${t} с не получен`);
      let n = 0;
      for (const b of r.stdout) if (b > 100) n++;
      return n;
    }

    /**
     * Полоса ярких строк кадра клипа в момент t: первая и последняя строка с яркой точкой (y от верха кадра), число точек всего
     * и по строкам; null — кадр чёрный. Кадр — серая плоскость (format=gray), яркая точка — байт > 100.
     */
    function brightBand(file, t) {
      const { width, height } = probe(file);
      const r = spawnSync("ffmpeg", ["-v", "error", "-ss", String(t), "-i", file, "-frames:v", "1", "-vf", "format=gray", "-f", "rawvideo", "-"],
        { timeout: 30_000, maxBuffer: 16 << 20 });
      assert.equal(r.status, 0, String(r.stderr));
      assert.equal(r.stdout.length, width * height, `кадр клипа на ${t} с не ${width}x${height}`);
      const rows = new Array(height).fill(0);
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (r.stdout[y * width + x] > 100) rows[y]++;
      const top = rows.findIndex((n) => n > 0);
      if (top < 0) return null;
      const bottom = height - 1 - [...rows].reverse().findIndex((n) => n > 0);
      return { top, bottom, count: rows.reduce((a, b) => a + b, 0), within: (from, to) => rows.slice(from, to + 1).reduce((a, b) => a + b, 0) };
    }

    /** Реплика транскрипта примерно на len символов: слова целиком, не длиннее len. */
    function replica(len) {
      const words = "Сегодня мы поговорим о том, как работает система и почему это важно для каждого из нас всерьёз и надолго, друзья".split(" ");
      let s = "";
      for (let i = 0; ; i++) { const next = s ? `${s} ${words[i % words.length]}` : words[0]; if (next.length > len) return s; s = next; }
    }

    /** События ASS: Dialogue → {start, end (с), style, text}. */
    function assEvents(file) {
      const sec = (t) => { const m = /^(\d+):(\d\d):(\d\d)\.(\d\d)$/.exec(t); assert.ok(m, `время ASS «${t}»`); return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 100; };
      return readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.startsWith("Dialogue:")).map((l) => {
        const f = l.slice("Dialogue:".length).trim().split(",");
        return { start: sec(f[1]), end: sec(f[2]), style: f[3], text: f.slice(9).join(",") };
      });
    }

    test("segments с cta: ASS-событие на последних 3 с, титр вжат в хвост кадра (а до него кадр чёрный), sidecar несёт cta", () => {
      const st = makeStand(root, "w5t2-cta", { source: BLACK, clips: [{ start: 1, end: 5, title: "тон", score: 90, cta: CTA }] });
      const r = runCut(st);
      assert.equal(r.status, 0, r.out);
      assert.deepEqual(assEvents(join(st.clips, "clip-01-cta.ass")), [{ start: 1, end: 4, style: "Cta", text: CTA }], "клип 4 с, призыв на последних 3");
      const mp4 = join(st.clips, "clip-01.mp4");
      assert.equal(brightPixels(mp4, 0.5), 0, "до окна призыва кадр чёрный");
      assert.ok(brightPixels(mp4, 3.5) > 500, "в хвосте кадра титра нет");
      const sc = readSidecar(st);
      assert.equal(sc.cta, CTA);
      assert.equal(sc.measured.verified, true, "титр не сбил замер готового клипа");
      assert.deepEqual(check("sidecar", sc, { def: "clip" }), []);
      assert.match(r.stdout, /1\/1 clips rendered/);
    });

    test("--cta-dur 1.5: окно — последние 1.5 с; до него кадр чёрный", () => {
      const st = makeStand(root, "w5t2-dur", { source: BLACK, clips: [{ start: 1, end: 5, title: "тон", score: 90, cta: CTA }] });
      const r = runCut(st, ["--cta-dur", "1.5"]);
      assert.equal(r.status, 0, r.out);
      const [e] = assEvents(join(st.clips, "clip-01-cta.ass"));
      assert.deepEqual([e.start, e.end], [2.5, 4]);
      const mp4 = join(st.clips, "clip-01.mp4");
      assert.equal(brightPixels(mp4, 2.0), 0);
      assert.ok(brightPixels(mp4, 3.5) > 500);
    });

    test("клип короче --cta-dur: титр на весь клип, и станция говорит об этом; --cta-dur 0 — rc 2", () => {
      const st = makeStand(root, "w5t2-short", { source: BLACK, clips: [{ start: 1, end: 5, title: "тон", score: 90, cta: CTA }] });
      const r = runCut(st, ["--cta-dur", "10"]);
      assert.equal(r.status, 0, r.out);
      assert.match(r.stderr, /CTA: clip-01 короче --cta-dur 10 с — титр на весь клип/);
      const [e] = assEvents(join(st.clips, "clip-01-cta.ass"));
      assert.deepEqual([e.start, e.end], [0, 4]);
      const bad = runCut(makeStand(root, "w5t2-zero", { source: BLACK }), ["--cta-dur", "0"]);
      assert.equal(bad.status, 2, bad.out);
    });

    test("без текста из исходных данных титра нет: cta не задан, null, пусто или пробелы — выход прежний (ни -cta.ass, ни cta в sidecar, хвост кадра чёрный)", () => {
      const base = { start: 1, end: 5, title: "тон", hook: "Крючок", description: "Ссылка в профиле", tags: ["ссылка"], score: 90 };
      const st = makeStand(root, "w5t2-none", { source: BLACK, clips: [base, { ...base, cta: null }, { ...base, cta: "" }, { ...base, cta: "   " }] });
      const r = runCut(st);
      assert.equal(r.status, 0, r.out);
      assert.deepEqual(readdirSync(st.clips).filter((n) => /cta/i.test(n)), [], "станок завёл файл призыва без текста из исходных данных");
      for (const n of ["clip-01", "clip-02", "clip-03", "clip-04"]) {
        assert.ok(!("cta" in readSidecar(st, n)), `${n}: cta в sidecar без текста`);
        assert.equal(brightPixels(join(st.clips, `${n}.mp4`), 3.5), 0, `${n}: в хвосте кадра что-то нарисовано`);
      }
      assert.doesNotMatch(r.stderr, /CTA/);
    });

    test("sidecar.cta — тот самый текст, что вжат в ролик: скобки и переводы строк из исходных данных убраны и там и там", () => {
      const st = makeStand(root, "w5t2-same-text", { source: BLACK, clips: [{ start: 1, end: 5, title: "тон", score: 90, cta: "Ссылка {в}\nпрофиле" }] });
      const r = runCut(st);
      assert.equal(r.status, 0, r.out);
      const [e] = assEvents(join(st.clips, "clip-01-cta.ass"));
      assert.equal(e.text, "Ссылка в профиле");
      assert.equal(readSidecar(st).cta, e.text, "sidecar говорит не то, что в кадре");
    });

    test("повторный прогон без призыва не оставляет в clips/ устаревший clip-NN-cta.ass", () => {
      const st = makeStand(root, "w5t2-stale", { source: BLACK, clips: [{ start: 1, end: 5, title: "тон", score: 90, cta: CTA }] });
      assert.equal(runCut(st).status, 0);
      assert.ok(existsSync(join(st.clips, "clip-01-cta.ass")));
      const again = runCut(st, ["--no-cta"]);
      assert.equal(again.status, 0, again.out);
      assert.ok(!existsSync(join(st.clips, "clip-01-cta.ass")), "файл призыва прошлого прогона остался лежать");
      assert.ok(!("cta" in readSidecar(st)), "sidecar второго прогона несёт cta");
      // тот же результат, когда у клипа в segments.json призыв убрали
      writeFileSync(st.seg, JSON.stringify({ clips: [{ start: 1, end: 5, title: "тон", score: 90, cta: CTA }] }));
      assert.equal(runCut(st).status, 0);
      assert.ok(existsSync(join(st.clips, "clip-01-cta.ass")));
      writeFileSync(st.seg, JSON.stringify({ clips: [{ start: 1, end: 5, title: "тон", score: 90 }] }));
      assert.equal(runCut(st).status, 0);
      assert.ok(!existsSync(join(st.clips, "clip-01-cta.ass")));
    });

    test("--dry-run устаревший clip-NN-cta.ass не трогает: план ничего не пишет и ничего не удаляет", () => {
      const st = makeStand(root, "w5t2-stale-dry", { source: BLACK, clips: [{ start: 1, end: 5, title: "тон", score: 90, cta: CTA }] });
      assert.equal(runCut(st).status, 0);
      const r = runCut(st, ["--dry-run", "--no-cta"]);
      assert.equal(r.status, 0, r.out);
      assert.ok(existsSync(join(st.clips, "clip-01-cta.ass")), "dry-run удалил файл");
    });

    test("--no-cta: cta в segments есть, а титр выключен — файла нет, в sidecar нет, хвост кадра чёрный", () => {
      const st = makeStand(root, "w5t2-nocta", { source: BLACK, clips: [{ start: 1, end: 5, title: "тон", score: 90, cta: CTA }] });
      const r = runCut(st, ["--no-cta"]);
      assert.equal(r.status, 0, r.out);
      assert.ok(!existsSync(join(st.clips, "clip-01-cta.ass")));
      assert.ok(!("cta" in readSidecar(st)));
      assert.equal(brightPixels(join(st.clips, "clip-01.mp4"), 3.5), 0);
    });

    /** Рендер клипа с флагами и полоса его кадра в момент t (клип — clip-01, дорожки вывода перезаписываются). */
    function bandOf(st, flags, t) {
      const r = runCut(st, flags);
      assert.equal(r.status, 0, r.out);
      return brightBand(join(st.clips, "clip-01.mp4"), t);
    }
    const GAP_PX = 40; // зазор между полосами: ниже него два титра на глаз слипаются

    test("призыв не накрывает субтитры: реплика из транскрипта на 90, 110 и 140 символов", () => {
      for (const len of [90, 110, 140]) { // 4, 5 и 7 строк субтитров: верх реплики поднимается, призыв внизу её накрывал
        const st = makeStand(root, `w5t2-over-subs-${len}`, { source: BLACK, clips: [{ start: 1, end: 5, title: "тон", score: 90, cta: CTA }] });
        writeFileSync(join(st.dir, "transcript.json"), JSON.stringify({ segments: [{ start: 1, end: 5, text: ` ${replica(len)}` }] }));
        const subs = bandOf(st, ["--no-cta"], 3.5);
        const cta = bandOf(st, ["--no-subs"], 3.5);
        assert.ok(subs && cta, `${len} симв.: полоса субтитров ${JSON.stringify(subs)}, призыва ${JSON.stringify(cta)} — на чёрном кадре должны быть обе`);
        const [upper, lower] = cta.top < subs.top ? [cta, subs] : [subs, cta];
        assert.ok(lower.top - upper.bottom >= GAP_PX,
          `${len} симв.: призыв y ${cta.top}–${cta.bottom}, субтитры y ${subs.top}–${subs.bottom} — зазор ${lower.top - upper.bottom} px, нужно от ${GAP_PX}`);
        // итоговый кадр: в строках призыва нет ничьего чужого — ярких точек столько же, сколько у призыва без субтитров (±15 %)
        const both = bandOf(st, [], 3.5);
        const inCta = both.within(cta.top, cta.bottom);
        assert.ok(Math.abs(inCta - cta.count) <= cta.count * 0.15, `${len} симв.: в строках призыва ${inCta} ярких точек, у призыва одного ${cta.count}`);
        assert.ok(Math.abs(both.within(subs.top, subs.bottom) - subs.count) <= subs.count * 0.15, `${len} симв.: в строках субтитров не то, что у субтитров одних`);
      }
    });

    test("призыв не накрывает хук: короткий клип, оба титра на экране вместе", () => {
      const hook = "Вот что на самом деле происходит с вашими деньгами пока вы смотрите это видео до конца";
      const st = makeStand(root, "w5t2-over-hook", { source: BLACK, clips: [{ start: 1, end: 5, title: "тон", hook, score: 90, cta: CTA }] });
      const h = bandOf(st, ["--no-cta"], 1.7); // хук идёт 0–2.5 с, призыв на последних 3 с клипа в 4 с: 1–4 с — вместе 1–2.5 с
      const c = bandOf(st, ["--no-hook"], 1.7);
      assert.ok(h && c, `хук ${JSON.stringify(h)}, призыв ${JSON.stringify(c)}`);
      const [upper, lower] = c.top < h.top ? [c, h] : [h, c];
      assert.ok(lower.top - upper.bottom >= GAP_PX, `хук y ${h.top}–${h.bottom}, призыв y ${c.top}–${c.bottom} — зазор ${lower.top - upper.bottom} px, нужно от ${GAP_PX}`);
      assert.ok(h.bottom - h.top > 200, `хук на ${h.bottom - h.top} px — в тесте нужен хук в четыре строки (около 250 px), короче зазор ничего не доказывает`);
    });

    /** Стенд на фикстуре segments.json контракта: те же четыре клипа, транскрипт рядом, исходник lavfi 6 с. */
    const fixtureStand = (name) => {
      const st = makeStand(root, name, { source: { toneDb: -30 }, clips: FIXTURE.clips });
      copyFileSync(join(FIXTURE_DIR, "transcript.json"), join(st.dir, "transcript.json"));
      return st;
    };
    /** Аргументы ffmpeg клипа из плана: строка «ffmpeg clip-NN: [...]». */
    const planArgs = (out, name) => {
      const m = new RegExp(`^ffmpeg ${name}: (\\[.*\\])$`, "m").exec(out);
      assert.ok(m, `в плане нет аргументов ffmpeg ${name}:\n${out}`);
      return JSON.parse(m[1]);
    };
    const vfOf = (args) => args[args.indexOf("-vf") + 1];

    test("--dry-run: клипы после отсева и аргументы ffmpeg без рендера и без записи", () => {
      const st = fixtureStand("w5t2-plan");
      const before = readdirSync(st.dir).sort();
      const r = runCut(st, ["--dry-run"]);
      assert.equal(r.status, 0, r.out);
      assert.match(r.stdout, /\[dry-run\] рендер не выполнен, ничего не записано/);
      assert.deepEqual(readdirSync(st.dir).sort(), before, "dry-run что-то записал рядом с segments.json");
      assert.ok(!existsSync(st.clips), "dry-run завёл clips/");
      // отсев: клип 3 (score 30) ниже порога 55 — в плане его нет; на пороге (55) и без оценки — есть
      assert.match(r.stdout, /anti-slop: 1 клип\(ов\) ниже порога 55/);
      assert.match(r.stdout, /клипов в плане 3 \(\+1 отсеяно по score\)/, "знаменатель «3 из 4» читался как «3 из 4 в плане»: отсеянный клип в плане не числится");
      assert.doesNotMatch(r.stdout, /^ffmpeg clip-03:/m);
      const one = planArgs(r.stdout, "clip-01");
      assert.deepEqual(one.slice(one.indexOf("-ss"), one.indexOf("-ss") + 4), ["-ss", "1", "-to", "5"]);
      assert.equal(one.at(-1), "clip-01.part.mp4");
      assert.equal(one[one.indexOf("-i") + 1], st.src);
      assert.match(vfOf(one), /subtitles=clip-01\.srt/);
      assert.match(vfOf(one), /ass=clip-01-hook\.ass/);
      assert.match(vfOf(one), /ass=clip-01-cta\.ass/, "у клипа с cta в плане нет призыва");
      assert.match(r.stdout, /CTA 1–4 с «Ссылка в профиле»/);
      const two = planArgs(r.stdout, "clip-02");
      assert.match(vfOf(two), /ass=clip-02-hook\.ass/);
      assert.doesNotMatch(JSON.stringify(two), /-cta\.ass/, "у клипа без cta в аргументах ffmpeg следов призыва нет");
      const four = planArgs(r.stdout, "clip-04");
      assert.doesNotMatch(vfOf(four), /(^|,)ass=/, "у клипа без hook и cta титров ASS нет");
    });

    test("--dry-run --no-cta: у клипа с cta призыва в плане нет; ничего не записано, ffmpeg-черновика нет", () => {
      const st = fixtureStand("w5t2-plan-nocta");
      const r = runCut(st, ["--dry-run", "--no-cta"]);
      assert.equal(r.status, 0, r.out);
      assert.doesNotMatch(JSON.stringify(planArgs(r.stdout, "clip-01")), /-cta\.ass/);
      assert.doesNotMatch(r.stdout, /CTA 1/);
      assert.ok(!existsSync(st.clips));
    });

    test("станок печатает число клипов выше --min-score на час исходника (фикстура segments.json, dry-run)", () => {
      const st = fixtureStand("w5t2-yield");
      const r = runCut(st, ["--dry-run"]);
      assert.equal(r.status, 0, r.out);
      const seconds = probeMedia(st.src).duration_s; // длина исходника — ffprobe, как у станции
      const m = /^выход: клипов не ниже --min-score 55: (\d+) из (\d+) \(без оценки: (\d+)\) · исходник ([\d.]+) ч \(([\d.]+) с\) · ([\d.]+) в час$/m.exec(r.stdout);
      assert.ok(m, `нет строки выхода:\n${r.stdout}`);
      assert.deepEqual(m.slice(1, 4).map(Number), [2, 4, 1], "из фикстуры: 90 и 55 выше порога, 30 ниже, без оценки — отдельно");
      assert.equal(m[4], (seconds / 3600).toFixed(2));
      assert.equal(Number(m[5]), Math.round(seconds * 10) / 10);
      assert.equal(m[6], (2 / (seconds / 3600)).toFixed(1), "число на час — клипы выше порога / часы исходника");
      // тот же порог строже: выше 60 остаётся один клип
      const strict = runCut(st, ["--dry-run", "--min-score", "60"]);
      assert.match(strict.stdout, /клипов не ниже --min-score 60: 1 из 4/);
    });

    test("настоящий прогон тоже печатает выход; все клипы ниже порога — rc 1, и «0 в час» всё равно напечатано", () => {
      const st = makeStand(root, "w5t2-yield-run", { source: { toneDb: -30 } });
      const ok = runCut(st);
      assert.equal(ok.status, 0, ok.out);
      assert.match(ok.stdout, /^выход: клипов не ниже --min-score 55: 1 из 1 .* в час$/m);
      const weak = runCut(makeStand(root, "w5t2-yield-weak", { source: { toneDb: -30 } }), ["--min-score", "100"]);
      assert.equal(weak.status, 1, weak.out);
      assert.match(weak.stdout, /^выход: клипов не ниже --min-score 100: 0 из 1 .* 0\.0 в час$/m);
    });
  });

  describe("хук за субъектом", () => {
    // Чёрный кадр и --layout none: хук — единственное яркое на кадре. Маска подкладывается швом VF_SUBJECT_MASK_FILE
    // (сеть не нужна): белая маска во весь кадр = «субъект везде» — хук в своём окне должен исчезнуть целиком.
    const BLACK = { video: "black", toneDb: -30 };
    const CLIP = [{ start: 1, end: 5, title: "тон", score: 90, hook: "ХУК ЗА СУБЪЕКТОМ" }];
    function bright(file, t) {
      const r = spawnSync("ffmpeg", ["-v", "error", "-ss", String(t), "-i", file, "-frames:v", "1", "-vf", "format=gray", "-f", "rawvideo", "-"],
        { timeout: 30_000, maxBuffer: 16 << 20 });
      assert.equal(r.status, 0, String(r.stderr));
      let n = 0;
      for (const b of r.stdout) if (b > 100) n++;
      return n;
    }
    function maskVideo(dir, color) {
      const file = join(dir, `mask-${color}.mkv`);
      const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=640x360:r=25:d=2.5`,
        "-c:v", "ffv1", "-pix_fmt", "gray", file], { encoding: "utf8", timeout: 60_000 });
      assert.equal(r.status, 0, r.stderr);
      return file;
    }

    test("белая маска прячет хук в его окне, sidecar несёт hook_behind, промежуточная маска убрана", () => {
      const st = makeStand(root, "hb-white", { source: BLACK, clips: CLIP });
      const plain = runCut(st, ["--layout", "none", "--no-precheck"]);
      assert.equal(plain.status, 0, plain.out);
      const over = bright(join(st.clips, "clip-01.mp4"), 1);
      assert.ok(over > 100, `без флага хук виден: ${over} ярких точек`);
      assert.equal(Object.hasOwn(readSidecar(st), "hook_behind"), false);

      const r = runCut(st, ["--layout", "none", "--no-precheck", "--hook-behind"], { VF_SUBJECT_MASK_FILE: maskVideo(st.dir, "white") });
      assert.equal(r.status, 0, r.out);
      assert.match(r.stderr, /HOOK_BEHIND: clip-01 — маска подложена/);
      const mp4 = join(st.clips, "clip-01.mp4");
      assert.equal(bright(mp4, 1), 0, "хук за субъектом во весь кадр не виден");
      const sc = readSidecar(st);
      assert.equal(sc.hook_behind, true);
      assert.equal(sc.measured.verified, true);
      assert.deepEqual(check("sidecar", sc, { def: "clip" }), []);
      assert.equal(existsSync(join(st.clips, "clip-01-mask.mkv")), false, "маска — промежуточный файл");
    });

    test("чёрная маска (субъекта нет) — хук виден как без флага; клип без звука тоже собирается", () => {
      const st = makeStand(root, "hb-black", { source: { ...BLACK, audio: "none" }, clips: CLIP });
      const r = runCut(st, ["--layout", "none", "--no-precheck", "--hook-behind"], { VF_SUBJECT_MASK_FILE: maskVideo(st.dir, "black") });
      assert.equal(r.status, 0, r.out);
      assert.ok(bright(join(st.clips, "clip-01.mp4"), 1) > 100, "пустая маска не прячет хук");
      assert.equal(readSidecar(st).hook_behind, true);
    });

    test("маски нет — предупреждение HOOK_BEHIND, хук поверх кадра, ключа hook_behind нет", () => {
      const st = makeStand(root, "hb-missing", { source: BLACK, clips: CLIP });
      const r = runCut(st, ["--layout", "none", "--no-precheck", "--hook-behind"], { VF_SUBJECT_MASK_FILE: join(st.dir, "нет.mkv") });
      assert.equal(r.status, 0, r.out);
      assert.match(r.stderr, /HOOK_BEHIND: clip-01 — маска недоступна \(нет файла подмены маски .*\); хук поверх кадра/);
      assert.ok(bright(join(st.clips, "clip-01.mp4"), 1) > 100);
      assert.equal(Object.hasOwn(readSidecar(st), "hook_behind"), false);
    });

    test("--dry-run показывает граф с маской и ничего не пишет", () => {
      const st = makeStand(root, "hb-dry", { source: BLACK, clips: CLIP });
      const r = runCut(st, ["--layout", "none", "--no-precheck", "--hook-behind", "--dry-run"], { VF_SUBJECT_MASK_FILE: maskVideo(st.dir, "white") });
      assert.equal(r.status, 0, r.out);
      assert.match(r.stdout, /хук clip-01-hook\.ass 0–2\.5 с за субъектом/);
      assert.match(r.stdout, /"-i","clip-01-mask\.mkv","-filter_complex",".*alphamerge.*overlay=eof_action=pass:enable='lt\(t,2\.5\)'/);
      assert.equal(existsSync(st.clips), false);
    });
  });
});

describe("геометрия по кадрам", { skip: noFfmpeg }, () => {
  let root;
  before(() => { root = mkdtempSync(join(tmpdir(), "vf-cut-layout-")); });
  after(() => rmSync(root, { recursive: true, force: true }));

  const clip = { start: 0, end: 2, score: 90, hook: "Хук",
    frames: { no_face: false, head_bbox: [[0.4, 0.1, 0.6, 0.2]],
      hook_head_bbox: [[0.4, 0, 0.6, 0.3]], hook_window_s: 2, source_subtitle_band: 0.8 } };
  const stand = (name, c = clip, size = "640x360") => makeStand(root, name, {
    source: { size, audio: "none", seconds: 2, rate: 10 }, clips: [c],
  });
  const plan = (st, flags = []) => {
    const r = runCut(st, ["--dry-run", ...flags]);
    assert.equal(r.status, 0, r.out);
    return JSON.parse(r.stdout.match(/^ffmpeg clip-01: (.*)$/m)[1]);
  };
  const render = (st, flags = []) => {
    const r = runCut(st, flags);
    assert.equal(r.status, 0, r.out);
    return readFileSync(join(st.clips, "clip-01-hook.ass"), "utf8");
  };
  const margin = (ass) => Number(ass.match(/^Dialogue: .*?,Hook,,0,0,(\d+),,/m)[1]);

  test("SPLIT: выбор CLI, шов 960, SRT на шве, левый план сверху", () => {
    const faces = [
      { bbox: [0.7, 0.25, 0.8, 0.45], cx: 0.75 },
      { bbox: [0.2, 0.25, 0.3, 0.45], cx: 0.25 },
    ];
    const st = makeStand(root, "split", {
      source: { audio: "none", seconds: 2, rate: 10, size: "960x360", video: "two-colors" },
      clips: [{ ...clip, cta: "Призыв", frames: {
        no_face: false, speaker_x: [0.25, 0.75],
        faces: Array.from({ length: 10 }, (_, i) => i < 6 ? faces : [faces[i % 2]]),
        head_bbox: [faces[1].bbox],
        hook_head_bbox: [[0.2, 0, 0.3, 0.975]], hook_window_s: 2,
      } }],
    });
    writeFileSync(join(st.dir, "transcript.json"), JSON.stringify({
      segments: [{ start: 0, end: 2, text: "Субтитры на шве" }],
    }));
    const videoFilter = (args) => args[args.indexOf("-vf") + 1];
    const fit = videoFilter(plan(st));
    assert.match(fit, /boxblur/);
    assert.doesNotMatch(fit, /vstack/);
    const auto = videoFilter(plan(st, ["--split-auto"]));
    assert.match(auto, /vstack/);
    assert.doesNotMatch(auto, /boxblur/);
    const explicit = plan(st, ["--layout", "split"]);
    assert.match(videoFilter(explicit), /subtitles=.*Alignment=6,MarginV=960/);
    render(st);
    const fitSidecar = readSidecar(st);
    assert.equal(fitSidecar.layout, "fit");
    assert.equal(Object.hasOwn(fitSidecar, "split_ranges"), false);
    const defaultHook = render(st, ["--split-auto"]);
    const sc = readSidecar(st);
    assert.equal(sc.layout, "split");
    assert.deepEqual(sc.split_ranges, [{ from: 0, to: 2, seam_y: 960 }]);
    const file = join(st.clips, "clip-01.mp4");
    const { width, height } = probe(file);
    assert.deepEqual([width, height], [1080, 1920]);
    const frame = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-frames:v", "1", "-vf", "format=rgb24",
      "-f", "rawvideo", "-"], { maxBuffer: 8 << 20, timeout: 30_000 });
    assert.equal(frame.status, 0, String(frame.stderr));
    const channel = (x, y, c) => frame.stdout[(y * width + x) * 3 + c];
    for (const [y, dominant, other] of [[959, 0, 2], [960, 2, 0]]) {
      const rgb = [0, 1, 2].map((c) => channel(40, y, c));
      assert.ok(rgb[dominant] > 200 && rgb[other] < 50, `строка ${y}: RGB ${rgb}`);
    }
    const hasWhite = (y) => Array.from({ length: width }, (_, x) => x)
      .some((x) => [0, 1, 2].every((c) => channel(x, y, c) > 210));
    const subtitleTop = Array.from({ length: 200 }, (_, i) => 900 + i).find(hasWhite);
    assert.ok(subtitleTop >= 960 && subtitleTop < 1030, `верх субтитров: ${subtitleTop}`);

    const hook = render(st, ["--layout", "split", "--hook-place"]);
    assert.match(hook, /\\clip\(0,0,1080,960\)/);
    assert.match(readFileSync(join(st.clips, "clip-01-cta.ass"), "utf8"), /\\clip\(0,0,1080,960\)/);
    // Левое окно x=38, w=404. Рамка исходника x=192..288, y=90..162.
    assert.deepEqual(readSidecar(st).head_bbox, [[154 / 404, 0.125, 250 / 404, 0.225]]);
    // Рамка хука закрывает y=0..936, включая обычные y=200..280.
    // Однострочный хук высотой 80 меньше всего перекрывает лицо на y=880..960.
    assert.equal(margin(defaultHook), 0);
    assert.notEqual(margin(hook), margin(defaultHook));
    assert.equal(margin(hook) + 80, 960);
  });

  test("явный SPLIT без рамок предупреждает и рендерит обе половины", () => {
    const st = stand("split-no-faces");
    const r = runCut(st, ["--layout", "split"]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stderr, /SPLIT_COND: .*нет.*рамок/);
    assert.equal(readSidecar(st).layout, "split");
  });

  test("портрет 9:16 с текстом сохраняет исходную ширину и высоту", () => {
    const st = stand("portrait", { ...clip, frames: { no_face: true, onscreen_text: true } }, "180x320");
    const r = runCut(st);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(probe(join(st.clips, "clip-01.mp4")), { width: 180, height: 320, audio: { codec: "aac", rate: 48000 } });
    assert.equal(readSidecar(st).layout, "none");
  });

  test("без флагов прежние фильтры геометрии и хука плюс тихий вход", () => {
    const st = stand("baseline");
    assert.deepEqual(plan(st), ["-hide_banner", "-nostats", "-loglevel", "level+info", "-y",
      "-ss", "0", "-to", "2", "-i", st.src,
      "-f", "lavfi", "-t", "2", "-i", "anullsrc=r=48000:cl=stereo", "-map", "0:v:0", "-map", "1:a:0", "-shortest",
      "-vf", "crop=ih*9/16:ih,scale=1080:1920,ass=clip-01-hook.ass",
      "-c:v", "libx264", "-preset", "fast", "-crf", "20", "-c:a", "aac", "-movflags", "+faststart", "clip-01.part.mp4"]);
    const baselineAss = render(st);
    assert.equal(baselineAss, hookAss(clip.hook, 2.5));
    assert.equal(margin(baselineAss), 0);
    assert.deepEqual(readSidecar(st).head_bbox, [[0.1881, 0.1, 0.8218, 0.2]]);
    assert.equal(margin(render(st, ["--hook-place"])),
      Math.ceil(clip.frames.hook_head_bbox[0][3] * 1920));
  });

  test("с флагами полоса срезается до раскладки, рамки пересчитаны, ASS сдвинут", () => {
    const st = stand("enabled");
    const flags = ["--subs-band", "--hook-place"];
    assert.ok(plan(st, flags).includes("crop=iw:288:0:0,crop=ih*9/16:ih,scale=1080:1920,ass=clip-01-hook.ass"));
    const r = runCut(st, flags);
    assert.equal(r.status, 0, r.out);
    const sc = readSidecar(st);
    assert.equal(sc.source_subtitle_band, 0.8);
    assert.deepEqual(sc.head_bbox, [[0.1111, 0.125, 0.9012, 0.25]]);
    const faceBottom = clip.frames.hook_head_bbox[0][3] * 360 / 288;
    assert.equal(margin(readFileSync(join(st.clips, "clip-01-hook.ass"), "utf8")), Math.ceil(faceBottom * 1920));
    assert.ok(!plan(st, [...flags, "--no-subs"]).some((arg) => arg.startsWith("crop=iw:")));
    render(st, [...flags, "--no-subs"]);
    assert.equal(readSidecar(st).source_subtitle_band, undefined);
  });

  test("субтитры из transcript.json ограничивают высоту хука", () => {
    const faceBottom = 0.725;
    const st = stand("own-subs", { ...clip, frames: {
      hook_window_s: 2, hook_head_bbox: [[0.4, 0, 0.6, faceBottom], [0.48, 0.755, 0.52, 0.9]],
    } });
    writeFileSync(join(st.dir, "transcript.json"), JSON.stringify({ segments: [
      { start: 0, end: 2, text: "Реплика" },
    ] }));
    const oneLineHeight = 80;
    assert.equal(margin(render(st, ["--hook-place"])), 0.75 * 1920 - oneLineHeight);
    assert.match(readFileSync(join(st.clips, "clip-01.srt"), "utf8"), /Реплика/);
    assert.equal(margin(render(st, ["--hook-place", "--no-subs"])), Math.ceil(faceBottom * 1920));
  });

  test("в fit сохранённая полоса исходника ограничивает хук выше нижней четверти", () => {
    const lines = 8;
    const st = stand("retained-fit", { ...clip, hook: Array(lines).fill("Хук").join("\\N"),
      frames: { ...clip.frames, hook_head_bbox: [[0, 0, 1, 0.3]] } }, "360x360");
    const flags = ["--layout", "fit", "--hook-place", "--subs-band"];
    const fitHeight = 1080;
    const fitTop = (1920 - fitHeight) / 2 + 80;
    const bandPixel = fitTop + clip.frames.source_subtitle_band * fitHeight;
    const mappedBand = Math.round(bandPixel / 1920 * 10_000) / 10_000;
    assert.equal(margin(render(st, [...flags, "--no-subs"])),
      Math.floor(mappedBand * 1920) - lines * 80);
    assert.equal(readSidecar(st).source_subtitle_band, undefined);
    assert.equal(margin(render(st, [...flags])), 1500 - lines * 80);
    assert.equal(readSidecar(st).source_subtitle_band, clip.frames.source_subtitle_band);
  });

  const curateFrames = (st, scenario = "ok") => {
    const calls = join(st.dir, "calls.jsonl");
    const preload = join(st.dir, "vision.mjs");
    writeFileSync(preload, `
      import { appendFileSync } from "node:fs";
      globalThis.fetch = async (_, init) => {
        const body = JSON.parse(init.body);
        const [prompt, image] = body.messages[0].content;
        if (typeof body.messages[0].content === "string") {
          const content = JSON.stringify({ clips: [{ start: 0, end: 16, score: 90 }] });
          return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }));
        }
        appendFileSync(process.env.VF_TEST_VISION_CALLS, JSON.stringify([body.model, prompt.text, image.image_url.url.startsWith("data:image/jpeg;base64,")]) + "\\n");
        const band = prompt.text.includes("burned-in");
        if (process.env.VF_TEST_VISION_SCENARIO === "blind" ||
            (process.env.VF_TEST_VISION_SCENARIO === "extras" && (band || ++heads > 3))) {
          return new Response("vision refused", { status: 400 });
        }
        const result = band
          ? { top: 0.8 }
          : { face: true, slide_or_screen_text: false, head_bbox: [256, 36, 384, 72],
              face_bboxes: [[256, 36, 384, 72], [448, 72, 576, 108]] };
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) }, finish_reason: "stop" }] }));
      };
      let heads = 0;
    `);
    const mode = scenario === "select" ? [] : ["--frames-only", "--subs-band", "--hook-place"];
    const r = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, join(ROOT, "scripts", "curate.mjs"),
      join(st.dir, "transcript.json"), "--video", st.src, ...mode], {
      encoding: "utf8", timeout: 60_000,
      env: { ...process.env, GATEWAY_API_KEY: "test-key", GATEWAY_URL: "http://127.0.0.1:9/v1", VF_TEST_VISION_CALLS: calls, VF_TEST_VISION_SCENARIO: scenario },
    });
    assert.equal(r.status, scenario === "blind" ? 1 : 0, r.stderr);
    const sent = readFileSync(calls, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const { frames } = JSON.parse(readFileSync(st.seg, "utf8")).clips[0];
    return { sent, frames, stderr: r.stderr };
  };

  test("curate пишет рамки лиц после отбора и в --frames-only с подменённым vision-pool", () => {
    const { sent, frames } = curateFrames(stand("curate-frames"));
    assert.equal(sent.length, 12);
    assert.ok(sent.every(([pool, , jpeg]) => pool === "vision-pool" && jpeg));
    assert.equal(sent.filter(([, prompt]) => prompt.includes("burned-in")).length, 3);
    assert.deepEqual(frames.head_bbox, Array(3).fill([0.4, 0.1, 0.6, 0.2]));
    const faces = Array(3).fill([
      { bbox: [0.4, 0.1, 0.6, 0.2], cx: 0.5 },
      { bbox: [0.7, 0.2, 0.9, 0.3], cx: 0.8 },
    ]);
    assert.deepEqual(frames.faces, faces);
    assert.deepEqual(frames.hook_head_bbox, Array(6).fill([0.4, 0.1, 0.6, 0.2]));
    assert.equal(frames.source_subtitle_band, 0.8);

    const st = makeStand(root, "curate-select", { source: { audio: "none", seconds: 18, rate: 10 } });
    writeFileSync(join(st.dir, "transcript.json"), JSON.stringify({
      segments: [{ start: 0, end: 16, text: "Здесь полное предложение с достаточным количеством слов для тестового отбора." }],
    }));
    const selected = curateFrames(st, "select");
    assert.equal(selected.sent.length, 3);
    assert.deepEqual(selected.frames.faces, faces);
  });

  test("сбой запросов полосы и окна хука сохраняется в segments и stderr", () => {
    const st = stand("curate-extras-fail");
    const { sent, frames, stderr } = curateFrames(st, "extras");
    assert.equal(sent.length, 10);
    assert.match(frames.subtitle_band_error, /400/);
    assert.match(stderr, /SUBTITLE_BAND:.*400/);
    assert.equal(frames.hook_head_bbox, null);
    assert.match(frames.hook_head_bbox_error, /400/);
    assert.match(stderr, /HOOK_HEAD_BBOX:.*400/);
    assert.equal(margin(render(st, ["--hook-place"])), 0);
  });

  test("если обзорные кадры не разобраны, curate пропускает оба дополнительных запроса", () => {
    const { sent, frames, stderr } = curateFrames(stand("curate-blind"), "blind");
    assert.equal(sent.length, 3);
    assert.match(frames.error, /400/);
    assert.match(stderr, /FRAMES_PARTIAL/);
    assert.equal(frames.source_subtitle_band, undefined);
    assert.equal(frames.hook_head_bbox, undefined);
  });

  test("сбой проверки полосы оставляет прежнюю раскладку, рендер завершается", () => {
    const st = stand("band-failure", { ...clip, frames: { subtitle_band_error: "таймаут" } });
    const r = runCut(st, ["--subs-band"]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stderr, /SUBTITLE_BAND.*таймаут/);
    assert.equal(readSidecar(st).source_subtitle_band, undefined);
  });
});

describe("cut: пересборка выбранной версии", { skip: noFfmpeg }, () => {
  test("старая основа без loudness получает собственный замер при пересборке", (t) => {
    const root = mkdtempSync(join(tmpdir(), "vf-cut-old-loudness-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const st = makeStand(root, "run");
    const first = runCut(st, ["--layout", "none"]);
    assert.equal(first.status, 0, first.out);
    const legacy = readSidecar(st);
    delete legacy.loudness;
    writeFileSync(join(st.clips, "clip-01.json"), JSON.stringify(legacy));
    const second = runCut(st, ["--only", "1", "--new-version"]);
    assert.equal(second.status, 0, second.out);
    const side = readSidecar(st, "clip-01-v2");
    assert.ok(Number.isFinite(side.loudness.lufs));
    assert.ok(Math.abs(side.loudness.lufs - loadAudioConfig().I) <= loadAudioConfig().tolerance);
    assert.equal(readSidecar(st).loudness, undefined);
  });

  test("reframe затем tighten_pauses проходит, повторный reframe сохраняет версии и даёт rc 2", (t) => {
    const root = mkdtempSync(join(tmpdir(), "vf-cut-tightened-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const st = makeStand(root, "run", { source: { stepDb: 100 } });
    const first = runCut(st, ["--layout", "crop"]);
    assert.equal(first.status, 0, first.out);
    const reframe = runCut(st, ["--only", "1", "--new-version", "--layout", "none"]);
    assert.equal(reframe.status, 0, reframe.out);
    assert.equal(readSidecar(st, "clip-01-v2").layout, "none");
    const jump = spawnSync(process.execPath, [join(ROOT, "scripts", "jumpcut.mjs"),
      join(st.clips, "clip-01-v2.mp4"), "--new-version", "--from", "0", "--to", "4"], { encoding: "utf8", timeout: 120_000 });
    assert.equal(jump.status, 0, jump.stderr);
    assert.ok(readSidecar(st, "clip-01-v3").tightened.removed_s > 0);
    const snapshot = () => Object.fromEntries(readdirSync(st.clips).map((file) => [file, versionHash(join(st.clips, file))]));
    const before = snapshot();
    const retry = runCut(st, ["--only", "1", "--new-version", "--layout", "fit"]);
    assert.equal(retry.status, 2, retry.out);
    assert.match(retry.out, /пересборка станцией cut вернула бы паузы/);
    assert.deepEqual(snapshot(), before);
  });

  test("--only сохраняет номер, версии наследуют границы и окно, файлы основ неизменны", (t) => {
    const root = mkdtempSync(join(tmpdir(), "vf-cut-versions-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const st = makeStand(root, "run", { clips: [
      { start: 0, end: 3, title: "сосед", score: 90 },
      { start: 1, end: 5, title: "клип", hook: "Хук", score: 90 },
      { start: 1, end: 4, title: "слабый", score: 10 },
    ] });
    writeFileSync(join(st.dir, "transcript.json"), JSON.stringify({ segments: [{ start: 1, end: 3, text: "Реплика" }] }));
    const run = (...args) => { const r = runCut(st, args); assert.equal(r.status, 0, r.out); };
    const snapshot = () => Object.fromEntries(readdirSync(st.clips).map((file) => [file, versionHash(join(st.clips, file))]));
    const segHash = versionHash(st.seg);
    run("--only", "02", "--layout", "none");
    assert.ok(!existsSync(join(st.clips, "clip-01.mp4")));
    assert.ok(existsSync(join(st.clips, "clip-02.mp4")));
    writeFileSync(join(st.clips, "clip-01.json"), "{}");
    const before = snapshot();
    run("--only", "02", "--new-version", "--dry-run");
    assert.deepEqual(snapshot(), before);
    run("--only", "02", "--new-version", "--start", "1.5", "--end", "4.5", "--layout", "crop", "--crop-x", "0.7");
    const v2 = readSidecar(st, "clip-02-v2");
    assert.deepEqual(v2.replaces, { file: "clip-02.mp4", sha256: before["clip-02.mp4"] });
    assert.deepEqual([v2.start, v2.end, v2.layout, v2.crop_x], [1.5, 4.5, "crop", 0.7]);
    assert.deepEqual(probe(join(st.clips, "clip-02-v2.mp4")).width, 1080);
    for (const [file, hash] of Object.entries(before)) assert.equal(versionHash(join(st.clips, file)), hash);
    for (const suffix of [".srt", "-hook.ass"]) assert.ok(existsSync(join(st.clips, "clip-02-v2" + suffix)));
    const v2Files = snapshot();
    run("--only", "02", "--new-version");
    const v3 = readSidecar(st, "clip-02-v3");
    assert.deepEqual(v3.replaces, { file: "clip-02-v2.mp4", sha256: v2Files["clip-02-v2.mp4"] });
    assert.deepEqual([v3.start, v3.end, v3.layout, v3.crop_x], [1.5, 4.5, "crop", 0.7]);
    for (const [file, hash] of Object.entries(v2Files)) assert.equal(versionHash(join(st.clips, file)), hash);
    assert.equal(versionHash(st.seg), segHash);
  });

  test("ошибочные флаги, слабый клип и кроп за кадром дают rc 2 без записи", (t) => {
    const root = mkdtempSync(join(tmpdir(), "vf-cut-version-usage-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const st = makeStand(root, "run", { clips: [{ start: 1, end: 5, score: 90 }, { start: 1, end: 4, score: 10 }] });
    for (const [args, message] of [
      [["--start", "2"], /--only/], [["--end", "3"], /--only/], [["--crop-x", "0.5"], /--only/],
      [["--only", "3"], /диапазон/], [["--only", "2"], /min-score/],
      [["--only", "1", "--crop-x", "0.5"], /--layout crop/],
      [["--only", "1", "--layout", "crop", "--crop-x", "0.01"], /за кадр/],
      [["--only", "1", "--start", "5"], /--start.*--end/],
    ]) {
      const r = runCut(st, args);
      assert.equal(r.status, 2, r.out);
      assert.match(r.out, message);
      assert.ok(!existsSync(st.clips));
    }
  });
});

import { sha256File as versionHash } from "../scripts/lib/select.mjs";

describe("предполётная проверка источника cut", () => {
  test("контракт cut объявляет код 3", () => {
    const result = spawnSync(process.execPath, [join(ROOT, "scripts", "cut.mjs"), "--contract", "--json"],
      { cwd: ROOT, encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(JSON.parse(result.stdout).exit_codes.some(({ code }) => code === 3), "в контракте cut отсутствует код 3");
  });

  function sourceStand(t) {
    const dir = mkdtempSync(join(tmpdir(), "vf-cut-precheck-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const seg = join(dir, "segments.json");
    writeFileSync(seg, JSON.stringify({ clips: [{ start: 0, end: 1, score: 90 }] }));
    return { dir, seg, clips: join(dir, "clips"), src: join(dir, "source.mp4") };
  }

  for (const [name, broken] of [["отсутствующий", false], ["битый", true]]) {
    test(`cut отклоняет ${name} источник`, { skip: noFfmpeg }, (t) => {
      const st = sourceStand(t);
      if (broken) writeFileSync(st.src, "битый файл");
      const result = runCut(st);
      assert.equal(result.status, 1, result.out);
      assert.match(result.stderr, /PRECHECK SOURCE:/);
      assert.ok(result.stderr.includes(st.src), result.stderr);
      assert.equal(existsSync(st.clips), false);
      const bypass = runCut(st, ["--no-precheck"]);
      assert.equal(bypass.status, 1, bypass.out);
      assert.match(bypass.stderr, /PRECHECK.*--no-precheck/);
      assert.doesNotMatch(bypass.stderr, /PRECHECK SOURCE:/);
      assert.ok(bypass.stderr.includes(`исходник ${st.src}:`), bypass.stderr);
      assert.equal(existsSync(st.clips), false);
    });
  }

  test("cut возвращает код 3 без ffprobe", (t) => {
    const st = sourceStand(t);
    writeFileSync(st.src, "источник");
    const result = runCut(st, [], { PATH: st.dir });
    assert.equal(result.status, 3, result.out);
    assert.match(result.stderr, /НЕ ПРОВЕРЕНО.*ffprobe/);
    assert.equal(existsSync(st.clips), false);
  });

  test("precheck cut и cut отклоняют источник только со звуком", { skip: noFfmpeg }, (t) => {
    const st = sourceStand(t);
    st.src = join(st.dir, "source.m4a");
    const source = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=duration=2",
      "-c:a", "aac", st.src], { encoding: "utf8", timeout: 30_000 });
    assert.equal(source.status, 0, source.stderr);
    const precheck = spawnSync(process.execPath, [join(ROOT, "scripts", "precheck.mjs"), "cut", st.seg, st.src],
      { cwd: ROOT, encoding: "utf8", timeout: 30_000 });
    for (const result of [precheck, runCut(st)]) {
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /PRECHECK SOURCE:.*видеопотока/);
      assert.ok(result.stderr.includes(st.src), result.stderr);
      assert.equal(existsSync(st.clips), false);
    }
  });
});

describe("сбой рендера cut", { skip: noFfmpeg }, () => {
  test("cut удаляет созданный ffmpeg черновик после ненулевого статуса", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "vf-cut-render-fail-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const stand = makeStand(dir, "failed", { source: { audio: "none" } });
    const preload = join(dir, "fail-render.mjs");
    const marker = join(dir, "rendered.txt");
    writeFileSync(preload, `
      import cp from "node:child_process";
      import { existsSync, writeFileSync } from "node:fs";
      import { resolve } from "node:path";
      import { syncBuiltinESMExports } from "node:module";

      const spawnSync = cp.spawnSync;
      cp.spawnSync = (command, args, options) => {
        const result = spawnSync(command, args, options);
        const output = args.at(-1);
        if (command !== "ffmpeg" || !output?.endsWith(".part.mp4")) return result;
        if (result.status !== 0 || !existsSync(resolve(options.cwd, output))) {
          throw new Error("ffmpeg did not create the draft: " + result.stderr);
        }
        writeFileSync(${JSON.stringify(marker)}, "draft existed");
        return { ...result, status: 1 };
      };
      syncBuiltinESMExports();
    `);

    const result = runCut(stand, [], { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` });
    assert.equal(result.status, 1, result.out);
    assert.match(result.stderr, /FAIL clip-01 \(ffmpeg exit 1\)/);
    assert.equal(readFileSync(marker, "utf8"), "draft existed");
    for (const name of ["clip-01.part.mp4", "clip-01.mp4", "clip-01.json"]) {
      assert.equal(existsSync(join(stand.clips, name)), false, name);
    }
  });
});

function assertSilentStreams(file, measured) {
  assert.equal(measured.verified, true);
  assert.equal(measured.lufs, undefined);
  const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries",
    "stream=codec_type,duration", "-of", "json", file], { encoding: "utf8", timeout: 30_000 });
  assert.equal(probe.status, 0, probe.stderr);
  const streams = JSON.parse(probe.stdout).streams;
  const audio = Number(streams.find((s) => s.codec_type === "audio")?.duration);
  const video = Number(streams.find((s) => s.codec_type === "video")?.duration);
  assert.ok(Math.abs(audio - video) < 0.06, `звук ${audio} с, видео ${video} с`);
}

describe("монтажные акценты и права", { skip: noFfmpeg }, () => {
  function stand(t, options) {
    const root = mkdtempSync(join(tmpdir(), "vf-cut-wave13-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    return makeStand(root, "run", options);
  }

  function render(st, ...args) {
    const result = runCut(st, args);
    assert.equal(result.status, 0, result.out);
    return result;
  }

  test("права берутся рядом с segments, неверный файл отклоняется до рендера", (t) => {
    const st = stand(t, { source: { audio: "none" } });
    const file = join(st.dir, "rights.json");
    writeFileSync(file, "{}");
    const invalid = runCut(st);
    assert.equal(invalid.status, 2, invalid.out);
    assert.match(invalid.stderr, /rights\.json/);
    assert.equal(existsSync(st.clips), false);
    const rights = { rights: "public-domain", rights_source: "https://example.org/source", rights_checked: "2026-11-29" };
    writeFileSync(file, JSON.stringify(rights));
    render(st, "--layout", "none");
    const side = readSidecar(st);
    assert.equal(side.rights, rights.rights);
    assert.equal(side.rights_source, rights.rights_source);
    assert.equal(Object.hasOwn(side, "rights_checked"), false);
  });

  test("наезд по звуку и словам сохраняет длительность, слова заменяют огибающую", (t) => {
    const st = stand(t, { source: { audio: "clicks" } });
    render(st, "--layout", "none");
    const base = readSidecar(st);
    for (const key of ["punch_in", "speaker_cuts", "rights", "rights_source"]) assert.equal(Object.hasOwn(base, key), false);
    render(st, "--layout", "none", "--punch-in");
    const punch = readSidecar(st);
    assert.equal(punch.punch_in.length, 1);
    assert.equal(punch.punch_in[0].amount, 0.12);
    assert.ok(Math.abs(punch.measured.duration_s - base.measured.duration_s) <= 1 / 25);
    writeFileSync(join(st.dir, "words.json"), JSON.stringify({ words: [
      { word: "Акцент!", start: 2, end: 2.3 }, { word: "акцент", start: 3, end: 3.3 },
    ] }));
    const result = render(st, "--layout", "crop", "--punch-in", "--punch-words", "акцент,пропуск");
    assert.match(result.stderr, /PUNCH: слово не найдено: пропуск/);
    assert.deepEqual(readSidecar(st).punch_in, [{ t: 1, amount: 0.12 }]);
  });

  test("план cut ставит наезд после раскладки и перед хук-титром", (t) => {
    const st = stand(t, {
      source: { audio: "none" },
      clips: [{ start: 1, end: 5, score: 90, hook: "Акцент" }],
    });
    writeFileSync(join(st.dir, "words.json"), JSON.stringify({ words: [{ word: "акцент", start: 2, end: 2.3 }] }));
    const graph = (...flags) => {
      const result = render(st, "--layout", "crop", "--dry-run", ...flags);
      assert.equal(existsSync(st.clips), false);
      const line = result.stdout.match(/^ffmpeg clip-01: (.*)$/m);
      assert.ok(line, result.out);
      const args = JSON.parse(line[1]);
      assert.ok(args.includes("-vf"), line[0]);
      return args[args.indexOf("-vf") + 1];
    };
    const base = graph();
    assert.doesNotMatch(base, /eval=frame|exact=1/);
    assert.match(base, /scale=1080:1920,ass=/);
    assert.match(graph("--punch-words", "акцент"),
      /scale=1080:1920,scale=.*:eval=frame,crop=1080:1920:exact=1,setsar=[^,]+,ass=/);
  });

  test("наезд по слову меняет кадр в фазе удержания", (t) => {
    const st = stand(t, { source: { audio: "none" } });
    writeFileSync(join(st.dir, "words.json"), JSON.stringify({ words: [{ word: "акцент", start: 2, end: 2.3 }] }));
    const frame = (time) => {
      const result = spawnSync("ffmpeg", ["-v", "error", "-ss", String(time), "-i", join(st.clips, "clip-01.mp4"),
        "-vf", "scale=64:36,format=gray", "-frames:v", "1", "-f", "rawvideo", "-"], { timeout: 30_000 });
      assert.equal(result.status, 0, result.stderr.toString());
      assert.equal(result.stdout.length, 64 * 36);
      return result.stdout;
    };
    const times = [0.48, 1.32];
    render(st, "--layout", "none");
    const base = times.map(frame);
    render(st, "--layout", "none", "--punch-words", "акцент");
    const [before, hold] = times.map((time, i) => {
      const zoomed = frame(time);
      return zoomed.reduce((sum, pixel, j) => sum + Math.abs(pixel - base[i][j]), 0) / zoomed.length;
    });
    t.diagnostic(`Средняя абсолютная разность яркости: до акцента ${before}, при удержании ${hold}`);
    assert.ok(before < 3, `до акцента разность ${before}`);
    assert.ok(hold > 8, `при удержании разность ${hold}`);
  });

  test("склейка переключает окна по слову и сохраняет длительность", (t) => {
    const faces = [{ bbox: [0.15, 0.2, 0.35, 0.7], cx: 0.25 }, { bbox: [0.65, 0.2, 0.85, 0.7], cx: 0.75 }];
    const st = stand(t, {
      source: { video: "two-colors", audio: "none" },
      clips: [{ start: 1, end: 5, score: 90, frames: { no_face: false, speaker_x: [0.5], faces: [faces, faces] } }],
    });
    const missing = render(st, "--speaker-cut");
    assert.match(missing.stderr, /SPEAKER_CUT:.*words\.json/);
    const base = readSidecar(st);
    assert.equal(Object.hasOwn(base, "speaker_cuts"), false);
    writeFileSync(join(st.dir, "words.json"), JSON.stringify({ words: Array.from({ length: 4 }, (_, i) =>
      ({ word: "слово", start: i + 1, end: i + 2, speaker: i < 2 ? 0 : 1 })) }));
    render(st, "--speaker-cut");
    const side = readSidecar(st);
    assert.deepEqual(side.speaker_cuts, [
      { from: 0, to: 2, speaker: "SPEAKER_00", crop_x: 0.25 },
      { from: 2, to: 4, speaker: "SPEAKER_01", crop_x: 0.75 },
    ]);
    assert.equal(side.crop_x, base.crop_x);
    assert.ok(Math.abs(side.measured.duration_s - base.measured.duration_s) <= 1 / 25);
    const colors = [1, 3].map((time) => {
      const result = spawnSync("ffmpeg", ["-v", "error", "-ss", String(time), "-i", join(st.clips, "clip-01.mp4"),
        "-vf", "scale=1:1,format=rgb24", "-frames:v", "1", "-f", "rawvideo", "-"], { timeout: 30_000 });
      assert.equal(result.status, 0, result.stderr.toString());
      return result.stdout;
    });
    assert.ok(colors[0][0] > colors[0][2] && colors[1][2] > colors[1][0]);
  });

  test("несовместимая раскладка выдаёт причину пропуска обоих приёмов", (t) => {
    const st = stand(t, { source: { audio: "none" } });
    for (const layout of ["fit", "split"]) {
      const result = render(st, "--layout", layout, "--speaker-cut", "--punch-in", "--dry-run");
      assert.ok(result.stderr.includes(`PUNCH: раскладка ${layout} — наезд не ставлю`), result.out);
      assert.match(result.stderr, /SPEAKER_CUT:.*раскладка/);
      assert.equal(existsSync(st.clips), false);
    }
  });
});

describe("метки клипа из segments, флага и файла подписи", { skip: noFfmpeg }, () => {
  let root;
  before(() => { root = mkdtempSync(join(tmpdir(), "vf-cut-labels-")); });
  after(() => rmSync(root, { recursive: true, force: true }));
  const clip = { start: 1, end: 5, score: 90 };
  const render = (stand, ...args) => runCut(stand, ["--layout", "none", ...args]);
  const meta = (stand, clips) => writeFileSync(join(stand.dir, "clip-meta.json"), JSON.stringify({ v: 1, clips }));

  test("флаг и поле клипа, приоритет флага, отсутствие меток и план", () => {
    const stand = makeStand(root, "units", { clips: [clip, { ...clip, source_unit: "Урок 2" }] });
    writeFileSync(join(stand.dir, "run.json"), JSON.stringify({ source_unit: "Чужой урок" }));
    const plan = render(stand, "--dry-run", "--source-unit", "Урок 3");
    assert.equal(plan.status, 0, plan.out);
    assert.match(plan.stdout, /source_unit.*Урок 3/);
    assert.equal(existsSync(stand.clips), false);
    const first = render(stand);
    assert.equal(first.status, 0, first.out);
    assert.equal(Object.hasOwn(readSidecar(stand), "source_unit"), false);
    assert.equal(readSidecar(stand, "clip-02").source_unit, "Урок 2");
    const all = render(stand, "--source-unit", "Урок 3");
    assert.equal(all.status, 0, all.out);
    assert.equal(readSidecar(stand).source_unit, "Урок 3");
    assert.equal(readSidecar(stand, "clip-02").source_unit, "Урок 3");
    const version = render(stand, "--only", "2", "--new-version");
    assert.equal(version.status, 0, version.out);
    assert.equal(readSidecar(stand, "clip-02-v2").source_unit, "Урок 2");
  });

  test("вид CTA пишется только при вжатом тексте и только из экспорта", () => {
    const stand = makeStand(root, "cta", { clips: [{ ...clip, cta: "Что думаете?", cta_type: "follow" }, clip] });
    const plain = render(stand, "--only", "1");
    assert.equal(plain.status, 0, plain.out);
    assert.equal(Object.hasOwn(readSidecar(stand), "cta_type"), false);
    meta(stand, { "clip-01": { cta_type: "question" }, "clip-02": { cta_type: "next" } });
    const plan = render(stand, "--dry-run");
    assert.equal(plan.status, 0, plan.out);
    assert.match(plan.stdout, /cta_type.*question/);
    assert.doesNotMatch(plan.stdout, /cta_type.*next/);
    const real = render(stand);
    assert.equal(real.status, 0, real.out);
    assert.equal(readSidecar(stand).cta, "Что думаете?");
    assert.equal(readSidecar(stand).cta_type, "question");
    assert.equal(Object.hasOwn(readSidecar(stand, "clip-02"), "cta_type"), false);
    assert.match(real.stderr, /CTA_TYPE: clip-02 — призыва в ролике нет \(нет поля cta или --no-cta\), вид «next» не записан/);
    const disabled = render(stand, "--only", "1", "--no-cta", "--new-version");
    assert.equal(disabled.status, 0, disabled.out);
    const side = readSidecar(stand, "clip-01-v2");
    assert.equal(Object.hasOwn(side, "cta"), false);
    assert.equal(Object.hasOwn(side, "cta_type"), false);
    assert.match(disabled.stderr, /CTA_TYPE: clip-01 .*вид «question» не записан/);
  });

  test("негодные метки останавливают весь прогон до рендера", () => {
    const stand = makeStand(root, "bad", { clips: [clip, clip] });
    meta(stand, { "clip-02": { cta_type: "other" } });
    const badType = render(stand, "--no-cta");
    assert.equal(badType.status, 2, badType.out);
    assert.match(badType.stderr, /clip-meta\.json.*clip-02.*cta_type/);
    assert.equal(existsSync(stand.clips), false);

    meta(stand, {});
    writeFileSync(stand.seg, JSON.stringify({ clips: [clip, { ...clip, source_unit: "" }] }));
    const badUnit = render(stand);
    assert.equal(badUnit.status, 2, badUnit.out);
    assert.match(badUnit.stderr, /segments\.json.*clip-02.*source_unit/);
    const badFlag = render(stand, "--source-unit", " ");
    assert.equal(badFlag.status, 2, badFlag.out);
    assert.match(badFlag.stderr, /--source-unit.*clip-01.*source_unit/);
    assert.equal(existsSync(stand.clips), false);

    writeFileSync(join(stand.dir, "clip-meta.json"), "{");
    const malformed = render(stand);
    assert.equal(malformed.status, 2, malformed.out);
    assert.match(malformed.stderr, /clip-meta\.json.*JSON/);
    assert.equal(existsSync(stand.clips), false);
  });
});
