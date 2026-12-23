// curate-windows.mjs — число клипов следует за длиной записи.
//
//   1. Транскрипт режется на окна оценки около 90 с (по границам строк; короткий хвост приклеивается к предыдущему окну).
//   2. Проход оценки РАНЖИРУЕТ, а не выбирает: модель ставит балл каждому окну пачки (три окна, пачки равные — одиночная
//      хвостовая пачка вернула бы своё окно при любом балле); в шортлист идут лучшие окна по всей записи.
//   3. Проход деталей: до получаса — один вызов на весь шортлист; дальше — группы окон по порядку записи, на группу свой
//      вызов. Клип лежит внутри окна или соседних окон группы, через разрыв между не соседними — нет.
//   4. Минимум держит КОД, а не промпт: дальше получаса — не меньше клипа на 5 минут. Вернулось меньше — окна шортлиста,
//      не давшие клипа, спрашиваются ещё раз (один добор), пустой ответ принимается: набивка хуже короткого списка.
//   5. Число, названное владельцем явно (--max), сильнее производного: ровно столько, минимума нет.
export const WINDOW_S = 90;
export const TAIL_WINDOW_MIN_S = 45;     // хвостовое окно короче склеивается с предыдущим
export const BATCH_WINDOWS = 3;          // окон в пачке оценки
export const GROUP_WINDOWS = 3;          // окон в группе деталей (дальше получаса)
export const LONG_RECORD_S = 1800;       // до получаса включительно — один проход деталей
export const CLIP_EVERY_S = 300;         // дальше получаса — не меньше клипа на каждые 5 минут
export const DEFAULT_MAX = 8;            // сколько клипов просили всегда (--max по умолчанию)
export const SHORTLIST_FACTOR = 1.5;     // шортлист — полтора числа клипов: окно даёт не всегда

const EPS = 0.05; // границы клипа — округление куратора до 0,1 с, строки — до 0,01 с

/** Строка транскрипта в промпте: `[1.0-5.5] (SPEAKER_00) текст`. Один формат на legacy-промпт и окна. */
export function formatLine(s) {
  return `[${s.start.toFixed(1)}-${s.end.toFixed(1)}]${s.speaker ? ` (${s.speaker})` : ""} ${s.text}`;
}

/** Правила оценки, метаданные и формат ответа — общий хвост промптов отбора (legacy и деталей окон). */
export const CLIP_RULES = `Каждому клипу дай ОЦЕНКУ виральности по трём осям (0–100), СТРОГО и без завышения:
- hook: насколько первые 3 секунды цепляют (вопрос/парадокс/ставка), а не раскачка;
- flow: держит ли внимание до конца без провисаний;
- payoff: есть ли в финале инсайт/поворот/дофаминовый удар.
score = округлённое среднее трёх. Оценивай реалистично: проходной сегмент = 40–55,
сильный = 70–85, редкий выдающийся = 85+. Не ставь всем высокие баллы.

Также для КАЖДОГО клипа подготовь метаданные для публикации:
- description: 2–3 предложения для описания под роликом (суть + интрига, без кликбейта);
- tags: 4–7 коротких тегов-ключевиков (нижний регистр, без #, по теме клипа).

Отвечай ТОЛЬКО валидным JSON без пояснений и без markdown-заборов:
{"clips":[{"start":0.0,"end":45.5,"title":"...","hook":"первая фраза-крючок","rationale":"почему выстрелит","hook_score":0,"flow_score":0,"payoff_score":0,"score":0,"description":"...","tags":["...","..."]}]}
Если достойных сегментов меньше — верни меньше. Язык title/hook/description = язык записи.`;

/** Директива владельца (--reprompt): приоритет над общими правилами. Пусто, если директивы нет. */
export function directiveBlock(reprompt) {
  return reprompt ? `\nДИРЕКТИВА OWNER'А (ПРИОРИТЕТ над общими правилами выше — следуй ей строго):\n${reprompt}\n` : "";
}

/** Окна оценки: [{id (с 1), start, end, lines}] — каждая строка ровно в одном окне, по порядку записи. */
export function buildWindows(segments, { windowS = WINDOW_S, tailMinS = TAIL_WINDOW_MIN_S } = {}) {
  const wins = [];
  let cur = null;
  for (const s of segments) {
    if (!cur) cur = { start: s.start, end: s.end, lines: [] };
    cur.lines.push(s);
    cur.end = s.end;
    if (cur.end - cur.start >= windowS) { wins.push(cur); cur = null; }
  }
  if (cur) {
    const prev = wins.at(-1);
    if (prev && cur.end - cur.start < tailMinS) { prev.lines.push(...cur.lines); prev.end = cur.end; }
    else wins.push(cur);
  }
  return wins.map((w, i) => ({ id: i + 1, ...w }));
}

/** Равные пачки: размеры различаются не больше чем на 1, порядок сохранён, одиночной хвостовой пачки (при n > 1) нет. */
export function equalBatches(items, cap) {
  const n = items.length;
  if (!n) return [];
  const k = Math.ceil(n / cap), base = Math.floor(n / k), extra = n % k;
  const out = [];
  let i = 0;
  for (let b = 0; b < k; b++) {
    const size = base + (b < extra ? 1 : 0);
    out.push(items.slice(i, i + size));
    i += size;
  }
  return out;
}

/**
 * Сколько клипов хотеть и сколько обязан дать код. Явный --max сильнее: ровно столько, минимума нет. Иначе до получаса
 * включительно — прежние 8 без минимума; дальше — не меньше клипа на 5 минут (и просим не меньше этого числа).
 */
export function clipTargets(totalS, { explicitMax = null } = {}) {
  if (explicitMax !== null && explicitMax !== undefined) return { want: explicitMax, min: 0 };
  if (totalS <= LONG_RECORD_S) return { want: DEFAULT_MAX, min: 0 };
  const perFive = Math.ceil(totalS / CLIP_EVERY_S);
  return { want: Math.max(DEFAULT_MAX, perFive), min: perFive };
}

/** Окон в шортлисте: полтора числа клипов, не больше числа окон. */
export function shortlistSize(want, windowCount) {
  return Math.min(windowCount, Math.ceil(want * SHORTLIST_FACTOR));
}

/** Непрерывные куски группы (окна с подряд идущими номерами): [{start, end}]. */
function runsOf(group) {
  const runs = [];
  for (const w of [...group].sort((a, b) => a.id - b.id)) {
    const last = runs.at(-1);
    if (last && w.id === last.lastId + 1) { last.end = w.end; last.lastId = w.id; }
    else runs.push({ start: w.start, end: w.end, lastId: w.id });
  }
  return runs;
}

/** Клипы, целиком лежащие в одном непрерывном куске группы: через разрыв между не соседними окнами клип — выдумка модели. */
export function clipsInRuns(clips, group) {
  const runs = runsOf(group);
  return clips.filter((c) => Number.isFinite(c?.start) && Number.isFinite(c?.end)
    && runs.some((r) => c.start >= r.start - EPS && c.end <= r.end + EPS));
}

/** План режима окон: окна, пачки оценки, сколько клипов, размер шортлиста и число групп деталей. */
export function planWindows(segments, totalS, { explicitMax = null } = {}) {
  const windows = buildWindows(segments);
  const { want, min } = clipTargets(totalS, { explicitMax });
  const batches = equalBatches(windows, BATCH_WINDOWS);
  const shortlist = shortlistSize(want, windows.length);
  const long = totalS > LONG_RECORD_S;
  const groups = shortlist === 0 ? 0 : long ? equalBatches(Array.from({ length: shortlist }), GROUP_WINDOWS).length : 1;
  return { windows, want, min, batches, shortlist, groups, long };
}

/** Строка плана для --dry-run: что сделает настоящий прогон, не вызывая модель. */
export function describeWindowsPlan(plan, { model }) {
  const minText = plan.min ? `не меньше ${plan.min} (клип на 5 минут держит код)` : "минимума нет";
  return `режим: окна (--windows) — окон ${plan.windows.length} по ~${WINDOW_S} с, пачек оценки ${plan.batches.length} (по ≤${BATCH_WINDOWS} окна), ` +
    `клипов до ${plan.want}, ${minText}; шортлист до ${plan.shortlist} окон, групп деталей ${plan.groups}` +
    `${plan.long ? " (дальше получаса — по порядку записи)" : " (до получаса — один проход)"}; пул ${model}; ` +
    `запросов в настоящем прогоне: ${plan.batches.length} оценки + ${plan.groups} деталей${plan.min ? " + добор окон без клипа" : ""}`;
}

// ── промпты ───────────────────────────────────────────────────────────────────────────────────────

const windowBlock = (w) => `### ОКНО ${w.id} [${w.start.toFixed(1)}-${w.end.toFixed(1)}]\n${w.lines.map(formatLine).join("\n")}`;

/** Проход оценки: балл каждому окну пачки; клипы не выбираются. */
export function scorePrompt({ batch, total, reprompt = "" }) {
  return `Ты — оценщик окон записи для коротких вертикальных видео (Shorts/Reels).
ОЦЕНКА ОКОН. Ниже ${batch.length} окон транскрипта записи (длительность ${total.toFixed(0)}s), каждое около ${WINDOW_S} секунд, с таймкодами в секундах.
Твоя задача — ТОЛЬКО поставить каждому окну балл 0–100: насколько из этого окна можно вырезать самодостаточный клип
(хук в первые 3 секунды + завершённая мысль). Клипы НЕ выбирай и границ не называй: окна ранжируются по всей записи.
Оценивай СТРОГО и без завышения: проходное окно = 40–55, сильное = 70–85, редкое выдающееся = 85+. Не ставь всем высокие баллы.
Балл нужен КАЖДОМУ окну; id берётся из заголовка окна.

Отвечай ТОЛЬКО валидным JSON без пояснений и без markdown-заборов:
{"windows":[{"id":1,"score":0}]}
${directiveBlock(reprompt)}
${batch.map(windowBlock).join("\n\n")}`;
}

const RUN_RULE = `Окна идут по порядку записи, но НЕ обязательно подряд (номер — в заголовке). Клип лежит целиком внутри одного окна
или нескольких СОСЕДНИХ окон (номера подряд) и НЕ переходит через разрыв между несоседними окнами.`;

/** Проход деталей: клипы из группы окон шортлиста. */
export function detailPrompt({ group, total, ask, reprompt = "" }) {
  return `Ты — куратор клипов для коротких вертикальных видео (Shorts/Reels).
ОТБОР КЛИПОВ ИЗ ОКОН. Ниже окна транскрипта записи (длительность ${total.toFixed(0)}s) с таймкодами в секундах — окна, которые
проход оценки признал лучшими.
${RUN_RULE}
Выбери до ${ask} НЕпересекающихся сегментов 20–90 секунд, каждый = самодостаточная история:
хук в первые 3 секунды + завершённая мысль. Границы клипа ОБЯЗАНЫ совпадать с границами
строк транскрипта (start одной строки, end той же или более поздней строки).

${CLIP_RULES}
${directiveBlock(reprompt)}
ОКНА:
${group.map(windowBlock).join("\n\n")}`;
}

/** Добор: окна, из которых клипа не вышло, спрашиваются ещё раз; пустой ответ допустим. */
export function topUpPrompt({ group, total, reprompt = "" }) {
  return `Ты — куратор клипов для коротких вертикальных видео (Shorts/Reels).
ДОБОР КЛИПОВ ИЗ ОКОН. Эти окна записи (длительность ${total.toFixed(0)}s) уже просматривались, и клипа из них не вышло — посмотри ещё раз.
${RUN_RULE}
Из каждого окна выбери не больше одного сегмента 20–90 секунд, самодостаточной истории: хук в первые 3 секунды + завершённая мысль.
Границы клипа ОБЯЗАНЫ совпадать с границами строк транскрипта (start одной строки, end той же или более поздней строки).
Если в окне нет достойного сегмента — НЕ выдумывай: верни меньше, пустой список допустим (набивка хуже короткого списка).

${CLIP_RULES}
${directiveBlock(reprompt)}
ОКНА:
${group.map(windowBlock).join("\n\n")}`;
}

// ── оркестратор ────────────────────────────────────────────────────────────────────────────────────

const clampScore = (n) => Math.max(0, Math.min(100, Math.round(Number(n) || 0)));

/**
 * Отбор по окнам. Сеть не знает: askJson(prompt, what) → разобранный JSON ответа модели (бросает при сбое гейтвея —
 * станция выходит по классу сбоя); accept(rawClips) → клипы, прошедшие её же проверки (длина 15–120 с, пределы записи,
 * без пересечений): число клипов для минимума считается по ним, а не по сырому ответу модели.
 * @returns {Promise<{clips: object[], want: number, min: number, stats: object}>}  clips — сырые, ещё до accept
 */
export async function selectByWindows({ segments, total, askJson, accept, explicitMax = null, reprompt = "", log = () => {}, warn = () => {} }) {
  const plan = planWindows(segments, total, { explicitMax });
  const { windows, want, min, batches } = plan;
  const stats = { windows: windows.length, scoreCalls: 0, detailCalls: 0, topupCalls: 0, shortlist: 0, unscored: 0 };
  if (!windows.length) return { clips: [], want, min, stats };

  // 2. оценка: балл каждому окну (ранжирует, не выбирает)
  const scores = new Map();
  for (const batch of batches) {
    const r = await askJson(scorePrompt({ batch, total, reprompt }), "curate (оценка окон)");
    stats.scoreCalls++;
    const ids = new Set(batch.map((w) => w.id));
    for (const row of Array.isArray(r?.windows) ? r.windows : []) {
      const id = Number(row?.id);
      if (ids.has(id) && Number.isFinite(Number(row?.score))) scores.set(id, clampScore(row.score));
    }
  }
  stats.unscored = windows.filter((w) => !scores.has(w.id)).length;
  if (stats.unscored) warn(`windows: окон без балла в ответе модели — ${stats.unscored} из ${windows.length}; они в конце очереди шортлиста`);

  // шортлист: лучшие окна ПО ВСЕЙ записи (при равных баллах — ранние), дальше по порядку записи
  const ranked = [...windows].sort((a, b) => (scores.get(b.id) ?? -1) - (scores.get(a.id) ?? -1) || a.id - b.id);
  const shortlist = ranked.slice(0, plan.shortlist).sort((a, b) => a.id - b.id);
  stats.shortlist = shortlist.length;
  const groups = plan.long ? equalBatches(shortlist, GROUP_WINDOWS) : [shortlist];
  log(`windows: ${windows.length} окон по ~${WINDOW_S} с, пачек оценки ${batches.length}; шортлист ${shortlist.length} лучших окон по всей записи, групп деталей ${groups.length}; ` +
    `клипов до ${want}, ${min ? `не меньше ${min}` : "минимума нет"}`);

  // 3. детали: группы по порядку записи, на группу свой вызов
  const raw = [];
  for (const group of groups) {
    const ask = Math.max(1, Math.ceil((want * group.length) / shortlist.length));
    const r = await askJson(detailPrompt({ group, total, ask, reprompt }), "curate (клипы окон)");
    stats.detailCalls++;
    raw.push(...clipsInRuns(Array.isArray(r?.clips) ? r.clips : [], group));
  }

  // 4. минимум держит код: окна шортлиста без клипа спрашиваются ещё раз; пустой ответ принимается
  if (min && accept(raw).length < min) {
    const have = accept(raw);
    const empty = shortlist.filter((w) => !have.some((c) => c.start < w.end && c.end > w.start));
    for (const group of equalBatches(empty, GROUP_WINDOWS)) {
      if (accept(raw).length >= min) break;
      const r = await askJson(topUpPrompt({ group, total, reprompt }), "curate (добор окон)");
      stats.topupCalls++;
      raw.push(...clipsInRuns(Array.isArray(r?.clips) ? r.clips : [], group));
    }
    const got = accept(raw).length;
    if (got < min) warn(`windows: минимум «клип на ${CLIP_EVERY_S / 60} минут» не набран: ${got} из ${min} (окон без клипа ${empty.length}, добор ${stats.topupCalls} вызовов; пустой добор принят, набивки нет)`);
  }
  return { clips: raw, want, min, stats };
}
