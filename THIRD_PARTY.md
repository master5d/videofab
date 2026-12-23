# Third-party software and material

The MIT licence in `LICENSE` covers the code written for this repository. This file lists everything else.

No third-party binary, font, model file or npm package is stored here. The only third-party material in the repository is
the test image below and the Remotion project skeleton.

## Stored in this repository

| Item | Origin | Terms |
|---|---|---|
| `tests/fixtures/face/face-pd.jpg` | one frame of the film "Don't Be a Sucker", U.S. War Department, 1947, <https://archive.org/details/DontBeaS1947> | public domain according to that page; see `tests/fixtures/face/README.md` |
| `promo/` configuration files and entry files (`remotion.config.ts`, `tsconfig.json`, `eslint.config.mjs`, `.prettierrc`, `src/index.ts`, `src/index.css`, `package.json`) | started from the Remotion project template | Remotion terms apply to Remotion code, see below |

## Remotion (installed by npm in `promo/`)

Packages `remotion`, `@remotion/*`. Copyright Remotion, <https://www.remotion.dev>.

Remotion has its own source-available licence. It is not an open source licence and it is not MIT:

- free of charge, also for commercial videos: individuals, non-profit organisations, for-profit organisations with up to
  three employees, and evaluation;
- a paid company licence is required for all other for-profit organisations: <https://www.remotion.pro/license>;
- copying or modifying Remotion code to sell, rent, license, relicense or sublicense your own derivative of Remotion is not
  allowed.

Full text: <https://github.com/remotion-dev/remotion/blob/main/LICENSE.md>. A copy is installed as
`promo/node_modules/remotion/LICENSE.md`. This summary was written for Remotion 4.0.489 and does not replace that text.

## Other npm packages (installed in `promo/`)

`promo/package-lock.json` names every package and its licence. Direct dependencies: React and React DOM (MIT), Tailwind CSS
(MIT). Development only: TypeScript (Apache-2.0), ESLint (MIT), Prettier (MIT), `@types/react` (MIT), `@types/web` (Apache-2.0).
Indirect dependencies are MIT, ISC, BSD, Apache-2.0, 0BSD, BlueOak-1.0.0, Python-2.0, Unlicense, MPL-2.0 (`mediabunny` and its encoders,
`lightningcss`) and CC-BY-4.0 (`caniuse-lite` data). The lock file states no licence for the `@remotion/compositor-*` packages;
they belong to Remotion.

## Programs you install yourself

- **FFmpeg** (<https://ffmpeg.org>): LGPL-2.1-or-later, or GPL when built with GPL parts. This project calls it as a separate
  program and does not ship it. The stations use the `libx264` encoder, so you need a build that includes it, and such a
  build is under the GPL.
- **Python**, **NumPy** and **OpenCV**: needed only for local face tracking and the person mask.

## Models you download yourself (optional)

- **YuNet** face detector, `face_detection_yunet_2023mar.onnx`, from <https://github.com/opencv/opencv_zoo>: MIT.
- **U2-Net** human segmentation, `u2net_human_seg.onnx`, from <https://github.com/danielgatis/rembg>: the U2-Net project
  (<https://github.com/xuebinqin/U-2-Net>) is under Apache-2.0.

Check the current terms at the source before you use a model. A model behind `GATEWAY_URL` has the terms of its provider.
