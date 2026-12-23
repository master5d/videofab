export const LOOP_FPS = 24;
export const FADE_FRAMES = 6;
export const SEARCH_FRAMES = 12;
export const SAMPLE_SIZE = 32;

// Сравниваем каждый допустимый первый кадр с последним кадром того же окна.
// При равенстве остаётся самое раннее окно.
export function chooseLoopStart(pixels, frameBytes, frames, maxStart) {
  const lastStart = Math.min(maxStart, Math.floor(pixels.length / frameBytes) - frames);
  if (lastStart < 0) throw new RangeError("в отрезке недостаточно видеокадров");
  let best = 0;
  let bestDifference = Infinity;
  for (let start = 0; start <= lastStart; start++) {
    const first = start * frameBytes;
    const last = (start + frames - 1) * frameBytes;
    let difference = 0;
    for (let i = 0; i < frameBytes; i++) difference += Math.abs(pixels[first + i] - pixels[last + i]);
    if (difference < bestDifference) {
      best = start;
      bestDifference = difference;
    }
  }
  return best;
}

export function layoutLoopCaption(caption) {
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const lines = [];
  let columns = 0;
  const lineLimit = 24;
  for (const paragraph of caption.replaceAll("\r", "").split("\n")) {
    const chars = Array.from(segmenter.segment(paragraph), ({ segment }) => segment);
    let start = 0;
    while (chars.length - start > lineLimit) {
      const limit = start + lineLimit;
      let end = limit;
      while (end > start && !/\s/u.test(chars[end - 1])) end--;
      if (end === start) end = limit;
      lines.push(chars.slice(start, end).join(""));
      columns = Math.max(columns, end - start);
      start = end;
    }
    lines.push(chars.slice(start).join(""));
    columns = Math.max(columns, chars.length - start);
  }
  // Запас на широкие глифы и высоту многострочной подписи.
  const fontSize = `min(h/16,min(w*0.9/${1.5 * Math.max(1, columns)},h*0.8/${1.5 * lines.length}))`;
  return { text: lines.join("\n"), fontSize };
}

export function loopGraph({ startFrame, frames, fadeFrames = 0, caption = null, stagedFont = false }) {
  const endFrame = startFrame + frames;
  const graph = [`[0:v:0]fps=${LOOP_FPS},scale=w='min(iw,720)':h='min(ih,720)':force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1,format=yuv444p[base]`];
  const trim = (from, to) => `trim=start_frame=${from}:end_frame=${to},setpts=PTS-STARTPTS`;
  if (fadeFrames) {
    graph.push(
      "[base]split=3[b][t][h]",
      `[b]${trim(startFrame + fadeFrames, endFrame)}[body]`,
      `[t]${trim(endFrame, endFrame + fadeFrames)}[tail]`,
      `[h]${trim(startFrame, startFrame + fadeFrames)}[head]`,
      `[tail][head]xfade=transition=fade:duration=${fadeFrames / LOOP_FPS}:offset=0[seam]`,
      "[body][seam]concat=n=2:v=1:a=0[loop]",
    );
  } else {
    graph.push(`[base]${trim(startFrame, endFrame)}[loop]`);
  }
  const text = caption
    ? `drawtext=${stagedFont ? "fontfile=caption.ttf:" : ""}textfile=caption.txt:expansion=none:fontsize='${caption.fontSize}':fontcolor=white:box=1:boxcolor=black@0.75:boxborderw=4:x=(w-tw)/2:y=h-th-h/12,`
    : "";
  graph.push(`[loop]${text}format=yuv420p[v]`);
  return graph.join(";");
}

export function gifGraph(size) {
  return `[0:v:0]scale=w='min(iw,${size})':h='min(ih,${size})':force_original_aspect_ratio=decrease,split[frames][colors];`
    + "[colors]palettegen=stats_mode=diff[palette];[frames][palette]paletteuse=diff_mode=rectangle[v]";
}
