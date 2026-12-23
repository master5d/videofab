# Storyboard format

A storyboard is one Markdown file. `storyboard-lint` checks it, `storyboard-sheet` prints it as HTML. A complete example is
`tests/fixtures/storyboard/clean.md`.

```sh
node scripts/storyboard-lint.mjs storyboard.md
```

Exit code 1 means at least one `error`. Warnings alone give 0.

## Sections

- `## PROJECT`: fields of the whole video. Exactly one is required.
- `## CAST`, `## LOCATIONS`, `## PROPS`: registers. An entry starts with `- id: name`; its fields follow on the next lines.
  The three registers share one set of ids.
- `## SCENE 2 — title`: fields of a scene.
- `### SHOT 2.3 — title`: fields of a shot. At least one shot is required. Numbers are digits with dots.

Text before the first `##` is free. Text in a fenced block is ignored.

A field is one line, `key: value`. A value is a plain string, a list `[a, b]`, an object `{ k: v }` or a quoted string. Nested
values stay on the line of the field. A comment starts with `#` after a space.

## Project fields

| Field | Meaning |
|---|---|
| `pace` | `explain` or `story`; sets the timing rules for moving shots |
| `dynamic: true` | warn about shots outside 1 to 2.5 seconds |
| `rubric` | `misconception`, `mistake`, `process`, `question`, `story` or `takeaway`; can also be set on a shot |

## Shot fields

```markdown
### SHOT 2.3
scene: 2
intent: why this shot is in the story
subjects: [maya, office]
action: what happens in the frame
state_before: cup in hand
state_after: cup on the table
motion_intent: dolly-in
camera: { size: medium, angle: low-angle, move: dolly-in }
transition: cut
dialogue/vo: "..."
duration: 4s
motion_start: 0.2s
motion_end: 2.8s
eye_in: { place: top-left, shape: face, direction: right }
eye_out: { place: center, shape: cup, direction: down }
eye_lead: the hand leads the eye to the cup
events: [{ kind: title, word_index: 41, word: money, appear: 0.2 }]
status: draft
```

`subjects` lists ids from the registers. Values of `camera`, `time` and `transition` come from
[camera-vocabulary.md](camera-vocabulary.md).

## Rules

Each file in `scripts/lib/storyboard-rules/` is one rule. It exports `check(storyboard, context)` and returns findings.
`storyboard-lint` loads all of them.

- **cast**: `kind` is `real` or `fictional`. A real person needs a reference picture with the role `face`. References are
  `{ file, role, sha256 }` with the role `face`, `body`, `wardrobe` or `other`. `outfit_of` makes an entry a second outfit
  of another one; it takes `kind` and `voice` from there.
- **rhythm**: `motion_intent` and `camera.move` agree, a moving camera has an `intent`, and movement fits `pace`. With
  `explain` it starts after 0.1 to 0.3 s and ends at least 1 s before the end of the shot. With `story` it fills the shot.
- **eye-chain**: `eye_out` of a shot matches `eye_in` of the next one, unless `eye_break` names a reason.
- **state-after**: when camera and location stay the same, `state_before` repeats `state_after` of the shot before.
- **rubric**: the value is on the list and fits `pace`.
- **word-anchor**: `word_index` and `word` of an event match `words.json` (next to the storyboard, or `--words`). Events
  have no time field; the time comes from the word.
