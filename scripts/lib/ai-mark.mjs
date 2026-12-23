import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { extname } from "node:path";
import { crc32 } from "node:zlib";

export const AI_MARK_TEXT = "AI-generated (synthetic media)";
const VIDEO_FORMATS = new Map([[".mp4", "mp4"], [".m4v", "mp4"], [".mov", "mov"]]);
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const XMP_HEADER = "XML:com.adobe.xmp\0\0\0\0\0";
const JPEG_XMP_HEADER = Buffer.from("http://ns.adobe.com/xap/1.0/\0");
const SOURCE_TYPE = "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia";
const XMP = `<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/">
<Iptc4xmpExt:DigitalSourceType rdf:resource="${SOURCE_TYPE}"/>
</rdf:Description></rdf:RDF></x:xmpmeta>`;

/** Отметку получает только синтетический ролик. */
export const shouldMark = ({ synthetic } = {}) => synthetic === true;

function run(program, args, timeout) {
  const r = spawnSync(program, args, { encoding: "utf8", timeout, windowsHide: true });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${program} exit ${r.status ?? r.signal}: ${r.stderr.trim().slice(-300)}`);
  return r.stdout;
}

export function readMark(file, { ffprobe = "ffprobe" } = {}) {
  const output = run(ffprobe, ["-v", "error", "-show_entries", "format_tags", "-of", "json", file], 20_000);
  return JSON.parse(output).format?.tags?.comment ?? null;
}

export function warnMark(error) {
  console.error(`AI_MARK: не записан — ${String(error.message ?? error).replace(/\s+/g, " ")}`);
}

function replaceMarked(file, write) {
  const part = `${file}.mark.part`;
  // Эксклюзивное создание: два писателя не могут затереть черновики друг друга.
  const fd = openSync(part, "wx");
  try {
    closeSync(fd);
    write(part);
    renameSync(part, file);
  } catch (error) {
    rmSync(part, { force: true });
    throw error;
  }
}

export function markVideo(file, opts = {}) {
  try {
    const extension = extname(file).toLowerCase();
    const format = VIDEO_FORMATS.get(extension);
    if (!format) throw new Error(`контейнер ${extension || "(без расширения)"} не поддержан (только mp4, m4v, mov)`);
    const enabled = shouldMark(opts);
    if (!enabled && opts.keep) return false;
    const current = readMark(file, opts);
    const ours = current === AI_MARK_TEXT || current?.startsWith(`${AI_MARK_TEXT} — `);
    if (enabled ? ours : !ours) return false;
    const comment = opts.station ? `${AI_MARK_TEXT} — ${opts.station}` : AI_MARK_TEXT;
    replaceMarked(file, (part) => run(opts.ffmpeg ?? "ffmpeg", [
      "-nostdin", "-v", "error", "-y", "-i", file, "-map", "0", "-c", "copy",
      "-metadata", `comment=${enabled ? comment : ""}`, "-movflags", "+faststart", "-f", format, part,
    ], 120_000));
    return true;
  } catch (error) {
    warnMark(error);
    return false;
  }
}

function pngXmpChunk(bytes) {
  for (let start = 8; start + 12 <= bytes.length;) {
    const end = start + 12 + bytes.readUInt32BE(start);
    if (end > bytes.length) break;
    const type = bytes.toString("ascii", start + 4, start + 8);
    if (type === "iTXt") {
      const data = bytes.toString("utf8", start + 8, end - 4);
      if (data.startsWith(XMP_HEADER)) return { start, end, packet: data.slice(XMP_HEADER.length) };
      if (data.startsWith("XML:com.adobe.xmp\0")) throw new Error("неподдерживаемый формат XMP в PNG");
    }
    if (type === "IEND") return { start, end: start, packet: null };
    start = end;
  }
  throw new Error("обрезанный PNG");
}

function jpegXmpSegment(bytes) {
  let insertAt = 2;
  for (let pos = 2; pos < bytes.length;) {
    if (bytes[pos] !== 0xff) break;
    const first = pos === 2;
    while (bytes[pos + 1] === 0xff) pos++; // заполнение между сегментами
    const start = pos;
    const marker = bytes[pos + 1];
    pos += 2;
    if (marker === 0xd9 || marker === 0xda) return { start: insertAt, end: insertAt, packet: null };
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // маркеры без длины
    if (!marker || pos + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(pos);
    const end = pos + length;
    if (length < 2 || end > bytes.length) break;
    if (first && marker === 0xe0) insertAt = end;
    const data = bytes.subarray(pos + 2, end);
    if (marker === 0xe1 && data.subarray(0, JPEG_XMP_HEADER.length).equals(JPEG_XMP_HEADER)) {
      return { start, end, packet: data.toString("utf8", JPEG_XMP_HEADER.length) };
    }
    pos = end;
  }
  throw new Error("повреждённый JPEG");
}

function xmpChunk(bytes) {
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return { ...pngXmpChunk(bytes), encode: encodePngXmp };
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return { ...jpegXmpSegment(bytes), encode: encodeJpegXmp };
  throw new Error("формат не поддержан (только PNG и JPEG)");
}

export function readXmp(file) {
  return xmpChunk(readFileSync(file)).packet;
}

function encodePngXmp(packet) {
  const data = Buffer.from(XMP_HEADER + packet, "utf8");
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  chunk.write("iTXt", 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

function encodeJpegXmp(packet) {
  const data = Buffer.concat([JPEG_XMP_HEADER, Buffer.from(packet, "utf8")]);
  if (data.length > 65533) throw new Error("XMP-пакет не помещается в сегмент APP1");
  const header = Buffer.from([0xff, 0xe1, 0, 0]);
  header.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([header, data]);
}

export function markImage(file, opts = {}) {
  try {
    const enabled = shouldMark(opts);
    const bytes = readFileSync(file);
    const { start, end, packet, encode } = xmpChunk(bytes);
    if (enabled ? packet?.includes(SOURCE_TYPE) : packet !== XMP) return;
    if (enabled && packet !== null) throw new Error("в изображении уже есть другой XMP-пакет");
    replaceMarked(file, (part) => writeFileSync(part, Buffer.concat([
      bytes.subarray(0, start), enabled ? encode(XMP) : Buffer.alloc(0), bytes.subarray(end),
    ]), { flush: true }));
  } catch (error) {
    warnMark(error);
  }
}
