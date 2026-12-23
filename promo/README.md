# promo

A Remotion project with one composition, `Promo`: 1080x1920, 30 fps, 20 seconds. `scripts/make-promo.mjs` renders it from a
JSON file with texts. The type `PromoProps` in `src/Composition.tsx` describes that file. Colours and fonts come from
`../design/tokens.json`.

```sh
npm ci
npm run dev     # preview in the browser
npm run lint
```

Remotion has its own licence, and larger companies must buy one. See `../THIRD_PARTY.md`.
