export const FOLLOW = Object.freeze({
  fps: 5,                 // Частота локального замера в предпросмотре.
  dead_zone: 0.035,       // Мягкая зона: окно стоит, пока центр лица в ±dead_zone (как было; путь потом сглаживается).
  max_speed: 0.12,        // Предел скорости панорамы в ширинах исходника за секунду (на плотном пути, до гаусса).
  grid_s: 1 / 30,         // Шаг плотной сетки пути.
  face_sigma_s: 0.30,     // Гаусс по цели: шум детектора 5 Гц (≈1.5 отсчёта).
  path_sigma_s: 0.50,     // Гаусс по пути: разгон/торможение ~1 с вместо ломаной с изломами скорости.
  tol_x: 0.00005,         // Допуск замены плотного пути кубическими сегментами (0.06 px источника = 0.17 px вывода) — для клипов ≲30 с;
                          // на длинных и ходячих допуск удваивается, пока узлов не станет ≤ max_knots (честное значение — max_dev в sidecar).
  outlier: 0.12,          // Допуск отклонения одиночного замера от локальной медианы.
  max_knots: 80,          // ffmpeg 9.1: кубические узлы разбираются до 91, 92 дают Failed to configure
                          // input pad; ломаная (узлы без v) — до 95/96. 80 держит запас 11 узлов.
  min_found: 0.5,         // Меньше половины отсчётов с лицом — присутствие человека не подтверждено.
  multi_face_share: 0.2,  // В предпросмотре допускаем лишь эпизодическое второе лицо.
  multi_face_area: 0.25,  // Сравнимое лицо занимает хотя бы четверть площади крупнейшего.
});

const clamp = (x, lo, hi) => Math.max(lo, Math.min(x, hi));
const round = (x, digits) => Number(x.toFixed(digits));

function median(values) {
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
}

function interpolate(a, b, t) {
  return a.x + (b.x - a.x) * (t - a.t) / (b.t - a.t);
}

// Кубический Эрмит на сегменте [a, b]; у узла без v берём 0 (так сегмент между «v» и «без v» остаётся C1-согласованным).
function hermite(a, b, t) {
  const h = b.t - a.t, u = (t - a.t) / h;
  const va = (a.v ?? 0) * h, vb = (b.v ?? 0) * h;
  const u2 = u * u, u3 = u2 * u;
  return (2 * u3 - 3 * u2 + 1) * a.x + (u3 - 2 * u2 + u) * va + (-2 * u3 + 3 * u2) * b.x + (u3 - u2) * vb;
}

export const hasVelocity = (knots) => knots.some((k) => k.v !== undefined);

export function windowCenterAt(knots, t) {
  if (t <= knots[0].t) return knots[0].x;
  const end = knots.findIndex((point) => point.t > t);
  if (end < 0) return knots.at(-1).x;
  return hasVelocity(knots) ? hermite(knots[end - 1], knots[end], t) : interpolate(knots[end - 1], knots[end], t);
}

// Гауссово сглаживание равномерного ряда. Края — нечётное (точечное) отражение: s[-k] = 2·s[0] − s[k].
// Повтор крайнего значения тянул бы начало к последующему ходу (на движущемся старте узел 0 уезжал бы на v·σ·0,4);
// нечётное отражение сохраняет линейный тренд, и узел t=0 остаётся там, где стоит камера в начале клипа.
function gaussian(series, dt, sigma) {
  if (!(sigma > 0)) return series.slice();
  const r = Math.ceil(3 * sigma / dt);
  const w = Array.from({ length: 2 * r + 1 }, (_, i) => Math.exp(-0.5 * ((i - r) * dt / sigma) ** 2));
  const total = w.reduce((s, v) => s + v, 0);
  const n = series.length - 1;
  const at = (j) => j < 0 ? 2 * series[0] - series[Math.min(n, -j)] : j > n ? 2 * series[n] - series[Math.max(0, 2 * n - j)] : series[j];
  return series.map((_, i) => {
    let sum = 0;
    for (let k = -r; k <= r; k++) sum += w[k + r] * at(i + k);
    return sum / total;
  });
}

// Ошибка кубической замены плотного пути на [a, b]: индекс худшей точки и её значение.
function worstHermite(path, vel, dt, a, b) {
  const ka = { t: a * dt, x: path[a], v: vel[a] }, kb = { t: b * dt, x: path[b], v: vel[b] };
  let worst = 0, at = -1;
  for (let i = a + 1; i < b; i++) {
    const e = Math.abs(path[i] - hermite(ka, kb, i * dt));
    if (e > worst) { worst = e; at = i; }
  }
  return { worst, at };
}

function simplifyHermite(path, vel, dt, tol) {
  const last = path.length - 1;
  const keep = new Set([0, last]);
  const ranges = [[0, last]];
  while (ranges.length) {
    const [a, b] = ranges.pop();
    const { worst, at } = worstHermite(path, vel, dt, a, b);
    if (worst > tol) {
      keep.add(at);
      ranges.push([a, at], [at, b]);
    }
  }
  return Array.from(keep).sort((a, b) => a - b);
}

export function planFollow(track, { duration, half }, tune = {}) {
  const F = { ...FOLLOW, ...tune };
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(half) || half < 0 || half > 0.5) {
    throw new RangeError("planFollow: неверная длина клипа или ширина окна");
  }
  const ordered = [...track].sort((a, b) => a.t - b.t);
  const faces = ordered.filter(({ cx }, i) => {
    if (cx == null) return false;
    const xs = ordered.slice(Math.max(0, i - 2), i + 3).map((p) => p.cx).filter((x) => x != null);
    return xs.length < 3 || Math.abs(cx - median(xs)) <= F.outlier;
  }).map(({ t, cx }) => ({ t, x: cx }));
  const found = faces.length, samples = track.length;
  if (found < Math.max(3, samples * F.min_found)) return null;

  // Плотная сетка: n шагов, последний узел ровно в duration.
  const n = Math.max(2, Math.ceil(duration / F.grid_s));
  const dt = duration / n;
  let next = 0;
  const target = Array.from({ length: n + 1 }, (_, i) => {
    const t = i * dt;
    while (next < faces.length && faces[next].t < t) next++;
    return next === 0 ? faces[0].x : next === found ? faces.at(-1).x : interpolate(faces[next - 1], faces[next], t);
  });
  const ts = gaussian(target, dt, F.face_sigma_s);

  // Мягкая зона: окно стоит, пока лицо в ±dead_zone; вышло — догоняем край зоны со скоростью не выше max_speed.
  let c = clamp(median(faces.slice(0, 3).map((p) => p.x)), half, 1 - half);
  const lim = F.max_speed * dt;
  const zone = [c];
  for (let i = 1; i <= n; i++) {
    const lo = ts[i] - F.dead_zone, hi = ts[i] + F.dead_zone;
    if (c < lo) c = Math.min(lo, c + lim);
    else if (c > hi) c = Math.max(hi, c - lim);
    zone.push(clamp(c, half, 1 - half));
    c = zone[i];
  }
  // Гаусс по пути: плавный разгон/торможение; выпуклая комбинация остаётся в [half, 1-half].
  const path = gaussian(zone, dt, F.path_sigma_s).map((x) => clamp(x, half, 1 - half));
  const vel = path.map((_, i) => (path[Math.min(n, i + 1)] - path[Math.max(0, i - 1)]) / ((Math.min(n, i + 1) - Math.max(0, i - 1)) * dt));

  let tol = F.tol_x;
  let idx = simplifyHermite(path, vel, dt, tol);
  while (idx.length > F.max_knots) {
    tol *= 2;
    idx = simplifyHermite(path, vel, dt, tol);
  }
  // У края округляем внутрь: опубликованные координаты должны удерживать всё окно.
  const minX = Math.ceil(half * 100000) / 100000;
  const maxX = Math.floor((1 - half) * 100000) / 100000;
  const at = (series, t) => {
    const f = clamp(t / dt, 0, n), i = Math.min(n - 1, Math.floor(f));
    return series[i] + (series[i + 1] - series[i]) * (f - i);
  };
  const knots = [];
  for (const i of idx) {
    // Время публикуем с точностью 1 мс; положение и скорость берём в опубликованный момент (без сдвига v·δt).
    const t = round(i * dt, 3);
    const knot = { t, x: clamp(round(at(path, t), 5), minX, maxX), v: round(at(vel, t), 5) };
    if (knots.at(-1)?.t === knot.t) knots.pop();
    knots.push(knot);
  }
  // Неподвижный путь — две узла без v: формат совпадает со старым (линейная постоянная).
  if (knots.every((k) => Math.abs(k.x - knots[0].x) < 1e-9)) knots.forEach((k) => delete k.v);
  let travel = 0;
  for (let i = 1; i <= n; i++) travel += Math.abs(path[i] - path[i - 1]);
  const max_dev = path.reduce((worst, x, i) => Math.max(worst, Math.abs(x - windowCenterAt(knots, i * dt))), 0);
  return { knots, found, samples, travel: round(travel, 3), max_dev, tol };
}

// Относительная точность: на сегменте в сотню секунд абсолютное округление до 10 знаков давало ≥ 1 px ошибки. Запись вида 5e-7
// ffmpeg 9.1 читает верно (проверено на медленных панорамах, где она встречается в каждом седьмом плане).
const num = (x) => String(Number(x.toPrecision(12)));

// Время t в выражении ffmpeg идёт от начала клипа (≥ 0), первый узел planFollow всегда t=0: левее первого узла полином
// продолжается, а не держит x0, как windowCenterAt, — для рукотворных узлов с t0 > 0 это расхождение.
export function followExpr(knots) {
  if (!knots.length || knots.length > FOLLOW.max_knots) throw new Error("follow: нужно от 1 до 80 узлов");
  const cubic = hasVelocity(knots);
  let expr = String(knots.at(-1).x);
  for (let i = knots.length - 2; i >= 0; i--) {
    const a = knots[i], b = knots[i + 1];
    const h = b.t - a.t;
    if (!cubic) {
      const slope = round((b.x - a.x) / h, 12);
      expr = `if(lt(t,${b.t}),${a.x}+(t-${a.t})*${slope},${expr})`;
      continue;
    }
    const va = a.v ?? 0, vb = b.v ?? 0, d = (b.x - a.x) / h;
    const c2 = (3 * d - 2 * va - vb) / h, c3 = (va + vb - 2 * d) / (h * h);
    const u = `(t-${a.t})`;
    expr = `if(lt(t,${b.t}),${a.x}+${u}*(${num(va)}+${u}*(${num(c2)}+${u}*${num(c3)})),${expr})`;
  }
  return expr;
}

export function multiFaceShare(samples) {
  let found = 0, multi = 0;
  for (const { faces } of samples) {
    if (!faces.length) continue;
    found++;
    const areas = faces.map((f) => (f.x2 - f.x1) * (f.y2 - f.y1)).sort((a, b) => b - a);
    if (areas.length >= 2 && areas[1] >= FOLLOW.multi_face_area * areas[0]) multi++;
  }
  return found ? multi / found : 0;
}
