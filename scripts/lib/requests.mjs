import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { SoftError, UsageError } from "./args.mjs";
import { withLock } from "./atomic-json.mjs";
import { assertCutBase, latestClipVersion } from "./clip-versions.mjs";
import { snapEnd, snapStart } from "./clip-bounds.mjs";
import { loadAudioConfig, loudnessVerdict } from "./loudnorm.mjs";
import { measureLoudness } from "./measure.mjs";
import { sha256File } from "./select.mjs";
import { readSidecar, sidecarPath } from "./sidecar.mjs";
import { assertRequestOrder, INCOMPLETE_REQUEST, loadReviewMoves, moveOf, readNotes, resultDigest, updateAgentRequest } from "./verdicts.mjs";

const unverified = (message) => new SoftError(`не проверено: ${message}`, { exitCode: loadReviewMoves().rules.unverified_exit });

/** Сверяет только переданные поля. Для чисел с допуском отсутствующий факт не совпадает. */
export function factsMatch(actual, expected, tolerances = {}) {
  return Object.entries(expected).every(([key, value]) => {
    if (!Object.hasOwn(tolerances, key)) return isDeepStrictEqual(actual[key], value);
    return Number.isFinite(actual[key]) && Math.abs(actual[key] - value) <= tolerances[key] + 1e-12;
  });
}

function readVersion(version) {
  if (!version) throw unverified("файла версии нет");
  try {
    return { ...version, sha256: sha256File(version.path), side: readSidecar(sidecarPath(version.path)) };
  } catch (e) {
    throw unverified(e.message);
  }
}

function runStation(file, argv) {
  const station = join(import.meta.dirname, "..", "..", file);
  const result = spawnSync(process.execPath, [station, ...argv], {
    stdio: ["ignore", "inherit", "pipe"], encoding: "utf8", timeout: 1_800_000, maxBuffer: 8 << 20,
  });
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status === 0) return;
  throw new SoftError(`${file}: ${result.error?.message ?? result.signal ?? `код ${result.status}`} ${result.stderr?.trim().slice(-1000) ?? ""}`.trim(),
    { exitCode: result.status ?? 1 });
}

function boundsWarning(runDir, side, field) {
  let segments;
  try {
    segments = JSON.parse(readFileSync(join(runDir, "transcript.json"), "utf8")).segments;
    if (!Array.isArray(segments) || !segments.length) throw Error("нет строк");
    const snapped = (field === "start" ? snapStart : snapEnd)(side, segments);
    return snapped[`mid_${field}`] || snapped[field] !== side[field] ? [`mid_${field}: граница может быть внутри фразы`] : [];
  } catch {
    return ["не проверено: граница по транскрипту"];
  }
}

function buildCheck(request, base, measure) {
  const { move, args, at } = request;
  if (move === "shift_start" || move === "shift_end") {
    const field = move === "shift_start" ? "start" : "end";
    const other = field === "start" ? "end" : "start";
    if (!Number.isFinite(base.side[field]) || !Number.isFinite(base.side[other])) throw unverified("нет границ в sidecar");
    const target = base.side[field] + args.by;
    if (!Number.isFinite(target)) throw new UsageError("граница вне диапазона");
    if (Math.abs(args.by) > 0.05 && (target < 0 || (field === "start" ? target >= base.side.end : target <= base.side.start))) {
      throw new UsageError("граница вне диапазона");
    }
    return {
      argv: [`--${field}`, String(target)],
      pass: ({ side }) => factsMatch(side, { [field]: target, [other]: base.side[other] }, { [field]: 0.05 }),
      field,
    };
  }
  if (move === "reframe") {
    return {
      argv: ["--layout", args.layout, ...(args.crop_x === undefined ? [] : ["--crop-x", String(args.crop_x)])],
      pass: ({ side }) => factsMatch(side, args, { crop_x: 0.01 }),
    };
  }
  if (move === "fix_loudness") {
    const config = loadAudioConfig(process.env.VF_AUDIO_CONFIG || undefined);
    return {
      argv: [],
      pass: ({ path, side }) => {
        if (side.loudness?.skipped) throw new UsageError("нормализовать нечего: loudness.skipped");
        let observed;
        try { observed = measure(path, { target: config }); }
        catch (e) {
          if (e.code === "NO_AUDIO") throw new UsageError("нормализовать нечего: нет звука");
          throw unverified(e.message);
        }
        if (observed?.i === -Infinity) throw new UsageError("нормализовать нечего: тишина");
        if (!Number.isFinite(observed?.i)) throw unverified("замер громкости не вернул LUFS");
        return loudnessVerdict(observed, config).ok;
      },
    };
  }
  if (move === "tighten_pauses") {
    return {
      argv: ["--from", String(at.from), "--to", String(at.to)],
      pass: (version) => version.sha256 !== base.sha256,
    };
  }
  throw new UsageError(`для ${move} нет исполнителя`);
}

/** Выполняет одну сохранённую просьбу. Ошибки несут exitCode, успех и ожидание владельца — code. */
export function applyRequest({ runDir, clip, noteIndex, requestId }, { runStation: render = runStation, measure = measureLoudness } = {}) {
  if (typeof clip !== "string" || !/^clip-\d+$/.test(clip) || !Number.isSafeInteger(noteIndex) || noteIndex < 0) {
    throw new UsageError("нужны clip-NN и номер замечания");
  }
  const vFile = join(runDir, "verdicts.json");
  const dir = join(runDir, "clips");
  return withLock(join(runDir, `${clip}.request`), () => {
    const note = readNotes(vFile, clip)[noteIndex];
    const requests = note?.requests ?? [];
    const request = requests.find((item) => item.id === requestId);
    if (request?.status === "addressed" && !resultDigest(note, requestId)) throw new UsageError(INCOMPLETE_REQUEST);
    if (request?.status !== "open") throw new UsageError("нужна открытая просьба");
    assertRequestOrder(request, requests);
    const { rules, aspects } = loadReviewMoves();
    const move = moveOf(request.move);
    const base = readVersion(latestClipVersion(dir, clip));
    const stamp = { version: base.version, sha256: base.sha256 };
    if (request.base && !isDeepStrictEqual(request.base, stamp)) throw new UsageError("основа просьбы уже не последняя версия");
    const cut = move.station.file === "scripts/cut.mjs";
    if (cut) assertCutBase(base.side);
    const check = buildCheck(request, base, measure);
    if (check.pass(base)) throw new UsageError(`проверка ${move.name} уже зелёная на v${base.version}`);

    if (cut && !base.side.source) throw unverified("нет исходника в sidecar");
    const argv = cut
      ? [join(runDir, "segments.json"), base.side.source, "--only", clip.slice(5), "--new-version"]
      : [base.path, "--new-version"];
    const pending = updateAgentRequest(vFile, clip, noteIndex, request, { status: "open", base: stamp });
    render(move.station.file, [...argv, ...check.argv]);

    const latest = latestClipVersion(dir, clip);
    if (request.move === "tighten_pauses" && latest?.version === base.version) {
      throw new SoftError("tighten_pauses: вырезать нечего на указанном отрезке");
    }
    if (!latest || latest.version <= base.version) throw new SoftError("станция не записала соседнюю версию");
    const next = readVersion(latest);
    if (!factsMatch(next.side.replaces ?? {}, { file: base.file, sha256: base.sha256 }) ||
        sha256File(base.path) !== base.sha256) {
      throw new SoftError("станция не записала соседнюю версию от проверенной основы");
    }
    const protectedFacts = request.not_asked.flatMap((aspect) => aspects[aspect].facts);
    const expected = Object.fromEntries(protectedFacts.map((key) => [key, base.side[key]]));
    try {
      if (!check.pass(next) || !factsMatch(next.side, expected)) throw new SoftError("проверка новой версии или not_asked не прошла");
    } catch (e) {
      if (e.exitCode === rules.refusal_exit) throw new SoftError(e.message);
      throw e;
    }
    const ownerClip = move.check.kind === "owner_clip";
    const addressed = updateAgentRequest(vFile, clip, noteIndex, pending, {
      status: "addressed", base: stamp,
      resultSha256: next.sha256,
      result: { before: rules.result_before, after: rules.addressed_after[move.check.kind], version: next.version },
    });
    return {
      code: ownerClip ? rules.owner_wait_exit : 0,
      request: addressed,
      warnings: check.field ? boundsWarning(runDir, next.side, check.field) : [],
    };
  }, { staleMs: 1_860_000 });
}
