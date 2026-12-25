"""Small image helpers shared by the retouch modules. numpy + cv2 only.

All matching and blending happens in a log2 encoding of linear Rec.2020 (stops above a small
offset), because that is close to how a strong tone curve will later reveal differences.
"""
from __future__ import annotations

import threading
from collections import OrderedDict

import cv2
import numpy as np

BIAS = 0.004  # linear offset: keeps the log finite and tames shadow noise
LUMA = np.array([0.2627, 0.6780, 0.0593], np.float32)  # Rec.2020
_TO_SRGB = np.array([[1.660491, -0.587641, -0.072850], [-0.124550, 1.132900, -0.008349], [-0.018151, -0.100579, 1.118730]], np.float32)

_g = np.arange(16384) / 16383
_TO8 = (np.where(_g <= 0.0031308, 12.92 * _g, 1.055 * np.power(np.maximum(_g, 1e-9), 1 / 2.4) - 0.055) * 255 + 0.5).astype(np.uint8)


def enc(lin: np.ndarray) -> np.ndarray:
    x = np.asarray(lin, np.float32)
    y = cv2.log(np.maximum(x, np.float32(-0.5 * BIAS)) + np.float32(BIAS))
    y *= np.float32(1.4426950408889634)
    return y.reshape(x.shape)


def dec(e: np.ndarray) -> np.ndarray:
    e = np.asarray(e, np.float32)
    y = cv2.exp(e * np.float32(0.6931471805599453)).reshape(e.shape)
    y -= np.float32(BIAS)
    return y


def luma(rgb: np.ndarray) -> np.ndarray:
    return rgb @ LUMA


def srgb8(lin: np.ndarray, ev: float = 0.0, shoulder: bool = False) -> np.ndarray:
    """Linear Rec.2020 -> display sRGB u8, for the neural nets and Lab statistics."""
    x = np.maximum((np.asarray(lin, np.float32) * np.float32(2.0 ** ev)) @ _TO_SRGB.T, 0)
    if shoulder:  # keep highlights (skies) from clipping flat
        m = x.max(axis=2, keepdims=True)
        x = x * np.where(m > 0.6, (0.6 + 0.4 * (1 - np.exp(-(m - 0.6) / 0.4))) / np.maximum(m, 1e-6), 1)
    return _TO8[(np.clip(x, 0, 1) * 16383 + 0.5).astype(np.uint16)]


def smoothstep(e0: float, e1: float, x):
    t = np.clip((x - e0) / (e1 - e0 if e1 != e0 else 1e-6), 0, 1)
    return t * t * (3 - 2 * t)


def blur(x: np.ndarray, sigma: float) -> np.ndarray:
    if sigma < 0.3:
        return x
    return cv2.GaussianBlur(x, (0, 0), float(sigma), borderType=cv2.BORDER_REFLECT_101)


def cell_grain(rows: np.ndarray, k: int) -> np.ndarray:
    """Fine-grain energy per k x k cell from up to 3 sampled rows per cell (shape cells*n x width, log)."""
    n = min(3, k)
    hp = rows - 0.5 * (np.roll(rows, 1, 1) + np.roll(rows, -1, 1))
    return shrink_xy(hp * hp, k, n)


def shrink_xy(x: np.ndarray, kx: int, ky: int) -> np.ndarray:
    h, w = x.shape[:2]
    return cv2.resize(x[:h // ky * ky, :w // kx * kx], (w // kx, h // ky), interpolation=cv2.INTER_AREA)


def as3(x: np.ndarray) -> np.ndarray:
    return x[..., None] if x.ndim == 2 else x


def shrink(x: np.ndarray, k: int) -> np.ndarray:
    """Exact k x k box average; edge cells average what is there."""
    if k <= 1:
        return x
    h, w = x.shape[:2]
    ph, pw = -h % k, -w % k
    if ph or pw:
        x = cv2.copyMakeBorder(x, 0, ph, 0, pw, cv2.BORDER_REPLICATE)
    return cv2.resize(x, (x.shape[1] // k, x.shape[0] // k), interpolation=cv2.INTER_AREA)


def shrink_lin(a: np.ndarray, k: int) -> np.ndarray:
    """k x k box average of a (possibly half-float) image, in bands to keep memory low."""
    if k <= 1:
        return np.asarray(a, np.float32)
    h = a.shape[0]
    step = max(k, (512 // k) * k)
    return np.concatenate([shrink(np.asarray(a[y:y + step], np.float32), k) for y in range(0, h, step)])


def resize_long(a: np.ndarray, long_edge: int) -> np.ndarray:
    """Area downsample of a half-float image to a given long edge (never upsamples)."""
    h, w = a.shape[:2]
    s = long_edge / max(h, w)
    if s >= 1:
        return np.asarray(a, np.float32)
    k = max(1, int(1 / s / 1.5))
    x = shrink_lin(a, k)
    return cv2.resize(x, (max(1, round(w * s)), max(1, round(h * s))), interpolation=cv2.INTER_AREA)


def _solve3(S, b):
    """S x = b for a field of symmetric 3 x 3 systems, by cofactors: several times faster than LAPACK."""
    k = 1 / np.maximum((S[..., 0, 0] + S[..., 1, 1] + S[..., 2, 2]) / 3, 1e-12)      # scale first, so float32 is plenty
    p, q, r, t, u, v = (S[..., i, j] * k for i, j in ((0, 0), (0, 1), (0, 2), (1, 1), (1, 2), (2, 2)))
    x, y, z = (b[..., i] * k for i in range(3))
    A, B, C = t * v - u * u, r * u - q * v, q * u - r * t
    D, E, F = p * v - r * r, q * r - p * u, p * t - q * q
    d = 1 / np.maximum(p * A + q * B + r * C, 1e-9)
    return np.stack([(A * x + B * y + C * z) * d, (B * x + D * y + E * z) * d, (C * x + E * y + F * z) * d], -1)


def guided(guide: np.ndarray, src: np.ndarray, r: int, eps: float, sub: int = 1) -> np.ndarray:
    """Colour guided filter (He et al.); `sub` solves the coefficients on a decimated grid."""
    I0 = np.asarray(guide, np.float32)
    if I0.ndim == 2:
        I0 = I0[..., None]
    h, w = I0.shape[:2]
    if sub > 1:
        sz = (max(1, w // sub), max(1, h // sub))
        I = as3(cv2.resize(I0, sz, interpolation=cv2.INTER_AREA))
        p = cv2.resize(src.astype(np.float32), sz, interpolation=cv2.INTER_AREA)
        r = max(1, r // sub)
    else:
        I, p = I0, src.astype(np.float32)
    n = I.shape[2]
    box = lambda x: cv2.blur(x, (2 * r + 1, 2 * r + 1), borderType=cv2.BORDER_REFLECT)
    mI, mp = as3(box(I)), box(p)
    cov_ip = np.stack([box(I[..., i] * p) - mI[..., i] * mp for i in range(n)], -1)
    S = np.empty(I.shape[:2] + (n, n), np.float32)
    for i in range(n):
        for j in range(i, n):
            S[..., i, j] = S[..., j, i] = box(I[..., i] * I[..., j]) - mI[..., i] * mI[..., j]
    S[..., range(n), range(n)] += eps
    a = _solve3(S, cov_ip) if n == 3 else np.linalg.solve(S, cov_ip[..., None])[..., 0] if n > 1 else cov_ip / S[..., 0]
    b = mp - (a * mI).sum(-1)
    a, b = as3(box(a.astype(np.float32))), box(b.astype(np.float32))
    if sub > 1:
        a = as3(cv2.resize(a, (w, h), interpolation=cv2.INTER_LINEAR))
        b = cv2.resize(b, (w, h), interpolation=cv2.INTER_LINEAR)
    return (a * I0).sum(-1) + b


def membrane(value: np.ndarray, weight: np.ndarray, lam: float = 0.35) -> np.ndarray:
    """Smoothest field that follows `value` where `weight` > 0 (screened Laplace, coarse to fine)."""
    h, w = weight.shape
    if min(h, w) > 12:
        vw = cv2.resize(value * weight[..., None], (w // 2, h // 2), interpolation=cv2.INTER_AREA)
        ww = cv2.resize(weight, (w // 2, h // 2), interpolation=cv2.INTER_AREA)
        u = membrane(as3(vw) / np.maximum(ww, 1e-6)[..., None], ww, min(lam * 4, 12.0))
        u = as3(cv2.resize(u, (w, h), interpolation=cv2.INTER_LINEAR))
        it = 14
    else:
        u = np.broadcast_to((value * weight[..., None]).sum((0, 1)) / max(float(weight.sum()), 1e-6), value.shape).astype(np.float32).copy()
        it = 40
    lw = (lam * weight)[..., None]
    d = 1 / (4 + lw)
    b = lw * value
    yy, xx = np.indices((h, w))
    red = ((yy + xx) & 1).astype(np.float32)[..., None]
    for i in range(it):
        for m in (red, 1 - red):
            p = cv2.copyMakeBorder(u, 1, 1, 1, 1, cv2.BORDER_REPLICATE)
            p = as3(p)
            nb = p[:-2, 1:-1] + p[2:, 1:-1] + p[1:-1, :-2] + p[1:-1, 2:]
            u = u + m * 1.4 * ((nb + b) * d - u)
    return u.astype(np.float32)


def _lap(u: np.ndarray) -> np.ndarray:
    """5-point Laplacian with reflecting borders."""
    return as3(cv2.Laplacian(u, cv2.CV_32F, ksize=1, borderType=cv2.BORDER_REPLICATE))


def soften(u: np.ndarray, value: np.ndarray, weight: np.ndarray, lam: float, reach: float, rhs=None, it: int = 50) -> np.ndarray:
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
    for _ in range(it):
        q = A(p)
        al = rr / np.maximum((p * q).sum((0, 1)), 1e-20)
        u = u + al * p
        r = r - al * q
        n = (r * r).sum((0, 1))
        if (n <= stop).all():
            break
        p, rr = r + (n / np.maximum(rr, 1e-20)) * p, n
    return u.astype(np.float32)


def area_weights(n_in: int, x_in0: float, n_out: int, x_out0: int, scale: float) -> np.ndarray:
    """Matrix averaging input pixels [x_in0+i, +1) into output cells of width `scale` input pixels."""
    a = (x_out0 + np.arange(n_out)) * scale
    lo = np.maximum(a[:, None], x_in0 + np.arange(n_in)[None])
    hi = np.minimum(a[:, None] + scale, x_in0 + np.arange(n_in)[None] + 1)
    return (np.maximum(hi - lo, 0) / scale).astype(np.float32)


class LRU:
    """Tiny thread-safe byte-bounded LRU."""

    def __init__(self, max_bytes: int):
        self.max, self.size = max_bytes, 0
        self.d: OrderedDict = OrderedDict()
        self.lock = threading.Lock()

    def get(self, k):
        with self.lock:
            v = self.d.get(k)
            if v is None:
                return None
            self.d.move_to_end(k)
            return v[0]

    def put(self, k, v, nbytes: int = 256):
        with self.lock:
            old = self.d.pop(k, None)
            if old:
                self.size -= old[1]
            self.d[k] = (v, nbytes)
            self.size += nbytes
            while self.size > self.max and len(self.d) > 1:
                _, (_, n) = self.d.popitem(last=False)
                self.size -= n
        return v

    def clear(self):
        with self.lock:
            self.d.clear()
            self.size = 0
