# video-fab

Command-line tools that turn a long recording into short vertical clips, and a local web page where a person approves or
rejects each clip. The tools are separate Node.js scripts ("stations"). Each one reads files, writes files and stops.

The stations have no npm dependencies. They call `ffmpeg` and `ffprobe` (7 or later) from your `PATH`.

**Language.** Messages, code comments, test names and the built-in prompts are in Russian. This README and the files in
`docs/` are in English. The clip selection prompt asks the model to answer in the language of the recording.

## What works without any service

| Station | Does |
|---|---|
| `cut` | cuts the segments of `segments.json` into 9:16 clips with burned-in captions, a hook title and loudness set to -14 LUFS |
| `jumpcut` | removes silent pauses, found with ffmpeg `silencedetect` |
| `tighten` | removes repeated takes, using word timings |
| `speedup` | changes tempo, by a factor or to a target length |
| `repack` | proposes titles and zooms for a finished clip |
| `loop` | makes a silent loop (GIF, MP4, WebM) from a clip |
| `intro-body` | joins several intros with one body by stream copy |
| `clip-signals`, `frame-check` | find black and frozen frames, captions outside the safe zone, low contrast, wrong loudness |
| `precheck`, `range-sheet` | check a composition before rendering; make a contact sheet of a time range |
| `pack-transcript` | joins short transcript lines into phrases |
| `storyboard-lint`, `storyboard-sheet` | check a storyboard written in Markdown; print all shots as one HTML page |
| `make-promo` | renders a 20-second text promo with Remotion (see the licence note below) |
| `review-server` | the review page at `http://localhost:4300` |

`curate` picks clip candidates from a transcript. It is the only station that needs a service: a server with an
OpenAI-compatible `/chat/completions` endpoint. You can write `segments.json` by hand instead.

Transcription is not included. Bring a transcript from any speech recognition tool in the format described in
[docs/files.md](docs/files.md). Uploading clips to a platform is not included either.

## Requirements

- Node.js 22.2 or later
- `ffmpeg` and `ffprobe` **7 or later** in `PATH`, built with `libx264`, `libvpx` and `libass`. Check with `ffmpeg -version`.
  `jumpcut`, `tighten` and `repack` use an option form that older versions do not have, and their tests fail there. Some Linux
  releases package an older version: Ubuntu 24.04 has 6.1
- For `make-promo` only: `npm ci` in `promo/`
- Optional, for local face tracking and the "title behind the person" effect: Python with OpenCV and two model files, see
  [docs/face-detector.md](docs/face-detector.md)

## Install and test

```sh
cd promo && npm ci && cd ..
npm test
```

`npm ci` installs Remotion. One test checks that its command-line entry exists, so it fails if you skip that step. Tests
use no network. Tests that need `ffmpeg`, Python or the face detector are skipped with a message when the tool is missing.
Set `VF_REQUIRE_TOOLS=1` to turn such a skip into a failure.

## Quick start

Put your recording and a transcript into one folder:

```text
out/talk/source.mp4
out/talk/transcript.json
out/talk/segments.json
```

A minimal `segments.json`:

```json
{ "clips": [ { "start": 12.0, "end": 41.5, "title": "First idea", "hook": "Why this matters", "score": 80 } ] }
```

Print the plan, render, then open the review page:

```sh
node scripts/cut.mjs out/talk/segments.json out/talk/source.mp4 --dry-run
node scripts/cut.mjs out/talk/segments.json out/talk/source.mp4
node scripts/review-server.mjs
```

Clips land in `out/talk/clips/`, each with a JSON file that records its source, limits and measured loudness. `cut` skips
clips with a score below 55; use `--min-score 0` to render all of them. The review page writes your decisions to
`out/talk/verdicts.json`.

To let a model pick the clips instead:

```sh
export GATEWAY_URL=http://localhost:4000/v1
export GATEWAY_API_KEY=your-key
node scripts/curate.mjs out/talk/transcript.json --model your-text-model
```

The transcript text goes to that server. Always pass `--model`: the built-in default, `reasoning`, is only a placeholder name
that your server most likely does not have.

With `--video <file>` the server also gets three frames per clip. Then pass `--frames-pool <your-vision-model>` as well: its
default, `vision-pool`, is a placeholder too, and the model must accept images. `--dry-run` prints the plan and sends nothing.

A promo from a file with texts (example: `tests/fixtures/contract/make-promo/props.json`):

```sh
node scripts/make-promo.mjs --props props.json --out out/promo.mp4
```

Every station prints its flags, inputs, outputs and exit codes with `--contract`, or as JSON with `--contract --json`.

## Settings

All settings are environment variables. None is required, and there is no default server address. `.env.example` lists
the common ones. The scripts do not load `.env` files; set the variables in your shell or pass `--env-file` to Node.

## Limits

- Tested on Windows 11 (ARM64) with Node 26 and ffmpeg 9.1. The CI workflow runs the tests on Ubuntu 26.04 with its
  packaged ffmpeg. macOS has not been tested.
- Actual rendering with Remotion needs a platform that Remotion supports; there is no Remotion compositor for Windows on
  ARM64. The tests use a stand-in for the renderer.
- Safe zones, contrast limits and the score threshold are starting values, not measurements on every platform.
- The review server listens on `127.0.0.1` and has no login. If you put a reverse proxy in front of it, add access control
  there and name the host in `REVIEW_ALLOWED_HOSTS`.
- You are responsible for the rights to the recordings you cut and for labelling synthetic media where a platform asks for it.

## Licences

The code in this repository is under the [MIT licence](LICENSE), copyright master5d.

**Remotion is not covered by it.** `make-promo` and `promo/` use [Remotion](https://www.remotion.dev), which npm downloads
under its own licence. It is free for individuals, non-profits and companies with up to three employees. Larger for-profit
companies need a paid company licence. Read the [Remotion licence](https://github.com/remotion-dev/remotion/blob/main/LICENSE.md)
before you use that part. The other stations do not use Remotion.

ffmpeg, the face models and the npm packages have their own licences too: see [THIRD_PARTY.md](THIRD_PARTY.md).
