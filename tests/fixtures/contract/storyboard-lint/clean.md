# Раскадровка — фикстура «чистая»

Фикстура `tests/storyboard-lint.test.mjs`: разборщик не находит в ней ничего. Текст до первого
раздела `##` — свободная проза, не разбирается.

## PROJECT
pace: explain
aspect: 9:16
style: тёплый документальный свет      # наследуют сцены и шоты
palette: surface-warm, accent-amber
audio: { bgm: lofi-calm, vo: lab-neutral }

## CAST
- id: maya
  ref: text-descriptor
  lock: face, wardrobe, proportions

## LOCATIONS
- id: office
  ref: text-descriptor

## SCENE 1 — Утро
style_override: холоднее

### SHOT 1.1
scene: 1
intent: зритель видит, где начинается история
subjects: [maya, office]
action: Майя входит в офис и ставит чашку на стол
motion_intent: static
camera: { size: WS, angle: eye, move: static }
duration: 3s
status: draft

### SHOT 1.2 — крупный план
scene: 1
intent: подвести взгляд к лицу перед репликой
subjects: [maya]
action: Майя поднимает глаза
motion_intent: dolly-in
camera: { size: MCU, angle: eye, move: dolly-in }
dialogue/vo: "Доброе утро, это лаборатория."
duration: 2s
audio: { sfx: whoosh }
transition: cut
status: draft
