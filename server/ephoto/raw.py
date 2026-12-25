"""Decoding photos to linear Rec.2020 half floats, plus everything the engine needs to know about a file.

RAW pixels: as-shot white balance applied, sensor clip of green = 1.0, no exposure or lens correction, camera framing, oriented.
Levels: 'small' and 'preview' come from a half-size demosaic of the sensor data, 'full' from LibRaw's Markesteijn (X-Trans) or AHD (Bayer).
All three share black/white levels, matrix, framing and highlight reconstruction, so they agree in brightness and position.
"""
from __future__ import annotations

import base64
import ctypes
import glob
import hashlib
import io
import logging
import math
import os
import threading
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path

import cv2
import numpy as np
import rawpy
from numpy.lib.stride_tricks import sliding_window_view
from PIL import Image, ImageCms, ImageOps

from . import color, fuji
from .cache import PixelCache

log = logging.getLogger("ephoto")

LEVELS = {"small": 1024, "preview": 2560, "full": None}
RAW_EXTS = {"raf", "dng", "nef", "nrw", "cr2", "cr3", "crw", "arw", "sr2", "srf", "orf", "rw2", "pef", "raw", "rwl",
            "srw", "3fr", "fff", "iiq", "erf", "mrw", "x3f", "gpr", "mef", "mos", "kdc", "dcr"}
IMAGE_EXTS = {"jpg", "jpeg", "png", "tif", "tiff", "webp"}
try:
    import pillow_heif  # type: ignore

    pillow_heif.register_heif_opener()
    IMAGE_EXTS |= {"heic", "heif", "hif"}
except Exception:  # optional
    pass
Image.init()
if ".avif" in Image.registered_extensions():
    IMAGE_EXTS.add("avif")
Image.MAX_IMAGE_PIXELS = 700_000_000

DECODE_VERSION = 3  # bump when decoded pixels change: old cache files are then ignored
CPUS = os.cpu_count() or 4
_bands = ThreadPoolExecutor(min(8, CPUS), "band")
_cache = PixelCache()


def _ext(path) -> str:
    return os.path.splitext(str(path))[1].lower().lstrip(".")


def is_supported(path) -> bool:
    return _ext(path) in RAW_EXTS or _ext(path) in IMAGE_EXTS


def _is_raw(path) -> bool:
    return _ext(path) in RAW_EXTS


def _key(path) -> str:
    st = os.stat(path)
    s = f"{DECODE_VERSION}|{os.path.abspath(path)}|{st.st_size}|{st.st_mtime_ns}"
    return hashlib.sha1(s.encode("utf-8", "surrogatepass")).hexdigest()[:24]


def _single_thread_blas() -> None:
    """The half-size demosaic runs many small matrix products on its own threads. OpenBLAS starting its own threads for
    each of them is up to 20x slower on a busy machine, so tell the copy bundled with numpy to stay on the calling thread."""
    root = os.path.dirname(np.__file__)
    for pat in ("../numpy.libs/*openblas*", ".dylibs/*openblas*", "../numpy/.dylibs/*openblas*"):
        for p in glob.glob(os.path.join(root, pat)):
            try:
                lib = ctypes.CDLL(p)
            except OSError:
                continue
            for name in ("scipy_openblas_set_num_threads64_", "scipy_openblas_set_num_threads",
                         "openblas_set_num_threads64_", "openblas_set_num_threads"):
                fn = getattr(lib, name, None)
                if fn is not None:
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
def _level_size(w: int, h: int, level: str) -> tuple[int, int]:
    edge = LEVELS[level]
    if edge is None or max(w, h) <= edge:
        return w, h
    k = edge / max(w, h)
    return max(1, round(w * k)), max(1, round(h * k))


def _oriented_size(w: int, h: int, orientation: int) -> tuple[int, int]:
    return (h, w) if orientation >= 5 else (w, h)


def _orient(a: np.ndarray, orientation: int) -> np.ndarray:
    """Applies an EXIF orientation. Works on any 2/4-byte or 8-bit HxWxC array."""
    if orientation in (0, 1):
        return a
    dt = a.dtype
    v = a.view(np.uint16) if dt == np.float16 else a
    if orientation == 2:
        v = cv2.flip(v, 1)
    elif orientation == 3:
        v = cv2.rotate(v, cv2.ROTATE_180)
    elif orientation == 4:
        v = cv2.flip(v, 0)
    elif orientation == 5:
        v = cv2.transpose(v)
    elif orientation == 6:
        v = cv2.rotate(v, cv2.ROTATE_90_CLOCKWISE)
    elif orientation == 7:
        v = cv2.flip(cv2.transpose(v), -1)
    elif orientation == 8:
        v = cv2.rotate(v, cv2.ROTATE_90_COUNTERCLOCKWISE)
    return v.view(dt) if dt == np.float16 else v


def _raf_frame(m: fuji.Meta) -> tuple[tuple[int, int, int, int], tuple[int, int]] | None:
    """((top, left, height, width) in raw coordinates, (full width, full height)): the frame of the camera JPEG.
    Differs from the sensor crop when the photographer picked 16:9 or 1:1 in the camera."""
    c = fuji.raw_crop(m)
    if not c:
        return None
    t, l, h, w = c
    fw, fh = w, h
    if m.jpeg_size and min(m.jpeg_size) > 200:
        jw, jh = m.jpeg_size
        if abs((jw / jh) / (w / h) - 1) > 0.01:
            if jw / jh > w / h:
                nh = min(h, round(w * jh / jw / 2) * 2)
                t, h = t + (h - nh) // 2, nh
            else:
                nw = min(w, round(h * jw / jh / 2) * 2)
                l, w = l + (w - nw) // 2, nw
    return (t, l, h, w), (fw, fh)


def _libraw_frame(r: rawpy.RawPy) -> tuple[int, int, int, int]:
    s = r.sizes
    t, l, h, w = s.crop_top_margin, s.crop_left_margin, s.crop_height, s.crop_width
    ok = (w > 0 and h > 0 and w >= s.width * 0.6 and h >= s.height * 0.6
          and t >= s.top_margin and l >= s.left_margin
          and t + h <= s.top_margin + s.height and l + w <= s.left_margin + s.width)
    return (t, l, h, w) if ok else (s.top_margin, s.left_margin, s.height, s.width)


_FLIP = {0: 1, 3: 3, 5: 8, 6: 6}


# ------------------------------------------------------------------ camera colour
class _Raw:
    """An opened RAW file with the numbers needed to turn sensor values into work space."""

    def __init__(self, path: str, meta: fuji.Meta):
        self.path, self.meta = path, meta
        self.r = rawpy.imread(path)
        try:
            self._describe()
        except BaseException:
            self.r.close()
            raise

    def _describe(self) -> None:
        r = self.r
        fr = _raf_frame(self.meta) if self.meta.is_raf else None
        s = r.sizes
        inside = fr and fr[0][0] + fr[0][2] <= s.raw_height and fr[0][1] + fr[0][3] <= s.raw_width
        self.frame = fr[0] if inside else _libraw_frame(r)
        self.sensor = fr[1] if inside else (self.frame[3], self.frame[2])
        self.orientation = self.meta.orientation if self.meta.is_raf else _FLIP.get(s.flip, 1)

        wb = np.array(r.camera_whitebalance[:3], float)
        if not (np.isfinite(wb).all() and (wb > 0).all()):
            wb = np.array(r.daylight_whitebalance[:3], float)
        if not (np.isfinite(wb).all() and (wb > 0).all()):
            wb = np.ones(3)
        self.wb = wb / wb[1]
        x = np.array(r.rgb_xyz_matrix, float)[:3]
        if not np.isfinite(x).all() or abs(np.linalg.det(x)) < 1e-6:  # unknown camera or already-converted DNG
            x = np.linalg.inv(color.SRGB_TO_XYZ)
        self.xyz_to_cam = x
        self._find_pattern()
        self.cam_to_work = color.cam_to_work(x)

    def _find_pattern(self) -> None:
        """self.pattern: 6x6 colour ids at the visible origin, or None when the file is not a one-colour-per-pixel mosaic.
        self.trusted: False when LibRaw's own idea of an X-Trans pattern is wrong (it is for some 1.25x crop-mode files)."""
        r = self.r
        self.pattern, self.trusted = None, True
        if r.raw_type != rawpy.RawType.Flat or r.raw_pattern is None or r.num_colors != 3:
            return
        p = np.array(r.raw_pattern)
        tag = self.meta.raf.get(0x0131, b"")
        if len(tag) == 36 and sorted(tag) == [0] * 8 + [1] * 20 + [2] * 8:
            own = np.roll(np.frombuffer(tag, np.uint8)[::-1].reshape(6, 6), (-r.sizes.top_margin, -r.sizes.left_margin), (0, 1))
            self.trusted = bool(np.array_equal(p, own))
            p = own
        p[p == 3] = 1  # second green
        if p.shape == (6, 6):
            self.pattern = p
        elif p.shape == (2, 2) and sorted(p.ravel()) == [0, 1, 1, 2]:
            self.pattern = np.tile(p, (3, 3))

    @property
    def size(self) -> tuple[int, int]:
        return self.frame[3], self.frame[2]

    def close(self) -> None:
        self.r.close()

    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.close()


def _demosaic_weights(pat: np.ndarray, gain: np.ndarray, black: np.ndarray, win: int, block: int):
    """Least-squares (kriging) weights that turn a window of mosaic samples into RGB pixels of block x block sensor pixels.

    Each output is the best linear estimate of the mean over its block from samples of the same colour, with weights that sum
    to one. The estimate is centred on the block for every phase of the mosaic, so there is no colour fringing or jitter.
    Returns (win², (6/block)²·3) weights, already scaled by `gain`, and the matching black offset.
    """
    m, n_out = (win - 6) // 2, 6 // block
    yy, xx = (a.ravel() for a in np.mgrid[-m:6 + m, -m:6 + m])
    col = pat[yy % 6, xx % 6]
    cov = lambda dy, dx: np.exp(-np.hypot(dy, dx) / 8.0)
    out = np.zeros((win * win, n_out ** 2 * 3))
    for c in range(3):
        i = np.nonzero(col == c)[0]
        n = len(i)
        a = np.ones((n + 1, n + 1))
        a[:n, :n] = cov(yy[i][:, None] - yy[i], xx[i][:, None] - xx[i]) + 0.003 * np.eye(n)
        a[n, n] = 0
        inv = np.linalg.inv(a)
        for q in range(n_out ** 2):
            oy, ox = divmod(q, n_out)
            k = sum(cov(yy[i] - (block * oy + u), xx[i] - (block * ox + v)) for u in range(block) for v in range(block)) / block ** 2
            out[i, q * 3 + c] = (inv @ np.r_[k, 1.0])[:n] * gain[c]
    return out.astype(np.float32), -(black[col] @ out).astype(np.float32)


def _demosaic(raw: _Raw, block: int = 2) -> np.ndarray:
    """White-balanced camera RGB, float32, unoriented, one pixel per block x block sensor pixels. Negative noise is kept.
    block=2 is the fast half-size decode; block=1 stands in for LibRaw where it misreads the mosaic."""
    r = raw.r
    s = r.sizes
    vis = r.raw_image_visible
    t, l = raw.frame[0] - s.top_margin, raw.frame[1] - s.left_margin
    h, w = raw.frame[2] // block * block, raw.frame[3] // block * block
    pat = np.roll(raw.pattern, (-(t % 6), -(l % 6)), (0, 1))
    black = np.array(r.black_level_per_channel, float)[:3]
    scale = 1.0 / (r.white_level - black[1])
    win, m, n_out = 8, 1, 6 // block
    cy, cx = -(-h // 6), -(-w // 6)
    wt, off = _demosaic_weights(pat, raw.wb * scale, black, win, block)

    # the frame plus one sample around it; outside the sensor, repeat values one mosaic period further in
    period = 2 if np.array_equal(pat, np.tile(pat[:2, :2], (3, 3))) else 6
    ys, xs = np.arange(-m, cy * 6 + m) + t, np.arange(-m, cx * 6 + m) + l

    def fold(i: np.ndarray, n: int) -> np.ndarray:
        i = i + -(np.minimum(i, 0) // period) * period
        over = np.maximum(i - (n - 1), 0)
        return i - -(-over // period) * period

    fy, fx = fold(ys, vis.shape[0]), fold(xs, vis.shape[1])
    inside = fx == xs
    x0, x1 = int(np.argmax(inside)), len(xs) - int(np.argmax(inside[::-1]))
    n = 8
    out = np.empty((cy * n_out, cx * n_out, 3), np.float32)

    def job(j: int) -> None:
        k = min(n, cy - j)
        rows = fy[j * 6:(j + k) * 6 + 2 * m]
        run_ = rows[-1] - rows[0] == len(rows) - 1
        if run_ and x0 == 0 and x1 == len(xs):
            pad = vis[rows[0]:rows[-1] + 1, xs[0]:xs[-1] + 1]
        else:
            src = vis[rows[0]:rows[-1] + 1] if run_ else vis[rows]
            pad = np.empty((len(rows), len(xs)), vis.dtype)
            pad[:, x0:x1] = src[:, xs[x0]:xs[x1 - 1] + 1]
            if x0:
                pad[:, :x0] = src[:, fx[:x0]]
            if x1 < len(xs):
                pad[:, x1:] = src[:, fx[x1:]]
        v = sliding_window_view(pad, (win, win))[::6, ::6]
        x = v.reshape(k * cx, win * win).astype(np.float32)
        y = x @ wt
        y += off
        out[j * n_out:(j + k) * n_out] = (y.reshape(k, cx, n_out, n_out, 3).transpose(0, 2, 1, 3, 4)
                                         .reshape(k * n_out, cx * n_out, 3))

    list(_bands.map(job, range(0, cy, n)))
    return out[:h // block, :w // block]


def _postprocess(raw: _Raw, half: bool) -> tuple[np.ndarray, float]:
    """LibRaw demosaic -> (uint16 white-balanced camera RGB in the frame, factor to green clip = 1)."""
    wb = [float(v) for v in raw.wb] + [1.0]
    r, s = raw.r, raw.r.sizes
    # X-Trans: PPG selects Markesteijn 1-pass, AHD 3-pass. They are hard to tell apart at 200 % and 1-pass takes under half the time.
    xtrans = r.raw_pattern is not None and r.raw_pattern.shape == (6, 6)
    fast = xtrans and os.environ.get("EPHOTO_DEMOSAIC") != "best"
    algo = rawpy.DemosaicAlgorithm.PPG if fast else rawpy.DemosaicAlgorithm.AHD
    img = r.postprocess(demosaic_algorithm=algo, half_size=half, user_wb=wb,
                        output_color=rawpy.ColorSpace.raw, output_bps=16, gamma=(1, 1), no_auto_bright=True,
                        adjust_maximum_thr=0.0,  # otherwise LibRaw rescales by the brightest pixel of each photo
                        highlight_mode=rawpy.HighlightMode.Ignore, user_flip=0)
    if img.ndim == 2:
        img = img[:, :, None]
    if img.shape[2] == 1:
        img = np.repeat(img, 3, axis=2)
    d = 2 if half else 1
    t, l = (raw.frame[0] - s.top_margin) // d, (raw.frame[1] - s.left_margin) // d
    h, w = raw.frame[2] // d, raw.frame[3] // d
    if t + h <= img.shape[0] and l + w <= img.shape[1]:
        img = img[t:t + h, l:l + w, :3]
    return img, max(wb[:3]) / 65535.0


# ------------------------------------------------------------------ highlights
def _clip_weight(px: np.ndarray, clip: np.ndarray) -> np.ndarray:
    """0 = channel is fine, 1 = channel has clipped, smooth in between."""
    lo, hi = (clip * 0.90).astype(np.float32), (clip * 0.985).astype(np.float32)
    w = np.clip((px - lo) / (hi - lo), 0, 1)
    return w * w * (3 - 2 * w)


def _colour_field(cam: np.ndarray, clip: np.ndarray) -> np.ndarray | None:
    """Small map of surface colour (channel shares, sum = 1) that carries the colour of unclipped pixels into clipped areas.
    Measured once on the half-size image and used for every level. None when nothing has clipped."""
    lo = (clip * 0.90).astype(np.float32)
    if not (cam.reshape(-1, 3).max(axis=0) >= lo).any():
        return None
    h, w = cam.shape[:2]
    gw, gh = max(8, min(200, w)), max(8, min(200, w) * h // w)
    a = cam[::2, ::2]
    bright = (a / clip.astype(np.float32)).max(axis=2)
    wt = np.where((a < lo).all(axis=2), np.clip(bright, 0, 1) ** 3, 0).astype(np.float32)  # near the clip point counts most
    share = np.maximum(a, 0)
    share /= np.maximum(share.sum(axis=2, keepdims=True), 1e-6)
    c = cv2.resize(share * wt[:, :, None], (gw, gh), interpolation=cv2.INTER_AREA)
    d = cv2.resize(wt, (gw, gh), interpolation=cv2.INTER_AREA)
    # pull-push: average downwards, then fill holes from the coarser levels
    levels = [(c, d)]
    while min(levels[-1][0].shape[:2]) > 3:
        levels.append((cv2.pyrDown(levels[-1][0]), cv2.pyrDown(levels[-1][1])))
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
    t = _clip_weight(px, clip)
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


def _pack(field: np.ndarray | None) -> dict | None:
    if field is None:
        return None
    return {"shape": list(field.shape), "data": base64.b64encode(field.astype(np.float16).tobytes()).decode()}


def _unpack(d: dict | None) -> np.ndarray | None:
    return None if d is None else np.frombuffer(base64.b64decode(d["data"]), np.float16).reshape(d["shape"]).astype(np.float32)


def _to_work(cam: np.ndarray, mat: np.ndarray) -> np.ndarray:
    """float32 camera RGB -> float16 work space, in bands."""
    m = mat.astype(np.float32)
    h = cam.shape[0]
    out = np.empty(cam.shape, np.float16)
    step = max(32, h // (CPUS * 4))

    def job(y: int) -> None:
        out[y:y + step] = cv2.transform(cam[y:y + step], m)
    list(_bands.map(job, range(0, h, step)))
    return out


# ------------------------------------------------------------------ RAW levels
def _noise_of_mosaic(raw: _Raw) -> float:
    """Std-dev of green at linear 0.18, from differences of neighbouring greens in the flattest parts of the frame."""
    r = raw.r
    big = np.tile(raw.pattern, (2, 2))
    pair = next(((y, x, dy, dx) for dy, dx in ((0, 1), (1, 1), (1, 0)) for y in range(6) for x in range(6)
                 if big[y, x] == 1 and big[y + dy, x + dx] == 1), None)
    if pair is None:
        return 0.0
    y, x, dy, dx = pair
    vis = r.raw_image_visible
    a, b = vis[y:-7:6, x:-7:6].astype(np.float32), vis[y + dy:, x + dx:][:-7:6, ::6].astype(np.float32)
    n = 12
    h, w = min(a.shape[0], b.shape[0]) // n * n, min(a.shape[1], b.shape[1]) // n * n
    if h < n * 4 or w < n * 4:
        return 0.0
    black = float(r.black_level_per_channel[1])
    k = 1.0 / (r.white_level - black)
    a, b = (a[:h, :w] - black) * k, (b[:h, :w] - black) * k
    blocks = lambda v: v.reshape(h // n, n, w // n, n).transpose(0, 2, 1, 3).reshape(-1, n * n)
    d, mean = blocks(a - b), blocks((a + b) * 0.5).mean(axis=1)
    d = d - d.mean(axis=1, keepdims=True)
    var = (d * d).mean(axis=1) / 2
    ok = (mean > 0.004) & (mean < 0.85) & (var > 0)
    if ok.sum() < 40:
        return 0.0
    mean, var = mean[ok], var[ok]
    # shot noise: var / level is constant; textured blocks only push it up, so use a low quantile.
    # The 25 % quantile of a 144-sample variance is ~8 % below its mean.
    lit = mean > max(0.02, float(np.quantile(mean, 0.3)))
    g = float(np.quantile(var[lit] / mean[lit], 0.25)) / 0.92
    return math.sqrt(max(g, 0) * 0.18)


def _facts_of(raw: _Raw, noise: float, high: dict | None) -> dict:
    w, h = _oriented_size(*raw.size, raw.orientation)
    return {"width": w, "height": h, "noise": noise, "highlights": high, "wb": raw.wb.tolist(),
            "xyzToCam": raw.xyz_to_cam.tolist(), "orientation": raw.orientation}


def _clip_levels(raw: _Raw) -> np.ndarray:
    """Clip point per white-balanced channel. Some bodies saturate a little below the nominal white level."""
    r = raw.r
    black, white = float(r.black_level_per_channel[1]), float(r.white_level)
    top = 1.0
    if r.raw_type == rawpy.RawType.Flat:
        v = r.raw_image_visible[::3, ::5]
        mx = float(v.max())
        if mx < white and mx > 0.85 * white and (v >= mx - 2).mean() > 2e-4:
            top = (mx - black) / (white - black)
    return raw.wb * top


def _decode_preview(path: str, key: str) -> np.ndarray:
    meta = fuji.load_meta(path)
    with _preview_gate, _Raw(path, meta) as raw:
        r = raw.r
        clip = _clip_levels(raw)
        if raw.pattern is not None:
            r.raw_image_visible  # unpack before the threads start
            cam = _demosaic(raw)
            noise = _noise_of_mosaic(raw)
        else:
            img, k = _postprocess(raw, half=True)
            cam = img.astype(np.float32) * np.float32(k)
            noise = 0.0
        field = _colour_field(cam, clip)
        if field is not None:
            hh = cam.shape[0]
            step = max(32, hh // (CPUS * 3))
            list(_bands.map(lambda y: _rebuild_highlights(cam[y:y + step], clip, field, y, hh), range(0, hh, step)))
        w, h = _level_size(*raw.size, "preview")
        if (cam.shape[1], cam.shape[0]) != (w, h):
            cam = cv2.resize(cam, (w, h), interpolation=cv2.INTER_AREA if w < cam.shape[1] else cv2.INTER_CUBIC)
        _cache.write_json(key + "-facts", facts := _facts_of(raw, noise, _pack(field)))
        _remember_facts(key, facts)
        out = _orient(_to_work(cam, raw.cam_to_work), raw.orientation)
    return out


def _decode_full(path: str, key: str) -> np.ndarray:
    facts = _facts(path, key)
    meta = fuji.load_meta(path)
    with _full_gate, _Raw(path, meta) as raw:
        clip = _clip_levels(raw)
        if raw.trusted:
            img, k = _postprocess(raw, half=False)
        else:
            img, k = _demosaic(raw, block=1), 1.0
        raw.close()
        mat = raw.cam_to_work.astype(np.float32)
        h, w = img.shape[:2]
        out = np.empty((h, w, 3), np.float16)
        field = _unpack(facts["highlights"])
        step = 128

        def job(y: int) -> None:
            top, end = max(y - 1, 0), min(y + step + 1, h)
            cam = img[top:end].astype(np.float32)
            cam *= np.float32(k)
            # demosaicing errors show as single pixels of wrong colour: a median of the colour differences removes them
            g = cam[:, :, 1].copy()
            for c in (0, 2):
                cam[:, :, c] = cv2.medianBlur(cam[:, :, c] - g, 3) + g
            cam = np.ascontiguousarray(cam[y - top:y - top + min(step, h - y)])
            _rebuild_highlights(cam, clip, field, y, h)
            out[y:y + step] = cv2.transform(cam, mat)
        list(_bands.map(job, range(0, h, step)))
        del img
        return _orient(out, raw.orientation)


_facts_mem: dict[str, dict] = {}


def _remember_facts(key: str, f: dict) -> None:
    if len(_facts_mem) > 5000:
        _facts_mem.clear()
    _facts_mem[key] = f


def _facts(path: str, key: str) -> dict:
    """What the preview decode learned about the file; decodes the preview when that has not happened yet."""
    f = _facts_mem.get(key) or _cache.read_json(key + "-facts")
    if f is None:
        linear(path, "preview")
        f = _facts_mem.get(key)
        if f is None:  # pixels were cached but the facts file was lost
            _cache.once(key + "-redo", lambda: _decode_preview(path, key))
            f = _facts_mem[key]
    _remember_facts(key, f)
    return f


# ------------------------------------------------------------------ ordinary images
def _icc_transform(icc: bytes) -> tuple[np.ndarray, list] | None:
    """(RGB -> XYZ(D65) matrix, [curve, curve, curve]) of a matrix/TRC profile; None for anything else."""
    import struct
    try:
        if icc[16:20] != b"RGB " or icc[36:40] != b"acsp":
            return None
        tags = {}
        for i in range(struct.unpack_from(">I", icc, 128)[0]):
            sig, off, sz = struct.unpack_from(">4sII", icc, 132 + 12 * i)
            tags[sig] = icc[off:off + sz]
        if b"A2B0" in tags and b"rXYZ" not in tags:
            return None
        cols = [[v / 65536 for v in struct.unpack_from(">3i", tags[t], 8)] for t in (b"rXYZ", b"gXYZ", b"bXYZ")]
        curves = []
        for t in (b"rTRC", b"gTRC", b"bTRC"):
            d = tags[t]
            if d[:4] == b"curv":
                n = struct.unpack_from(">I", d, 8)[0]
                if n == 0:
                    curves.append(("gamma", 1.0))
                elif n == 1:
                    curves.append(("gamma", struct.unpack_from(">H", d, 12)[0] / 256))
                else:
                    curves.append(("table", np.frombuffer(d, ">u2", n, 12).astype(np.float32) / 65535))
            elif d[:4] == b"para":
                kind = struct.unpack_from(">H", d, 8)[0]
                cnt = (1, 3, 4, 5, 7)[kind]
                curves.append(("para", (kind, [v / 65536 for v in struct.unpack_from(f">{cnt}i", d, 12)])))
            else:
                return None
    except (KeyError, IndexError, struct.error, ValueError):
        return None
    m = np.array(cols).T
    m = color.bradford((0.9642, 1.0, 0.8249), (0.3127 / 0.3290, 1.0, 0.3583 / 0.3290)) @ m
    return m, curves


def _curve_lut(curve, n: int) -> np.ndarray:
    x = np.linspace(0, 1, n, dtype=np.float32)
    kind, p = curve
    if kind == "gamma":
        return x ** p
    if kind == "table":
        return np.interp(x, np.linspace(0, 1, len(p)), p).astype(np.float32)
    k, v = p
    g, a, b, c, d, e, f = (v + [0] * 7)[:7] if k else (v[0], 1, 0, 0, -1, 0, 0)
    if k == 1:
        c, d, e, f = 0, -b / a, 0, 0
    elif k == 2:
        c, d, e, f = 0, -b / a, v[3], v[3]
    elif k == 3:
        e = f = 0
    return np.where(x >= d, np.maximum(a * x + b, 0) ** g + e, c * x + f).astype(np.float32)


def _open_image(path: str) -> tuple[np.ndarray, np.ndarray, int]:
    """(encoded HxWx3 uint8/uint16/float32, XYZ matrix+curves as LUT, orientation)."""
    with Image.open(path) as im:
        orientation = im.getexif().get(0x0112, 1)
        icc = im.info.get("icc_profile")
        prof = _icc_transform(icc) if icc else None
        a = None
        if _ext(path) in ("png", "tif", "tiff"):
            b = cv2.imdecode(np.fromfile(path, np.uint8), cv2.IMREAD_UNCHANGED)
            if b is not None and b.dtype != np.uint8:
                if b.dtype not in (np.uint16, np.float32):
                    b = b.astype(np.float32)
                a = cv2.cvtColor(b, {2: cv2.COLOR_GRAY2RGB, 3: cv2.COLOR_BGR2RGB, 4: cv2.COLOR_BGRA2RGB}[2 if b.ndim == 2 else b.shape[2]])
                tags = getattr(im, "tag_v2", None)
                if tags is None or tags.get(0x0112, 1) == 1:
                    pass
        if a is None:
            if icc and prof is None and im.mode != "L":  # table-based or CMYK profile: let the colour engine map it to sRGB
                try:
                    im = ImageCms.profileToProfile(im, ImageCms.ImageCmsProfile(io.BytesIO(icc)),
                                                   ImageCms.createProfile("sRGB"), outputMode="RGB")
                except (ImageCms.PyCMSError, OSError):
                    pass
            if im.mode in ("RGBA", "LA", "PA") or "transparency" in im.info:
                im = im.convert("RGBA")
                bg = Image.new("RGBA", im.size, "white")
                im = Image.alpha_composite(bg, im)
            a = np.asarray(im.convert("RGB"))
    return a, prof, orientation if isinstance(orientation, int) and 1 <= orientation <= 8 else 1


def _decode_image(path: str, level: str) -> np.ndarray:
    """JPEG, PNG, TIFF, WebP, HEIC -> linear work space; display white = 1.0."""
    a, prof, orientation = _open_image(path)
    m, curves = prof or (color.SRGB_TO_XYZ, None)
    mat = (color.XYZ_TO_WORK @ m).astype(np.float32)
    w, h = _level_size(a.shape[1], a.shape[0], level)
    n = 256 if a.dtype == np.uint8 else 65536
    if a.dtype != np.float32:
        x = np.linspace(0, 1, n)
        luts = [color.srgb_decode(x).astype(np.float32)] * 3 if curves is None else [_curve_lut(c, n) for c in curves]
        same = all(np.array_equal(luts[0], q) for q in luts[1:])
    step = 256
    lin = np.empty(a.shape, np.float32)

    def job(y: int) -> None:
        b = a[y:y + step]
        if a.dtype == np.float32:
            v = b if curves is None else b  # float files are linear by convention
        elif same:
            v = luts[0][b]
        else:
            v = np.stack([luts[c][b[:, :, c]] for c in range(3)], axis=2)
        lin[y:y + step] = cv2.transform(np.ascontiguousarray(v), mat)
    list(_bands.map(job, range(0, a.shape[0], step)))
    if (w, h) != (a.shape[1], a.shape[0]):
        lin = cv2.resize(lin, (w, h), interpolation=cv2.INTER_AREA)
    return _orient(lin.astype(np.float16), orientation)


# ------------------------------------------------------------------ public: pixels
_warming: set[tuple[str, str]] = set()


def linear(path, level: str) -> np.ndarray:
    """HxWx3 float16, linear Rec.2020, oriented, read-only and shared. Safe to call from any thread."""
    if level not in LEVELS:
        raise ValueError(f"unknown level {level!r}")
    path = str(path)
    key = _key(path)
    a = _cache.peek(f"{key}-{level}")
    if a is not None:
        return a
    with _foreground():
        if level == "small":
            return _cache.get(f"{key}-small", lambda: _shrink(linear(path, "preview")), store=False)
        if _is_raw(path):
            fn = _decode_preview if level == "preview" else _decode_full
            return _cache.get(f"{key}-{level}", lambda: fn(path, key))
        return _cache.get(f"{key}-{level}", lambda: _decode_image(path, level), store=level != "full")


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


def _shrink(a: np.ndarray) -> np.ndarray:
    w, h = _level_size(a.shape[1], a.shape[0], "small")
    if (w, h) == (a.shape[1], a.shape[0]):
        return a
    return cv2.resize(a.astype(np.float32), (w, h), interpolation=cv2.INTER_AREA).astype(np.float16)


# ------------------------------------------------------------------ public: metadata
def read_meta(path) -> dict:
    """Photo fields for import. Headers only, about a millisecond for a RAF."""
    path = str(path)
    m = fuji.load_meta(path)
    raw = _is_raw(path)
    size = None
    if m.is_raf and (fr := _raf_frame(m)):
        size = _oriented_size(fr[0][3], fr[0][2], m.orientation)
    elif raw:
        with rawpy.imread(path) as r:
            f = _libraw_frame(r)
            size = _oriented_size(f[3], f[2], _FLIP.get(r.sizes.flip, 1))
            if not m.ifd0:
                o = r.other
                m.exif.update({k: v for k, v in ((0x8827, getattr(o, "iso_speed", None)), (0x829A, getattr(o, "shutter", None)),
                                                 (0x829D, getattr(o, "aperture", None)), (0x920A, getattr(o, "focal_len", None))) if v})
    else:
        if m.jpeg_size and m.ifd0:
            size = _oriented_size(*m.jpeg_size, m.orientation)
        else:
            with Image.open(path) as im:
                if not m.ifd0:
                    _exif_from_pillow(m, im)
                size = _oriented_size(*im.size, m.orientation)
    return {"width": size[0], "height": size[1], "isRaw": raw, **fuji.photo_fields(m)}


def _exif_from_pillow(m: fuji.Meta, im: Image.Image) -> None:
    b = im.info.get("exif")
    if b:
        b = b[6:] if b[:6] == b"Exif\0\0" else b
        try:
            fuji._read_exif(m, b, 0)
        except Exception:
            pass
        m.exif_block = None


def _meta_any(path: str) -> fuji.Meta:
    m = fuji.load_meta(path)
    if not m.ifd0 and not _is_raw(path):
        try:
            with Image.open(path) as im:
                _exif_from_pillow(m, im)
        except OSError:
            pass
    return m


# ------------------------------------------------------------------ public: embedded JPEG
def _camera_jpeg(path: str, m: fuji.Meta) -> bytes | None:
    """Untouched bytes of the largest JPEG the camera stored in a RAW file."""
    if m.jpeg:
        with open(path, "rb") as f:
            f.seek(m.jpeg[0])
            return f.read(m.jpeg[1])
    try:
        with rawpy.imread(path) as r:
            t = r.extract_thumb()
            return bytes(t.data) if t.format == rawpy.ThumbFormat.JPEG else None
    except Exception:  # no usable preview inside
        return None


def _imdecode_scaled(b: bytes, long_edge: int | None, size: tuple[int, int] | None) -> np.ndarray | None:
    """BGR, unrotated, using the JPEG decoder's fast downscaling where it stays above long_edge."""
    flag = cv2.IMREAD_COLOR
    if long_edge and size:
        for d, f in ((8, cv2.IMREAD_REDUCED_COLOR_8), (4, cv2.IMREAD_REDUCED_COLOR_4), (2, cv2.IMREAD_REDUCED_COLOR_2)):
            if max(size) // d >= long_edge:
                flag = f
                break
    a = cv2.imdecode(np.frombuffer(b, np.uint8), flag | cv2.IMREAD_IGNORE_ORIENTATION)
    if a is not None and long_edge and max(a.shape[:2]) > long_edge:
        k = long_edge / max(a.shape[:2])
        a = cv2.resize(a, (max(1, round(a.shape[1] * k)), max(1, round(a.shape[0] * k))), interpolation=cv2.INTER_AREA)
    return a


def _encode_jpeg(bgr: np.ndarray, quality: int = 90) -> bytes:
    ok, b = cv2.imencode(".jpg", bgr, [cv2.IMWRITE_JPEG_QUALITY, quality])
    if not ok:
        raise ValueError("could not make a preview picture")
    return b.tobytes()


def _is_adobe_rgb(m: fuji.Meta, path: str) -> bool:
    return m.exif.get(0xA001) == 0xFFFF and (m.is_raf or os.path.basename(path).startswith("_"))


def _adobe_to_srgb(bgr: np.ndarray) -> np.ndarray:
    lin = (np.arange(256, dtype=np.float32) / 255) ** 2.19921875
    v = cv2.transform(lin[bgr[:, :, ::-1]], (np.linalg.inv(color.SRGB_TO_XYZ) @ color.ADOBE_TO_XYZ).astype(np.float32))
    return (color.srgb_encode(np.clip(v, 0, 1)) * 255 + 0.5).astype(np.uint8)[:, :, ::-1]


def embedded_jpeg(path, long_edge: int | None) -> bytes:
    """Oriented sRGB JPEG of the photo as the camera drew it, no larger than long_edge."""
    path = str(path)
    if _is_raw(path):
        m = fuji.load_meta(path)
        b = _camera_jpeg(path, m)
        if b:
            jm = m
            if not m.is_raf:
                jm = fuji.Meta()
                fuji._walk_jpeg(jm, b, 0, len(b))
                # the preview inside a DNG/NEF/CR3 may lack its own orientation; the RAW file's then applies
                o = jm.orientation if 0x0112 in jm.ifd0 else m.orientation
            else:
                o = m.orientation
            adobe = _is_adobe_rgb(m, path)
            if o == 1 and not adobe and jm.jpeg_size and (not long_edge or max(jm.jpeg_size) <= long_edge):
                return b
            a = _imdecode_scaled(b, long_edge, jm.jpeg_size)
            if a is not None:
                return _encode_jpeg(_orient(_adobe_to_srgb(a) if adobe else a, o))
        return _quick_render(path, long_edge)
    with Image.open(path) as im:
        icc = im.info.get("icc_profile")
        if im.format == "JPEG" and long_edge:
            im.draft("RGB", (long_edge, long_edge))
        if long_edge and max(im.size) > long_edge:
            im.thumbnail((long_edge, long_edge), Image.Resampling.LANCZOS, reducing_gap=2.0)
        if im.mode.startswith("I;16") or im.mode in ("I", "F"):
            return _quick_render(path, long_edge)
        im = ImageOps.exif_transpose(im)
        if icc:
            try:
                im = ImageCms.profileToProfile(im, ImageCms.ImageCmsProfile(io.BytesIO(icc)),
                                               ImageCms.createProfile("sRGB"), outputMode="RGB")
            except (ImageCms.PyCMSError, OSError, ValueError):
                pass
        if im.mode in ("RGBA", "LA", "PA") or "transparency" in im.info:
            im = im.convert("RGBA")
            im = Image.alpha_composite(Image.new("RGBA", im.size, "white"), im)
        out = io.BytesIO()
        im.convert("RGB").save(out, "JPEG", quality=90)
        return out.getvalue()


def _quick_render(path: str, long_edge: int | None) -> bytes:
    """Plain rendering for files without an embedded picture."""
    a = linear(path, "small" if long_edge and long_edge <= 1024 else "preview").astype(np.float32)
    if long_edge and max(a.shape[:2]) > long_edge:
        k = long_edge / max(a.shape[:2])
        a = cv2.resize(a, (round(a.shape[1] * k), round(a.shape[0] * k)), interpolation=cv2.INTER_AREA)
    if _is_raw(path):
        y = a @ color.WORK_LUMA.astype(np.float32)
        g = 0.18 / max(float(np.exp(np.log(np.maximum(y, 1e-4)).mean())), 1e-3)
        a = a * min(max(g, 0.7), 8.0)
        a = np.where(a > 0.6, 0.6 + 0.4 * (1 - np.exp(-(a - 0.6) / 0.4)), a)
    v = cv2.transform(a, (np.linalg.inv(color.SRGB_TO_XYZ) @ color.WORK_TO_XYZ).astype(np.float32))
    return _encode_jpeg((color.srgb_encode(np.clip(v, 0, 1)) * 255 + 0.5).astype(np.uint8)[:, :, ::-1])


# ------------------------------------------------------------------ public: PhotoInfo
def _warp_like_camera(a: np.ndarray, lens: dict | None) -> np.ndarray:
    """Applies the lens profile (distortion and vignetting) to a small image, for comparison with the camera JPEG."""
    if not lens:
        return a
    h, w = a.shape[:2]
    y, x = np.mgrid[0:h, 0:w].astype(np.float32)
    cx, cy = (w - 1) / 2, (h - 1) / 2
    r = np.hypot(x - cx, y - cy) / (math.hypot(w, h) / 2)
    f = np.interp(r, lens["knots"], lens["distortion"]).astype(np.float32)
    g = np.interp(r, lens["knots"], lens["vignetting"]).astype(np.float32)
    b = cv2.remap(a, cx + (x - cx) * f, cy + (y - cy) * f, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
    return b * (g if a.ndim == 2 else g[:, :, None])


TONE_CURVE_LIFT = 0.25  # typical extra brightness of the camera's own tone curve at middle grey, beyond the recorded bias


def _baseline_ev(small: np.ndarray, jpeg: np.ndarray, lens: dict | None, bias: float | None, adobe: bool) -> float:
    """EV that makes the linear data as bright as the camera JPEG around middle grey.

    Film simulations and tone settings bend shadows and highlights but keep middle grey close to where it was, so only the
    pixels the camera drew near 18 % count, compared after blurring (which also hides small misalignments). Extended dynamic
    range modes need nothing special: their darker raw data simply measures as a larger gain. Photos with little middle grey
    lean on the exposure bias the camera recorded.
    """
    prior = None if bias is None else TONE_CURVE_LIFT - bias
    h, w = jpeg.shape[:2]
    s = cv2.resize(small, (w, h), interpolation=cv2.INTER_AREA)
    s = _warp_like_camera(s, lens)
    j = ((np.arange(256, dtype=np.float32) / 255) ** 2.2 if adobe else color.srgb_decode(np.arange(256) / 255).astype(np.float32))[jpeg]
    yj = j @ np.array([0.0722, 0.7152, 0.2126], np.float32)   # BGR
    ys = s @ color.WORK_LUMA.astype(np.float32)
    sig = max(w, h) / 160
    yj, ys = cv2.GaussianBlur(yj, (0, 0), sig), cv2.GaussianBlur(ys, (0, 0), sig)
    b = max(2, w // 40)
    yj, ys = yj[b:-b, b:-b].ravel(), ys[b:-b, b:-b].ravel()
    ok = (yj > 0.02) & (yj < 0.6) & (ys > 5e-4)
    if ok.sum() < 50:
        return round(prior if prior is not None else 0.0, 3)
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
    p = cv2.resize(rgb, (min(192, rgb.shape[1]), min(192, rgb.shape[0])), interpolation=cv2.INTER_AREA).reshape(-1, 3)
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
    y = a.astype(np.float32) @ color.WORK_LUMA.astype(np.float32)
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
    cached = _info_mem.get(key) or _cache.read_json(key + "-info2")
    if cached is None:
        def work() -> dict:
            with _foreground():
                i = _raw_info(path, key) if _is_raw(path) else _image_info(path)
            _cache.write_json(key + "-info2", i)
            return i
        cached = _cache.once(key + "-info2", work)
    if len(_info_mem) > 5000:
        _info_mem.clear()
    _info_mem[key] = cached
    return {**cached, "exif": dict(cached["exif"])}


_info_mem: dict[str, dict] = {}


def _raw_info(path: str, key: str) -> dict:
    f = _facts(path, key)
    m = _meta_any(path)
    small = linear(path, "small").astype(np.float32)
    o, w, h = f["orientation"], f["width"], f["height"]
    lens = None
    if m.is_raf and (fr := _raf_frame(m)):
        (_, _, ch, cw), (fw, fh) = fr
        ratio = math.hypot(cw, ch) / math.hypot(fw, fh)
        if m.maker.get(0x104D) in (2, 4):  # 1.25x crop modes: the tables describe the whole sensor
            ratio /= 1.25
        lens = fuji.lens_profile(m, fw, fh, ratio)
    bias = fuji.raw_exposure_bias(m)
    ev = TONE_CURVE_LIFT - bias if bias is not None else 0.0
    b = _camera_jpeg(path, m)
    if b:
        jm = fuji.Meta()
        fuji._walk_jpeg(jm, b, 0, len(b))
        j = _imdecode_scaled(b, 480, jm.jpeg_size)
        if j is not None:
            j = _orient(j, o)
            if abs((j.shape[1] / j.shape[0]) / (w / h) - 1) < 0.03:
                ev = _baseline_ev(small, j, lens, bias, _is_adobe_rgb(m, path))
    xyz = np.array(f["xyzToCam"])
    c2w = color.cam_to_work(xyz)
    temp, tint = color.mul_to_temp_tint(f["wb"], xyz)
    cam = cv2.transform(small, np.linalg.inv(c2w).astype(np.float32))
    at, ai = color.mul_to_temp_tint(np.array(f["wb"]) / _auto_neutral(cam), xyz)
    flat = lambda a: [float(v) for v in np.asarray(a).ravel()]
    return {
        "width": w, "height": h, "baselineEv": ev,
        "asShot": {"temp": round(temp, 3), "tint": round(tint, 4)}, "autoWb": {"temp": round(at), "tint": round(ai, 1)},
        "camToWork": flat(c2w), "xyzToCam": flat(xyz), "asShotMul": flat(f["wb"]),
        "filmSimulation": fuji.film_simulation(m) or "standard", "dynamicRange": fuji.dynamic_range(m),
        "lens": lens, "noise": round(f["noise"], 6), "exif": fuji.friendly_exif(m, w, h),
    }


def _image_info(path: str) -> dict:
    meta = read_meta(path)
    m = _meta_any(path)
    a = linear(path, "small").astype(np.float32)
    temp, tint = color.d65_temp_tint()
    n = _auto_neutral(a)
    # the light that would make this neutral grey: undo the Bradford adaptation the engine applies
    d = np.array([0.3127 / 0.3290, 1.0, 0.3583 / 0.3290])
    lms = (color.BRADFORD @ d) * (color.BRADFORD @ color.WORK_TO_XYZ @ n) / (color.BRADFORD @ d)
    at, ai = color.xyz_to_temp_tint(np.linalg.solve(color.BRADFORD, lms))
    w, h = meta["width"], meta["height"]
    return {
        "width": w, "height": h, "baselineEv": 0.0,
        "asShot": {"temp": round(temp, 3), "tint": round(tint, 4)}, "autoWb": {"temp": round(at), "tint": round(ai, 1)},
        "camToWork": None, "xyzToCam": None, "asShotMul": None, "filmSimulation": "standard",
        "dynamicRange": None, "lens": None, "noise": round(_noise_of_image(linear(path, "preview")), 6),
        "exif": fuji.friendly_exif(m, w, h),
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
        if _worker is None or not _worker.is_alive():
            _worker = threading.Thread(target=_prefetch_loop, name="prefetch", daemon=True)
            _worker.start()
        _queue_cv.notify()


def _prefetch_loop() -> None:
    _local.background = True
    while True:
        with _queue_cv:
            while not _queue:
                _queue_cv.wait()
            p = _queue.popleft()
        with _front_cv:
            _front_cv.wait_for(lambda: _front == 0, timeout=30)
        try:
            linear(p, "preview")
            photo_info(p)
        except Exception as e:  # shown when the photo is opened
            log.info("prefetch of %s failed: %s", p, e)
        time.sleep(0.02)


def set_limits(memory_bytes: int | None = None, disk_bytes: int | None = None) -> None:
    if memory_bytes is not None:
        _cache.memory_limit = memory_bytes
    if disk_bytes is not None:
        _cache.disk_limit = disk_bytes


def cache_stats() -> dict:
    return _cache.stats()


def clear_cache() -> None:
    _facts_mem.clear()
    _info_mem.clear()
    _cache.clear()
