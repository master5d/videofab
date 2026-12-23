# File formats

Times are seconds from the start of the recording, as numbers. Files are UTF-8 JSON. The folder of `segments.json` is one
"run"; a station looks for the other files next to it.

## transcript.json

Lines of speech. `speaker` is optional.

```json
{ "segments": [ { "start": 0.0, "end": 4.2, "text": "First sentence.", "speaker": "SPEAKER_00" } ] }
```

Punctuation helps: `curate` moves clip limits to sentence ends and leaves them alone where there is none.

## words.json

Word timings, for `tighten`, `repack`, `cut --speaker-cut`, `cut --mask-audio` and `cut --punch-words`. `speaker` can be a
number from 0, a string or `null`.

```json
{ "words": [ { "word": "First", "start": 0.0, "end": 0.3, "speaker": 0 } ] }
```

`node scripts/lib/words.mjs karaoke <words.vtt> <words.json>` makes this file from a WebVTT file with a time tag before each word.

## segments.json

Clip candidates. Schema: `config/schemas/segments.schema.json`. Only `start` and `end` are required.

| Field | Meaning |
|---|---|
| `title`, `hook`, `description`, `tags` | texts; `hook` is drawn over the first seconds |
| `score` | 0 to 100; `cut` skips clips below `--min-score` (55 by default) |
| `cta` | text drawn over the last seconds |
| `frames` | marks from `curate --video`: faces, text on screen |

## rights.json (optional)

Copied into the JSON file of every clip. `rights` is `own`, `licensed`, `public-domain` or `open-access`. All kinds except
`own` need an address in `rights_source`. `rights_checked` is a date (`YYYY-MM-DD`) or `null`.

```json
{ "rights": "own", "rights_source": null, "rights_checked": null }
```

## clips/clip-NN.json

Written next to every clip. Schema: `config/schemas/sidecar.schema.json`. It holds the source, the limits, the layout, the
loudness target and result, and `synthetic`: `false` for a clip cut from a recording, `true` for a promo.

## verdicts.json

Written by the review page. Schema: `config/schemas/verdicts.schema.json`. A verdict stores the SHA-256 of the clip. If the
clip changes later, the old approval no longer counts. A note can carry requests from the closed list in
`config/review-moves.json`; `applyRequest` in `scripts/lib/requests.mjs` makes a new version of the clip for one request.

## data/publish-ledger.json (optional)

A list of clips that are already published. You write it yourself or with your own upload tool; no station here creates it.
`review-server` only reads it: for an approved clip in the list, the page says that the clip is already published. Without
the file the list is empty. `VF_LEDGER` sets another path.

```json
[ { "file": "out/talk/clips/clip-01.mp4", "videoId": "your-id", "uploadedAt": "2030-01-31T12:00:00Z" } ]
```

`file` is an absolute path, or a path from the folder where you start `review-server`.
