import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as frameCheck from "../scripts/lib/frame-check.mjs";
import { needTool } from "./helpers/need-tool.mjs";
import { updateSidecar, writeSidecar } from "../scripts/lib/sidecar.mjs";

const skip = [needTool("ffmpeg"), needTool("ffprobe")].find(Boolean) ?? false;
const station = join(import.meta.dirname, "..", "scripts", "frame-check.mjs");
const run = (args, options = {}) => spawnSync(process.execPath, [station, ...args], {
  encoding: "utf8", timeout: 60_000, ...options,
});

function stand(t) {
  const dir = mkdtempSync(join(tmpdir(), "vf-frame-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function ffmpeg(args, cwd) {
  const result = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", ...args], {
    cwd, encoding: "utf8", timeout: 30_000,
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
}

const CYRILLIC = "Рубрика: руды, дуги, угрозы щуки";
const CLEAR_FACE = [[0.75, 0.3, 0.95, 0.5]];
const blinkingBand = ",drawbox=x=0:y=0:w=iw:h=30:color=white:enable='not(mod(n,2))':t=fill";
// Полоса сдвигается между кадрами, сохраняя площадь и яркость в каждой четверти.
const movingBand = ",drawbox=x=0:y=180:w=iw:h=30:color=white:enable='not(mod(n,2))':t=fill" +
  ",drawbox=x=0:y=182:w=iw:h=30:color=white:enable='mod(n,2)':t=fill";
const config = JSON.parse(readFileSync(new URL("../config/frame-check.json", import.meta.url), "utf8"));

function clip(t, { y = 70, color = "&H00FFFFFF", frozen, quiet, remotion, srt, end = "01.40",
  noAudio, portrait, lowerAss, tail, lateSrt, flashes, font = 22, bold = 0, omitBold, brightTail, srtColor,
  opposite, squares, staggered, blink, secondTitleY, head = CLEAR_FACE, text = "HELLO", duration = frozen ? "5" : "4",
  size = portrait ? "1080x1920" : "180x320" } = {}) {
  const dir = stand(t);
  const file = join(dir, "clip-01.mp4");
  writeSidecar(join(dir, "clip-01.json"), remotion
    ? { engine: "remotion", kind: remotion, synthetic: true }
    : { synthetic: false, ...(head && { head_bbox: head }), ...(srt ? {} : { hook: "HELLO" }) });
  writeFileSync(join(dir, "clip-01-hook.ass"), lowerAss ?? [
    "[Script Info]", "ScriptType: v4.00+", "PlayResX: 180", "PlayResY: 320",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour," +
      (omitBold ? "" : " Bold,") + " BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: Main,Arial," + font + "," + color + ",&H00000000,&H00000000," +
      (omitBold ? "" : bold + ",") + "1,0,0,5,0,0,0,1",
    "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    "Dialogue: 0,0:00:" + (tail ? "02.90" : "00.40") + ",0:00:" + end + ",Main,,0,0,0,,{\\pos(90," + y + ")}" + text, "",
  ].join("\n"));
  const ordinarySrt = "1\n00:00:00,400 --> 00:00:02,000\n" + (portrait ? CYRILLIC : "HELLO") + "\n";
  const lateCue = "2\n00:00:02,970 --> 00:00:03,000\nHELLO\n";
  writeFileSync(join(dir, "clip-01.srt"), lateSrt === "only" ? lateCue :
    (srt ? ordinarySrt : "") + (lateSrt ? "\n" + lateCue : ""));
  // В кадре 180×320 квадрат 60×60 занимает четверть одной четверти.
  const squarePair = (x1, y1, x2, y2, period, offset) => {
    const phase = "mod(n+" + offset + "," + period + ")";
    return ",drawbox=x=" + x1 + ":y=" + y1 + ":w=60:h=60:color=white:enable='lt(" + phase + ",1)':t=fill" +
      ",drawbox=x=" + x2 + ":y=" + y2 + ":w=60:h=60:color=white:enable='gte(" + phase + ",1)':t=fill";
  };
  const motion = squares ? squarePair(0, 90, 120, 180, squares, 0) +
    (staggered ? squarePair(120, 90, 0, 180, squares, 2) : "") : opposite
    ? ",drawbox=x=0:w=iw/2:h=ih:color=white:enable='lt(mod(n," + opposite + "),1)':t=fill" +
      ",drawbox=x=iw/2:w=iw/2:h=ih:color=white:enable='gte(mod(n," + opposite + "),1)':t=fill"
    : flashes
    ? ",drawbox=x=0:y=100:w=iw:h=220:color=white:enable='lt(t,1)*eq(mod(n," + flashes + "),1)':t=fill" + movingBand
    : blink ? blinkingBand : movingBand;
  const fps = flashes || opposite || squares ? 12 : lateSrt ? 25 : 10;
  const video = "color=0x404040:s=" + size + ":r=" + fps + (tail || lateSrt ? ":d=3" : "") + (frozen ? "" : motion) +
    (brightTail ? ",drawbox=x=0:y=40:w=iw:h=60:color=white:enable='gte(t,1.5)':t=fill" : "");
  let titles = srt ? "subtitles=clip-01.srt:force_style='FontSize=14,MarginV=40," +
    (srtColor ? "Outline=0,PrimaryColour=" + srtColor : "Outline=1") + "'" : "ass=clip-01-hook.ass";
  if (secondTitleY) {
    const hook = readFileSync(join(dir, "clip-01-hook.ass"), "utf8");
    writeFileSync(join(dir, "clip-01-cta.ass"), hook.replace("\\pos(90," + y, "\\pos(90," + secondTitleY)
      .replace("0:00:00.40,0:00:01.40", "0:00:00.70,0:00:02.10"));
    titles += ",ass=clip-01-cta.ass";
  }
  const audioInput = noAudio ? [] : ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000"];
  const audioOutput = noAudio ? [] : ["-af", quiet ? "volume=0.1" : "loudnorm=I=-14:TP=-1:LRA=11,aresample=48000", "-c:a", "aac"];
  ffmpeg(["-f", "lavfi", "-i", video, ...audioInput, "-vf", titles, ...audioOutput,
    "-t", tail ? "3.04" : portrait || lateSrt ? "3" : duration, "-c:v", "libx264", file], dir);
  if (srt) rmSync(join(dir, "clip-01-hook.ass"));
  return { file, dir };
}

test("штатный SRT cut с кириллицей проходит нижнюю границу в 1080×1920", { skip }, (t) => {
  const { file } = clip(t, { portrait: true, srt: true });
  const result = run([file]);
  assert.equal(result.status, 0, result.stderr);
});

test("тот же текст ниже безопасной зоны в 1080×1920 даёт находку", { skip }, (t) => {
  const lowerAss = [
    "[Script Info]", "ScriptType: v4.00+", "PlayResX: 384", "PlayResY: 288",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: Default,Arial,14,&H00FFFFFF,&H00000000,&H00000000,0,1,1,2,10,10,30,1",
    "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    "Dialogue: 0,0:00:00.40,0:00:02.00,Default,,0,0,0,," + CYRILLIC, "",
  ].join("\n");
  const { file } = clip(t, { portrait: true, lowerAss });
  const result = run([file]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /текст вне безопасной зоны.*кадр/);
});

test("реплика на последнем кадре при более длинном аудио проверяется", { skip }, (t) => {
  const { file } = clip(t, { tail: true, end: "03.00" });
  const result = run([file]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /время чтения/);
});

for (const [lateSrt, code] of [["only", 3], ["mixed", 0]]) {
  test("реплика после последнего кадра: " + lateSrt, { skip }, (t) => {
    const { file } = clip(t, { srt: true, lateSrt });
    const result = run([file]);
    assert.equal(result.status, code, result.stderr);
    assert.match(result.stderr, /реплика 2\.97–3 с вне последнего кадра, не проверена/);
    assert.doesNotMatch(result.stderr, /FAIL/);
    if (code === 3) assert.match(result.stderr, /НЕ ПРОВЕРЕНО/);
  });
}

test("отсчёты остаются внутри реплики на границе последнего кадра", () => {
  const timing = { duration: 3, last: 2.96 };
  for (const [millis, expected] of [[950, [2.96]], [960, [2.96]], [970, []]]) {
    const cue = "1\n00:00:02," + millis + " --> 00:00:03,000\nHELLO\n";
    const { samples } = frameCheck.sampleTimes(cue, "srt", timing, 1);
    assert.deepEqual(samples, expected);
    for (const time of samples) assert.ok(time >= 2 + millis / 1000 && time < 3);
  }
});

test("контракт объявляет альтернативный конфиг frame-check", () => {
  const result = run(["--contract", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const input = JSON.parse(result.stdout).inputs.find(({ name }) => name === "VF_FRAME_CHECK_CONFIG");
  assert.equal(input?.kind, "env");
  assert.equal(input.required, false);
});

for (const [field, value] of [["contrast_min", "4.5"], ["sample_step_s", 0], ["freeze_min_s", undefined]]) {
  test("невалидный конфиг: " + field, (t) => {
    const dir = stand(t);
    const file = join(dir, "clip.mp4");
    const config = join(dir, "frame-check.json");
    writeFileSync(file, "");
    writeFileSync(config, JSON.stringify({
      contrast_min: 4.5, sample_step_s: 1, freeze_min_s: 2,
      safe_9_16: { left: 0.05, right: 0.10, top: 0.08, bottom: 0.14 },
      [field]: value,
    }));
    const result = run([file], { cwd: dir, env: { ...process.env, PATH: dir, VF_FRAME_CHECK_CONFIG: config } });
    assert.equal(result.status, 2, result.stderr);
    assert.ok(result.stderr.includes(field), result.stderr);
  });
}

test("sidecar принимает строку и массив ASS и требует каждый указанный файл", { skip }, (t) => {
  const { file, dir } = clip(t);
  renameSync(join(dir, "clip-01-hook.ass"), join(dir, "custom title.ass"));
  const sidecar = join(dir, "clip-01.json");
  for (const ass of ["custom title.ass", ["custom title.ass"]]) {
    updateSidecar(sidecar, { ass });
    const result = run([file]);
    assert.equal(result.status, 0, result.stderr);
  }
  updateSidecar(sidecar, { ass: ["custom title.ass", "missing.ass"] });
  const missing = run([file]);
  assert.equal(missing.status, 3, missing.stderr);
  assert.match(missing.stderr, /НЕ ПРОВЕРЕНО.*нет ASS.*missing\.ass/);
});

test("клип без аудиодорожки даёт находку LUFS с кадра 0", { skip }, (t) => {
  const { file } = clip(t, { noAudio: true });
  const result = run([file]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /LUFS: нет звуковой дорожки, начиная с кадра 0/);
});

for (const [name, options, expected] of [
  ["обрезанный текст", { y: 1 }, /обрезан.*кадр/i],
  ["низкий контраст", { color: "&H00404040" }, /контраст.*кадр/i],
  ["выход из безопасной зоны", { y: 290 }, /безопасн.*кадр/i],
  ["замерший кадр", { frozen: true }, /замерш.*кадр/i],
  ["тихий звук", { quiet: true }, /LUFS.*кадр/],
]) {
  test(name, { skip }, (t) => {
    const { file } = clip(t, options);
    const result = run([file]);
    assert.equal(result.status, 1, result.stderr);
    const lines = result.stderr.trim().split(/\r?\n/);
    assert.equal(lines.length, 1, result.stderr);
    assert.match(lines[0], expected);
  });
}

for (const srt of [false, true]) {
  test("чистый клип " + (srt ? "с SRT" : "с ASS"), { skip }, (t) => {
    const { file } = clip(t, { srt, end: "01.60" });
    const result = run([file]);
    assert.equal(result.status, 0, result.stderr);
  });
}

test("потерянный ASS даёт код 3, звук всё равно проверяется", { skip }, (t) => {
  const { file, dir } = clip(t, { quiet: true });
  rmSync(join(dir, "clip-01-hook.ass"));
  const result = run([file]);
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /НЕ ПРОВЕРЕНО.*ASS/);
  assert.match(result.stderr, /LUFS.*кадр/);
});

test("явная ссылка на SRT задаёт источник и при потере файла даёт код 3", { skip }, (t) => {
  const { file, dir } = clip(t, { srt: true });
  const srt = join(dir, "sub titles.srt");
  renameSync(join(dir, "clip-01.srt"), srt);
  updateSidecar(join(dir, "clip-01.json"), { srt: "sub titles.srt" });
  const ok = run([file]);
  assert.equal(ok.status, 0, ok.stderr);
  rmSync(srt);
  const missing = run([file]);
  assert.equal(missing.status, 3, missing.stderr);
  assert.match(missing.stderr, /НЕ ПРОВЕРЕНО.*нет SRT.*sub titles\.srt/);
});

test("читает титры и sidecar из обычного запуска cut", { skip }, (t) => {
  const dir = stand(t);
  const source = join(dir, "source.mp4");
  const segments = join(dir, "segments.json");
  ffmpeg(["-f", "lavfi", "-i",
    "color=0x222222:s=180x320:r=10" + movingBand,
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-t", "5", "-c:v", "libx264", "-c:a", "aac", source], dir);
  writeFileSync(segments, JSON.stringify({ clips: [{ start: 0, end: 4, title: "Тест", hook: "Хук", cta: "Ещё", score: 90,
    frames: { head_bbox: CLEAR_FACE } }] }));
  writeFileSync(join(dir, "transcript.json"), JSON.stringify({ segments: [{ start: 1, end: 3, text: "HELLO" }] }));
  const cut = spawnSync(process.execPath,
    [join(import.meta.dirname, "..", "scripts", "cut.mjs"), segments, source, "--layout", "none"],
    { encoding: "utf8", timeout: 60_000, env: { ...process.env, VF_AUDIO_CONFIG: "" } });
  assert.equal(cut.status, 0, cut.stdout + cut.stderr);
  const result = run([join(dir, "clips", "clip-01.mp4")]);
  assert.equal(result.status, 0, result.stderr);
});

for (const [name, options, code, message] of [
  ["мигающая верхняя полоса превышает порог в четверти", { blink: true }, 1, /вспыш/],
  ["квадраты в разных четвертях: четыре вспышки", { squares: 3 }, 1, /вспыш/],
  ["квадраты в разных четвертях: три вспышки", { squares: 4 }, 0],
  ["квадраты в разных четвертях: три вспышки со сдвигом в другой паре", { squares: 4, staggered: true }, 0],
  ["противофазные половины: четыре вспышки", { opposite: 3 }, 1, /вспыш/],
  ["противофазные половины: три вспышки", { opposite: 4 }, 0],
  ["близкие рамки головы", { head: [...CLEAR_FACE, [0.76, 0.3, 0.96, 0.5]] }, 0],
  ["один слой занимает меньше порога", { head: [[0.27, 0.16, 0.73, 0.40]] }, 0],
  ["разные маски двух слоёв превышают порог", { head: [[0.27, 0.16, 0.73, 0.40]], secondTitleY: 99 }, 1, /перекрыва.*лица/],
  ["совпадающие маски двух слоёв учитываются один раз", { head: [[0.27, 0.16, 0.73, 0.40]], secondTitleY: 70 }, 0],
  ["ASS позиция сохраняет оценку стиля", { text: "{\\an8}HELLO" }, 0],
  ["четыре вспышки в секунду", { flashes: 3 }, 1, /вспыш/],
  ["ровно три вспышки в секунду", { flashes: 4 }, 0],
  ["стоп-кадр короче трёх секунд", { frozen: true, duration: "4" }, 0],
  ["меньше секунды на одно слово", { end: "01.20" }, 1, /время чтения/],
  ["ровно секунда на одно слово", {}, 0],
  ["пяти словам требуется полторы секунды", { text: "I I I I I" }, 1, /время чтения/],
  ["пяти словам хватает полутора секунд", { text: "I I I I I", end: "01.90" }, 0],
  ["титр поверх лица", { head: [[0.39, 0.19, 0.61, 0.25]] }, 1, /перекрыва.*лиц/],
  ["титр вдали от лица", { head: CLEAR_FACE }, 0],
  ["титр занимает меньше восьми процентов рамки", { head: [[0, 0, 1, 1]] }, 0],
  ["нет head_bbox", { head: null }, 3, /НЕ ПРОВЕРЕНО.*head_bbox/],
  ["пустые рамки лица", { head: [] }, 3, /НЕ ПРОВЕРЕНО.*head_bbox/],
  ["обычная зона пропускает высокий титр", { y: 39 }, 0],
  ["Reels выявляет высокий титр", { y: 39, platform: "reels" }, 1, /безопасн/],
  ["кегль меньше 48 на ширине 1080", { font: 7, portrait: true }, 1, /кегль/],
  ["обычный текст с промежуточным контрастом", { font: 10, color: "&H00909090" }, 1, /контраст текста ниже 4\.5/],
  ["крупный текст с промежуточным контрастом", { font: 12, color: "&H00A0A0A0" }, 0],
  ["крупный жирный текст с промежуточным контрастом", { font: 9, bold: -1, color: "&H00909090" }, 0],
  ["стиль без Bold использует обычный порог", { font: 10, omitBold: true, color: "&H00909090" }, 1, /контраст текста ниже 4\.5/],
  ["нечисловой Bold использует обычный порог", { font: 10, bold: "invalid", color: "&H00909090" }, 1, /контраст текста ниже 4\.5/],
]) {
  test(name, { skip }, (t) => {
    const { file, dir } = clip(t, options);
    const configFile = join(dir, "frame-check.json");
    if (options.platform) writeFileSync(configFile, JSON.stringify({ ...config, platform: options.platform }));
    const result = run([file], options.platform ? { env: { ...process.env, VF_FRAME_CHECK_CONFIG: configFile } } : {});
    assert.equal(result.status, code, result.stderr);
    if (message) assert.match(result.stderr, message);
  });
}

test("далёкие рамки головы дают неопределённость без ложного таймкода", { skip }, (t) => {
  const { file } = clip(t, { head: [...CLEAR_FACE, [0.39, 0.19, 0.61, 0.25]] });
  const result = run([file]);
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /НЕ ПРОВЕРЕНО.*рамки головы из разных моментов без времени: привязать к кадру нельзя/);
  assert.doesNotMatch(result.stderr, /текст перекрывает/);
});

test("охватывающая рамка включает перекрытую текстом часть второй рамки", { skip }, (t) => {
  const box = (x) => [x / 180, 64 / 320, (x + 20) / 180, 76 / 320];
  const first = box(61);
  const { file, dir } = clip(t, { head: [first], text: "█" });
  const configPath = join(dir, "no-overlap.json");
  writeFileSync(configPath, JSON.stringify({ ...config, face_overlap_max: 0.000001 }));
  const clear = run([file], { env: { ...process.env, VF_FRAME_CHECK_CONFIG: configPath } });
  assert.equal(clear.status, 0, clear.stderr);
  // IoU = 14/26. Глиф за x=81 попадает в правую полосу 6×12 охватывающей рамки 26×12.
  updateSidecar(join(dir, "clip-01.json"), { head_bbox: [first, box(67)] });
  const hit = run([file, "--json"]);
  assert.equal(hit.status, 1, hit.stderr);
  const overlap = /текст перекрывает ([\d.]+)% площади лица/.exec(hit.stderr);
  assert.ok(overlap && Number(overlap[1]) > 8, hit.stderr);
  t.diagnostic(overlap[0]);
});

test("ошибка SRT сохраняет находку по кеглю хука", { skip }, (t) => {
  const { file, dir } = clip(t, { font: 7 });
  writeFileSync(join(dir, "clip-01.srt"), "Титр без таймкода");
  const result = run([file, "--json"]);
  const report = JSON.parse(result.stdout);
  assert.ok(report.findings.some((line) => /кегль ниже.*clip-01-hook\.ass/.test(line)), result.stderr);
  assert.ok(report.unchecked.some((line) => /SRT.*нет читаемых таймкодов/i.test(line)), result.stderr);
  assert.match(result.stderr, /НЕ ПРОВЕРЕНО:.*clip-01\.srt/i);
  assert.equal(result.status, 3, result.stderr);
});

for (const tag of ["fs12", "fscx75", "fscy90", "b1"]) {
  test("ASS переопределение " + tag + " оставляет три проверки непроверенными", { skip }, (t) => {
    const { file } = clip(t, { text: "{\\" + tag + "}HELLO", end: "01.20", color: "&H00909090" });
    const result = run([file]);
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, /НЕ ПРОВЕРЕНО.*кегль.*контраст.*время чтения.*ASS/);
    assert.doesNotMatch(result.stderr, /контраст текста ниже|время чтения \d/);
  });
}

test("стартовые пороги и зоны площадок заданы в долях соответствующего кадра", () => {
  assert.equal(config.freeze_min_s, 3);
  assert.equal(config.safe_9_16.bottom, 0.13);
  for (const [key, height, top, bottom, right, left] of [
    ["9:16", 1920, 220, 420, 140, 60], ["tiktok", 1920, 108, 320, 120, 0],
    ["reels", 1920, 210, 310, 84, 0], ["shorts", 1920, 120, 300, 96, 0],
    ["4:5", 1350, 110, 170, 60, 60], ["1:1", 1080, 70, 120, 60, 60],
    ["16:9", 607.5, 120, 120, 60, 60],
  ]) {
    const zone = config.safe_zones[key];
    assert.deepEqual([zone.top, zone.bottom, zone.right, zone.left].map((v, i) =>
      Math.round(v * (i < 2 ? height : 1080))), [top, bottom, right, left]);
  }
});

test("одинаковый ASS кеглем 48 на ширине 1080 требует контраст 4,5 при обоих разрешениях", { skip }, (t) => {
  // Не 180×320: там кегль 8 px, штрих тоньше пикселя, и пара «ядро — фон» зависит от шрифта
  // (замер: Arial — 1 пиксель ядра, Liberation Sans и DejaVu Sans — 0).
  for (const size of ["360x640", "1080x1920"]) {
    const { file } = clip(t, { size, font: 8, color: "&H00909090" });
    const result = run([file]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /контраст текста ниже 4\.5/);
    assert.doesNotMatch(result.stderr, /кегль ниже 48/);
  }
});

test("штатный кегль SRT на 1080×1920 проходит при 3:1 и не проходит при 4,5:1", { skip }, (t) => {
  const { file, dir } = clip(t, { portrait: true, srt: true, srtColor: "&H00909090" });
  const result = run([file]);
  assert.equal(result.status, 0, result.stderr);
  const configFile = join(dir, "frame-check.json");
  writeFileSync(configFile, JSON.stringify({ ...config, contrast_min_large: config.contrast_min }));
  const strict = run([file], { env: { ...process.env, VF_FRAME_CHECK_CONFIG: configFile } });
  assert.equal(strict.status, 1, strict.stderr);
  assert.match(strict.stderr, /контраст текста ниже 4\.5/);
});

for (const [font, warns] of [[8, true], [10, false]]) {
  test("рекомендация кегля на 1080×1920 при " + font * 6 + " px", { skip }, (t) => {
    const { file } = clip(t, { font, portrait: true });
    const result = run([file]);
    const warning = /кегль ниже рекомендуемых 60 px на ширине 1080/;
    assert.equal(result.status, 0, result.stderr);
    if (warns) assert.match(result.stderr, warning);
    else assert.doesNotMatch(result.stderr, warning);
  });
}

test("время чтения исключает отсчёты на фоне без достаточного контраста", { skip }, (t) => {
  const { file } = clip(t, { brightTail: true, end: "02.90" });
  const result = run([file]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /контраст текста ниже 3 на кадре/);
  assert.match(result.stderr, /время чтения 0\.83 с, нужно 1\.00 с/);
});

test("отсутствующий ffprobe даёт код 3", (t) => {
  const dir = stand(t);
  const file = join(dir, "clip.mp4");
  writeFileSync(file, "");
  const result = run([file], { cwd: dir, env: { ...process.env, PATH: dir } });
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /НЕ ПРОВЕРЕНО.*ffprobe/);
});

for (const kind of ["promo", "showcase"]) {
  test("Remotion " + kind + " пропускает текст и сообщает дефекты движения и звука", { skip }, (t) => {
    const { file } = clip(t, { remotion: kind, frozen: true, quiet: true, y: 1 });
    const result = run([file]);
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, /НЕ ПРОВЕРЕНО.*Remotion/);
    assert.match(result.stderr, /замерш.*кадр/i);
    assert.match(result.stderr, /LUFS.*кадр/);
    assert.doesNotMatch(result.stderr, /обрезан.*кадр/i);
  });
}

test("обложка Remotion сообщает, что текст не проверен", { skip }, (t) => {
  const dir = stand(t);
  const file = join(dir, "cover.png");
  ffmpeg(["-f", "lavfi", "-i", "color=white:s=180x320", "-frames:v", "1", file], dir);
  writeFileSync(join(dir, "cover.json"), '{"kind":"thumbnail","engine":"remotion","synthetic":true}');
  const result = run([file]);
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /НЕ ПРОВЕРЕНО.*Remotion/);
  assert.match(result.stdout, /не применим/);
});

test("контракт и план без медиаинструментов и записи файлов", (t) => {
  const dir = stand(t);
  const file = join(dir, "clip.mp4");
  writeFileSync(file, "");
  const options = { cwd: dir, env: { ...process.env, PATH: dir } };
  const contract = run(["--contract", "--json"], options);
  assert.equal(contract.status, 0, contract.stderr);
  assert.equal(JSON.parse(contract.stdout).dry_run, "plan");
  const plan = run([file, "--dry-run"], options);
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /план/);
  assert.deepEqual(readdirSync(dir), ["clip.mp4"]);
});
