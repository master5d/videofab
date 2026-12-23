// fake-remotion.mjs — подмена CLI Remotion для тестов (шов VF_REMOTION_CLI, scripts/lib/remotion.mjs).
//
// Там, где у Remotion нет compositor (Windows на ARM64), настоящий `remotion render` не идёт, а станция make-promo
// должна проверяться сквозным прогоном. Эта подмена принимает
// ту же командную строку, что настоящий CLI, и вместо рендера кладёт по пути выхода lavfi-ролик (.mp4) или одну
// картинку (.png) настоящим ffmpeg:
//
//   node fake-remotion.mjs render <Композиция> <выход.mp4> --props=<props.json> [--crf=N ...]
//   node fake-remotion.mjs still  <Композиция> <выход.png> --props=<props.json> --frame=N
//
// Длительность ролика — как у композиции (Promo: 4 с на хук, на каждую мысль и на финал),
// размер — уменьшенный (108×192), 30 к/с. Props читаются и должны быть JSON — как у настоящего CLI.
//
// Переменные окружения подмены:
//   FAKE_REMOTION_LOG=<файл>       дописать строку JSON о каждом вызове (аргументы, cwd, прочитанные props)
//   FAKE_REMOTION_FAIL=<код>       выйти этим кодом, ничего не положив (рендер упал)
//   FAKE_REMOTION_SECONDS=<с>      длительность ролика вместо вычисленной
//   FAKE_REMOTION_FFMPEG=<exe>     ffmpeg (по умолчанию из PATH)
//
// ffmpeg зовётся через execFileSync, а не spawnSync: внедрение сбоев стенда (tests/fixtures/contract/_support/inject.mjs)
// подменяет именно spawnSync станции, и сбой «лист кадров не собрался» не должен ронять ещё и эту подмену рендера.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, extname } from "node:path";

const argv = process.argv.slice(2);
const [sub, comp, out, ...rest] = argv;
const opt = (name) => rest.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const bail = (msg, code = 1) => { console.error(`fake-remotion: ${msg}`); process.exit(code); };

if (!["render", "still"].includes(sub)) bail(`неизвестная команда «${sub}» (render | still)`, 2);
if (!comp || !out) bail("нужны <композиция> и <выход>", 2);

const propsPath = opt("props");
let props = {};
if (propsPath) {
  if (!existsSync(propsPath)) bail(`нет файла props: ${propsPath}`);
  try { props = JSON.parse(readFileSync(propsPath, "utf8")); } catch (e) { bail(`props не JSON: ${e.message}`); }
}

if (process.env.FAKE_REMOTION_LOG) {
  appendFileSync(process.env.FAKE_REMOTION_LOG, `${JSON.stringify({ sub, comp, out, props: propsPath ?? null, args: argv, cwd: process.cwd(), propsSeen: props })}\n`);
}
if (process.env.FAKE_REMOTION_FAIL) bail("сбой по заказу теста (FAKE_REMOTION_FAIL)", Number(process.env.FAKE_REMOTION_FAIL) || 1);

const SIZES = { Promo: [108, 192] };
const [w, h] = SIZES[comp] ?? [128, 72];
const seconds = Number(process.env.FAKE_REMOTION_SECONDS)
  || (comp === "Promo" ? 4 * ((props.thoughts?.length ?? 3) + 2) : Number(props.total) || 4);

mkdirSync(dirname(out), { recursive: true });
const source = `testsrc2=size=${w}x${h}:rate=30:duration=${sub === "still" ? 1 : seconds}`;
const encode = extname(out).toLowerCase() === ".png"
  ? ["-frames:v", "1"]
  : ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"];
try {
  execFileSync(process.env.FAKE_REMOTION_FFMPEG || "ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", source, ...encode, out], { stdio: ["ignore", "ignore", "pipe"] });
} catch (e) {
  bail(`ffmpeg не собрал ${out}: ${String(e.stderr ?? e.message).trim().slice(-300)}`);
}
console.log(`fake-remotion: ${sub} ${comp} → ${out} (${w}x${h}${sub === "render" ? `, ${seconds} с` : ""})`);
