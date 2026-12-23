// cast.mjs — правило линта «паспорт персонажа в CAST».
//
// Смотрит только модель раскадровки: файлов на диске не открывает (наличие файла и совпадение его sha256 с записью —
// не здесь), в сеть не ходит. Запись CAST прежнего формата (id, ref, lock — без kind и паспортных полей) читается как
// раньше: правило о ней молчит.
//
// error: kind не real|fictional; паспортные поля без kind; real без референса роли face; референс без роли или с
//   ролью не из словаря; референс без file; sha256 не 64 hex; refs не список объектов; образ без найденного
//   базового, образ образа, свои kind или voice у образа.
// warn: референс без sha256 (версия не закреплена); лист образа устарел или устаревание не отследить.
// Записи о согласии для real правило не просит и поля такого не знает.
import { whereOf } from "../storyboard.mjs";

export const KINDS = ["real", "fictional"];
export const ROLES = ["face", "body", "wardrobe", "other"];
const HEX64 = /^[0-9a-f]{64}$/i;
/** Поля, которые делают запись паспортом: без kind непонятно, чего от неё требовать. */
const PASSPORT = ["refs", "reconstructed", "approved"];

/** Поле задано: пустое `key:` в модели — "" и считается незаданным. */
const has = (v) => v !== undefined && v !== "";
const show = (v) => (typeof v === "string" ? v : JSON.stringify(v));
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const short = (h) => `…${String(h).slice(0, 8)}`;

/** Референсы записи → сколько из них роли face; ошибки формы — в add. `shape` false — refs разобрать нельзя. */
function checkRefs(c, add) {
  const list = c.fields.refs;
  if (!has(list)) return { faces: 0, shape: true };
  const where = whereOf(c, "refs");
  if (!Array.isArray(list)) {
    add("error", where, `refs — список объектов «[{ file: …, role: …, sha256: … }]», а здесь ${show(list)}`);
    return { faces: 0, shape: false };
  }
  let faces = 0;
  let shape = true;
  list.forEach((r, i) => {
    if (!isObj(r)) {
      add("error", where, `референс ${i + 1} — не объект «{ file, role, sha256 }»: ${show(r)}`);
      shape = false;
      return;
    }
    const who = `референс ${i + 1}${has(r.file) ? ` (${show(r.file)})` : ""}`;
    if (!has(r.file)) add("error", where, `${who}: нет file — пустой референс ничего не закрепляет`);
    if (!has(r.role)) add("error", where, `${who}: нет role — одна из ${ROLES.join("|")}`);
    else if (!ROLES.includes(r.role)) add("error", where, `${who}: роль «${show(r.role)}» не из ${ROLES.join("|")}`);
    else if (r.role === "face") faces++;
    if (!has(r.sha256)) add("warn", where, `${who}: нет sha256 — версия референса не закреплена`);
    else if (typeof r.sha256 !== "string" || !HEX64.test(r.sha256)) add("error", where, `${who}: sha256 «${show(r.sha256)}» — не 64 hex-символа`);
  });
  return { faces, shape };
}

/** Лист образа против листа базового: устарел, не привязан или сверять не с чем — всё warn. */
function checkStale(c, base, add) {
  const f = c.fields;
  if (!has(f.approved)) return; // листа образа нет — устаревать нечему
  const cur = isObj(base.fields.approved) ? base.fields.approved.sha256 : undefined;
  if (!has(f.base_sha256)) {
    add("warn", whereOf(c, "approved"), `лист образа не привязан к листу «${base.id}»: нет base_sha256 — устаревание не отследить`);
  } else if (!has(cur)) {
    add("warn", whereOf(c, "base_sha256"), `у базового «${base.id}» нет approved.sha256 — base_sha256 сверять не с чем`);
  } else if (String(f.base_sha256).toLowerCase() !== String(cur).toLowerCase()) {
    add("warn", whereOf(c, "base_sha256"),
      `лист образа устарел: лист «${base.id}» сменился (base_sha256 ${short(f.base_sha256)}, сейчас approved.sha256 ${short(cur)}) — пересобери лист образа от нового базового и поставь новый base_sha256`);
  }
}

export function check(sb) {
  const out = [];
  const add = (level, where, detail) => out.push({ level, where, detail });
  const byId = new Map();
  for (const c of sb.cast) if (c.id && !byId.has(c.id)) byId.set(c.id, c);

  for (const c of sb.cast) {
    const f = c.fields;
    const isOutfit = Object.hasOwn(f, "outfit_of");

    if (isOutfit) {
      const target = typeof f.outfit_of === "string" && f.outfit_of ? f.outfit_of : null;
      const base = target ? byId.get(target) : null;
      if (!target) add("error", whereOf(c, "outfit_of"), "outfit_of пуст — образ строится на базовом персонаже: «outfit_of: <id из CAST>»");
      else if (!base) add("error", whereOf(c, "outfit_of"), `образ ссылается на «${target}», такого персонажа нет в CAST`);
      else if (Object.hasOwn(base.fields, "outfit_of")) add("error", whereOf(c, "outfit_of"), `«${target}» — сам образ: образ строится на базовом персонаже, цепочки образов нет`);
      else checkStale(c, base, add);
      for (const key of ["kind", "voice"]) {
        if (has(f[key])) add("error", whereOf(c, key), `у образа нет своего ${key}: он общий с базовым${base ? ` «${base.id}»` : ""} — задай его там`);
      }
    } else if (!has(f.kind)) {
      if (PASSPORT.some((k) => has(f[k]))) add("error", whereOf(c), "паспортные поля (refs, reconstructed, approved) без kind: от kind real|fictional зависит, что требуется от записи");
    } else if (!KINDS.includes(f.kind)) {
      add("error", whereOf(c, "kind"), `kind «${show(f.kind)}» не из ${KINDS.join("|")}`);
    }

    const { faces, shape } = checkRefs(c, add);
    if (f.kind === "real" && !isOutfit && shape && faces === 0) {
      add("error", has(f.refs) ? whereOf(c, "refs") : whereOf(c), "real без референса роли face: канон real — настоящие фото, лист вторичен");
    }
  }
  return out;
}
