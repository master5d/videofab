# Local face detector and person mask

Optional. Without it, `cut` places the crop from the marks in `segments.json` or in the centre of the frame.

- `cut --follow` moves the 9:16 window after the face.
- `curate --video <file> --faces local` takes face boxes from the detector.
- `cut --hook-behind` draws the hook title behind the person.

If the detector is missing, the station prints one line with the reason and uses its normal path.

## Setup

Create a folder with this content. The default is `.video-fab/face` in your home folder; `VF_FACE_HOME` sets another one.

```text
venv/                                  Python environment with numpy and opencv-python
face_detection_yunet_2023mar.onnx      YuNet, from github.com/opencv/opencv_zoo
u2net_human_seg.onnx                   only for --hook-behind, from the releases of github.com/danielgatis/rembg
```

| Variable | Meaning |
|---|---|
| `VF_FACE_HOME` | folder with the models and the Python environment |
| `VF_FACE_PY` | path of the Python program |
| `VF_FACE_MODEL` | path of the YuNet file |
| `VF_MASK_MODEL` | path of the U2-Net file |
| `VF_FACE_TRACK_FILE`, `VF_SUBJECT_MASK_FILE` | ready results instead of the detector, for tests |

The detector returns face positions only. It does not identify people. Profiles and faces smaller than about 30 pixels can
be missed.
