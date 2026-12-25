Models that ship with Ephoto. Both run locally through onnxruntime / OpenCV.

| File | What | Source | Licence |
|---|---|---|---|
| `u2netp.onnx` | subject mask | U²-Net small (Qin et al. 2020), https://github.com/xuebinqin/U-2-Net, ONNX export from https://github.com/danielgatis/rembg release v0.0.0 | Apache-2.0, `LICENSE.u2net` |
| `face_detection_yunet_2023mar.onnx` | face finder | YuNet, OpenCV Zoo, https://github.com/opencv/opencv_zoo | MIT, `LICENSE.yunet` |

Optional, downloaded on request into `<data dir>/models` with a pinned sha256 (see `retouch/modelstore.py`):
IS-Net general use, EfficientSAM-Ti and LaMa, all Apache-2.0.
