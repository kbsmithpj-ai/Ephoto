"""Decoding photos to linear Rec.2020 half floats, plus everything the engine needs to know about a file.

RAW pixels: as-shot white balance applied, sensor clip of green = 1.0, no exposure or lens correction, camera framing, oriented.
Levels: 'small' and 'preview' come from a half-size demosaic of the sensor data, 'full' from LibRaw's Markesteijn (X-Trans, see xtrans.py) or AHD (Bayer).
All three share black/white levels, matrix, framing and highlight reconstruction, so they agree in brightness and position.
"""
from __future__ import annotations

import base64
import ctypes
import hashlib
import io
import logging
import math
import os
import struct
import threading
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, suppress
from pathlib import Path
from typing import Callable

import cv2
import numpy as np
import rawpy
from numpy.lib.stride_tricks import sliding_window_view
from PIL import Image, ImageCms, ImageOps

from . import color, fuji, xtrans
from .cache import PixelCache

log = logging.getLogger("ephoto")

LEVELS = {"small": 1024, "preview": 2560, "full": None}
RAW_EXTS = {"raf", "dng", "nef", "nrw", "cr2", "cr3", "crw", "arw", "sr2", "srf", "orf", "rw2", "pef", "raw", "rwl",
            "srw", "3fr", "fff", "iiq", "erf", "mrw", "x3f", "gpr", "mef", "mos", "kdc", "dcr"}
IMAGE_EXTS = {"jpg", "jpeg", "png", "tif", "tiff", "webp"}
with suppress(Exception):  # optional
    import pillow_heif  # type: ignore

    pillow_heif.register_heif_opener()
    IMAGE_EXTS |= {"heic", "heif", "hif"}
Image.init()
if ".avif" in Image.registered_extensions():
    IMAGE_EXTS.add("avif")
Image.MAX_IMAGE_PIXELS = 700_000_000

DECODE_VERSION = 4  # bump when decoded pixels change: old cache files are then ignored
CPUS = os.cpu_count() or 4
BYTES = np.arange(256, dtype=np.float32) / 255  # what the values of an 8-bit picture stand for
_bands = ThreadPoolExecutor(min(8, CPUS), "band")
_cache = PixelCache()


def _in_bands(job, h: int, step: int = 0) -> list:
    """job(first row, end row) for every part of a picture h rows high, on all cores."""
    step = step or max(32, h // (CPUS * 3))
    return list(_bands.map(lambda y: job(y, min(y + step, h)), range(0, h, step)))


def _ext(path) -> str:
    return os.path.splitext(str(path))[1].lower().lstrip(".")


def _is_raw(path) -> bool:
    return _ext(path) in RAW_EXTS


def is_supported(path) -> bool:
    return _is_raw(path) or _ext(path) in IMAGE_EXTS


def _key(path) -> str:
    st = os.stat(path)
    s = f"{DECODE_VERSION}|{os.path.abspath(path)}|{st.st_size}|{st.st_mtime_ns}"
    return hashlib.sha1(s.encode("utf-8", "surrogatepass")).hexdigest()[:24]


def _single_thread_blas() -> None:
    """The half-size demosaic runs many small matrix products on its own threads. OpenBLAS starting its own threads for
    each of them is up to 20x slower on a busy machine, so tell the copy bundled with numpy to stay on the calling thread."""
    root = Path(np.__file__).parent
    for p in (*root.parent.glob("numpy.libs/*openblas*"), *root.glob(".dylibs/*openblas*")):
        with suppress(OSError):
            lib = ctypes.CDLL(str(p))
            for name in ("scipy_openblas_set_num_threads64_", "scipy_openblas_set_num_threads",
                         "openblas_set_num_threads64_", "openblas_set_num_threads"):
                if fn := getattr(lib, name, None):
                    fn.argtypes, fn.restype = [ctypes.c_int], None
                    fn(1)
                    return


_single_thread_blas()

# ------------------------------------------------------------------ work ordering
_full_gate = threading.Semaphore(1)     # LibRaw uses every core and ~0.5 GB for one full decode
_preview_gate = threading.Semaphore(2)
_front = 0                              # requests someone is waiting for
_front_cv = threading.Condition()
_local = threading.local()


@contextmanager
def _foreground():
    """Marks work the user is waiting for; prefetching pauses meanwhile."""
    global _front
    if getattr(_local, "background", False):
        yield
        return
    with _front_cv:
        _front += 1
    try:
        yield
    finally:
        with _front_cv:
            _front -= 1
            _front_cv.notify_all()


# ------------------------------------------------------------------ geometry
def _fit(a: np.ndarray, edge: int | None) -> np.ndarray:
    """Shrunk so that its longer side is at most `edge`."""
    h, w = a.shape[:2]
    if not edge or max(w, h) <= edge:
        return a
    k = edge / max(w, h)
    return cv2.resize(a, (max(1, round(w * k)), max(1, round(h * k))), interpolation=cv2.INTER_AREA)


def _oriented_size(w: int, h: int, orientation: int) -> tuple[int, int]:
    return (h, w) if orientation >= 5 else (w, h)


def _orient(a: np.ndarray, orientation: int) -> np.ndarray:
    """Applies an EXIF orientation. Works on any 2/4-byte or 8-bit HxWxC array."""
    dt = a.dtype
    v = a.view(np.uint16) if dt == np.float16 else a
    if orientation >= 5:
        v = cv2.transpose(v)
    axis = {2: 1, 3: -1, 4: 0, 6: 1, 7: -1, 8: 0}.get(orientation)
    return (v if axis is None else cv2.flip(v, axis)).view(dt)


def _raf_frame(m: fuji.Meta) -> tuple[tuple[int, int, int, int], tuple[int, int]] | None:
    """((top, left, height, width) in raw coordinates, (full width, full height)): the frame of the camera JPEG.
    Differs from the sensor crop when the photographer picked 16:9 or 1:1 in the camera."""
    c = fuji.raw_crop(m)
    if not c:  # not a RAF
        return None
    t, l, h, w = c
    jw, jh = m.jpeg_size or (0, 0)
    if min(jw, jh) <= 200 or abs((jw / jh) / (w / h) - 1) <= 0.01:
        return c, (w, h)
    nh, nw = min(h, round(w * jh / jw / 2) * 2), min(w, round(h * jw / jh / 2) * 2)
    return (t + (h - nh) // 2, l + (w - nw) // 2, nh, nw), (w, h)


def _libraw_frame(s: rawpy.ImageSizes) -> tuple[int, int, int, int]:
    t, l, h, w = s.crop_top_margin, s.crop_left_margin, s.crop_height, s.crop_width
    ok = (w >= s.width * 0.6 and h >= s.height * 0.6
          and t >= s.top_margin and l >= s.left_margin
          and t + h <= s.top_margin + s.height and l + w <= s.left_margin + s.width)
    return (t, l, h, w) if ok else (s.top_margin, s.left_margin, s.height, s.width)


_FLIP = {3: 3, 5: 8, 6: 6}


# ------------------------------------------------------------------ camera colour
class _Raw:
    """An opened RAW file with the numbers needed to turn sensor values into work space."""

    def __init__(self, path: str):
        self.meta, self.mosaic = fuji.load_meta(path), None
        self.r = rawpy.imread(path)
        try:
            self.sizes = self.r.sizes
            at = self.meta.fuji.get(0xF007)  # where the sensor data starts
            parts = xtrans.unpack(path, at, _bands) if isinstance(at, int) else None
            if parts:
                self.r.close()
                self.mosaic, self.r = parts
            self._describe()
        except BaseException:
            self.r.close()
            raise

    def _describe(self) -> None:
        r, s = self.r, self.sizes
        fr = _raf_frame(self.meta)
        inside = fr and fr[0][0] + fr[0][2] <= s.raw_height and fr[0][1] + fr[0][3] <= s.raw_width
        t, l, h, w = fr[0] if inside else _libraw_frame(s)
        self.frame = t - s.top_margin, l - s.left_margin, h, w  # in the visible part of the sensor
        self.orientation = self.meta.orientation if self.meta.is_raf else _FLIP.get(s.flip, 1)

        for wb in (r.camera_whitebalance, r.daylight_whitebalance, np.ones(3)):
            wb = np.array(wb[:3], float)
            if ((wb > 0) & (wb < np.inf)).all():
                break
        self.wb = wb / wb[1]
        x = np.array(r.rgb_xyz_matrix, float)[:3]
        if not np.isfinite(x).all() or abs(np.linalg.det(x)) < 1e-6:  # unknown camera or already-converted DNG
            x = np.linalg.inv(color.SRGB_TO_XYZ)
        elif x[2, 0] > 0 and np.allclose(x[0], (1.3426, -0.6334, -0.1177)):
            x[2, 0] *= -1  # LibRaw 0.21, the newest for Intel Macs, has this sign wrong for the X-T3 and its siblings
        self.xyz_to_cam = x
        self.cam_to_work = color.cam_to_work(x).astype(np.float32)
        self.black, self.white = np.array(r.black_level_per_channel, float)[:3], r.white_level
        self.pattern = self._find_pattern()

    def _find_pattern(self) -> np.ndarray | None:
        """6x6 colour ids at the visible origin, or None when the file is not a one-colour-per-pixel mosaic."""
        r, s = self.r, self.sizes
        self.visible, self.xtrans = None, False
        if r.raw_type != rawpy.RawType.Flat:
            return None
        sensor = r.raw_image if self.mosaic is None else self.mosaic
        self.visible = sensor[s.top_margin:s.top_margin + s.height, s.left_margin:s.left_margin + s.width]
        if r.raw_pattern is None or r.num_colors != 3:
            return None
        p = np.array(r.raw_pattern)
        tag = self.meta.raf.get(0x0131, b"")  # LibRaw misreads the pattern of some 1.25x crop-mode files
        if len(tag) == 36 and sorted(tag) == [0] * 8 + [1] * 20 + [2] * 8:
            p = np.roll(np.frombuffer(tag, np.uint8)[::-1].reshape(6, 6), (-s.top_margin, -s.left_margin), (0, 1))
        p = np.where(p == 3, 1, p)  # second green
        self.xtrans = p.shape == (6, 6)
        bayer = p.shape == (2, 2) and sorted(p.ravel()) == [0, 1, 1, 2]
        return p if self.xtrans else np.tile(p, (3, 3)) if bayer else None

    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.r.close()


WIN, EDGE = 8, 1  # samples per side of the window, and how many of them lie before the 6x6 mosaic period in its middle


def _demosaic_weights(pat: np.ndarray, gain: np.ndarray, black: np.ndarray):
    """Least-squares (kriging) weights that turn a window of mosaic samples into 3x3 RGB pixels of 2x2 sensor pixels each.

    Each output is the best linear estimate of the mean over its block from samples of the same colour, with weights that sum
    to one. The estimate is centred on the block for every phase of the mosaic, so there is no colour fringing or jitter.
    Returns (WIN², 27) weights, already scaled by `gain`, and the matching black offset.
    """
    yy, xx = (a.ravel() for a in np.mgrid[-EDGE:6 + EDGE, -EDGE:6 + EDGE])
    col = pat[yy % 6, xx % 6]
    cov = lambda dy, dx: np.exp(-np.hypot(dy, dx) / 8.0)
    out = np.zeros((WIN * WIN, 27))
    for c in range(3):
        i = np.nonzero(col == c)[0]
        n = len(i)
        a = np.ones((n + 1, n + 1))
        a[:n, :n] = cov(yy[i][:, None] - yy[i], xx[i][:, None] - xx[i]) + 0.003 * np.eye(n)
        a[n, n] = 0
        inv = np.linalg.inv(a)
        for q in range(9):
            oy, ox = divmod(q, 3)
            k = sum(cov(yy[i] - (2 * oy + u), xx[i] - (2 * ox + v)) for u in range(2) for v in range(2)) / 4
            out[i, q * 3 + c] = (inv @ np.r_[k, 1.0])[:n] * gain[c]
    return out.astype(np.float32), -(black[col] @ out).astype(np.float32)


def _demosaic_half(raw: _Raw) -> np.ndarray:
    """White-balanced camera RGB, float32, unoriented, one pixel per 2x2 sensor pixels. Negative noise is kept."""
    vis = raw.visible
    t, l, h, w = raw.frame
    pat = np.roll(raw.pattern, (-(t % 6), -(l % 6)), (0, 1))
    scale = 1.0 / (raw.white - raw.black[1])
    h, w = h // 2, w // 2
    cy, cx = -(-h // 3), -(-w // 3)
    wt, off = _demosaic_weights(pat, raw.wb * scale, raw.black)

    # the frame plus one sample around it; outside the sensor, repeat values one mosaic period further in
    period = 2 if np.array_equal(pat, np.tile(pat[:2, :2], (3, 3))) else 6
    ys, xs = np.arange(-EDGE, cy * 6 + EDGE) + t, np.arange(-EDGE, cx * 6 + EDGE) + l

    def fold(i: np.ndarray, n: int) -> np.ndarray:
        i = i + -(np.minimum(i, 0) // period) * period
        over = np.maximum(i - (n - 1), 0)
        return i - -(-over // period) * period

    fy, fx = fold(ys, vis.shape[0]), fold(xs, vis.shape[1])
    before, after = fx[xs < 0], fx[xs >= vis.shape[1]]
    out = np.empty((cy * 3, cx * 3, 3), np.float32)

    def job(j: int, end: int) -> None:
        rows = fy[j * 6:end * 6 + 2 * EDGE]
        src = vis[rows[0]:rows[-1] + 1] if rows[-1] - rows[0] == len(rows) - 1 else vis[rows]
        pad = np.hstack((src[:, before], src[:, max(xs[0], 0):xs[-1] + 1], src[:, after]))
        v = sliding_window_view(pad, (WIN, WIN))[::6, ::6]
        y = v.reshape(-1, WIN * WIN).astype(np.float32) @ wt
        y += off
        out[j * 3:end * 3] = y.reshape(-1, cx, 3, 3, 3).transpose(0, 2, 1, 3, 4).reshape(-1, cx * 3, 3)

    _in_bands(job, cy, 8)
    return out[:h, :w]


def _demosaic_full(raw: _Raw, half: bool = False) -> tuple[np.ndarray, float]:
    """LibRaw demosaic -> (uint16 white-balanced camera RGB in the frame, factor to green clip = 1).
    half=True: half size, for files that are not a mosaic."""
    if raw.xtrans:
        img = xtrans.demosaic(raw.visible, raw.pattern, raw.black, raw.white, raw.wb, raw.xyz_to_cam, _bands)
    else:
        img = raw.r.postprocess(demosaic_algorithm=rawpy.DemosaicAlgorithm.AHD, half_size=half, **xtrans.linear_params(raw.wb))
    if img.shape[2:] in ((), (1,)):
        img = cv2.cvtColor(img, cv2.COLOR_GRAY2RGB)
    t, l, h, w = (v // (2 if half else 1) for v in raw.frame)
    if t + h <= img.shape[0] and l + w <= img.shape[1]:
        img = img[t:t + h, l:l + w, :3]
    return img, max(raw.wb.max(), 1.0) / 65535.0


# ------------------------------------------------------------------ highlights
def _colour_field(cam: np.ndarray, clip: np.ndarray) -> np.ndarray | None:
    """Small map of surface colour (channel shares, sum = 1) that carries the colour of unclipped pixels into clipped areas.
    Measured once on the half-size image and used for every level. None when nothing has clipped."""
    lo = (clip * 0.90).astype(np.float32)
    h, w = cam.shape[:2]
    if not any(_in_bands(lambda y, end: bool((cam[y:end].reshape(-1, 3).max(axis=0) >= lo).any()), h)):
        return None
    gw, gh = max(8, min(200, w)), max(8, min(200, w) * h // w)
    a = cam[::2, ::2]
    share, wt = np.empty(a.shape, np.float32), np.empty(a.shape[:2], np.float32)

    def job(y: int, end: int) -> None:
        b = a[y:end]
        near = np.clip((b / clip.astype(np.float32)).max(axis=2), 0, 1)
        wt[y:end] = np.where((b < lo).all(axis=2), near * near * near, 0)  # near the clip point counts most
        v = np.maximum(b, 0)
        share[y:end] = v / np.maximum(v.sum(axis=2, keepdims=True), 1e-6) * wt[y:end, :, None]
    _in_bands(job, len(a))
    # pull-push: average downwards, then fill holes from the coarser levels
    levels = [[cv2.resize(v, (gw, gh), interpolation=cv2.INTER_AREA) for v in (share, wt)]]
    while min(levels[-1][0].shape[:2]) > 3:
        levels.append([cv2.pyrDown(v) for v in levels[-1]])
    f = np.full(levels[-1][0].shape, 1 / 3, np.float32)
    for c, d in reversed(levels):
        f = cv2.resize(f, (c.shape[1], c.shape[0]), interpolation=cv2.INTER_LINEAR)
        k = (d / (d + 0.02))[:, :, None]
        f = k * c / np.maximum(d, 1e-9)[:, :, None] + (1 - k) * f
    return f


def _rebuild_highlights(cam: np.ndarray, clip: np.ndarray, field: np.ndarray | None, y0: int, full_h: int) -> None:
    """In place on rows y0… of an image full_h rows high. A clipped channel is estimated from the channels that have not
    clipped and the colour of the surroundings. Where everything has clipped the result is neutral white, never pink."""
    if field is None:
        return
    flat = cam.reshape(-1, 3)
    lo = (clip * 0.90).astype(np.float32)
    idx = np.nonzero((flat[:, 0] > lo[0]) | (flat[:, 1] > lo[1]) | (flat[:, 2] > lo[2]))[0]
    if not len(idx):
        return
    h, w = cam.shape[:2]
    kx, ky = field.shape[1] / w, field.shape[0] / full_h
    m = np.array([[kx, 0, 0.5 * kx - 0.5], [0, ky, (y0 + 0.5) * ky - 0.5]])
    share = cv2.warpAffine(field, m, (w, h), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP,
                           borderMode=cv2.BORDER_REPLICATE).reshape(-1, 3)[idx]
    px = flat[idx]
    t = np.clip((px - lo) / ((clip * 0.985).astype(np.float32) - lo), 0, 1)
    t = t * t * (3 - 2 * t)  # 0 = channel is fine, 1 = channel has clipped, smooth in between
    u = 1 - t
    # 1. the colour of the surroundings, scaled to fit the channels that are intact
    known = (u * share).sum(axis=1)
    scale = (u * px).sum(axis=1) / np.maximum(known, 1e-3)
    near = share * scale[:, None]
    # believable only if it also predicts the balance between the intact channels, does not ask for less light than was
    # recorded or for far more, and rests on more than a sliver of the spectrum. Otherwise it is a neighbour's colour.
    off = np.log(np.maximum(near, 1e-4) / np.maximum(px, 1e-4))
    miss = (u * share * np.abs(off)).sum(axis=1) / np.maximum(known, 1e-3)
    far = (t * np.maximum(np.abs(off) - np.where(off > 0, 0.25, 0.05), 0)).max(axis=1)
    trust = np.exp(-(miss / 0.12) ** 2 - (far / 0.4) ** 2) * np.clip(known / 0.2, 0, 1)
    # 2. near-neutral light: the mean of the other two channels
    root = np.cbrt(np.maximum(px, 0))
    grey = ((root.sum(axis=1, keepdims=True) - root) * 0.5) ** 3
    est = np.maximum(grey, px)
    est += trust[:, None] * (np.minimum(near, 2 * float(clip.max())) - est)
    new = px + t * np.maximum(est - px, 0)
    gone = t[:, 0] * t[:, 1] * t[:, 2]
    new += (np.maximum(new.max(axis=1), float(clip.max()))[:, None] - new) * gone[:, None]
    flat[idx] = new


# ------------------------------------------------------------------ RAW levels
def _noise_of_mosaic(raw: _Raw) -> float:
    """Std-dev of green at linear 0.18, from differences of neighbouring greens in the flattest parts of the frame."""
    big = np.tile(raw.pattern, (2, 2))
    pair = next(((y, x, dy, dx) for dy, dx in ((0, 1), (1, 1), (1, 0)) for y in range(6) for x in range(6)
                 if big[y, x] == 1 and big[y + dy, x + dx] == 1), None)
    if pair is None:
        return 0.0
    y, x, dy, dx = pair
    vis = raw.visible
    a, b = vis[y:-7:6, x:-7:6], vis[y + dy:, x + dx:][:-7:6, ::6]
    n = 12
    h, w = (min(side) // n * n for side in zip(a.shape, b.shape))
    if h < n * 4 or w < n * 4:
        return 0.0
    black = raw.black[1]
    a, b = ((v[:h, :w].astype(np.float32) - black) * (1.0 / (raw.white - black)) for v in (a, b))
    blocks = lambda v: v.reshape(h // n, n, w // n, n).transpose(0, 2, 1, 3).reshape(-1, n * n)
    var, mean = blocks(a - b).var(axis=1) / 2, blocks((a + b) * 0.5).mean(axis=1)
    ok = (mean > 0.004) & (mean < 0.85) & (var > 0)
    if ok.sum() < 40:
        return 0.0
    mean, var = mean[ok], var[ok]
    # shot noise: var / level is constant; textured blocks only push it up, so use a low quantile.
    # The 25 % quantile of a 144-sample variance is ~8 % below its mean.
    lit = mean > max(0.02, float(np.quantile(mean, 0.3)))
    g = float(np.quantile(var[lit] / mean[lit], 0.25)) / 0.92
    return math.sqrt(max(g, 0) * 0.18)


def _clip_levels(raw: _Raw) -> np.ndarray:
    """Clip point per white-balanced channel. Some bodies saturate a little below the nominal white level."""
    black, white = raw.black[1], raw.white
    top = 1.0
    if raw.visible is not None:
        v = raw.visible[::3, ::5]
        mx = float(v.max())
        if mx < white and mx > 0.85 * white and (v >= mx - 2).mean() > 2e-4:
            top = (mx - black) / (white - black)
    return raw.wb * top


def _decode_preview(path: str, key: str) -> np.ndarray:
    with _preview_gate, _Raw(path) as raw:
        clip, noise, high = _clip_levels(raw), None, None
        if raw.pattern is not None:
            noise = _bands.submit(_noise_of_mosaic, raw)
            cam = _demosaic_half(raw)
        else:
            img, k = _demosaic_full(raw, half=True)
            cam = img.astype(np.float32) * np.float32(k)
        field = _colour_field(cam, clip)
        if field is not None:
            _in_bands(lambda y, end: _rebuild_highlights(cam[y:end], clip, field, y, len(cam)), len(cam))
            high = {"shape": list(field.shape), "data": base64.b64encode(field.astype(np.float16).tobytes()).decode()}
        h, w = raw.frame[2:]
        width, height = _oriented_size(w, h, raw.orientation)
        k = min(1, LEVELS["preview"] / max(w, h))
        w, h = max(1, round(w * k)), max(1, round(h * k))
        if (cam.shape[1], cam.shape[0]) != (w, h):
            cam = cv2.resize(cam, (w, h), interpolation=cv2.INTER_AREA if w < cam.shape[1] else cv2.INTER_CUBIC)
        _cache.write_json(key + "-facts", {
            "width": width, "height": height, "noise": noise.result() if noise else 0.0, "highlights": high, "wb": raw.wb.tolist(),
            "xyzToCam": raw.xyz_to_cam.tolist(), "orientation": raw.orientation})
        out = np.empty(cam.shape, np.float16)

        def job(y: int, end: int) -> None:
            out[y:end] = cv2.transform(cam[y:end], raw.cam_to_work)
        _in_bands(job, h)
        return _orient(out, raw.orientation)


def _decode_full(path: str, key: str) -> np.ndarray:
    high = _facts(path, key)["highlights"]
    field = high and np.frombuffer(base64.b64decode(high["data"]), np.float16).reshape(high["shape"]).astype(np.float32)
    with _full_gate, _Raw(path) as raw:
        clip = _clip_levels(raw)
        img, k = _demosaic_full(raw)
        raw.r.close()
        out = np.empty(img.shape, np.float16)

        def job(y: int, end: int) -> None:
            top = max(y - 1, 0)
            cam = img[top:end + 1].astype(np.float32)
            cam *= np.float32(k)
            # demosaicing errors show as single pixels of wrong colour: a median of the colour differences removes them
            g = cam[:, :, 1].copy()
            for c in (0, 2):
                cam[:, :, c] = cv2.medianBlur(cam[:, :, c] - g, 3) + g
            cam = cam[y - top:end - top]
            _rebuild_highlights(cam, clip, field, y, len(img))
            out[y:end] = cv2.transform(cam, raw.cam_to_work)
        _in_bands(job, len(img), 128)
        del img
        return _orient(out, raw.orientation)


def _facts(path: str, key: str) -> dict:
    """What the preview decode learned about the file; decodes the preview when that has not happened yet."""
    name = key + "-facts"
    f = _cache.read_json(name)
    if f is None:
        linear(path, "preview")
        f = _cache.read_json(name)
    if f is None:  # pixels were cached but the facts file was lost
        _cache.once(key + "-redo", lambda: _decode_preview(path, key))
        f = _cache.read_json(name)
    return f


# ------------------------------------------------------------------ ordinary images
def _icc_curve(d: bytes) -> Callable[[np.ndarray], np.ndarray]:
    """The function that a curv or para tag stands for."""
    kind = 0
    if d[:4] == b"curv":
        n = struct.unpack_from(">I", d, 8)[0]
        if n > 1:
            table = np.frombuffer(d, ">u2", n, 12).astype(np.float32) / 65535
            return lambda x: np.interp(x, np.linspace(0, 1, n), table)
        v = [struct.unpack_from(">H", d, 12)[0] / 256 if n else 1.0]
    elif d[:4] == b"para":
        kind = struct.unpack_from(">H", d, 8)[0]
        v = [i / 65536 for i in struct.unpack_from(f">{(1, 3, 4, 5, 7)[kind]}i", d, 12)]
    else:
        raise ValueError("unknown curve")
    g, a, b, c, d, e, f = (v + [0] * 7)[:7] if kind else (v[0], 1, 0, 0, -1, 0, 0)
    if kind in (1, 2):
        c, d, e, f = 0, -b / a, c, c
    return lambda x: np.where(x >= d, np.maximum(a * x + b, 0) ** g + e, c * x + f)


def _icc_transform(icc: bytes) -> tuple[np.ndarray, list] | None:
    """(RGB -> XYZ(D65) matrix, [curve, curve, curve]) of a matrix/TRC profile; None for anything else."""
    try:
        if icc[16:20] != b"RGB " or icc[36:40] != b"acsp":
            return None
        tags = {}
        for i in range(struct.unpack_from(">I", icc, 128)[0]):
            sig, off, sz = struct.unpack_from(">4sII", icc, 132 + 12 * i)
            tags[sig] = icc[off:off + sz]
        cols = [[v / 65536 for v in struct.unpack_from(">3i", tags[t], 8)] for t in (b"rXYZ", b"gXYZ", b"bXYZ")]
        curves = [_icc_curve(tags[t]) for t in (b"rTRC", b"gTRC", b"bTRC")]
    except (KeyError, IndexError, struct.error, ValueError):
        return None
    return color.bradford(color.D50, color.D65) @ np.array(cols).T, curves


def _plain_rgb(im: Image.Image, icc: bytes | None) -> Image.Image:
    """8-bit RGB on white. With a profile, the colour engine maps it to sRGB."""
    if icc:
        with suppress(ImageCms.PyCMSError, OSError, ValueError):
            im = ImageCms.profileToProfile(im, ImageCms.ImageCmsProfile(io.BytesIO(icc)), ImageCms.createProfile("sRGB"), outputMode="RGB")
    if im.mode in ("RGBA", "LA", "PA") or "transparency" in im.info:
        im = im.convert("RGBA")
        im = Image.alpha_composite(Image.new("RGBA", im.size, "white"), im)
    return im.convert("RGB")


def _open_image(path: str) -> tuple[np.ndarray, tuple | None, int]:
    """(encoded HxWx3 uint8/uint16/float32, what _icc_transform says, orientation)."""
    with Image.open(path) as im:
        orientation = fuji.Meta(im.getexif()).orientation
        icc = im.info.get("icc_profile")
        prof = _icc_transform(icc) if icc else None
        a = None
        if _ext(path) in ("png", "tif", "tiff"):
            b = cv2.imdecode(np.fromfile(path, np.uint8), cv2.IMREAD_UNCHANGED)
            if b is not None and b.dtype != np.uint8:
                if b.dtype not in (np.uint16, np.float32):
                    b = b.astype(np.float32)
                a = cv2.cvtColor(b, {(): cv2.COLOR_GRAY2RGB, (3,): cv2.COLOR_BGR2RGB, (4,): cv2.COLOR_BGRA2RGB}[b.shape[2:]])
        if a is None:  # a profile that is only a table, or CMYK, has no matrix
            a = np.asarray(_plain_rgb(im, icc if prof is None and im.mode != "L" else None))
    return a, prof, orientation


def _decode_image(path: str, level: str) -> np.ndarray:
    """JPEG, PNG, TIFF, WebP, HEIC -> linear work space; display white = 1.0."""
    a, prof, orientation = _open_image(path)
    m, curves = prof or (color.SRGB_TO_XYZ, [color.srgb_decode] * 3)
    mat = (color.XYZ_TO_WORK @ m).astype(np.float32)
    if a.dtype != np.float32:
        x = np.linspace(0, 1, 256 if a.dtype == np.uint8 else 65536, dtype=np.float32)
        luts = [curve(x).astype(np.float32) for curve in curves]
        same = all(np.array_equal(luts[0], q) for q in luts[1:])
    lin = np.empty(a.shape, np.float32)

    def job(y: int, end: int) -> None:
        b = a[y:end]
        if a.dtype == np.float32:
            v = b  # float files are linear by convention
        elif same:
            v = luts[0][b]
        else:
            v = np.stack([luts[c][b[:, :, c]] for c in range(3)], axis=2)
        lin[y:end] = cv2.transform(v, mat)
    _in_bands(job, len(a), 256)
    return _orient(_fit(lin, LEVELS[level]).astype(np.float16), orientation)


# ------------------------------------------------------------------ public: pixels
_warming: set[tuple[str, str]] = set()


def linear(path, level: str) -> np.ndarray:
    """HxWx3 float16, linear Rec.2020, oriented, read-only and shared. Safe to call from any thread."""
    if level not in LEVELS:
        raise ValueError(f"unknown level {level!r}")
    path = str(path)
    key = _key(path)
    name = f"{key}-{level}"
    with _foreground():
        if level == "small":
            return _cache.get(name, lambda: _fit(linear(path, "preview").astype(np.float32), LEVELS["small"]).astype(np.float16), store=False)
        if _is_raw(path):
            fn = _decode_preview if level == "preview" else _decode_full
            return _cache.get(name, lambda: fn(path, key))
        return _cache.get(name, lambda: _decode_image(path, level), store=level != "full")


def ready(path, level: str) -> bool:
    """Whether linear() would answer without decoding. Starts the decode in the background when it would not."""
    path = str(path)
    key = _key(path)
    if _cache.has(f"{key}-{level}"):
        return True

    def work() -> None:
        try:
            linear(path, level)
        except Exception as e:  # shown when someone waits for it
            log.info("decoding %s ahead of time failed: %s", path, e)
        finally:
            _warming.discard((key, level))
    if (key, level) not in _warming:
        _warming.add((key, level))
        threading.Thread(target=work, name="warm", daemon=True).start()
    return False


# ------------------------------------------------------------------ public: metadata
def _meta_of(path: str) -> fuji.Meta:
    """load_meta, with Pillow's help for picture formats it doesn't read."""
    m = fuji.load_meta(path)
    if not _is_raw(path) and not (m.jpeg_size and m.ifd0):
        with Image.open(path) as im:
            m.jpeg_size = im.size
            if not m.ifd0 and (b := im.info.get("exif")):
                with suppress(Exception):
                    fuji._read_exif(m, b.removeprefix(b"Exif\0\0"), 0)
                m.exif_block = None
    return m


def read_meta(path) -> dict:
    """Photo fields for import. Headers only, about a millisecond for a RAF."""
    path = str(path)
    m, raw = _meta_of(path), _is_raw(path)
    size, turn = m.jpeg_size, m.orientation
    if fr := _raf_frame(m):
        size = fr[0][3], fr[0][2]
    elif raw:
        with rawpy.imread(path) as r:
            f, o = _libraw_frame(r.sizes), getattr(r, "other", None)  # rawpy for Intel Macs has no `other`
            size, turn = (f[3], f[2]), _FLIP.get(r.sizes.flip, 1)
            if not m.ifd0:
                m.exif.update({k: v for k, n in ((0x8827, "iso_speed"), (0x829A, "shutter"), (0x829D, "aperture"), (0x920A, "focal_len"))
                               if (v := getattr(o, n, None))})
    size = _oriented_size(*size, turn)
    return {"width": size[0], "height": size[1], "isRaw": raw, **fuji.photo_fields(m)}


# ------------------------------------------------------------------ public: embedded JPEG
def _camera_jpeg(path: str, m: fuji.Meta) -> tuple[bytes, fuji.Meta]:
    """Untouched bytes of the largest JPEG the camera stored in a RAW file, and the tags inside it. Empty when there is none."""
    b = b""
    if m.jpeg:
        with open(path, "rb") as f:
            f.seek(m.jpeg[0])
            b = f.read(m.jpeg[1])
    else:
        with suppress(Exception), rawpy.imread(path) as r:
            t = r.extract_thumb()
            if t.format == rawpy.ThumbFormat.JPEG:
                b = bytes(t.data)
    return b, fuji.parse(b)


def _imdecode_scaled(b: bytes, long_edge: int | None, size: tuple[int, int] | None) -> np.ndarray | None:
    """BGR, unrotated, using the JPEG decoder's fast downscaling where it stays above long_edge."""
    if not b:
        return None
    reduced = ((8, cv2.IMREAD_REDUCED_COLOR_8), (4, cv2.IMREAD_REDUCED_COLOR_4), (2, cv2.IMREAD_REDUCED_COLOR_2))
    flag = next((f for d, f in reduced if long_edge and size and max(size) // d >= long_edge), cv2.IMREAD_COLOR)
    a = cv2.imdecode(np.frombuffer(b, np.uint8), flag | cv2.IMREAD_IGNORE_ORIENTATION)
    return None if a is None else _fit(a, long_edge)


def _encode_jpeg(bgr: np.ndarray) -> bytes:
    ok, b = cv2.imencode(".jpg", bgr, [cv2.IMWRITE_JPEG_QUALITY, 90])
    if not ok:
        raise ValueError("could not make a preview picture")
    return b.tobytes()


def _is_adobe_rgb(m: fuji.Meta, path: str) -> bool:
    return m.exif.get(0xA001) == 0xFFFF and (m.is_raf or os.path.basename(path).startswith("_"))


def _srgb_bgr(linear_rgb: np.ndarray, to_xyz: np.ndarray) -> np.ndarray:
    v = cv2.transform(linear_rgb, (np.linalg.inv(color.SRGB_TO_XYZ) @ to_xyz).astype(np.float32))
    return (color.srgb_encode(np.clip(v, 0, 1)) * 255 + 0.5).astype(np.uint8)[:, :, ::-1]


def embedded_jpeg(path, long_edge: int | None) -> bytes:
    """Oriented sRGB JPEG of the photo as the camera drew it, no larger than long_edge."""
    path = str(path)
    if _is_raw(path):
        m = fuji.load_meta(path)
        b, jm = _camera_jpeg(path, m)
        o = (jm if 0x0112 in jm.ifd0 else m).orientation  # the preview inside a DNG, NEF or CR3 may have its own
        adobe = _is_adobe_rgb(m, path)
        if o == 1 and not adobe and jm.jpeg_size and (not long_edge or max(jm.jpeg_size) <= long_edge):
            return b
        a = _imdecode_scaled(b, long_edge, jm.jpeg_size)
        if a is not None:
            if adobe:
                a = _srgb_bgr((BYTES ** 2.19921875)[a[:, :, ::-1]], color.ADOBE_TO_XYZ)
            return _encode_jpeg(_orient(a, o))
        return _quick_render(path, long_edge)
    with Image.open(path) as im:
        icc = im.info.get("icc_profile")
        if im.format == "JPEG" and long_edge:
            im.draft("RGB", (long_edge, long_edge))
        if long_edge and max(im.size) > long_edge:
            im.thumbnail((long_edge, long_edge), Image.Resampling.LANCZOS, reducing_gap=2.0)
        if im.mode[0] in "IF":  # more than 8 bits
            return _quick_render(path, long_edge)
        im = ImageOps.exif_transpose(im)
        out = io.BytesIO()
        _plain_rgb(im, icc).save(out, "JPEG", quality=90)
        return out.getvalue()


def _quick_render(path: str, long_edge: int | None) -> bytes:
    """Plain rendering for files without an embedded picture."""
    a = _fit(linear(path, "small" if long_edge and long_edge <= 1024 else "preview").astype(np.float32), long_edge)
    if _is_raw(path):
        y = a @ color.WORK_LUMA
        g = 0.18 / max(float(np.exp(np.log(np.maximum(y, 1e-4)).mean())), 1e-3)
        a = a * min(max(g, 0.7), 8.0)
        a = np.where(a > 0.6, 0.6 + 0.4 * (1 - np.exp(-(a - 0.6) / 0.4)), a)
    return _encode_jpeg(_srgb_bgr(a, color.WORK_TO_XYZ))


# ------------------------------------------------------------------ public: PhotoInfo
def _warp_like_camera(a: np.ndarray, lens: dict | None) -> np.ndarray:
    """Applies the lens profile (distortion and vignetting) to a small image, for comparison with the camera JPEG."""
    if not lens:
        return a
    h, w = a.shape[:2]
    y, x = np.mgrid[0:h, 0:w].astype(np.float32)
    cx, cy = (w - 1) / 2, (h - 1) / 2
    r = np.hypot(x - cx, y - cy) / (math.hypot(w, h) / 2)
    f, g = (np.interp(r, lens["knots"], lens[k]).astype(np.float32) for k in ("distortion", "vignetting"))
    b = cv2.remap(a, cx + (x - cx) * f, cy + (y - cy) * f, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
    return b * g[:, :, None]


TONE_CURVE_LIFT = 0.25  # typical extra brightness of the camera's own tone curve at middle grey, beyond the recorded bias


def _baseline_ev(small: np.ndarray, jpeg: np.ndarray, lens: dict | None, prior: float | None, adobe: bool) -> float:
    """EV that makes the linear data as bright as the camera JPEG around middle grey.

    Film simulations and tone settings bend shadows and highlights but keep middle grey close to where it was, so only the
    pixels the camera drew near 18 % count, compared after blurring (which also hides small misalignments). Extended dynamic
    range modes need nothing special: their darker raw data simply measures as a larger gain. Photos with little middle grey
    lean on `prior`, from the exposure bias the camera recorded.
    """
    h, w = jpeg.shape[:2]
    j = (BYTES ** 2.2 if adobe else color.srgb_decode(BYTES))[jpeg]
    yj = j @ np.array([0.0722, 0.7152, 0.2126], np.float32)   # BGR
    ys = _warp_like_camera(cv2.resize(small, (w, h), interpolation=cv2.INTER_AREA), lens) @ color.WORK_LUMA
    b = max(2, w // 40)
    yj, ys = (cv2.GaussianBlur(v, (0, 0), max(w, h) / 160)[b:-b, b:-b].ravel() for v in (yj, ys))
    ok = (yj > 0.02) & (yj < 0.6) & (ys > 5e-4)
    if ok.sum() < 50:
        return round(prior or 0.0, 3)
    ev = np.log2(yj[ok] / ys[ok])
    wt = np.exp(-0.5 * (np.log2(yj[ok] / 0.18) / 0.6) ** 2)
    o = np.argsort(ev)
    c = np.cumsum(wt[o])
    est = float(ev[o][np.searchsorted(c, c[-1] / 2)])
    if prior is not None:
        est = min(max(est, prior - 1.25), prior + 1.25)
        trust = min(1.0, float(wt.sum()) / (0.02 * len(yj)))  # 2 % of the frame near middle grey is plenty
        est = trust * est + (1 - trust) * prior
    return round(min(max(est, -2.0), 5.0), 3)


def _auto_neutral(rgb: np.ndarray) -> np.ndarray:
    """RGB of the scene's neutral in a balanced linear space: pixels that are already near grey vote, repeatedly."""
    p = cv2.resize(rgb, [min(192, n) for n in rgb.shape[1::-1]], interpolation=cv2.INTER_AREA).reshape(-1, 3)
    p = p[(p > 1e-4).all(axis=1) & (p.max(axis=1) < 0.95)]
    if len(p) < 200:
        return np.ones(3)
    lum = p[:, 1]
    p = p[lum > np.quantile(lum, 0.15)]
    lr, lb = np.log(p[:, 0] / p[:, 1]), np.log(p[:, 2] / p[:, 1])
    wl = np.sqrt(p[:, 1])
    cr = cb = 0.0
    for sig in (0.35, 0.3, 0.25, 0.2, 0.17, 0.15, 0.15, 0.15):
        w = wl * np.exp(-((lr - cr) ** 2 + (lb - cb) ** 2) / (2 * sig * sig))
        t = w.sum()
        if t < 0.02 * wl.sum():
            break
        cr, cb = float((w * lr).sum() / t), float((w * lb).sum() / t)
    cr, cb = (min(max(v * 0.85, -0.5), 0.5) for v in (cr, cb))
    # Light varies along blue-amber. A strong green-magenta shift against the camera's own reading is nearly always the
    # subject (leaves, lawns, berries), so that direction is only followed a little way.
    green = (cr + cb) / 2
    d = 0.04 * math.tanh(green / 0.04) - green
    return np.array([math.exp(cr + d), 1.0, math.exp(cb + d)])


def _noise_of_image(a: np.ndarray) -> float:
    y = a.astype(np.float32) @ color.WORK_LUMA
    n = 8
    h, w = y.shape[0] // n * n, y.shape[1] // n * n
    if h < 64 or w < 64:
        return 0.0
    y = y[:h, :w]
    d = cv2.filter2D(y, cv2.CV_32F, np.array([[1, -2, 1], [-2, 4, -2], [1, -2, 1]], np.float32) / 6)
    f = lambda v: v.reshape(h // n, n, w // n, n).mean(axis=(1, 3)).ravel()
    var, mean = f(d * d), f(y)
    ok = (mean > 0.02) & (mean < 0.8)
    return math.sqrt(float(np.quantile(var[ok] / mean[ok], 0.2)) * 0.18) if ok.sum() > 40 else 0.0


def photo_info(path) -> dict:
    """PhotoInfo without the id."""
    path = str(path)
    key = _key(path)

    def work() -> dict:
        m = _meta_of(path)
        with _foreground():
            i = _raw_info(path, key, m) if _is_raw(path) else _image_info(path, m)
        (temp, tint), (at, ai) = i.pop("asShot"), i.pop("autoWb")
        i.update(asShot={"temp": round(temp, 3), "tint": round(tint, 4)}, autoWb={"temp": round(at), "tint": round(ai, 1)},
                 noise=round(i["noise"], 6), exif=fuji.friendly_exif(m, i["width"], i["height"]))
        _cache.write_json(key + "-info2", i)
        return i
    info = _cache.read_json(key + "-info2") or _cache.once(key + "-info2", work)
    return {**info, "exif": dict(info["exif"])}


def _raw_info(path: str, key: str, m: fuji.Meta) -> dict:
    def camera_picture() -> np.ndarray | None:
        b, jm = _camera_jpeg(path, m)
        return _imdecode_scaled(b, 480, jm.jpeg_size)
    drawn = _bands.submit(camera_picture)  # while the photo itself is decoded
    f = _facts(path, key)
    small = linear(path, "small").astype(np.float32)
    o, w, h = f["orientation"], f["width"], f["height"]
    lens = None
    if fr := _raf_frame(m):
        (_, _, ch, cw), (fw, fh) = fr
        ratio = math.hypot(cw, ch) / math.hypot(fw, fh)
        if m.maker.get(0x104D) in (2, 4):  # 1.25x crop modes: the tables describe the whole sensor
            ratio /= 1.25
        lens = fuji.lens_profile(m, fw, fh, ratio)
    bias = fuji.raw_exposure_bias(m)
    prior = None if bias is None else TONE_CURVE_LIFT - bias
    ev = prior or 0.0
    j = drawn.result()
    if j is not None:
        j = _orient(j, o)
        if abs((j.shape[1] / j.shape[0]) / (w / h) - 1) < 0.03:
            ev = _baseline_ev(small, j, lens, prior, _is_adobe_rgb(m, path))
    xyz = np.array(f["xyzToCam"])
    c2w = color.cam_to_work(xyz)
    cam = cv2.transform(small, np.linalg.inv(c2w).astype(np.float32))
    return {
        "width": w, "height": h, "baselineEv": ev, "camToWork": c2w.ravel().tolist(), "xyzToCam": xyz.ravel().tolist(), "asShotMul": f["wb"],
        "asShot": color.mul_to_temp_tint(f["wb"], xyz), "autoWb": color.mul_to_temp_tint(f["wb"] / _auto_neutral(cam), xyz),
        "filmSimulation": fuji.film_simulation(m) or "standard", "dynamicRange": fuji.dynamic_range(m), "lens": lens, "noise": f["noise"],
    }


def _image_info(path: str, m: fuji.Meta) -> dict:
    w, h = _oriented_size(*m.jpeg_size, m.orientation)
    neutral = _auto_neutral(linear(path, "small").astype(np.float32))
    return {
        "width": w, "height": h, "baselineEv": 0.0, "camToWork": None, "xyzToCam": None, "asShotMul": None,
        "asShot": color.d65_temp_tint(), "autoWb": color.xyz_to_temp_tint(color.WORK_TO_XYZ @ neutral),
        "filmSimulation": "standard", "dynamicRange": None, "lens": None, "noise": _noise_of_image(linear(path, "preview")),
    }


# ------------------------------------------------------------------ public: prefetch and cache
_queue: deque[str] = deque(maxlen=64)
_queue_cv = threading.Condition()
_worker: threading.Thread | None = None


def prefetch(paths: list[str]) -> None:
    """Decode previews in the background, most recent request first. Waits while the user is waiting for something."""
    global _worker
    with _queue_cv:
        for p in reversed([str(p) for p in paths]):
            if p in _queue:
                _queue.remove(p)
            _queue.appendleft(p)
        if _worker is None:
            _worker = threading.Thread(target=_prefetch_loop, name="prefetch", daemon=True)
            _worker.start()
        _queue_cv.notify()


def _prefetch_loop() -> None:
    _local.background = True
    while True:
        with _queue_cv:
            _queue_cv.wait_for(lambda: _queue)
            p = _queue.popleft()
        with _front_cv:
            _front_cv.wait_for(lambda: _front == 0, timeout=30)
        try:
            linear(p, "preview")
            photo_info(p)
        except Exception as e:  # shown when the photo is opened
            log.info("prefetch of %s failed: %s", p, e)
        time.sleep(0.02)


def set_limits(disk_bytes: int) -> None:
    _cache.disk_limit = disk_bytes


cache_stats = _cache.stats
clear_cache = _cache.clear
