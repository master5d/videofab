"""YuNet над сырыми кадрами ffmpeg. В stdout только JSONL."""
import argparse
import json
import math
import subprocess
import sys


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
    parser.add_argument("--size", required=True)
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument("--fps", type=float)
    modes.add_argument("--times")
    parser.add_argument("--start", type=float)
    parser.add_argument("--end", type=float)
    parser.add_argument("--score", type=float, default=0.6)
    args = parser.parse_args()
    try:
        args.width, args.height = map(int, args.size.split("x"))
        if min(args.width, args.height) < 1:
            raise ValueError()
    except ValueError:
        parser.error("--size: ожидается WxH с положительными размерами")
    if not 0 <= args.score <= 1:
        parser.error("--score: ожидается число от 0 до 1")
    if args.fps is not None:
        if not (0 < args.fps <= 30 and args.start is not None and args.end is not None
                and 0 <= args.start < args.end and math.isfinite(args.end)):
            parser.error("--fps: нужны 0 < fps <= 30 и 0 <= start < end")
    else:
        if args.start is not None or args.end is not None:
            parser.error("--times: несовместим с --start и --end")
        try:
            args.times = [float(value) for value in args.times.split(",")]
            if not all(math.isfinite(value) and value >= 0 for value in args.times):
                raise ValueError()
        except ValueError:
            parser.error("--times: ожидаются неотрицательные времена через запятую")
    return args


def emit(row):
    print(json.dumps(row, ensure_ascii=True, allow_nan=False), flush=True)


def start_ffmpeg(args, start, end=None):
    cmd = ["ffmpeg", "-nostdin", "-v", "error", "-ss", str(start)]
    if end is not None:
        cmd += ["-to", str(end)]
    cmd += ["-i", args.video]
    scaling = f"scale={args.width}:{args.height}"
    if end is None:
        cmd += ["-frames:v", "1", "-vf", scaling]
    else:
        cmd += ["-vf", f"fps={args.fps},{scaling}"]
    cmd += ["-f", "rawvideo", "-pix_fmt", "bgr24", "-"]
    return subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL)


def frames(args, start, end=None, meta=None):
    label = f"t={start:g}" if end is None else f"окно {start:g}–{end:g}"
    try:
        proc = start_ffmpeg(args, start, end)
        try:
            if meta is not None:
                emit({"meta": {**meta, "fps": args.fps, "ffmpeg_pid": proc.pid}})
            count = 0
            frame_bytes = args.width * args.height * 3
            while data := proc.stdout.read(frame_bytes):
                if len(data) != frame_bytes:
                    raise WorkerError(3, f"ffmpeg {label}: неполный кадр")
                count += 1
                yield data
            code = proc.wait()
            if code != 0 or count == 0:
                raise WorkerError(3, f"ffmpeg {label}: код {code}, кадров {count} ({args.video})")
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            proc.stdout.close()
    except OSError as error:
        raise WorkerError(3, f"ffmpeg {label}: {error}") from error


def unit(value):
    return round(max(0.0, min(1.0, value)), 4)


def faces_in(detector, image, width, height):
    _, detections = detector.detect(image)
    faces = []
    if detections is not None:
        for detection in sorted(detections, key=lambda row: float(row[-1]), reverse=True):
            x, y, w, h = map(float, detection[:4])
            x1, y1, x2, y2 = (unit(x / width), unit(y / height),
                              unit((x + w) / width), unit((y + h) / height))
            if x1 < x2 and y1 < y2:
                faces.append(dict(x1=x1, y1=y1, x2=x2, y2=y2, score=unit(float(detection[-1]))))
    return faces


def run():
    args = arguments()
    try:
        import cv2
        import numpy as np

        detector = cv2.FaceDetectorYN.create(
            args.model, "", (args.width, args.height), args.score, 0.3, 5000
        )
    except Exception as error:
        raise WorkerError(4, f"модель {args.model} или cv2: {error}") from error

    def sample(time, data):
        image = np.frombuffer(data, dtype=np.uint8).reshape(args.height, args.width, 3)
        emit({"t": round(time, 3), "faces": faces_in(detector, image, args.width, args.height)})

    mode = "fps" if args.fps is not None else "times"
    meta = dict(detector="yunet-2023mar", opencv=cv2.__version__,
                size=[args.width, args.height], mode=mode)
    count = 0
    if mode == "fps":
        with_frames = frames(args, args.start, args.end, meta)
        try:
            for data in with_frames:
                sample(args.start + count / args.fps, data)
                count += 1
        finally:
            with_frames.close()
    else:
        emit({"meta": meta})
        for time in args.times:
            for data in frames(args, time):
                sample(time, data)
                count += 1
    emit({"done": True, "frames": count})


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    sys.stderr.reconfigure(encoding="utf-8")
    try:
        run()
    except WorkerError as error:
        print(" ".join(str(error).splitlines()), file=sys.stderr)
        sys.exit(error.code)
    except Exception as error:
        print(" ".join(f"cv2: {error}".splitlines()), file=sys.stderr)
        sys.exit(4)
