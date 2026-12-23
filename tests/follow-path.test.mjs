import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { needTool } from "./helpers/need-tool.mjs";
import { layoutFilter } from "../scripts/lib/clip-layout.mjs";
import { FOLLOW, planFollow, followExpr, windowCenterAt, multiFaceShare } from "../scripts/lib/follow-path.mjs";

const samples = (duration, at) => Array.from({ length: duration * 5 + 1 }, (_, i) => ({ t: i / 5, cx: at(i / 5, i) }));
const plan = (duration, at) => planFollow(samples(duration, at), { duration, half: 0.16 });

test("покой и одиночный выброс дают неподвижное окно, выброс вычтен из found", () => {
  for (const spike of [false, true]) {
    const p = plan(5, (t) => spike && t === 2 ? 0.9 : 0.4);
    assert.deepEqual(p.knots, [{ t: 0, x: 0.4 }, { t: 5, x: 0.4 }]);
    assert.equal(p.travel, 0);
    assert.equal(p.samples, 26);
    assert.equal(p.found, spike ? 25 : 26);
  }
});

test("ступень ограничена скоростью, камера успевает за длинным переходом", () => {
  const step = (t) => t < 2 ? 0.3 : 0.6;
  for (const duration of [3, 8]) {
    const { knots } = plan(duration, step);
    for (let i = 1; i < knots.length; i++) {
      const a = knots[i - 1], b = knots[i];
      assert.ok(Math.abs(b.x - a.x) / (b.t - a.t) <= 0.123);
    }
    const lag = Math.abs(0.6 - knots.at(-1).x);
    assert.ok(duration === 8 ? lag <= 0.036 : lag > 0.035);
  }
});

test("дрожание в мёртвой зоне", () => {
  const p = plan(8, (_, i) => i < 3 ? 0.5 : 0.5 + (i % 2 ? 0.015 : -0.015));
  assert.ok(p.travel <= 0.01);
  assert.ok(p.knots.every(({ x }) => Math.abs(x - 0.5) <= 0.02));
});

test("трёхсекундный пропуск восстановлен линейно как в полном треке", () => {
  const linear = (t) => 0.2 + 0.06 * t;
  const full = plan(10, linear);
  const gap = plan(10, (t) => t > 3 && t < 6 ? null : linear(t));
  assert.deepEqual(gap.knots, full.knots);
  assert.ok(windowCenterAt(gap.knots, 5) > windowCenterAt(gap.knots, 4));
});

test("окно у краёв целиком в кадре и доходит до обоих пределов", () => {
  const { knots } = plan(18, (t) => t < 5 ? 0.02 : 0.98);
  assert.equal(knots[0].x, 0.16);
  assert.equal(knots.at(-1).x, 0.84);
  assert.ok(knots.every(({ x }) => x >= 0.16 && x <= 0.84));
});

test("ниже половины или меньше трёх пригодных отсчётов", () => {
  assert.equal(plan(4, (t) => t < 2 ? 0.4 : null), null);
  assert.equal(planFollow([{ t: 0, cx: 0.4 }, { t: 0.2, cx: 0.4 }], { duration: 1, half: 0.15 }), null);
});

test("округление узла у края оставляет окно внутри исходника", () => {
  // 0.157834 и 1 − 0.157834 = 0.842166 не кратны 1e-5: обычное округление до 5 знаков вывело бы узел за край окна на 4e-6.
  for (const half of [0.15783, 0.157834]) {
    for (const target of [0, 1]) {
      const p = planFollow(samples(2, () => target), { duration: 2, half });
      assert.ok(p.knots.every(({ x }) => x >= half && x <= 1 - half), `half ${half}, цель ${target}: ${JSON.stringify(p.knots)}`);
    }
  }
});

function checkLongTrack(track) {
  const opts = { duration: 300, half: 0.16 };
  const p = planFollow(track, opts);
  assert.deepEqual(planFollow(track, opts), p);
  assert.equal(p.knots[0].t, 0);
  assert.equal(p.knots.at(-1).t, 300);
  assert.ok(p.knots.every(({ t }, i) => !i || t > p.knots[i - 1].t));
  assert.ok(p.knots.length <= FOLLOW.max_knots);
  assert.ok(p.tol >= FOLLOW.tol_x && p.tol <= 0.5, `допуск ${p.tol}`);
  // Окно целиком в кадре, у каждого узла есть скорость, скорость не выше предела (путь после гаусса не быстрее зоны-следователя).
  assert.ok(p.knots.every(({ x, v }) => x >= 0.16 && x <= 0.84 && Math.abs(v) <= FOLLOW.max_speed + 0.001));
  // Отклонение кубической замены от плотного пути не больше допуска; запас — округление t до 1 мс и x до 5 знаков.
  assert.ok(p.max_dev <= p.tol + 0.0002, `max_dev ${p.max_dev} при допуске ${p.tol}`);
  assert.ok(followExpr(p.knots).length < 8000);
  return p;
}

test("длинный трек упрощён воспроизводимо, с замером отклонения от плотного пути камеры", () => {
  const oscillation = (t) => 0.5 + 0.16 * Math.sin(t) + 0.02 * Math.sin(2 * t);
  // Колебание с периодом 6 с на 300 с: узлов не хватает, допуск удваивается, пока не уложимся в 80.
  const periodic = checkLongTrack(samples(300, oscillation));
  assert.ok(periodic.tol > FOLLOW.tol_x, "для 50 периодов исходного допуска мало — он должен был вырасти");
  // Добавляем медленное смещение среднего положения, чтобы проверить и внутренние узлы.
  const p = checkLongTrack(samples(300, (t) => oscillation(t) + 0.1 * Math.sin(t / 15)));
  assert.ok(p.knots.length > 2);
});

test("интерполяция, удержание вне узлов, форма выражения ffmpeg", () => {
  const knots = [{ t: 0, x: 0.25 }, { t: 2, x: 0.75 }, { t: 4, x: 0.25 }];
  assert.deepEqual([-2, 0, 1, 2, 3, 4, 5].map((t) => windowCenterAt(knots, t)), [0.25, 0.25, 0.5, 0.75, 0.5, 0.25, 0.25]);
  assert.equal(followExpr(knots.slice(0, 1)), "0.25");
  assert.equal(windowCenterAt([{ t: 0, x: 0.7 }, { t: 1, x: 0.1 }], 1), 0.1);
  assert.equal(followExpr(knots), "if(lt(t,2),0.25+(t-0)*0.25,if(lt(t,4),0.75+(t-2)*-0.25,0.25))");
});

const many = (n) => Array.from({ length: n }, (_, i) => ({ t: i / 5, x: i % 2 ? 0.53 : 0.5117 }));
test("выражение сверх 80 узлов отклоняется", () => {
  assert.equal(FOLLOW.max_knots, 80);
  assert.throws(() => followExpr(many(81)), Error);
});

test("предельные 80 узлов разбирает настоящий ffmpeg", { skip: needTool("ffmpeg") }, () => {
  const knots = many(80);
  assert.ok(followExpr(knots).length < 6000);
  assert.equal(followExpr(knots).match(/if\(/g).length, 79);
  const r = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720",
    "-vf", layoutFilter("crop", { follow: knots }), "-frames:v", "3", "-f", "null", "-"], { encoding: "utf8", timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
});

test("доля нескольких лиц среди непустых кадров, граница площади включена", () => {
  const big = { x1: 0, y1: 0, x2: 0.5, y2: 0.5 };
  const second = (x2) => ({ x1: 0, y1: 0, x2, y2: 0.25 });
  const rows = [[], [second(0.25), big], [big, second(0.24)], [big]].map((faces) => ({ faces }));
  assert.equal(multiFaceShare(rows), 1 / 3);
  assert.equal(multiFaceShare([{ faces: [] }]), 0);
});
