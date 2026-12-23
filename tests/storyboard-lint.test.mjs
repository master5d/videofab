// storyboard-lint.test.mjs — разборщик storyboard.md, каркас валидатора и станция storyboard-lint.
//
// Каркас без правил: правила — по файлу в scripts/lib/storyboard-rules/, у каждого свой тест. Здесь каркас проверяется на правилах, которые тест сам кладёт во временный каталог, — так
// видно, что правила подхватываются из каталога, а не из общего списка.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseStoryboard, parseValue, whereOf } from "../scripts/lib/storyboard.mjs";
import { lint, lintFile, loadRules, exitCode, RULES_DIR } from "../scripts/lib/storyboard-lint.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIX = join(ROOT, "tests", "fixtures", "storyboard");
const CLEAN = join(FIX, "clean.md");
const BROKEN = join(FIX, "broken.md");

const tmps = [];
after(() => { for (const d of tmps) rmSync(d, { recursive: true, force: true }); });
/** Каталог правил во временной папке: {имя файла: текст}. */
const rulesDir = (files) => {
  const d = mkdtempSync(join(tmpdir(), "vf-sb-rules-"));
  tmps.push(d);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(d, name), text);
  return d;
};
/** Раскадровка во временной папке → путь к storyboard.md. */
const sbFile = (text) => {
  const d = mkdtempSync(join(tmpdir(), "vf-sb-file-"));
  tmps.push(d);
  const p = join(d, "storyboard.md");
  writeFileSync(p, text);
  return p;
};
const pairs = (sb) => sb.findings.map((f) => [f.level, f.where]);

const station = (args) => {
  const r = spawnSync(process.execPath, [join("scripts", "storyboard-lint.mjs"), ...args], {
    cwd: ROOT, encoding: "utf8", timeout: 30_000,
  });
  return { ...r, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
};

const MIN = "## PROJECT\npace: explain\n\n### SHOT 1\nduration: 2s\n";

describe("разборщик storyboard.md", () => {
  test("чистая фикстура: PROJECT, CAST, LOCATIONS, SCENE и шоты — без находок", () => {
    const sb = parseStoryboard(readFileSync(CLEAN, "utf8"));
    assert.deepEqual(sb.findings, []);

    assert.equal(sb.project.line, 6);
    assert.equal(sb.project.fields.pace, "explain");
    assert.equal(sb.project.fields.aspect, "9:16", "двоеточие в значении — часть значения");
    assert.equal(sb.project.fields.style, "тёплый документальный свет", "комментарий « # …» срезан");
    assert.deepEqual(sb.project.fields.audio, { bgm: "lofi-calm", vo: "lab-neutral" });

    assert.deepEqual(sb.cast.map((c) => c.id), ["maya"]);
    assert.equal(sb.cast[0].fields.lock, "face, wardrobe, proportions");
    assert.equal(sb.cast[0].fieldLines.ref, 15);
    assert.deepEqual(sb.locations.map((l) => l.id), ["office"]);
    assert.deepEqual(sb.props, []);
    assert.deepEqual(sb.scenes.map((s) => [s.id, s.title, s.fields.style_override]), [["1", "Утро", "холоднее"]]);

    assert.deepEqual(sb.shots.map((s) => s.id), ["1.1", "1.2"]);
    const [a, b] = sb.shots;
    assert.equal(a.line, 25);
    assert.deepEqual(a.fields.subjects, ["maya", "office"]);
    assert.deepEqual(a.fields.camera, { size: "WS", angle: "eye", move: "static" });
    assert.equal(a.fieldLines.camera, 31);
    assert.equal(b.title, "крупный план");
    assert.equal(b.fields["dialogue/vo"], "Доброе утро, это лаборатория.");
    assert.equal(b.fields.duration, "2s", "скаляр остаётся строкой — единицы читает правило");
  });

  test("комментарий — только « #» с пробелом после: цвет #0a0a0a остаётся значением", () => {
    const sb = parseStoryboard("## PROJECT\npalette: #0a0a0a\nstyle: тёплый # заметка\nnote: # пусто\n\n### SHOT 1\nduration: 2s\n");
    assert.deepEqual(sb.findings, []);
    assert.equal(sb.project.fields.palette, "#0a0a0a");
    assert.equal(sb.project.fields.style, "тёплый");
    assert.equal(sb.project.fields.note, "");
  });

  test("ошибочная фикстура: запись CAST без id, незакрытая скобка, повтор номера шота", () => {
    const sb = parseStoryboard(readFileSync(BROKEN, "utf8"));
    const errs = sb.findings.filter((f) => f.level === "error").map((f) => f.where);
    assert.deepEqual(errs, ["CAST #2 (строка 11)", "SHOT 1.1 · camera (строка 15)", "SHOT 1.1 (строка 18)"]);
    assert.match(sb.findings[1].detail, /\{/);
    assert.match(sb.findings[2].detail, /строка 13/, "повтор называет, где первый");
  });

  test("пустой файл или чужой файл — error, а не «чисто»: нет PROJECT, нет ни одного SHOT", () => {
    for (const text of ["", '{"clips": []}\n', "# просто заметка\n\nтекст\n"]) {
      const sb = parseStoryboard(text);
      const details = sb.findings.filter((f) => f.level === "error").map((f) => f.detail).join(" | ");
      assert.match(details, /PROJECT/, `нет PROJECT для ${JSON.stringify(text)}`);
      assert.match(details, /SHOT/, `нет SHOT для ${JSON.stringify(text)}`);
    }
  });

  test("строка в блоке, которая не поле, и повтор поля — error с номером строки", () => {
    const sb = parseStoryboard(`${MIN}просто текст\nduration: 3s\n`);
    assert.deepEqual(sb.findings.map((f) => [f.level, f.where]), [
      ["error", "SHOT 1 (строка 6)"],
      ["error", "SHOT 1 · duration (строка 7)"],
    ]);
  });

  test("строка-комментарий с отступом пропускается; содержимое ``` не разбирается вовсе", () => {
    const sb = parseStoryboard("## PROJECT\npace: explain\n  # заметка к проекту\n\n```markdown\n## CAST\n- нечто\n### SHOT 9\n```\n\n### SHOT 1\nduration: 2s\n");
    assert.deepEqual(sb.findings, []);
    assert.deepEqual(sb.cast, []);
    assert.deepEqual(sb.shots.map((s) => s.id), ["1"]);
  });

  test("реестр: повтор id и запись не с «- id:» — по одной находке на строку", () => {
    const sb = parseStoryboard(`${MIN}\n## CAST\n- id: maya\n- maya\n  ref: text-descriptor\n- id: maya\n`);
    assert.deepEqual(sb.findings.map((f) => [f.level, f.where]), [
      ["error", "CAST #2 (строка 9)"],
      ["error", "CAST maya (строка 11)"],
    ]);
    assert.match(sb.findings[1].detail, /строка 8/);
  });

  test("незнакомый раздел — warn, шот внутри него всё равно разобран", () => {
    const sb = parseStoryboard("## PROJECT\npace: story\n\n## Заметки\nсвободный текст: не поле\n\n### SHOT 2\nduration: 1s\n");
    assert.deepEqual(sb.findings.map((f) => [f.level, f.where]), [["warn", "раздел «Заметки» (строка 4)"]]);
    assert.deepEqual(sb.shots.map((s) => s.id), ["2"]);
  });

  test("незакрытый забор — error со строкой открытия, а не молча съеденный остаток файла", () => {
    const sb = parseStoryboard("## PROJECT\npace: explain\n\n### SHOT 1\nduration: 2s\n\n```\n### SHOT 2\ncamera: { size: WS\n\n### SHOT 3\nduration: 1s\n");
    assert.deepEqual(pairs(sb), [["error", "файл (строка 7)"]]);
    assert.match(sb.findings[0].detail, /со строки 7 не закрыт/);
    assert.match(sb.findings[0].detail, /остаток файла не разобран/);

    // забор закрывает только та же черта не короче открывшей: «~~~» не закрывает «~~~~»
    const tilde = parseStoryboard(`${MIN}\n~~~~\n~~~\n### SHOT 2\n`);
    assert.deepEqual(pairs(tilde), [["error", "файл (строка 7)"]]);
  });

  test("«# …» без отступа: до первого раздела — проза; в блоке или реестре — error; вне блока — warn", () => {
    // привычка из YAML: «# TODO» без отступа внутри шота закрывает блок, поля ниже пропадали молча
    const shot = parseStoryboard("# Ролик\n\n## PROJECT\npace: explain\n\n### SHOT 1\nintent: открытие\n# TODO\ncamera: { size: WS\nintent: повтор\n");
    assert.deepEqual(pairs(shot), [["error", "SHOT 1 (строка 8)"]]);
    assert.match(shot.findings[0].detail, /закрыл блок SHOT 1/);
    assert.match(shot.findings[0].detail, /отступ/);

    const project = parseStoryboard("## PROJECT\npace: explain\n# стиль ниже\nstyle: тёплый\n\n### SHOT 1\nduration: 2s\n");
    assert.deepEqual(pairs(project), [["error", "PROJECT (строка 3)"]]);

    const cast = parseStoryboard(`${MIN}\n## CAST\n- id: maya\n# остальные\n- id: lev\n`);
    assert.deepEqual(pairs(cast), [["error", "CAST maya (строка 9)"]]);
    assert.match(cast.findings[0].detail, /закрыл реестр CAST/);
    assert.deepEqual(cast.cast.map((c) => c.id), ["maya"]);

    const outside = parseStoryboard("## PROJECT\npace: story\n\n## Заметки\nтекст\n\n# Часть 2\n\n### SHOT 1\nduration: 2s\n");
    assert.deepEqual(pairs(outside), [["warn", "раздел «Заметки» (строка 4)"], ["warn", "раздел «Часть 2» (строка 7)"]]);
  });

  test("ключ __proto__ — error: он не подменяет прототип полей и не прячет поле от правил", () => {
    const sb = parseStoryboard("## PROJECT\n__proto__: { pace: story }\naudio: { bgm: x, __proto__: { vo: y } }\n\n### SHOT 1\nduration: 2s\n");
    assert.deepEqual(pairs(sb), [["error", "PROJECT · __proto__ (строка 2)"], ["error", "PROJECT · audio (строка 3)"]]);
    assert.equal(sb.project.fields.pace, undefined, "поле не читается через прототип");
    assert.equal(Object.getPrototypeOf(sb.project.fields), Object.prototype);
    assert.equal(sb.project.fields.audio, undefined);
  });

  test("номер шота и сцены — цифры через точку; «:» и «—» после номера — разделитель; повтор номера сцены — error", () => {
    const sb = parseStoryboard("## PROJECT\npace: story\n\n## SCENE 1: Утро\n## SCENE 1 — снова\n\n### SHOT 1.2: план\nduration: 2s\n### SHOT 1.3—вблизи\nduration: 2s\n### SHOT 1.4a\nduration: 2s\n### SHOT x\nduration: 1s\n");
    assert.deepEqual(sb.scenes.map((s) => [s.id, s.title]), [["1", "Утро"], ["1", "снова"]]);
    assert.deepEqual(sb.shots.map((s) => [s.id, s.title]), [["1.2", "план"], ["1.3", "вблизи"], ["1.4a", ""], ["x", ""]]);
    assert.deepEqual(pairs(sb), [
      ["error", "SCENE 1 (строка 5)"],
      ["error", "SHOT 1.4a (строка 11)"],
      ["error", "SHOT x (строка 13)"],
    ]);
    assert.match(sb.findings[0].detail, /строка 4/, "повтор сцены называет, где первая");
    assert.match(sb.findings[1].detail, /цифры через точку/);

    // после номера — только конец, пробел или разделитель: «1,2», «1/3», «2)» — не шот 1 или 2 с названием
    const odd = parseStoryboard(`${MIN}### SHOT 1,2\n### SHOT 1/3\n### SHOT 2)\n`);
    assert.deepEqual(odd.shots.map((s) => s.id), ["1", "1,2", "1/3", "2)"]);
    assert.deepEqual(pairs(odd), [["error", "SHOT 1,2 (строка 6)"], ["error", "SHOT 1/3 (строка 7)"], ["error", "SHOT 2) (строка 8)"]]);
    assert.ok(odd.findings.every((f) => /цифры через точку/.test(f.detail)), JSON.stringify(odd.findings));
  });

  test("вложение с отступом под пустым полем (YAML) — error на поле, строки под ним в модель не идут", () => {
    // «camera:» и «  move: …» строкой ниже расплющивались в поля шота молча: camera "", size и move — поля шота
    const shot = parseStoryboard(`${MIN}camera:\n  size: WS\n  move: dolly-in\nintent: открытие\n`);
    assert.deepEqual(pairs(shot), [["error", "SHOT 1 · camera (строка 6)"]]);
    assert.match(shot.findings[0].detail, /вложение с отступом/);
    assert.match(shot.findings[0].detail, /\{ k: v \}/);
    assert.match(shot.findings[0].detail, /со строки 7/);
    assert.deepEqual(shot.shots[0].fields, { duration: "2s", intent: "открытие" });

    // пустая строка внутри вложения его не заканчивает
    const project = parseStoryboard("## PROJECT\npace: explain\naudio:\n  bgm: lofi-calm\n\n  vo: lab-neutral\n\n### SHOT 1\nduration: 2s\n");
    assert.deepEqual(pairs(project), [["error", "PROJECT · audio (строка 3)"]]);
    assert.deepEqual(project.project.fields, { pace: "explain" });

    // реестр: отступ поля записи — его колонка; глубже вложенное — внутри того же вложения
    const cast = parseStoryboard(`${MIN}\n## CAST\n- id: maya\n  passport:\n    kind: real\n    lock:\n      - face\n  ref: text-descriptor\n- id: lev\n`);
    assert.deepEqual(pairs(cast), [["error", "CAST maya · passport (строка 9)"]]);
    assert.deepEqual(cast.cast.map((c) => [c.id, c.fields]), [["maya", { id: "maya", ref: "text-descriptor" }], ["lev", { id: "lev" }]]);

    // YAML-список под пустым полем: «- face» не становится записью реестра, «- maya» — строкой «не поле»
    const regList = parseStoryboard(`${MIN}\n## CAST\n- id: maya\n  lock:\n    - face\n    - wardrobe\n`);
    assert.deepEqual(pairs(regList), [["error", "CAST maya · lock (строка 9)"]]);
    assert.deepEqual(regList.cast.map((c) => c.id), ["maya"]);
    const list = parseStoryboard(`${MIN}subjects:\n  - maya\n  - office\n`);
    assert.deepEqual(pairs(list), [["error", "SHOT 1 · subjects (строка 6)"]]);
    assert.match(list.findings[0].detail, /\[a, b\]/);

    const dup = parseStoryboard(`${MIN}duration:\n  value: 3s\n`);
    assert.deepEqual(pairs(dup), [["error", "SHOT 1 · duration (строка 6)"], ["error", "SHOT 1 · duration (строка 6)"]]);
    assert.deepEqual(dup.shots[0].fields, { duration: "2s" });

    const flat = parseStoryboard("## PROJECT\nnote:\npace: explain\n\n## CAST\n- id: maya\n  note:\n  ref: text-descriptor\n\n### SHOT 1\nduration: 2s\n");
    assert.deepEqual(flat.findings, []);
    assert.equal(flat.project.fields.note, "");
    assert.deepEqual(flat.cast[0].fields, { id: "maya", note: "", ref: "text-descriptor" });
  });

  test("заголовок со словом формата не той формы — error с подсказкой; прочие заголовки — warn", () => {
    const sb = parseStoryboard(`${MIN}\n## SHOT 2\nduration: 1s\n#### SHOT 3\n### SHOT4\n### PROJECT\n## Cast list\n### Scene 1\n## Shots\n`);
    assert.deepEqual(pairs(sb), [
      ["error", "раздел «SHOT 2» (строка 7)"],
      ["error", "раздел «SHOT 3» (строка 9)"],
      ["error", "раздел «SHOT4» (строка 10)"],
      ["error", "раздел «PROJECT» (строка 11)"],
      ["error", "раздел «Cast list» (строка 12)"],
      ["error", "раздел «Scene 1» (строка 13)"],
      ["warn", "раздел «Shots» (строка 14)"],
    ]);
    assert.match(sb.findings[0].detail, /### SHOT <номер>/);
    assert.match(sb.findings[3].detail, /## PROJECT/);
    assert.match(sb.findings[4].detail, /## CAST/);
    assert.match(sb.findings[5].detail, /## SCENE <номер>/);
    assert.deepEqual(sb.shots.map((s) => [s.id, s.fields]), [["1", { duration: "2s" }]]);

    // «# …» до первого раздела — заголовок документа, проза, даже со словом формата
    assert.deepEqual(parseStoryboard(`# Shot list\n\n${MIN}`).findings, []);
    // «# SHOT 2» посреди шота — подсказка про форму шота, а не про комментарий
    const h1 = parseStoryboard(`${MIN}# SHOT 2\nduration: 1s\n`);
    assert.deepEqual(pairs(h1), [["error", "раздел «SHOT 2» (строка 6)"]]);
    assert.match(h1.findings[0].detail, /### SHOT <номер>/);
  });

  test("заголовок «##»…«######» с отступом до трёх пробелов — заголовок (CommonMark); «# …» с отступом — комментарий", () => {
    const prose = parseStoryboard("## PROJECT\npace: story\n\n## Заметки\nтекст\n   ### SHOT 2\nduration: 1s\n");
    assert.deepEqual(pairs(prose), [["warn", "раздел «Заметки» (строка 4)"]]);
    assert.deepEqual(prose.shots.map((s) => [s.id, s.fields]), [["2", { duration: "1s" }]]);

    const block = parseStoryboard(`${MIN}  ### SHOT 2\nscene: 1\n`);
    assert.deepEqual(block.findings, []);
    assert.deepEqual(block.shots.map((s) => [s.id, s.fields]), [["1", { duration: "2s" }], ["2", { scene: "1" }]]);

    // «  ## …» в блоке — привычка YAML-комментария: закрыла бы блок молча (warn), поэтому error, как «# …» без отступа
    const yamlish = parseStoryboard(`${MIN}  ## заметка\ncamera: { size: WS }\n`);
    assert.deepEqual(pairs(yamlish), [["error", "SHOT 1 (строка 6)"]]);
    assert.match(yamlish.findings[0].detail, /закрыл блок SHOT 1/);

    // отступ 4 — уже не заголовок: в блоке это строка «не поле», а не молчание
    const code = parseStoryboard(`${MIN}    ### SHOT 2\n`);
    assert.deepEqual(pairs(code), [["error", "SHOT 1 (строка 6)"]]);
  });

  test("забор закрывает строка из одной черты: «```js» внутри забора его не закрывает", () => {
    const sb = parseStoryboard(`${MIN}\n\`\`\`\n### SHOT 9\n\`\`\`js\n### SHOT 8\n\`\`\`  \n\n### SHOT 2\nduration: 1s\n`);
    assert.deepEqual(sb.findings, []);
    assert.deepEqual(sb.shots.map((s) => s.id), ["1", "2"]);
  });

  test("пустой элемент списка — error: висячая запятая не даёт ссылку на «»", () => {
    for (const raw of ["[maya, ]", "[maya, , office]", "[,]", "{ a: [x, ] }"]) {
      assert.throws(() => parseValue(raw), /пустой элемент списка/, raw);
    }
    assert.throws(() => parseValue("[maya,"), /незакрытая скобка/);
    assert.deepEqual(parseValue('[maya, ""]'), ["maya", ""], "пустая строка в кавычках — явное значение");
    assert.deepEqual(parseValue("[ ]"), []);
    const sb = parseStoryboard(`${MIN}subjects: [maya, ]\n`);
    assert.deepEqual(pairs(sb), [["error", "SHOT 1 · subjects (строка 6)"]]);
    assert.equal(sb.shots[0].fields.subjects, undefined);
  });

  test("концы строк: CRLF — как LF; одиночный CR — перевод строки и warn, а не «нет PROJECT»", () => {
    assert.deepEqual(parseStoryboard(MIN.replaceAll("\n", "\r\n")).findings, []);
    const cr = parseStoryboard(MIN.replaceAll("\n", "\r"));
    assert.deepEqual(pairs(cr), [["warn", "файл (строка 1)"]]);
    assert.match(cr.findings[0].detail, /CR/);
    assert.equal(cr.project.fields.pace, "explain");
    assert.deepEqual(cr.shots.map((s) => [s.id, s.line, s.fields]), [["1", 4, { duration: "2s" }]]);
  });

  test("реестр: id — только в строке «- id: …»; id в CAST, LOCATIONS и PROPS — одно пространство", () => {
    const sb = parseStoryboard(`${MIN}\n## CAST\n- ref: text-descriptor\n  id: maya\n- id: office\n\n## LOCATIONS\n- id: office\n`);
    assert.deepEqual(pairs(sb), [["error", "CAST #1 (строка 8)"], ["error", "LOCATIONS office (строка 13)"]]);
    assert.match(sb.findings[0].detail, /- id:/);
    assert.match(sb.findings[1].detail, /CAST.*строка 10/, "повтор называет реестр и строку первого");
    assert.deepEqual(sb.cast.map((c) => c.id), [null, "office"]);
  });

  test("BOM в начале файла срезается: «## PROJECT» первой строкой разобран", () => {
    const sb = parseStoryboard(`\uFEFF${MIN}`);
    assert.deepEqual(sb.findings, []);
    assert.equal(sb.project.fields.pace, "explain");
  });

  test("whereOf: узел, поле узла, произвольная строка", () => {
    const sb = parseStoryboard(readFileSync(CLEAN, "utf8"));
    assert.equal(whereOf(sb.project), "PROJECT (строка 6)");
    assert.equal(whereOf(sb.cast[0]), "CAST maya (строка 14)");
    assert.equal(whereOf(sb.shots[1], "camera"), "SHOT 1.2 · camera (строка 41)");
    assert.equal(whereOf(sb.shots[1], 44), "SHOT 1.2 (строка 44)");
  });
});

describe("каркас: правила из каталога, общего списка нет", () => {
  const sb = parseStoryboard(MIN);

  test("берутся все *.mjs каталога по алфавиту, прочие файлы — нет; находке дописан rule", async () => {
    const dir = rulesDir({
      "b-err.mjs": 'export function check(sb) { return sb.shots.map((s) => ({ level: "error", where: s.id, detail: "b" })); }',
      "a-warn.mjs": 'export function check() { return [{ level: "warn", where: "PROJECT", detail: "a" }]; }',
      "README.md": "не правило",
      "notes.txt": "не правило",
    });
    const rules = await loadRules(dir);
    assert.deepEqual(rules.map((r) => r.id), ["a-warn", "b-err"]);
    assert.deepEqual(lint(sb, rules), [
      { level: "warn", where: "PROJECT", detail: "a", rule: "a-warn" },
      { level: "error", where: "1", detail: "b", rule: "b-err" },
    ]);
  });

  test("находки разбора идут первыми с rule «разбор»", async () => {
    const broken = parseStoryboard(readFileSync(BROKEN, "utf8"));
    const f = lint(broken, await loadRules(rulesDir({})));
    assert.equal(f.length, 3);
    assert.ok(f.every((x) => x.rule === "разбор" && x.level === "error"));
  });

  test("сломанное правило не молчит: исключение, кривая находка, нет check — всё error", async () => {
    const dir = rulesDir({
      "boom.mjs": 'export function check() { throw new Error("сломалось"); }',
      "shape.mjs": 'export function check() { return [{ level: "fatal", where: "x", detail: "y" }, { level: "warn", where: "", detail: "z" }]; }',
      "not-array.mjs": "export function check() { return null; }",
      "no-check.mjs": "export const id = 1;",
    });
    const f = lint(sb, await loadRules(dir));
    assert.deepEqual(f.map((x) => [x.rule, x.level]), [
      ["boom", "error"], ["no-check", "error"], ["not-array", "error"], ["shape", "error"], ["shape", "error"],
    ]);
    assert.match(f[0].detail, /сломалось/);
    assert.match(f[1].detail, /check/);
    assert.match(f[3].detail, /fatal/);
    assert.ok(f.every((x) => x.where === `правило ${x.rule}`), "where кривой находки — само правило");
  });

  test("правило получает свою копию модели: правка одним не меняет вход следующего", async () => {
    const dir = rulesDir({
      "a-mutate.mjs": "export function check(sb) { sb.shots.length = 0; sb.project = null; return []; }",
      "b-count.mjs": 'export function check(sb) { return [{ level: "warn", where: "файл", detail: `шотов ${sb.shots.length}, PROJECT ${sb.project ? "есть" : "нет"}` }]; }',
    });
    assert.deepEqual(lint(sb, await loadRules(dir)).map((f) => f.detail), ["шотов 1, PROJECT есть"]);
    assert.equal(sb.shots.length, 1, "модель вызывающего тоже цела");
  });

  test("правило получает контекст {file, dir}: lintFile — абсолютный путь раскадровки, lint без файла — null", async () => {
    const rules = await loadRules(rulesDir({
      "ctx.mjs": 'export function check(sb, ctx) { return [{ level: "warn", where: "файл", detail: JSON.stringify(ctx) }]; }',
      "ctx-mutate.mjs": 'export function check(sb, ctx) { ctx.file = "подмена"; return []; }',
    }));
    const fromFile = lintFile(CLEAN, rules).filter((f) => f.rule === "ctx");
    assert.deepEqual(fromFile.map((f) => JSON.parse(f.detail)), [{ file: CLEAN, dir: FIX, words: null }]);
    const fromModel = lint(sb, rules).filter((f) => f.rule === "ctx");
    assert.deepEqual(fromModel.map((f) => JSON.parse(f.detail)), [{ file: null, dir: null, words: null }]);
  });

  test("файл не UTF-8 — одна находка о кодировке, разбор и правила не запускались", async () => {
    const rules = await loadRules(rulesDir({ "w.mjs": 'export function check() { return [{ level: "warn", where: "файл", detail: "правило" }]; }' }));
    const utf16 = Buffer.from(MIN, "utf16le");
    const files = {
      "UTF-16LE с BOM (голый «>» Windows PowerShell)": Buffer.concat([Buffer.from([0xff, 0xfe]), utf16]),
      "UTF-16LE без BOM": Buffer.from(utf16),
      "UTF-16BE с BOM": Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(utf16).swap16()]),
    };
    for (const [what, buf] of Object.entries(files)) {
      const f = lintFile(sbFile(buf), rules);
      assert.deepEqual(f.map((x) => [x.level, x.where, x.rule]), [["error", "файл", "разбор"]], what);
      assert.match(f[0].detail, /не UTF-8.*UTF-16/, what);
    }
    // cp1251: байты не по UTF-8 — строка названа, про UTF-16 ни слова
    const cp1251 = Buffer.concat([Buffer.from(`${MIN}intent: `), Buffer.from([0xcf, 0xf0, 0xe8]), Buffer.from("\n")]);
    const f = lintFile(sbFile(cp1251), rules);
    assert.deepEqual(f.map((x) => [x.level, x.where, x.rule]), [["error", "файл (строка 6)", "разбор"]]);
    assert.match(f[0].detail, /не UTF-8/);
    assert.doesNotMatch(f[0].detail, /UTF-16/);
    // UTF-8 с BOM — годный файл
    assert.deepEqual(lintFile(sbFile(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(MIN)])), rules).map((x) => x.rule), ["w"]);
  });

  test("выход 1 только на error: пусто и одни warn — 0", () => {
    assert.equal(exitCode([]), 0);
    assert.equal(exitCode([{ level: "warn", where: "a", detail: "b" }]), 0);
    assert.equal(exitCode([{ level: "warn", where: "a", detail: "b" }, { level: "error", where: "c", detail: "d" }]), 1);
  });

  test("каталог по умолчанию — scripts/lib/storyboard-rules, он есть в дереве; нет каталога — отказ, а не «правил 0»", async () => {
    assert.equal(RULES_DIR, join(ROOT, "scripts", "lib", "storyboard-rules"));
    assert.ok(existsSync(RULES_DIR));
    assert.ok(Array.isArray(await loadRules()));
    await assert.rejects(loadRules(join(tmpdir(), `vf-sb-no-such-${process.pid}`)), /storyboard-rules|нет каталога/);
  });

  test("у каждого правила каталога свой тест: tests/*.test.mjs ссылается на storyboard-rules/<файл>", () => {
    const tests = readdirSync(join(ROOT, "tests"), { recursive: true })
      .filter((f) => String(f).endsWith(".test.mjs"))
      .map((f) => readFileSync(join(ROOT, "tests", String(f)), "utf8"));
    const orphans = readdirSync(RULES_DIR).filter((f) => f.endsWith(".mjs"))
      .filter((f) => !tests.some((t) => t.includes(`storyboard-rules/${f}`)));
    assert.deepEqual(orphans, [], "правило без своего теста");
  });
});

describe("станция storyboard-lint", () => {
  test("чистая фикстура — rc 0, ошибок нет", () => {
    const r = station([CLEAN]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /error 0\b/);
  });

  test("фикстура с ошибкой — rc 1, каждая находка с местом", () => {
    const r = station([BROKEN]);
    assert.equal(r.status, 1, r.out);
    for (const where of ["CAST #2 (строка 11)", "SHOT 1.1 · camera (строка 15)", "SHOT 1.1 (строка 18)"]) {
      assert.ok(r.out.includes(`error  ${where}:`), `нет «${where}» в выводе:\n${r.out}`);
    }
  });

  test("--json — находки {level, where, detail} машиной, rc тот же", () => {
    const r = station([BROKEN, "--json"]);
    assert.equal(r.status, 1, r.out);
    const j = JSON.parse(r.stdout);
    assert.ok(Array.isArray(j.rules));
    assert.ok(j.findings.length >= 3);
    for (const f of j.findings) {
      assert.ok(["error", "warn"].includes(f.level), JSON.stringify(f));
      assert.equal(typeof f.where, "string");
      assert.equal(typeof f.detail, "string");
    }
  });

  test("одни warn — rc 0, в сводке «error 0» и warn", () => {
    const r = station([sbFile(`${readFileSync(CLEAN, "utf8")}\n## Заметки\nсвободный текст\n`)]);
    assert.equal(r.status, 0, r.out);
    assert.ok(r.out.includes("warn   раздел «Заметки»"), r.out);
    assert.match(r.out, /\(error 0, warn [1-9]\d*\)/);
  });

  test("незакрытый забор и «# TODO» без отступа в шоте — rc 1, а не «error 0»", () => {
    const fence = station([sbFile("## PROJECT\npace: explain\n\n### SHOT 1\nduration: 2s\n\n```\n### SHOT 2\ncamera: { size: WS\n")]);
    assert.equal(fence.status, 1, fence.out);
    assert.match(fence.out, /не закрыт/);
    const h1 = station([sbFile("## PROJECT\npace: explain\n\n### SHOT 1\nintent: x\n# TODO\ncamera: { size: WS\n")]);
    assert.equal(h1.status, 1, h1.out);
    assert.match(h1.out, /закрыл блок SHOT 1/);
  });

  test("вложение с отступом (YAML) — rc 1, а не «error 0»", () => {
    const r = station([sbFile(`${MIN}camera:\n  size: WS\n  move: dolly-in\n`)]);
    assert.equal(r.status, 1, r.out);
    assert.ok(r.out.includes("error  SHOT 1 · camera (строка 6): вложение с отступом"), r.out);
  });

  test("файл в UTF-16 — rc 1, причина названа кодировкой, а не «нет PROJECT»", () => {
    const r = station([sbFile(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(MIN, "utf16le")]))]);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /UTF-16/);
    assert.doesNotMatch(r.out, /нет раздела|нет ни одного шота/);
  });

  test("без аргументов — usage через die() из lib/args.mjs, без стека и без прямого process.exit", () => {
    const r = station([]);
    assert.notEqual(r.status, 0);
    assert.deepEqual(r.stderr.split(/\r?\n/).slice(0, 2).map((l) => l.split(" ")[0]), ["нужен", "usage:"], r.out);
    assert.doesNotMatch(r.out, /^\s+at /m);
    const src = readFileSync(join(ROOT, "scripts", "storyboard-lint.mjs"), "utf8");
    assert.match(src, /import \{[^}]*\bdie\b[^}]*\bUsageError\b[^}]*\} from "\.\/lib\/args\.mjs"/);
    assert.doesNotMatch(src, /process\.exit\s*\(/, "отказ идёт через die(), не прямым process.exit");
  });

  test("нет файла — отказ одной строкой, без стека", () => {
    const r = station([join(FIX, "no-such.md")]);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /no-such\.md/);
    assert.doesNotMatch(r.out, /^\s+at /m);
  });
});

// scripts/lib/storyboard-rules/word-anchor.mjs
test("word-anchor: соседний транскрипт, отсутствие, ошибки формы и сверки", async () => {
  const rules = (await loadRules()).filter((r) => r.id === "word-anchor");
  assert.equal(rules.length, 1);
  const script = readFileSync(join(FIX, "anchors.md"), "utf8");
  const file = sbFile(script);
  const words = join(dirname(file), "words.json");
  let findings = lintFile(file, rules);
  assert.deepEqual(findings.map((f) => f.level), ["warn"]);
  assert.match(findings[0].detail, /^НЕ ПРОВЕРЕНО: words.json не найден/);
  writeFileSync(words, "{");
  findings = lintFile(file, rules);
  assert.deepEqual(findings.map((f) => f.level), ["error"]);
  assert.ok(findings[0].detail.includes(words));
  assert.deepEqual(lint(parseStoryboard(MIN), rules, { words }), []);
  writeFileSync(words, readFileSync(join(FIX, "..", "words", "six-words.json")));
  assert.deepEqual(lintFile(file, rules), []);
  findings = lint(parseStoryboard(MIN + "events: [{kind: title, word_index: 99, word: x}, {kind: effect, word_index: 1, word: x}, {kind: title, word_index: 2, word: w3}, broken]"), rules, { words });
  assert.equal(findings.filter((f) => f.level === "error").length, 3);
  assert.ok(findings.some((f) => /слово не найдено.*99/.test(f.detail)));
  assert.ok(findings.some((f) => /слово не найдено.*«w2».*«x»/.test(f.detail)));
  assert.ok(findings.some((f) => f.level === "warn" && /время слова приблизительное/.test(f.detail)));
});

test("word-anchor: станция принимает явный --words, отсутствующий файл даёт rc 1", () => {
  const file = join(FIX, "anchors.md");
  const words = join(FIX, "..", "words", "six-words.json");
  const good = station([file, "--words", words, "--json"]);
  assert.equal(good.status, 0, good.out);
  assert.deepEqual(JSON.parse(good.stdout).findings.filter((f) => f.rule === "word-anchor"), []);
  const missing = station([file, "--words", words + ".missing"]);
  assert.equal(missing.status, 1, missing.out);
  assert.match(missing.out.trim(), /^[^\r\n]*нет файла: [^\r\n]+$/);
});
