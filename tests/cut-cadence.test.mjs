// cut и ритм повторов кадров: запись 25 к/с на 29,97 с повтором каждого шестого кадра идёт рывками 5 Гц.
// Сквозной стенд: lavfi-исходник «5+1» и честные 29,97, настоящий рендер, замер готового клипа тем же детектором.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { needTool } from "./helpers/need-tool.mjs";
import { readSidecar } from "../scripts/lib/sidecar.mjs";
import { probeCadence } from "../scripts/lib/cadence.mjs";

const cut = fileURLToPath(new URL("../scripts/cut.mjs", import.meta.url));
const cleanEnv = { ...process.env, VF_AUDIO_CONFIG: "" };
const run = (args) => {
  const r = spawnSync(process.execPath, [cut, ...args], { encoding: "utf8", timeout: 180000, env: cleanEnv });
  return { ...r, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
};

test("контракт cut объявляет --decimate auto|off|on", () => {
  const contract = JSON.parse(run(["--contract", "--json"]).stdout);
  const flag = contract.flags.find(({ name }) => name === "decimate");
  assert.equal(flag.type, "enum");
  assert.equal(flag.default, "auto");
  assert.deepEqual(flag.values, ["auto", "off", "on"]);
  assert.match(contract.usage, /--decimate auto\|off\|on/);
});

describe("cut выбрасывает повторы «5+1» (настоящий ffmpeg)", { skip: needTool("ffmpeg") || needTool("ffprobe") }, () => {
  let root, pulled, plain;
  const SECONDS = 8;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "vf-cut-cadence-"));
    const make = (name, rate, vf) => {
      const file = join(root, name);
      const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=duration=${SECONDS}:size=640x360:rate=${rate}`,
        ...(vf ? ["-vf", vf] : []), "-c:v", "libx264", "-pix_fmt", "yuv420p", file], { encoding: "utf8", timeout: 60000 });
      assert.equal(r.status, 0, r.stderr);
      return file;
    };
    pulled = make("pulled.mp4", 25, "fps=30000/1001");
    plain = make("plain.mp4", "30000/1001");
  });
  after(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  function stand(name, file) {
    const dir = join(root, name);
    mkdirSync(dir);
    const seg = join(dir, "segments.json");
    writeFileSync(seg, JSON.stringify({ clips: [{ start: 0.5, end: 6.5, title: "ритм", score: 90 }] }));
    return { seg, file, clip: join(dir, "clips", "clip-01.mp4"), cut: (args = []) => run([seg, file, ...args]),
      side: () => readSidecar(join(dir, "clips", "clip-01.json"), { kind: "clip" }) };
  }

  test("исходник «5+1»: по умолчанию повторы выброшены, fps клипа 24,975, замер сошёлся, в клипе ритма нет", () => {
    const st = stand("pulled-auto", pulled);
    const r = st.cut();
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /^ритм кадров: «5\+1» \(повторов в окнах \d+, через кратное шести число кадров — \d+%\) — повторы выбрасываются \(decimate=cycle=6\), клипы выйдут 24\.975 к\/с вместо 29\.970/m);
    const s = st.side();
    assert.equal(s.measured.verified, true);
    assert.equal(s.measured.fps, 24.975);
    const found = probeCadence(st.clip, 6);
    assert.equal(found.pulldown, false, JSON.stringify(found));
    assert.ok(found.dups <= 2, JSON.stringify(found));
  });

  test("--decimate off: как прежде — 29,97 с повторами, строки про ритм нет", () => {
    const st = stand("pulled-off", pulled);
    const r = st.cut(["--decimate", "off"]);
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /ритм кадров|CADENCE/);
    assert.equal(st.side().measured.fps, 29.97);
    assert.equal(probeCadence(st.clip, 6).pulldown, true);
  });

  test("честные 29,97: ничего не выбрасывается, ни строки про ритм, ни CADENCE", () => {
    const st = stand("plain-auto", plain);
    const r = st.cut();
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /ритм кадров|CADENCE/);
    assert.equal(st.side().measured.fps, 29.97);
  });

  test("--decimate on выбрасывает без замера и сообщает об этом", () => {
    const st = stand("plain-on", plain);
    const r = st.cut(["--decimate", "on"]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /ритм кадров: --decimate on — повторы выбрасываются без замера/);
    assert.equal(st.side().measured.fps, 24.975);
    assert.equal(st.side().measured.verified, true);
  });

  test("--dry-run показывает decimate первым фильтром цепочки и ничего не пишет", () => {
    const st = stand("pulled-dry", pulled);
    const r = st.cut(["--dry-run"]);
    assert.equal(r.status, 0, r.out);
    const line = r.stdout.split(/\r?\n/).find((l) => l.startsWith("ffmpeg clip-01:"));
    const args = JSON.parse(line.slice(line.indexOf("[")));
    assert.match(args[args.indexOf("-vf") + 1], /^decimate=cycle=6,/);
    const off = JSON.parse(stand("pulled-dry-off", pulled).cut(["--dry-run", "--decimate", "off"]).stdout.split(/\r?\n/).find((l) => l.startsWith("ffmpeg clip-01:")).replace(/^[^[]*/, ""));
    assert.doesNotMatch(off[off.indexOf("-vf") + 1], /decimate/);
  });
});
