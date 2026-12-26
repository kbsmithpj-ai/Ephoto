"""Small image helpers shared by the retouch modules. numpy + cv2 only.

All matching and blending happens in a log2 encoding of linear Rec.2020 (stops above a small
offset), because that is close to how a strong tone curve will later reveal differences.
"""
import threading
from collections import OrderedDict

import cv2
import numpy as np

BIAS = 0.004  # linear offset: keeps the log finite and tames shadow noise
LUMA = np.array([0.2627, 0.6780, 0.0593], np.float32)  # Rec.2020
_TO_SRGB = np.array([[1.660491, -0.587641, -0.072850], [-0.124550, 1.132900, -0.008349], [-0.018151, -0.100579, 1.118730]], np.float32)

_g = np.arange(16384) / 16383
_TO8 = (np.where(_g <= 0.0031308, 12.92 * _g, 1.055 * _g ** (1 / 2.4) - 0.055) * 255 + 0.5).astype(np.uint8)


def enc(lin: np.ndarray) -> np.ndarray:
    x = np.asarray(lin, np.float32)
    y = cv2.log(np.maximum(x, -0.5 * BIAS) + BIAS)
    y *= 1.4426950408889634
    return y.reshape(x.shape)


def dec(e: np.ndarray) -> np.ndarray:
    return cv2.exp(e * 0.6931471805599453) - BIAS


def srgb8(lin: np.ndarray, ev: float) -> np.ndarray:
    """Linear Rec.2020 -> display sRGB u8, for the neural nets and Lab statistics."""
    x = np.maximum((lin * 2.0 ** ev) @ _TO_SRGB.T, 0)
    m = x.max(axis=2, keepdims=True)        # keep highlights (skies) from clipping flat
    x = x * np.where(m > 0.6, (0.6 + 0.4 * (1 - np.exp(-(m - 0.6) / 0.4))) / np.maximum(m, 1e-6), 1)
    return _TO8[(np.clip(x, 0, 1) * 16383 + 0.5).astype(np.uint16)]


def smoothstep(e0: float, e1: float, x):
    t = np.clip((x - e0) / (e1 - e0), 0, 1)
    return t * t * (3 - 2 * t)


def blur(x: np.ndarray, sigma: float) -> np.ndarray:
    if sigma < 0.3:
        return x
    return cv2.GaussianBlur(x, (0, 0), sigma)


def area(x: np.ndarray, w: int, h: int) -> np.ndarray:
    return cv2.resize(x, (w, h), interpolation=cv2.INTER_AREA)


def dilate(m: np.ndarray, n: int) -> np.ndarray:
    """Largest value within n x n cells; a yes/no mask stays one."""
    return cv2.dilate(m.astype(np.uint8) if m.dtype == bool else m, np.ones((n, n), np.uint8)).astype(m.dtype)


def erode(m: np.ndarray, n: int) -> np.ndarray:
    return ~dilate(~m, n)


def close(m: np.ndarray, n: int) -> np.ndarray:
    """Close holes and gaps narrower than a disc of n cells."""
    return cv2.morphologyEx(m, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (n, n)))


def bbox(m: np.ndarray):
    """(y0, y1, x0, x1) around the set cells of a mask, or None when there are none."""
    ys, xs = np.flatnonzero(m.any(1)), np.flatnonzero(m.any(0))
    return (int(ys[0]), int(ys[-1]) + 1, int(xs[0]), int(xs[-1]) + 1) if len(ys) else None


def cell_grain(rows: np.ndarray, k: int) -> np.ndarray:
    """Fine-grain energy per k x k cell from up to 3 sampled rows per cell (shape cells*n x width, log)."""
    hp = rows - 0.5 * (np.roll(rows, 1, 1) + np.roll(rows, -1, 1))
    w = rows.shape[1] // k
    return area((hp * hp)[:, :w * k], w, len(rows) // min(3, k))


def shrink(x: np.ndarray, k: int) -> np.ndarray:
    """Exact k x k box average; edge cells average what is there."""
    if k <= 1:
        return x
    h, w = x.shape[:2]
    ph, pw = -h % k, -w % k
    if ph or pw:
        x = cv2.copyMakeBorder(x, 0, ph, 0, pw, cv2.BORDER_REPLICATE)
    return area(x, x.shape[1] // k, x.shape[0] // k)


def weighted(x: np.ndarray, w: np.ndarray, least: float, average, *how) -> np.ndarray:
    """average(x, *how), with every cell counting by its weight."""
    return average(x * w[..., None], *how) / np.maximum(average(w, *how), least)[..., None]


def resize_long(a: np.ndarray, long_edge: int) -> np.ndarray:
    """Area downsample of a half-float image to a given long edge (never upsamples)."""
    h, w = a.shape[:2]
    s = long_edge / max(h, w)
    if s >= 1:
        return np.asarray(a, np.float32)
    k = max(1, int(1 / s / 1.5))
    step = 512 // k * k        # in bands, to keep memory low
    x = np.concatenate([shrink(np.asarray(a[y:y + step], np.float32), k) for y in range(0, h, step)])
    return area(x, max(1, round(w * s)), max(1, round(h * s)))


def guided(guide: np.ndarray, src: np.ndarray, radius: int, eps: float, sub: int) -> np.ndarray:
    """Colour guided filter (He et al.) with the coefficients solved on a grid `sub` times coarser."""
    h, w = src.shape
    size = max(1, w // sub), max(1, h // sub)
    n = 2 * max(1, radius // sub) + 1
    box = lambda x: cv2.blur(x, (n, n), borderType=cv2.BORDER_REFLECT)
    I, p = area(guide, *size), area(src, *size)
    mI, mp = box(I), box(p)
    b = [box(I[..., i] * p) - mI[..., i] * mp for i in range(3)]
    S = [box(I[..., i] * I[..., j]) - mI[..., i] * mI[..., j] + eps * (i == j) for i, j in ((0, 0), (0, 1), (0, 2), (1, 1), (1, 2), (2, 2))]
    # a field of symmetric 3 x 3 systems, by cofactors: several times faster than LAPACK
    k = 1 / np.maximum((S[0] + S[3] + S[5]) / 3, 1e-12)      # scale first, so float32 is plenty
    p, q, r, t, u, v = (c * k for c in S)
    x, y, z = (c * k for c in b)
    A, B, C = t * v - u * u, r * u - q * v, q * u - r * t
    D, E, F = p * v - r * r, q * r - p * u, p * t - q * q
    d = 1 / np.maximum(p * A + q * B + r * C, 1e-9)
    a = np.stack([(A * x + B * y + C * z) * d, (B * x + D * y + E * z) * d, (C * x + E * y + F * z) * d], -1)
    a, b = (cv2.resize(box(c), (w, h)) for c in (a, mp - (a * mI).sum(-1)))
    return (a * guide).sum(-1) + b


def neighbours(u: np.ndarray) -> np.ndarray:
    """Sum of the four neighbours; the edge repeats."""
    p = cv2.copyMakeBorder(u, 1, 1, 1, 1, cv2.BORDER_REPLICATE)
    return p[:-2, 1:-1] + p[2:, 1:-1] + p[1:-1, :-2] + p[1:-1, 2:]


def relax(u: np.ndarray, b: np.ndarray, d: np.ndarray, it: int) -> np.ndarray:
    """Red-black over-relaxation towards u = (its 4 neighbours + b) * d."""
    red = (np.indices(u.shape[:2]).sum(0) & 1).astype(np.float32)[..., None]
    for _ in range(it):
        for m in (red, 1 - red):
            u = u + m * 1.4 * ((neighbours(u) + b) * d - u)
    return u.astype(np.float32)


def membrane(value: np.ndarray, weight: np.ndarray, lam: float) -> np.ndarray:
    """Smoothest field that follows `value` where `weight` > 0 (screened Laplace, coarse to fine)."""
    h, w = weight.shape
    if min(h, w) > 12:
        half = w // 2, h // 2
        u = membrane(weighted(value, weight, 1e-6, area, *half), area(weight, *half), min(lam * 4, 12.0))
        u, it = cv2.resize(u, (w, h)), 14
    else:
        u = np.broadcast_to((value * weight[..., None]).sum((0, 1)) / max(float(weight.sum()), 1e-6), value.shape).astype(np.float32)
        it = 40
    lw = (lam * weight)[..., None]
    return relax(u, lw * value, 1 / (4 + lw), it)


def smooth_over(I: np.ndarray, hole: np.ndarray, weight: np.ndarray) -> np.ndarray:
    """Fill the hole smoothly from the cells that have a weight."""
    return np.where(hole[..., None], membrane(I * (weight[..., None] > 0), weight, 3.0), I).astype(np.float32)


def _lap(u: np.ndarray) -> np.ndarray:
    """5-point Laplacian with reflecting borders."""
    return cv2.Laplacian(u, cv2.CV_32F, ksize=1, borderType=cv2.BORDER_REPLICATE)


def soften(u: np.ndarray, value: np.ndarray, weight: np.ndarray, lam: float, reach: float, rhs=None) -> np.ndarray:
    """Turn a membrane into a thin plate under tension, so slope as well as value carries over the
    rim (a membrane alone leaves a crease there that a strong curve makes visible). `reach` is how
    many cells a slope is trusted for. Conjugate gradients from the membrane solution."""
    tau = 1.0 / max(reach, 1.0) ** 2
    lw = (lam * weight)[..., None]
    A = lambda x: lw * x + _lap(_lap(x) - tau * x)
    b = lw * value
    if rhs is not None:
        b = b + _lap(rhs) - tau * rhs
    r = b - A(u)
    p, rr = r, (r * r).sum((0, 1))
    stop = rr * 1e-5
    for _ in range(50):
        q = A(p)
        al = rr / np.maximum((p * q).sum((0, 1)), 1e-20)
        u = u + al * p
        r = r - al * q
        n = (r * r).sum((0, 1))
        if (n <= stop).all():
            break
        p, rr = r + (n / np.maximum(rr, 1e-20)) * p, n
    return u.astype(np.float32)


def area_weights(x0: int, x1: int, out0: int, out1: int, scale: float) -> np.ndarray:
    """Matrix averaging the input pixels x0..x1 into the output cells out0..out1, each `scale` input pixels wide."""
    x, a = np.arange(x0, x1), np.arange(out0, out1)[:, None] * scale
    return (np.maximum(np.minimum(a + scale, x + 1) - np.maximum(a, x), 0) / scale).astype(np.float32)


def vertex(a: float, b: float, c: float) -> float:
    """Where between -0.5 and 0.5 the parabola through three equally spaced values has its minimum; 0 when b is not the lowest."""
    if not (np.isfinite(a) and np.isfinite(c)) or b > min(a, c):
        return 0.0
    d = a - 2 * b + c
    return float(np.clip(0.5 * (a - c) / d, -0.5, 0.5)) if d > 1e-9 else 0.0


def _nbytes(v) -> int:
    """About how much memory a cached value holds."""
    return sum(map(_nbytes, v)) + 64 if isinstance(v, (list, tuple)) else getattr(v, "nbytes", 256)


class LRU:
    """Tiny thread-safe byte-bounded LRU."""
    every: list = []

    def __init__(self, max_bytes: int):
        self.max, self.size = max_bytes, 0
        self.d: OrderedDict = OrderedDict()
        self.lock = threading.Lock()
        self.gates: dict = {}
        LRU.every.append(self)

    def get(self, k):
        with self.lock:
            if k in self.d:
                self.d.move_to_end(k)
                return self.d[k][0]

    def put(self, k, v):
        with self.lock:
            n = _nbytes(v)
            self.size += n - self.d.pop(k, (None, 0))[1]
            self.d[k] = v, n
            while self.size > self.max and len(self.d) > 1:
                self.size -= self.d.popitem(last=False)[1][1]
        return v

    def once(self, k, make):
        """The cached value; make() runs once even when several threads ask together."""
        with self.lock:
            gate = self.gates.setdefault(k, threading.Lock())
        try:
            with gate:
                v = self.get(k)
                return self.put(k, make()) if v is None else v
        finally:
            with self.lock:
                self.gates.pop(k, None)

    def clear(self):
        with self.lock:
            self.d.clear()
            self.size = 0
