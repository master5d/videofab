"""Маска субъекта (U2-Net human seg, OpenCV DNN) для хука за субъектом. В stdout одна строка JSON.

ffmpeg декодирует окно исходника через ту же цепочку геометрии, что и рендер cut (--vf), кадры идут
в сеть 320x320, маска (0..255, gray) пишется вторым ffmpeg в --out (ffv1). Кадры маски совпадают
с кадрами выхода клипа по номеру и по времени (тот же -ss/-to, та же цепочка, тот же --fps).
Коды: 0 — готово, 2 — аргументы, 3 — ffmpeg или чтение видео, 4 — модель или OpenCV (как у face-detect.py).
"""
import argparse
import json
import subprocess
import sys

MEAN = (0.485, 0.456, 0.406)
STD = (0.229, 0.224, 0.225)
NET_SIZE = 320


class WorkerError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise WorkerError(2, message)


def arguments():
    parser = Parser()
    parser.add_argument("--video", required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--size", required=True)
    parser.add_argument("--fps", type=float, required=True)
    parser.add_argument("--start", type=float, required=True)
    parser.add_argument("--end", type=float, required=True)
    parser.add_argument("--vf", default="")
    parser.add_argument("--smooth", type=float, default=0.5)
    args = parser.parse_args()
    try:
        args.width, args.height = map(int, args.size.split("x"))
        if min(args.width, args.height) < 2:
            raise ValueError()
    except ValueError:
        parser.error("--size: ожидается WxH, обе стороны не меньше 2")
    if not 0 < args.fps <= 120:
        parser.error("--fps: ожидается 0 < fps <= 120")
    if not 0 <= args.start < args.end:
        parser.error("--start/--end: ожидается 0 <= start < end")
    if not 0 <= args.smooth < 1:
        parser.error("--smooth: ожидается 0 <= smooth < 1")
    return args


def main():
    args = arguments()
    import cv2
    import numpy as np

    try:
        net = cv2.dnn.readNetFromONNX(args.model)
    except cv2.error as error:
        raise WorkerError(4, f"модель {args.model} не загрузилась: {error}")
    w, h = args.width, args.height
    chain = ",".join(part for part in (args.vf, f"scale={w}:{h}", "format=bgr24") if part)
    decode = subprocess.Popen(
        ["ffmpeg", "-v", "error", "-nostdin", "-ss", str(args.start), "-to", str(args.end), "-i", args.video,
         "-vf", chain, "-f", "rawvideo", "-"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    encode = subprocess.Popen(
        ["ffmpeg", "-v", "error", "-nostdin", "-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{w}x{h}",
         "-r", repr(args.fps), "-i", "-", "-c:v", "ffv1", "-pix_fmt", "gray", args.out],
        stdin=subprocess.PIPE, stderr=subprocess.PIPE)
    mean = np.array(MEAN, np.float32)
    std = np.array(STD, np.float32)
    size = w * h * 3
    frames = 0
    coverage = 0.0
    previous = None
    try:
        while True:
            raw = decode.stdout.read(size)
            if not raw:
                break
            if len(raw) != size:
                raise WorkerError(3, f"кадр {frames}: обрезан ({len(raw)} из {size} байт)")
            image = np.frombuffer(raw, np.uint8).reshape(h, w, 3)
            x = cv2.resize(image, (NET_SIZE, NET_SIZE), interpolation=cv2.INTER_AREA)[:, :, ::-1]
            x = (x.astype(np.float32) / 255.0 - mean) / std
            net.setInput(x.transpose(2, 0, 1)[None].copy())
            mask = np.clip(net.forward()[0, 0], 0.0, 1.0)
            if previous is not None and args.smooth > 0:
                mask = args.smooth * previous + (1 - args.smooth) * mask
            previous = mask
            full = cv2.resize(mask, (w, h), interpolation=cv2.INTER_LINEAR)
            coverage += float((full > 0.5).mean())
            encode.stdin.write((full * 255.0 + 0.5).astype(np.uint8).tobytes())
            frames += 1
    except BrokenPipeError:
        raise WorkerError(3, f"ffmpeg записи маски оборвался: {encode.stderr.read().decode('utf8', 'replace')[-400:]}")
    finally:
        encode.stdin.close()
    decode_err = decode.stderr.read().decode("utf8", "replace")
    if decode.wait() != 0:
        raise WorkerError(3, f"ffmpeg чтения окна: код {decode.returncode}: {decode_err[-400:]}")
    if encode.wait() != 0:
        raise WorkerError(3, f"ffmpeg записи маски: код {encode.returncode}: {encode.stderr.read().decode('utf8', 'replace')[-400:]}")
    if not frames:
        raise WorkerError(3, "окно не дало ни одного кадра")
    print(json.dumps({"done": True, "frames": frames, "size": [w, h], "coverage": round(coverage / frames, 4)}))


if __name__ == "__main__":
    try:
        main()
    except WorkerError as error:
        print(str(error), file=sys.stderr)
        sys.exit(error.code)
