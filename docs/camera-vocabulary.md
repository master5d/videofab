# Camera vocabulary

`config/camera-vocab.json` is the only list of values. Each entry has an `id`, an English `term`, optional `aliases` and one
line in Russian on why the technique is used. `scripts/lib/camera-vocab.mjs` reads and checks the file.

| Group | Where it belongs | Values |
|---|---|---|
| `move` | movement of the camera inside a shot | pan, tilt, dolly-in, dolly-out, zoom-in, zoom-out, tracking, truck, orbit, crane-up, crane-down, pedestal, dolly-zoom, rack-focus, handheld, fpv, dutch-angle, overhead, pov, static |
| `time` | editing | slow-motion, speed-ramp, time-lapse, freeze-frame |
| `transition` | editing, between two shots | cut, jump-cut, match-cut, whip-pan, cross-dissolve, wipe, smash-cut, j-cut, l-cut |
| `size` | shot size | extreme-wide, wide, full, medium-wide, medium, medium-close-up, close-up, extreme-close-up |
| `angle` | camera angle | eye-level, high-angle, low-angle, birds-eye, worms-eye |

Rules:

1. A shot has one or two moves, or `static`. Three moves are refused.
2. A `time` or `transition` term does not belong in the description of a camera move. Those are done in editing.
3. A move needs a reason: the storyboard check asks for `intent` when the camera moves.
4. Case, hyphens and spaces do not matter: `Dolly-In` equals `dolly in`.
