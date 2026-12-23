// storyboard.mjs — разборщик storyboard.md

const REGISTRIES = { CAST: "cast", LOCATIONS: "locations", PROPS: "props" };
const FIELD = /^\s*([A-Za-z_][\w/-]*)\s*:(.*)$/;
const ITEM = /^\s*-\s+(.*)$/;
// Заголовок по CommonMark — до трёх пробелов отступа; «# …» с отступом формат читает как комментарий (ниже)
const HEADING = /^( {0,3})(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
// Закрывающий забор — только черта и пробелы: «```js» внутри забора его не закрывает (CommonMark)
const FENCE_CLOSE = /^\s{0,3}(`{3,}|~{3,})\s*$/;
// «# …» с отступом — комментарий строкой; без отступа «# …» — заголовок markdown
const COMMENT_LINE = /^\s+#(\s|$)/;
// Номер шота или сцены — цифры через точку («2», «2.3»); за ним конец, пробел или разделитель «—», «–», «:», «-»
const NUMBER = /^(\d+(?:\.\d+)*)(?=$|[\s—–:-])[\s—–:-]*(.*)$/u;
// Заголовок со словом формата («## SHOT 2», «### SHOT2», «### PROJECT»), но не той формы — опечатка, а не
// свободный раздел: подсказка, как пишется раздел
const FORM_WORD = /^(SHOT|SCENE|PROJECT|CAST|LOCATIONS|PROPS)(?!\p{L})/u;
const FORM = {
  SHOT: "шот — «### SHOT <номер>»",
  SCENE: "сцена — «## SCENE <номер>»",
  PROJECT: "проект — «## PROJECT»",
  CAST: "реестр — «## CAST»",
  LOCATIONS: "реестр — «## LOCATIONS»",
  PROPS: "реестр — «## PROPS»",
};
// Ключ, который присваиванием подменяет прототип объекта, а не создаёт поле
const RESERVED = "__proto__";

const LABEL = { project: "PROJECT", scene: "SCENE", shot: "SHOT", cast: "CAST", locations: "LOCATIONS", props: "PROPS" };

/** Подпись узла для поля `where`: «SHOT 1.2», «CAST maya», «CAST #2» (запись без id), «PROJECT». */
function label(node) {
  const head = LABEL[node.kind] ?? node.kind;
  if (node.kind === "project") return head;
  if (node.id) return `${head} ${node.id}`;
  return `${head} #${node.index ?? "?"}`;
}

export function whereOf(node, at) {
  if (typeof at === "number") return `${label(node)} (строка ${at})`;
  if (typeof at === "string") {
    const line = node.fieldLines?.[at];
    return line ? `${label(node)} · ${at} (строка ${line})` : `${label(node)} · ${at}`;
  }
  return `${label(node)} (строка ${node.line})`;
}

// ── значение поля ──────────────────────────────────────────────────────────────────────────────

class ValueError extends Error {}

/** Читатель инлайн-значения: [a, b], { k: v }, "строка", вложение без ограничения глубины. */
class Reader {
  constructor(s) { this.s = s; this.i = 0; }
  ws() { while (this.i < this.s.length && /\s/.test(this.s[this.i])) this.i++; }
  value(stops) {
    this.ws();
    const c = this.s[this.i];
    if (c === "[") return this.array();
    if (c === "{") return this.object();
    if (c === '"') return this.quoted();
    return this.bare(stops);
  }
  bare(stops) {
    const start = this.i;
    while (this.i < this.s.length && !stops.includes(this.s[this.i])) this.i++;
    return this.s.slice(start, this.i).trim();
  }
  quoted() {
    const open = this.i++;
    let out = "";
    while (this.i < this.s.length) {
      const c = this.s[this.i++];
      if (c === "\\" && this.i < this.s.length) { out += this.s[this.i++]; continue; }
      if (c === '"') return out;
      out += c;
    }
    throw new ValueError(`незакрытая кавычка «"» с позиции ${open + 1}`);
  }
  array() {
    const open = this.i++;
    const out = [];
    this.ws();
    if (this.s[this.i] === "]") { this.i++; return out; }
    for (;;) {
      this.ws();
      const at = this.i;
      const bare = !"[{\"".includes(this.s[at] ?? "x");
      const item = this.value(",]");
      // «[maya, ]» или «[a, , b]» дали бы элемент "" — ссылку ни на что; "" в кавычках — явное значение
      if (bare && item === "") {
        if (this.i >= this.s.length) throw new ValueError(`незакрытая скобка «[» с позиции ${open + 1}`);
        throw new ValueError(`пустой элемент списка с позиции ${at + 1}: висячая запятая или «, ,»`);
      }
      out.push(item);
      this.ws();
      const c = this.s[this.i++];
      if (c === "]") return out;
      if (c !== ",") throw new ValueError(`незакрытая скобка «[» с позиции ${open + 1}`);
    }
  }
  object() {
    const open = this.i++;
    const out = {};
    this.ws();
    if (this.s[this.i] === "}") { this.i++; return out; }
    for (;;) {
      this.ws();
      const m = /^([A-Za-z_][\w/-]*)\s*:/.exec(this.s.slice(this.i));
      if (!m) {
        if (this.i >= this.s.length) throw new ValueError(`незакрытая скобка «{» с позиции ${open + 1}`);
        throw new ValueError(`в «{ }» ожидается «ключ: значение» с позиции ${this.i + 1}`);
      }
      if (m[1] === RESERVED) throw new ValueError(`ключ «${RESERVED}» в «{ }» не принимается — он подменил бы прототип объекта`);
      if (Object.hasOwn(out, m[1])) throw new ValueError(`ключ «${m[1]}» повторяется в «{ }»`);
      this.i += m[0].length;
      out[m[1]] = this.value(",}");
      this.ws();
      const c = this.s[this.i++];
      if (c === "}") return out;
      if (c !== ",") throw new ValueError(`незакрытая скобка «{» с позиции ${open + 1}`);
    }
  }
}

// Комментарий — «#» после пробела и перед пробелом или концом строки: так цвет «#0a0a0a» остаётся значением.
const COMMENT = /(^|\s)#(\s|$)/;

/** Сырой хвост после «ключ:» → значение. Бросает ValueError на то, что разобрать нельзя. */
export function parseValue(raw) {
  const s = raw.trim();
  if (!"[{\"".includes(s[0] ?? "x")) {
    const m = COMMENT.exec(raw);
    return (m ? raw.slice(0, m.index) : raw).trim();
  }
  const r = new Reader(s);
  const value = r.value("");
  const rest = s.slice(r.i);
  // после значения — пусто или комментарий « # …»
  if (rest.trim() !== "" && !/^\s+#(\s|$)/.test(rest)) throw new ValueError(`лишний текст после значения: «${rest.trim()}»`);
  return value;
}

// ── документ ───────────────────────────────────────────────────────────────────────────────────

const node = (kind, line, extra = {}) => ({ kind, line, id: null, title: "", fields: {}, fieldLines: {}, ...extra });

function idAndTitle(rest) {
  const s = rest.trim();
  if (!s) return { id: null, title: "", ok: false };
  const m = NUMBER.exec(s);
  if (m) return { id: m[1], title: m[2].trim(), ok: true };
  const [id, ...words] = s.split(/\s+/);
  return { id, title: words.join(" ").replace(/^[\s—–:-]+/, "").trim(), ok: false };
}

export function parseStoryboard(text) {
  const sb = { project: null, scenes: [], cast: [], locations: [], props: [], shots: [], findings: [] };
  const err = (where, detail) => sb.findings.push({ level: "error", where, detail });
  const warn = (where, detail) => sb.findings.push({ level: "warn", where, detail });

  // mode: prose — строки не разбираются; block — поля одного узла; registry — список записей «- id: …»
  let mode = "prose";
  let block = null;
  let registry = null;
  let started = false; // был заголовок «##» и глубже: «#» дальше — уже не заголовок документа
  const shotSeen = new Map();
  const sceneSeen = new Map();
  const regSeen = new Map(); // id → узел: у CAST, LOCATIONS и PROPS одно пространство id, шоты ссылаются голым id
  const reported = new Set();

  const setField = (n, key, raw, line) => {
    if (key === RESERVED) {
      err(`${label(n)} · ${key} (строка ${line})`, `ключ «${RESERVED}» не принимается — он подменил бы прототип полей`);
      return;
    }
    // по fieldLines, а не fields: поле с вложением из модели убрано (ниже), но его строка занята
    if (Object.hasOwn(n.fieldLines, key)) {
      err(`${label(n)} · ${key} (строка ${line})`, `поле «${key}» повторяется: первое — строка ${n.fieldLines[key]}`);
      return;
    }
    try {
      n.fields[key] = parseValue(raw);
      n.fieldLines[key] = line;
    } catch (e) {
      if (!(e instanceof ValueError)) throw e;
      err(`${label(n)} · ${key} (строка ${line})`, e.message);
    }
  };

  const closeEntry = () => {
    if (!block || mode !== "registry") return;
    const kind = block.kind;
    if (!block.id) { if (!reported.has(block)) err(whereOf(block), `запись ${LABEL[kind]} без id`); return; }
    const first = regSeen.get(block.id);
    if (first) err(whereOf(block), `id «${block.id}» уже занят в ${LABEL[first.kind]}: строка ${first.line} — шоты ссылаются голым id, он обязан быть один на CAST, LOCATIONS и PROPS`);
    else regSeen.set(block.id, block);
  };

  /** Номер узла: нет номера, не цифры через точку (`ok` false), повтор — error. `seen` — номер → строка первого. */
  const checkNumber = (n, ok, seen, heading) => {
    const what = n.kind === "shot" ? "шота" : "сцены";
    if (!n.id) { err(`${LABEL[n.kind]} (строка ${n.line})`, `у ${what} нет номера: «${heading} <номер>»`); return; }
    if (!ok) err(whereOf(n), `номер ${what} «${n.id}» — не цифры через точку: «${heading} 2.3 — название»`);
    if (seen.has(n.id)) err(whereOf(n), `номер ${what} «${n.id}» повторяется: первый — строка ${seen.get(n.id)}`);
    else seen.set(n.id, n.line);
  };

  // Поле без значения, под которым идут строки с бо́льшим отступом, — вложение в стиле YAML («camera:» и
  // «  move: …» ниже). Формат его не читает: без этой проверки строки ниже расплющились бы в поля узла молча.
  let nest = null; // {n, key, indent, line, own, hit}: последнее пустое поле и колонка его ключа
  const indentOf = (s) => s.length - s.trimStart().length;
  const field = (n, f, line, indent) => {
    const [, key, raw] = f;
    setField(n, key, raw, line);
    const s = raw.trim();
    if (s !== "" && !/^#(\s|$)/.test(s)) return;
    // own — поле этой строки в модели (не повтор и не __proto__): его и убрать, если ниже вложение
    nest = { n, key, indent, line, own: Object.hasOwn(n.fieldLines, key) && n.fieldLines[key] === line, hit: false };
  };

  let fence = null; // открывающий забор ``` или ~~~: внутри него markdown не разбирается вовсе
  let fenceLine = 0;
  // BOM в начале файла иначе прилипает к «## PROJECT» первой строки, и раздел теряется
  const src = String(text).replace(/^\uFEFF/, "");
  const parts = src.split(/(\r\n|\r|\n)/);
  const lines = parts.filter((_, i) => i % 2 === 0);
  const crAt = [];
  for (let i = 1; i < parts.length; i += 2) if (parts[i] === "\r") crAt.push((i + 1) / 2);
  if (crAt.length) {
    warn(`файл (строка ${crAt[0]})`, `концы строк — одиночный CR («\\r» без «\\n»): ${crAt.length}, первый в конце строки ${crAt[0]}; разобран как перевод строки, но другие инструменты его так не читают — сохрани файл с LF или CRLF`);
  }
  lines.forEach((ln, i) => {
    const no = i + 1;
    if (fence) {
      const fc = FENCE_CLOSE.exec(ln);
      if (fc && fc[1][0] === fence[0] && fc[1].length >= fence.length) fence = null;
      return;
    }
    const fm = FENCE.exec(ln);
    if (fm) { fence = fm[1]; fenceLine = no; return; }
    const h = HEADING.exec(ln);
    // «# …» с отступом — комментарий формата, а не заголовок; «##»…«######» с отступом до трёх пробелов — заголовок
    if (h && !(h[1] && h[2].length === 1)) {
      nest = null;
      // что было открыто до заголовка: «# …» без отступа посреди блока молча выбросил бы поля под ним
      const open = mode === "block" ? `блок ${label(block)}` : mode === "registry" ? `реестр ${LABEL[registry]}` : null;
      const openWhere = block ? whereOf(block, no) : `${LABEL[registry]} (строка ${no})`;
      closeEntry();
      block = null; registry = null; mode = "prose";
      const level = h[2].length;
      const indented = h[1].length > 0;
      const words = h[3].trim();
      const head = words.split(/\s+/)[0].toUpperCase();
      if (level === 1 && !started) return; // заголовок документа до первого раздела — проза
      started = true;
      if (level === 3 && head === "SHOT") {
        const { id, title, ok } = idAndTitle(words.slice(4));
        block = node("shot", no, { id, title, index: sb.shots.length + 1 });
        mode = "block";
        checkNumber(block, ok, shotSeen, "### SHOT");
        sb.shots.push(block);
        return;
      }
      if (level === 2 && words.toUpperCase() === "PROJECT") {
        block = node("project", no);
        mode = "block";
        if (sb.project) err(whereOf(block), `второй раздел PROJECT: первый — строка ${sb.project.line}`);
        else sb.project = block;
        return;
      }
      if (level === 2 && head === "SCENE") {
        const { id, title, ok } = idAndTitle(words.slice(5));
        block = node("scene", no, { id, title, index: sb.scenes.length + 1 });
        mode = "block";
        checkNumber(block, ok, sceneSeen, "## SCENE");
        sb.scenes.push(block);
        return;
      }
      if (level === 2 && Object.hasOwn(REGISTRIES, words.toUpperCase())) {
        registry = REGISTRIES[words.toUpperCase()];
        mode = "registry";
        return;
      }
      const form = FORM_WORD.exec(words.toUpperCase());
      if (form) {
        err(`раздел «${words}» (строка ${no})`, `заголовок «${ln.trim()}» похож на раздел формата, но не той формы: ${FORM[form[1]]}; содержимое до следующего заголовка не разобрано`);
        return;
      }
      // «# …» без отступа или «  ## …» с отступом посреди блока — привычка YAML-комментария: заголовок молча
      // выбросил бы поля под ним
      if (open && (level === 1 || indented)) {
        const how = indented ? "с отступом до трёх пробелов" : "без отступа";
        err(openWhere, `строка «${ln.trim()}» ${how} — заголовок markdown, а не комментарий: он закрыл ${open}, строки ниже до следующего заголовка не разобраны; комментарий пишется с отступом и одной решёткой «  # …»`);
        return;
      }
      // вне блока «#» посреди файла и прочие заголовки — не из формата
      warn(`раздел «${words}» (строка ${no})`, "раздел не входит в формат — содержимое не разбирается (кроме «### SHOT»)");
      return;
    }

    if (mode === "prose" || ln.trim() === "" || COMMENT_LINE.test(ln)) return;

    if (nest) {
      if (indentOf(ln) > nest.indent) {
        if (!nest.hit) {
          nest.hit = true;
          const { n, key } = nest;
          if (nest.own) delete n.fields[key];
          err(`${label(n)} · ${key} (строка ${nest.line})`, `вложение с отступом не поддерживается: под пустым «${key}:» строки с бо́льшим отступом (со строки ${no}) — объект пишется «${key}: { k: v }», список «${key}: [a, b]»; строки под полем не разобраны, само поле в модель не идёт`);
        }
        return;
      }
      nest = null;
    }

    if (mode === "registry") {
      const item = ITEM.exec(ln);
      if (item) {
        closeEntry();
        block = node(registry, no, { index: sb[registry].length + 1 });
        sb[registry].push(block);
        const f = FIELD.exec(item[1]);
        const keyAt = ln.length - item[1].length; // колонка ключа после «- »: от неё считается вложение
        // id — только в строке «- id: …»: «- ref: …» с «id:» строкой ниже — не запись формата
        if (!f || f[1] !== "id") {
          const got = f ? `первое поле «${f[1]}»` : `«- ${item[1].trim()}»`;
          err(whereOf(block), `запись ${LABEL[registry]} начинается строкой «- id: …», а здесь ${got}`);
          reported.add(block);
          if (f) field(block, f, no, keyAt);
          return;
        }
        field(block, f, no, keyAt);
        if (typeof block.fields.id === "string" && block.fields.id) block.id = block.fields.id;
        return;
      }
      const f = FIELD.exec(ln);
      if (!f) { err(block ? whereOf(block, no) : `${LABEL[registry]} (строка ${no})`, `строка не поле: «${ln.trim()}»`); return; }
      if (!block) { err(`${LABEL[registry]} (строка ${no})`, "поле до первой записи «- id: …»"); return; }
      field(block, f, no, indentOf(ln));
      return;
    }

    // mode === "block"
    const f = FIELD.exec(ln);
    if (!f) { err(whereOf(block, no), `строка не поле «ключ: значение»: «${ln.trim()}»`); return; }
    field(block, f, no, indentOf(ln));
  });
  closeEntry();
  if (fence) err(`файл (строка ${fenceLine})`, `забор ${fence} со строки ${fenceLine} не закрыт — остаток файла не разобран`);

  if (!sb.project) err("файл", "нет раздела «## PROJECT»");
  if (sb.shots.length === 0) err("файл", "нет ни одного шота «### SHOT <номер>»");
  return sb;
}

export function eventsOf(shot) {
  const events = [], findings = [];
  const raw = shot.fields.events;
  if (raw === undefined) return { events, findings };

  const where = whereOf(shot, "events");
  const error = (detail) => findings.push({ level: "error", where, detail });
  if (!Array.isArray(raw)) {
    error("events — список объектов");
    return { events, findings };
  }

  for (const [index, item] of raw.entries()) {
    const invalid = (detail) => error(`событие №${index + 1}: ${detail}`);
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      invalid("ожидался объект");
      continue;
    }
    const { kind, word_index: indexText, word, appear: appearText = "0", ref } = item;
    const wordIndex = typeof indexText === "string" ? Number(indexText) : NaN;
    const appear = typeof appearText === "string" ? Number(appearText) : NaN;
    const before = findings.length;
    if (!["broll", "title", "effect"].includes(kind)) invalid("kind — broll, title или effect");
    if (typeof indexText !== "string" || !/^\d+$/.test(indexText) || !Number.isSafeInteger(wordIndex)) {
      invalid("word_index — целое число от 0");
    }
    if (typeof word !== "string" || !word.trim()) invalid("word — непустая строка");
    if (typeof appearText !== "string" || !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(appearText) || !Number.isFinite(appear)) {
      invalid("appear — неотрицательная длительность в секундах");
    }
    if (ref !== undefined && typeof ref !== "string") invalid("ref — строка");
    const timeKey = ["at", "t", "time", "sec", "start", "seconds"].find((key) => Object.hasOwn(item, key));
    if (timeKey) invalid(`поле ${timeKey} запрещено, время считается из слова`);
    if (findings.length === before) events.push({ kind, wordIndex, word, appear, ref, line: shot.fieldLines.events });
  }
  return { events, findings };
}
