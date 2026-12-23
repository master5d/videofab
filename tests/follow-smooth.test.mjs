import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { needTool } from "./helpers/need-tool.mjs";
import { layoutFilter } from "../scripts/lib/clip-layout.mjs";
import { FOLLOW, planFollow, followExpr, windowCenterAt } from "../scripts/lib/follow-path.mjs";

const FPS = 30000 / 1001;
const samples = (duration, at) => Array.from({ length: Math.round(duration * 5) + 1 }, (_, i) => ({ t: i / 5, cx: at(i / 5) }));
const plan = (duration, at, half = 0.158) => planFollow(samples(duration, at), { duration, half });
const frames = (knots, duration) => Array.from({ length: Math.floor(duration * FPS) + 1 }, (_, i) => windowCenterAt(knots, i / FPS));
const diff = (a) => a.slice(1).map((v, i) => (v - a[i]) * FPS);

test("узлы несут скорость, путь C1: производная справа и слева от узла совпадает", () => {
  const { knots } = plan(12, (t) => 0.3 + 0.03 * t);
  assert.ok(knots.every((k) => typeof k.v === "number"));
  const eps = 1e-4;
  for (const k of knots.slice(1, -1)) {
    const left = (windowCenterAt(knots, k.t) - windowCenterAt(knots, k.t - eps)) / eps;
    const right = (windowCenterAt(knots, k.t + eps) - windowCenterAt(knots, k.t)) / eps;
    assert.ok(Math.abs(left - right) < 2e-3, `излом скорости в узле ${k.t}: ${left} vs ${right}`);
  }
});

test("ход гладкий: ускорение ограничено, нет излома скорости как у ломаной (ступень 0.3 -> 0.6)", () => {
  const { knots } = plan(10, (t) => t < 2 ? 0.3 : 0.6);
  const v = diff(frames(knots, 10)), a = diff(v);
  assert.ok(Math.max(...v.map(Math.abs)) <= 0.123);
  // предел: скачок скорости max_speed, размазанный гауссом σ: 0.12 / (σ·√(2π)) ≈ 0.096 ширины/с²
  assert.ok(Math.max(...a.map(Math.abs)) < 0.11, "ускорение, доли ширины/с²");
});

test("гаусс по лицам гасит шум детектора: ход камеры при шуме ±0.06 короче, чем без сглаживания лиц", () => {
  const track = samples(12, (t) => 0.3 + 0.02 * t).map((p, i) => ({ ...p, cx: p.cx + (i % 2 ? 0.06 : -0.06) }));
  const smoothed = planFollow(track, { duration: 12, half: 0.158 });
  const raw = planFollow(track, { duration: 12, half: 0.158 }, { face_sigma_s: 0 });
  assert.ok(FOLLOW.face_sigma_s > 0);
  assert.ok(smoothed.travel < 0.95 * raw.travel, `ход со сглаживанием ${smoothed.travel}, без ${raw.travel}`);
});

test("неподвижный путь — два узла без v, выражение как прежде", () => {
  const p = plan(5, () => 0.4);
  assert.deepEqual(p.knots, [{ t: 0, x: 0.4 }, { t: 5, x: 0.4 }]);
  assert.equal(followExpr(p.knots), "if(lt(t,5),0.4+(t-0)*0,0.4)");
});

test("движущийся старт: узел t=0 остаётся у лица, а не уезжает вперёд на v·σ", () => {
  // как в tests/cut-follow.test.mjs: блок идёт 0.0859 ширины/с с начала клипа
  const cx = (t) => 0.1614 + 0.0859 * (t + 3.0);
  const p = plan(3, cx);
  const c0 = cx(0.2);
  assert.ok(Math.abs(p.knots[0].x - c0) < 0.001, `${p.knots[0].x} vs ${c0}`);
});

test("установившееся движение: лицо правее центра окна на 0.6–0.75 ширины окна (как в cut-follow.test)", () => {
  const half = 0.158;
  const cx = (t) => 0.1614 + 0.0859 * t;
  const { knots } = plan(8, cx, half);
  for (const t of [2, 4, 6]) {
    const frac = 0.5 + (cx(t) - windowCenterAt(knots, t)) / (2 * half);
    assert.ok(frac > 0.6 && frac <= 0.75, `t=${t}: ${frac}`);
  }
});

test("предел кубических узлов: 80 разбирает настоящий ffmpeg, выражение короче 8000", { skip: needTool("ffmpeg") }, () => {
  const knots = Array.from({ length: 80 }, (_, i) => {
    const t = i * 0.37;
    return { t: Number(t.toFixed(3)), x: Number((0.5 + 0.2 * Math.sin(t)).toFixed(5)), v: Number((0.2 * Math.cos(t)).toFixed(5)) };
  });
  const e = followExpr(knots);
  assert.ok(e.length < 8000, String(e.length));
  assert.equal(e.match(/if\(/g).length, 79);
  const r = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720", "-vf", layoutFilter("crop", { follow: knots }),
    "-frames:v", "3", "-f", "null", "-"], { encoding: "utf8", timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
});

test("длинный трек 300 с: ≤ 80 узлов, детерминированно, выражение разбирается", () => {
  const track = samples(300, (t) => 0.5 + 0.16 * Math.sin(t) + 0.02 * Math.sin(2 * t) + 0.1 * Math.sin(t / 15));
  const a = planFollow(track, { duration: 300, half: 0.16 }), b = planFollow(track, { duration: 300, half: 0.16 });
  assert.deepEqual(a, b);
  assert.ok(a.knots.length <= FOLLOW.max_knots && a.knots[0].t === 0 && a.knots.at(-1).t === 300);
  assert.ok(a.knots.every(({ x }) => x >= 0.16 && x <= 0.84));
  assert.ok(followExpr(a.knots).length < 8000);
});

// Строка для ffmpeg — единственное, что реально двигает окно; JS-сторона (windowCenterAt) нужна планировщику и хуку.
// Расхождение коэффициентов полинома между ними не ловит ни парсер ffmpeg, ни проверка C1 по windowCenterAt, поэтому
// вычисляем строку выражения сами (if/lt — единственные функции, арифметика одинакова в JS и в ffmpeg) и сверяем численно.
const evalExpr = (expr, t) => new Function("t", "const lt = (a, b) => a < b ? 1 : 0; const iff = (c, a, b) => c ? a : b; return " + expr.replaceAll("if(", "iff("))(t);

test("followExpr даёт ту же траекторию, что windowCenterAt: кубические узлы, на стыках и вне узлов", () => {
  const { knots } = plan(12, (t) => 0.3 + 0.05 * Math.sin(t / 2) + (t > 6 ? 0.08 : 0));
  assert.ok(knots.length > 4 && knots.every((k) => typeof k.v === "number"));
  // t в ffmpeg начинается с нуля клипа, до первого узла (t=0) выражение не вызывается — левее нуля не сверяем.
  const times = [0, ...Array.from({ length: 241 }, (_, i) => i * 0.05), 12.5, ...knots.flatMap((k) => [Math.max(0, k.t - 1e-3), k.t, k.t + 1e-3])];
  for (const t of times) {
    const js = windowCenterAt(knots, t), ff = evalExpr(followExpr(knots), t);
    assert.ok(Math.abs(js - ff) < 2e-6, `t=${t}: windowCenterAt ${js} vs выражение ${ff}`);
  }
});

test("followExpr на узлах без v (прежние sidecar) совпадает с windowCenterAt как ломаная", () => {
  const knots = [{ t: 0, x: 0.3 }, { t: 2, x: 0.5 }, { t: 5, x: 0.35 }, { t: 9, x: 0.6 }];
  for (const t of [0, 0.7, 2, 3.3, 5, 7, 9, 10]) {
    assert.ok(Math.abs(windowCenterAt(knots, t) - evalExpr(followExpr(knots), t)) < 1e-9, `t=${t}`);
  }
});

test("медленная панорама 60 с: в выражении числа вида 5e-7, строка совпадает с windowCenterAt", () => {
  // Такие коэффициенты (малая кривизна на длинных сегментах) встречаются в каждом седьмом плане; ffmpeg 9.1 читает их верно.
  const { knots } = plan(60, (t) => t < 20 ? 0.3 + 0.3 * t / 20 : 0.6, 0.158);
  const expr = followExpr(knots);
  assert.ok(/\d[eE]-\d/.test(expr), "посылка теста: в выражении есть экспоненциальная запись — " + expr.slice(0, 200));
  for (let t = 0; t <= 60; t += 0.25) assert.ok(Math.abs(windowCenterAt(knots, t) - evalExpr(expr, t)) < 2e-6, `t=${t}`);
});

test("сегмент в 150 с: относительная точность коэффициентов, расхождение строки и windowCenterAt < 2e-6 ширины", () => {
  // С абсолютным округлением до 10 знаков такой сегмент расходился на ~3e-4 ширины (1 px вывода).
  const { knots } = plan(300, (t) => 0.3 + 0.4 * t / 300, 0.158);
  assert.ok(knots.some((k, i) => i && k.t - knots[i - 1].t > 100), "посылка теста: есть сегмент длиннее 100 с");
  for (let t = 0; t <= 300; t += 1.5) assert.ok(Math.abs(windowCenterAt(knots, t) - evalExpr(followExpr(knots), t)) < 2e-6, `t=${t}`);
});

test("SAR follow-клипа совпадает с SAR статичного crop на 720p/1080p/2160p (intro-body склеивает только равный SAR)", { skip: needTool("ffmpeg") || needTool("ffprobe") }, () => {
  const sar = (size, vf) => {
    const r = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `testsrc2=s=${size}:r=30`, "-vf", vf, "-frames:v", "2",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-f", "matroska", "-"], { encoding: "buffer", timeout: 120000, maxBuffer: 1 << 28 });
    assert.equal(r.status, 0, String(r.stderr));
    const p = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=sample_aspect_ratio,width,height",
      "-of", "csv=p=0", "-i", "pipe:0"], { input: r.stdout, encoding: "utf8", timeout: 30000 });
    assert.equal(p.status, 0, p.stderr);
    const [w, h, s] = p.stdout.trim().split(",");
    assert.deepEqual([w, h], ["1080", "1920"]);
    return s;
  };
  const knots = [{ t: 0, x: 0.4, v: 0 }, { t: 2, x: 0.45, v: 0 }];
  for (const [size, height] of [["1280x720", 720], ["1920x1080", 1080], ["3840x2160", 2160]]) {
    const old = sar(size, layoutFilter("crop"));
    assert.equal(sar(size, layoutFilter("crop", { follow: knots, srcHeight: height })), old, `источник ${size}`);
  }
});
