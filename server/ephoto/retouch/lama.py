"""Optional LaMa model as an adviser for large fills.

The net only says what should be there at low resolution (horizons, edges, tones); the fill still
copies real photo texture, so grain and detail match at 100 %."""
from __future__ import annotations

import threading

import cv2
import numpy as np

from . import modelstore
from ._img import dilate, smooth_over

N = 512
_lock = threading.Lock()  # one large run at a time: memory


def wanted(r, long_edge):
    """Small marks do not need it."""
    return 2 * r > 0.015 * long_edge and modelstore.installed("lama")


def structure(I, hole):
    """Log image + unknown cells -> log image with the unknown cells painted in, or None."""
    s = modelstore.session("lama")
    known = ~hole
    if s is None or known.sum() < 50:
        return None
    h, w = hole.shape
    lo, hi = np.percentile(I[known], (0.5, 99.5))
    hi = max(hi, lo + 1.5)
    k = N / max(h, w)
    nh, nw = max(8, round(h * k)), max(8, round(w * k))
    fit = lambda a: cv2.resize(a, (nw, nh), interpolation=cv2.INTER_AREA if k < 1 else cv2.INTER_LINEAR)
    # hide the object before scaling so its colours cannot leak past the mask
    x = np.clip((fit(smooth_over(I, hole, known.astype(np.float32))) - lo) / (hi - lo), 0, 1)[..., ::-1]
    x = cv2.copyMakeBorder(x, 0, N - nh, 0, N - nw, cv2.BORDER_REFLECT)
    m = cv2.copyMakeBorder(dilate(fit(hole.astype(np.float32)) > 0.05, 3).astype(np.float32), 0, N - nh, 0, N - nw, cv2.BORDER_CONSTANT)
    names = {i.name for i in s.get_inputs()}
    with _lock:
        y = s.run(None, {("image" if "image" in names else s.get_inputs()[0].name): x.transpose(2, 0, 1)[None].astype(np.float32),
                         ("mask" if "mask" in names else s.get_inputs()[1].name): m[None, None]})[0][0]
    y = y.transpose(1, 2, 0)[:nh, :nw, ::-1].astype(np.float32) / 255 * (hi - lo) + lo
    y = cv2.resize(y, (w, h), interpolation=cv2.INTER_AREA if k > 1 else cv2.INTER_CUBIC)
    return np.where(hole[..., None], y, I).astype(np.float32)
