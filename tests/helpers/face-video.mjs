import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const FACE_FIXTURE = fileURLToPath(new URL("../fixtures/face/face-pd.jpg", import.meta.url));
export const FACE_FIXTURE_TRUTH = {
  x1: 0.330, y1: 0.152, x2: 0.736, y2: 0.792, cx: 0.533, score: 0.919, tol: 0.03, score_tol: 0.05,
};

function render(dir, name, seconds, args) {
  const file = join(dir, name);
  const result = spawnSync("ffmpeg", ["-nostdin", "-v", "error", ...args,
    "-t", String(seconds), "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", file],
  { encoding: "utf8", timeout: 60_000 });
  if (result.status !== 0) {
    throw new Error(`ffmpeg (${file}): ${result.error?.message ?? result.stderr}`);
  }
  return file;
}

export function stillFaceVideo(dir, { seconds = 2, fps = 25, name = "still.mp4" } = {}) {
  return render(dir, name, seconds, ["-loop", "1", "-framerate", String(fps), "-i", FACE_FIXTURE]);
}

export function movingFaceVideo(dir, {
  seconds = 6, fps = 25, size = [1280, 720], face = [240, 180],
  x0 = 100, x1 = size[0] - face[0] - 100, y = 180, name = "moving.mp4",
} = {}) {
  const [width, height] = size;
  const [faceWidth, faceHeight] = face;
  const file = render(dir, name, seconds, ["-f", "lavfi", "-i", `color=black:s=${width}x${height}:r=${fps}`,
    "-loop", "1", "-framerate", String(fps), "-i", FACE_FIXTURE,
    "-filter_complex", `[1:v]scale=${faceWidth}:${faceHeight}[face];[0:v][face]overlay=x='${x0}+(${x1}-${x0})*t/${seconds}':y=${y}`]);
  function truth(t) {
    const x = x0 + (x1 - x0) * t / seconds;
    const mapX = (key) => (x + FACE_FIXTURE_TRUTH[key] * faceWidth) / width;
    const mapY = (key) => (y + FACE_FIXTURE_TRUTH[key] * faceHeight) / height;
    return { x1: mapX("x1"), y1: mapY("y1"), x2: mapX("x2"), y2: mapY("y2"), cx: mapX("cx") };
  }
  return { file, truth };
}
