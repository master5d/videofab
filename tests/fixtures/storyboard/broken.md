# Раскадровка — фикстура «с ошибками»

Фикстура `tests/storyboard-lint.test.mjs`: три ошибки разбора, каждая на своей строке.

## PROJECT
pace: story

## CAST
- id: maya
  ref: text-descriptor
- ref: text-descriptor        # запись без id

### SHOT 1.1
intent: открытие
camera: { size: WS, move: static
duration: 3s

### SHOT 1.1
intent: тот же номер второй раз
duration: 2s
