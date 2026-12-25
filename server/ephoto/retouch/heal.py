"""Healing engine: heal / clone / fill operations on linear source pixels.

Each op becomes one or more RGBA patches at the compute level. Later ops see earlier results.
A result is cached under a hash of the op and of the earlier results it can actually see, so
adding or moving one spot never recomputes unrelated ones.
"""
from __future__ import annotations

import hashlib
import json
import os
from concurrent.futures import Future, ThreadPoolExecutor

import cv2
import numpy as np

from . import fill as fillmod, lama
from ._img import BIAS, LRU, area_weights, as3, cell_grain, blur, dec, enc, membrane, shrink, smoothstep, soften

_results = LRU(700 << 20)   # chain hash -> list[Patch] at compute level
_levels = LRU(400 << 20)    # (chain hash, level) -> [(rect, rgba f16)]
_sources = LRU(4 << 20)     # auto source choices, sticky for the session
_plans = LRU(64 << 20)      # coarse fill solutions shared between levels
_pool = ThreadPoolExecutor(max_workers=max(2, min(4, (os.cpu_count() or 2))), thread_name_prefix="heal")

TILE = 1024           # long strokes are split so a diagonal wire does not ship a huge empty box
SPLIT_AREA = 2.5e6
POOR_MATCH = 32.0      # audition cost above which heal switches to content-aware repair


class Patch:
    __slots__ = ("x", "y", "rgb", "a")

    def __init__(self, x, y, rgb, a):
        self.x, self.y, self.rgb, self.a = int(x), int(y), rgb.astype(np.float16), a.astype(np.float16)

    @property
    def rect(self):
        h, w = self.a.shape
        return self.x, self.y, self.x + w, self.y + h

    @property
    def nbytes(self):
        return self.rgb.nbytes + self.a.nbytes


def _hit(a, b):
    return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]


def _grow(r, m):
    return r[0] - m, r[1] - m, r[2] + m, r[3] + m


def _clip(r, W, H):
    return max(0, int(r[0])), max(0, int(r[1])), min(W, int(r[2])), min(H, int(r[3]))


class Canvas:
    """Base pixels plus the patches of earlier ops, read by rectangle as linear float32."""

    def __init__(self, base, patches=()):
        self.base = base
        self.H, self.W = base.shape[:2]
        self.patches = patches

    def read(self, r):
        """Any rectangle; parts outside the frame are mirrored."""
        x0, y0, x1, y1 = (int(v) for v in r)
        cx0, cy0, cx1, cy1 = _clip(r, self.W, self.H)
        if cx1 <= cx0 or cy1 <= cy0:
            cx0, cx1 = min(max(cx0, 0), self.W - 1), min(max(cx1, 1), self.W)
            cy0, cy1 = min(max(cy0, 0), self.H - 1), min(max(cy1, 1), self.H)
            cx0, cy0 = min(cx0, cx1 - 1), min(cy0, cy1 - 1)
        out = np.array(self.base[cy0:cy1, cx0:cx1], dtype=np.float32)
        for p in self.patches:
            pr = p.rect
            q = max(cx0, pr[0]), max(cy0, pr[1]), min(cx1, pr[2]), min(cy1, pr[3])
            if q[0] >= q[2] or q[1] >= q[3]:
                continue
            s = np.s_[q[1] - p.y:q[3] - p.y, q[0] - p.x:q[2] - p.x]
            a = p.a[s].astype(np.float32)[..., None]
            d = out[q[1] - cy0:q[3] - cy0, q[0] - cx0:q[2] - cx0]
            d += (p.rgb[s].astype(np.float32) - d) * a
        if (cx0, cy0, cx1, cy1) != (x0, y0, x1, y1):
            iy = _mirror(np.arange(y0, y1), cy0, cy1)
            ix = _mirror(np.arange(x0, x1), cx0, cx1)
            out = out[iy][:, ix]
        return out


def _mirror(i, lo, hi):
    n = hi - lo
    j = np.mod(i - lo, 2 * n)
    return np.where(j < n, j, 2 * n - 1 - j)


class Shape:
    """Op geometry in compute-level pixels."""

    def __init__(self, op, W, H):
        L = max(W, H)
        s = op["shape"]
        self.r = max(1.5, float(s["r"]) * L)
        if s["type"] == "spot":
            pts = [[float(s["x"]), float(s["y"])]]
        else:
            pts = [[float(p[0]), float(p[1])] for p in s["pts"]] or [[0.5, 0.5]]
        p = np.array(pts, np.float32) * np.array([W, H], np.float32) - 0.5
        if len(p) > 2:
            p = cv2.approxPolyDP(p[:, None], max(0.35, 0.02 * self.r), False)[:, 0]
        self.p = p
        f = float(np.clip(op.get("feather", 0.5), 0, 1))
        if op["mode"] == "clone":
            self.inner, self.outer = self.r * (1 - 0.9 * f), self.r + 1
        elif op["mode"] == "fill":
            self.outer = self.r + 1.5
            self.inner = self.outer - 1.5 - 2 * f * min(0.1 * self.r, 8)
        else:
            self.inner, self.outer = self.r * (1 - 0.3 * f), self.r * (1 + 0.2 * f) + 1
        lo, hi = p.min(0), p.max(0)
        self.box = (int(np.floor(lo[0])), int(np.floor(lo[1])), int(np.ceil(hi[0])) + 1, int(np.ceil(hi[1])) + 1)

    def rect(self, extra=0.0):
        return _grow(self.box, int(np.ceil(self.outer + extra)))

    def dist(self, rect, k: int = 1):
        """Distance to the centre line (in compute pixels) on a grid of k x k cells of `rect`."""
        x0, y0, x1, y1 = rect
        w, h = -(-(x1 - x0) // k), -(-(y1 - y0) // k)
        xs = (x0 + (np.arange(w, dtype=np.float32) + 0.5) * k - 0.5)[None]
        ys = (y0 + (np.arange(h, dtype=np.float32) + 0.5) * k - 0.5)[:, None]
        if len(self.p) == 1:
            return np.sqrt((xs - self.p[0, 0]) ** 2 + (ys - self.p[0, 1]) ** 2)
        if len(self.p) <= 12:
            best = np.full((h, w), np.inf, np.float32)
            for a, b in zip(self.p[:-1], self.p[1:]):
                d = b - a
                q = float(d @ d)
                t = np.clip(((xs - a[0]) * d[0] + (ys - a[1]) * d[1]) / q, 0, 1) if q > 0 else np.float32(0)
                best = np.minimum(best, (xs - a[0] - t * d[0]) ** 2 + (ys - a[1] - t * d[1]) ** 2)
            return np.sqrt(best)
        m = np.full((h, w), 255, np.uint8)
        q = np.round(((self.p - [x0, y0]) + 0.5) / k * 16 - 8).astype(np.int32)
        cv2.polylines(m, [q[:, None]], False, 0, 1, cv2.LINE_8, 4)
        return cv2.distanceTransform(m, cv2.DIST_L2, 5) * k


# ---------------------------------------------------------------- source choice

def _corr(img, ker):
    return cv2.filter2D(img, cv2.CV_32F, ker, borderType=cv2.BORDER_CONSTANT)


def _valid(m, tw, th):
    """Crop a centred filter2D result to positions where the whole kernel fits (kernel tw x th)."""
    ax, ay = tw // 2, th // 2
    return m[ay:m.shape[0] - (th - 1 - ay), ax:m.shape[1] - (tw - 1 - ax)]


def _cells(cv, r, k):
    """Log image averaged to k x k cells, and grain energy per cell, touching few pixels when k is large."""
    if k < 4:
        e = enc(cv.read(r))
        rows = np.concatenate([e[i * k // min(3, k)::k, None, :, 1] for i in range(min(3, k))], 1)
        return as3(shrink(e, k)), cell_grain(rows.reshape(-1, e.shape[1]), k)
    H = (r[3] - r[1]) // k
    ys = (r[1] + np.arange(H)[:, None] * k + np.array([0, k // 3, 2 * k // 3])).ravel()
    if cv.patches:
        x = cv.read(r)
        rows, x = x[ys - r[1], :, 1], x[::2, ::2]
    else:
        rows = np.asarray(cv.base[ys, r[0]:r[2], 1], np.float32)
        x = np.asarray(cv.base[r[1]:r[3]:2, r[0]:r[2]:2], np.float32)
    x = enc(cv2.resize(x, ((r[2] - r[0]) // k, H), interpolation=cv2.INTER_AREA))
    return x, cell_grain(enc(rows), k)


def choose_source(canvas: Canvas, shape: Shape, others: list, later: list, seed: int, allow_none: bool = False):
    """Best offset (px, integers) to borrow texture from.

    Scores every position in a window by how well the ring around it continues the ring around the
    target, whether its inside is clean, and whether its grain matches."""
    W, H, r = canvas.W, canvas.H, shape.r
    bw, bh = shape.box[2] - shape.box[0], shape.box[3] - shape.box[1]
    ring = max(4.0, 0.7 * r)
    base = Canvas(canvas.base)
    picked = None
    for wide in (1, 3):
        k = max(1, int(round(r / 7 * wide ** 0.6)), int(np.ceil((max(bw, bh) + 2 * (shape.outer + ring)) / 170)))
        reach = int(max(8 * r, 46 * k) * wide)
        tr = _clip(shape.rect(ring), W, H)
        # keep the grid of target and window aligned
        ox, oy = tr[0] % k, tr[1] % k
        tr = (tr[0], tr[1], tr[0] + (tr[2] - tr[0]) // k * k, tr[1] + (tr[3] - tr[1]) // k * k)
        wr = _clip(_grow(tr, reach), W, H)
        wx0 = tr[0] - (tr[0] - wr[0]) // k * k
        wy0 = tr[1] - (tr[1] - wr[1]) // k * k
        wr = (wx0, wy0, wx0 + (wr[2] - wx0) // k * k, wy0 + (wr[3] - wy0) // k * k)
        tw, th = (tr[2] - tr[0]) // k, (tr[3] - tr[1]) // k
        if tw < 3 or th < 3 or wr[2] - wr[0] < tr[2] - tr[0] + k:
            break
        T, gt = _cells(canvas, tr, k)
        S, gs = _cells(base, wr, k)
        mu = T.reshape(-1, 3).mean(0)
        T, S = T - mu, S - mu
        dt = shape.dist(tr, k)
        hole = dt < shape.outer + 0.5 * k
        rg = ((dt >= shape.outer + 0.5 * k) & (dt < shape.outer + ring)).astype(np.float32)
        for o in later:
            if _hit(o.rect(), tr):
                rg[o.dist(tr, k) < o.outer] = 0
        if rg.sum() < 8:
            rg = (~hole).astype(np.float32)
        if rg.sum() < 4:
            break
        rn = rg / rg.sum()
        hn = hole.astype(np.float32)
        hn /= hn.sum()
        # own hole and every other op's target are off limits
        ban = (shape.dist(wr, k) < shape.outer + 1).astype(np.float32)
        for o in others:
            if _hit(o.rect(), wr):
                ban = np.maximum(ban, (o.dist(wr, k) < o.outer + 0.5 * k).astype(np.float32))
        m3 = cv2.merge([rn, rn, rn])
        ssd = cv2.matchTemplate(S, T, cv2.TM_SQDIFF, mask=np.sqrt(m3))
        mS = _valid(_corr(S, rn), tw, th)
        mT = (T * rn[..., None]).sum((0, 1))
        dm = mT - mS
        dm2 = (dm ** 2).sum(-1)
        V = np.maximum(ssd - dm2, 0)
        S2 = (S ** 2).sum(-1)
        vr = np.maximum(_valid(_corr(S2, rn), tw, th) - (mS ** 2).sum(-1), 0)
        mD = _valid(_corr(S, hn), tw, th)
        vd = np.maximum(_valid(_corr(S2, hn), tw, th) - (mD ** 2).sum(-1), 0)
        # an unexplained bump in the middle: disc differs from its own ring by more than the ring varies
        bump = np.maximum(((mD - mS) ** 2).sum(-1) - 0.3 * vr, 0)
        g_t = float((gt * rn).sum())
        g_s = _valid(_corr(gs, hn), tw, th)
        tex = np.log2((g_s + 1e-5) / (g_t + 1e-5))
        over = _valid(_corr(ban, hole.astype(np.float32)), tw, th)
        nf = 0.02 ** 2 * 3 + 2 * g_t / max(k * k, 1)
        ny, nx = V.shape
        px = (np.arange(nx) * k + wr[0] - tr[0]).astype(np.float32)[None]
        py = (np.arange(ny) * k + wr[1] - tr[1]).astype(np.float32)[:, None]
        far = np.sqrt(px ** 2 + py ** 2) / (r + 0.25 * max(bw, bh))
        side = 0.06 * dm2 / nf + 0.8 * np.where(tex > 0, 1.6 * tex, -tex) ** 1.5 + 0.12 * far
        fit = (V + 1.2 * np.maximum(vd - 1.5 * vr, 0) + 2.0 * bump) / nf
        J = 8 * np.log1p(fit / 8) + side
        J = np.where(over > 0.5, np.inf, J)
        if not np.isfinite(J).any():
            continue
        cand = _audition(T, S, J, side, hole, rg > 0, nf, max(1, int(round(r / k / 3))))
        best = cand[0][0]
        if picked is None or best < picked[0] * 0.6:
            picked = (best, cand, px, py, k, tr)
        if best < 8:   # good match nearby: no need to look further away
            break
    if picked is None:
        return _fallback_offset(shape, W, H, seed)
    _, cand, px, py, k, tr = picked
    # distinct alternatives for "try another source"
    sep = max(1, int(round((0.9 * r) / k)))
    alt = []
    for c in cand:
        if all(max(abs(c[1] - q[1]), abs(c[2] - q[2])) > sep for q in alt):
            alt.append(c)
    # nowhere nearby continues these surroundings: a rebuilt patch will look better than a borrowed one
    if allow_none and alt[0][0] > POOR_MATCH:
        if int(seed) <= 0:
            return None
        seed = int(seed) - 1
    _, iy, ix = alt[max(0, int(seed)) % len(alt)]
    off = np.array([int(px[0, ix]), int(py[iy, 0])])
    return _refine(canvas, base, tr, shape, ring, off, k)


def _audition(T, S, J, side, hole, rg, nf, sep, n=30):
    """Try the best-scoring positions for real at cell scale: correct the tone with a plane fitted on
    the ring, then ask whether the repaired disc holds tones its own surroundings do not have."""
    J = J.copy()
    ps = []
    for _ in range(n):
        iy, ix = np.unravel_index(int(np.argmin(J)), J.shape)
        if not np.isfinite(J[iy, ix]):
            break
        ps.append((float(J[iy, ix]), int(iy), int(ix)))
        J[max(0, iy - sep):iy + sep + 1, max(0, ix - sep):ix + sep + 1] = np.inf
    th, tw = hole.shape
    ys, xs = np.nonzero(rg)
    hy, hx = np.nonzero(hole)
    Y, X = np.array([p[1] for p in ps]), np.array([p[2] for p in ps])
    t = T[ys, xs]                                             # R,3
    D = t[None] - S[Y[:, None] + ys, X[:, None] + xs]          # N,R,3
    f = lambda yy, xx: np.stack([np.ones(len(yy)), (xx - tw / 2) / tw, (yy - th / 2) / th], 1).astype(np.float32)
    A, B = f(ys, xs), f(hy, hx)
    pinv = np.linalg.solve(A.T @ A + 1e-2 * len(ys) * np.diag([0, 0.02, 0.02]).astype(np.float32) + 1e-6 * np.eye(3, dtype=np.float32), A.T)
    c = np.einsum("ar,nrc->nac", pinv, D)
    res = D - np.einsum("ra,nac->nrc", A, c)
    seam = (res ** 2).sum(-1).mean(1)
    R = S[Y[:, None] + hy, X[:, None] + hx] + np.einsum("ha,nac->nhc", B, c)
    # what the surroundings suggest at each point inside, and how much they vary there
    m = rg.astype(np.float32)
    sg = max(1.0, 0.45 * np.sqrt(len(hy) / np.pi))
    if min(th, tw) > 3 * sg + 2 or len(hy) < 0.7 * hole.size:
        n = blur(m, sg) + 1e-6
        mean = as3(blur(T * m[..., None], sg)) / n[..., None]
        sd = np.sqrt(np.maximum(as3(blur(T * T * m[..., None], sg)) / n[..., None] - mean ** 2, 0))
    else:
        mean, sd = np.broadcast_to(t.mean(0), T.shape), np.broadcast_to(t.std(0), T.shape)
    out = np.maximum(np.abs(R - mean[hy, hx]) - 1.8 * sd[hy, hx] - 0.04, 0)
    odd = (out ** 2).sum(-1).mean(1)
    J2 = 8 * np.log1p((seam + 6 * odd) / nf / 8) + side[Y, X] + 0.15 * np.array([p[0] for p in ps])
    o = np.argsort(J2, kind="stable")
    return [(float(J2[i]), ps[i][1], ps[i][2]) for i in o]


def _refine(canvas, base, tr, shape, ring, off, k):
    """Pixel-accurate alignment using the most structured ring pixels."""
    if k <= 1:
        return int(off[0]), int(off[1])
    d = shape.dist(tr)
    ys, xs = np.nonzero((d >= shape.outer) & (d < shape.outer + ring))
    if len(ys) < 16:
        return int(off[0]), int(off[1])
    te = enc(canvas.read(tr))
    g = blur(te[..., 1], 0.8)
    gm = np.abs(cv2.Sobel(g, cv2.CV_32F, 1, 0)) + np.abs(cv2.Sobel(g, cv2.CV_32F, 0, 1))
    if len(ys) > 5000:
        keep = np.argpartition(-gm[ys, xs], 5000)[:5000]
        ys, xs = ys[keep], xs[keep]
    m = k + 1
    sr = (tr[0] + off[0] - m, tr[1] + off[1] - m, tr[2] + off[0] + m, tr[3] + off[1] + m)
    S = blur(enc(base.read(sr)), 0.7)
    T = blur(te, 0.7)[ys, xs]
    best, bo = np.inf, (0, 0)
    step = max(1, k // 2)
    cy = cx = 0
    while True:
        for dy in (-step, 0, step):
            for dx in (-step, 0, step):
                oy, ox = cy + dy, cx + dx
                if abs(oy) > m or abs(ox) > m:
                    continue
                e = T - S[ys + m + oy, xs + m + ox]
                c = float(((e - e.mean(0)) ** 2).mean()) + 1e-7 * (oy * oy + ox * ox)
                if c < best:
                    best, bo = c, (oy, ox)
        cy, cx = bo
        if step == 1:
            break
        step = max(1, step // 2)
    x, y = int(off[0]) + bo[1], int(off[1]) + bo[0]
    b = shape.rect()
    x = int(np.clip(x, -max(b[0], 0), base.W - min(b[2], base.W)))
    y = int(np.clip(y, -max(b[1], 0), base.H - min(b[3], base.H)))
    return x, y


def _fallback_offset(shape, W, H, seed):
    b = shape.rect()
    w, h = b[2] - b[0], b[3] - b[1]
    opts = [(w + 2, 0), (-w - 2, 0), (0, h + 2), (0, -h - 2)]
    ok = [o for o in opts if b[0] + o[0] >= 0 and b[2] + o[0] <= W and b[1] + o[1] >= 0 and b[3] + o[1] <= H]
    ok = ok or opts
    return ok[max(0, int(seed)) % len(ok)]


# ---------------------------------------------------------------- blending

def _tone_field(T, S, known, r):
    """Smooth log-tone difference T-S, measured on `known` and carried seamlessly across the hole."""
    k = max(1, int(round(r / 14)), int(np.ceil(max(known.shape) / 420)))
    kw = known.astype(np.float32)
    D = as3(shrink((T - S) * kw[..., None], k))
    w = shrink(kw, k)
    D = D / np.maximum(w, 1e-4)[..., None]
    w = np.where(w > 0.15, w, 0)
    if w.sum() < 1:
        return np.zeros_like(T)
    # Distrust ring pixels that disagree with a smooth trend (a hair or edge that the source does not
    # have); otherwise their colour bleeds into the repair as a smudge.
    sg = max(1.2, 0.45 * r / k)
    rw = w
    on = w > 0
    # only abrupt differences count as foreign; a steady gradient is real shading and must be followed
    g = np.maximum(np.abs(np.diff(D, axis=1, append=D[:, -1:])).max(-1) * (np.roll(on, -1, 1) & on),
                   np.abs(np.diff(D, axis=0, append=D[-1:])).max(-1) * (np.roll(on, -1, 0) & on))
    sharp = smoothstep(0.1, 0.3, cv2.dilate(g, np.ones((5, 5), np.uint8)))
    for _ in range(4):
        n = blur(rw, sg)
        c = as3(blur(D * rw[..., None], sg)) / np.maximum(n, 1e-5)[..., None]
        e = np.sqrt(((D - c) ** 2).sum(-1))
        rw = w * (1 - sharp * (1 - 1 / (1 + (e / (2.5 * float(np.median(e[on])) + 0.08)) ** 2) ** 2))
    if rw.sum() < 0.6 * w.sum():
        rw = w
    # judge a ring cell against its neighbours, so a stretch that is merely curved is still followed
    n = 2 * max(1, int(0.3 * r / k)) + 1
    top = cv2.dilate(rw.astype(np.float32), np.ones((n, n), np.uint8))
    w2 = np.where(on, np.maximum(rw / np.maximum(top, 1e-4), 0.004), 0).astype(np.float32)
    hp = (T - S)[known] - blur(T - S, 1.0)[known]
    lam = float(np.clip(0.004 / (float((hp ** 2).mean()) / k ** 2 + 1e-5), 0.3, 6))
    u = membrane(np.where(w[..., None] > 0, D, 0).astype(np.float32), w2, lam)
    u = soften(u, np.where(w[..., None] > 0, D, 0).astype(np.float32), w2, lam, 0.7 * r / k)
    if k > 1:
        h, wd = T.shape[:2]
        uh, uw = u.shape[:2]
        u = as3(cv2.resize(u, (uw * k, uh * k), interpolation=cv2.INTER_CUBIC))[:h, :wd]
    return u


def _grain_gain(T, S, ring, inside):
    """Per-channel ratio of fine grain, target ring vs source."""
    ht, hs = T - blur(T, 1.0), S - blur(S, 1.0)
    if ring.sum() < 24 or inside.sum() < 24:
        return hs, np.ones(3, np.float32)
    a = np.median(np.abs(ht[ring]), 0)
    b = np.median(np.abs(hs[inside]), 0)
    return hs, np.clip((a + 1e-4) / (b + 1e-4), 0.6, 1.7).astype(np.float32)


def _mix(T, R, a):
    """Blend in log space; low frequencies linearly, grain with constant power so no smooth halo."""
    lt, lr = blur(T, 1.6), blur(R, 1.6)
    a = a[..., None]
    n = np.sqrt(a * a + (1 - a) ** 2)
    return lt + (lr - lt) * a + ((T - lt) * (1 - a) + (R - lr) * a) / n


def _finish(rect, T_lin, T, R, d, shape, opacity, W, H):
    """Bake the feathered composite; alpha is only support (soft at the rim) times opacity."""
    a = 1 - smoothstep(shape.inner, shape.outer, d)
    C = dec(_mix(T, R, a))
    # The rim of C equals the original already; a short alpha ramp hides decode differences between levels.
    al = smoothstep(0, 0.12, a) * opacity
    return _tiles(rect, C, al, W, H)


def _tiles(rect, rgb, al, W, H):
    cx0, cy0, cx1, cy1 = _clip(rect, W, H)
    sx, sy = cx0 - int(rect[0]), cy0 - int(rect[1])
    rgb, al = rgb[sy:sy + cy1 - cy0, sx:sx + cx1 - cx0], al[sy:sy + cy1 - cy0, sx:sx + cx1 - cx0]
    ys, xs = np.nonzero(al.max(1) > 0)[0], np.nonzero(al.max(0) > 0)[0]
    if not len(ys):
        return []
    y0, y1, x0, x1 = ys[0], ys[-1] + 1, xs[0], xs[-1] + 1
    if (y1 - y0) * (x1 - x0) <= SPLIT_AREA:
        return [Patch(cx0 + x0, cy0 + y0, rgb[y0:y1, x0:x1], al[y0:y1, x0:x1])]
    out = []
    for ty in range(y0, y1, TILE):
        for tx in range(x0, x1, TILE):
            s = np.s_[ty:min(ty + TILE, y1), tx:min(tx + TILE, x1)]
            if al[s].max() > 0:
                out.append(Patch(cx0 + tx, cy0 + ty, rgb[s], al[s]))
    return out


def _heal_rects(shape, off, W, H):
    ring = max(5.0, 0.6 * shape.r)
    t = _clip(shape.rect(ring), W, H)
    return t, (t[0] + off[0], t[1] + off[1], t[2] + off[0], t[3] + off[1])


def do_heal(canvas, shape, off, later, opacity):
    tr, sr = _heal_rects(shape, off, canvas.W, canvas.H)
    Tl = canvas.read(tr)
    T, S = enc(Tl), enc(canvas.read(sr))
    d = shape.dist(tr)
    known = d >= shape.outer
    for o in later:  # blemishes that will be healed next must not tint this one
        if _hit(o.rect(), tr):
            kn = known & (o.dist(tr) >= o.outer)
            if kn.sum() > 0.25 * known.sum():
                known = kn
    if known.sum() < 8:
        known = d >= shape.inner
    u = _tone_field(T, S, known, shape.r)
    hs, g = _grain_gain(T, S, known, d < shape.outer)
    R = S + u + (g - 1) * hs
    return _finish(tr, Tl, T, R, d, shape, opacity, canvas.W, canvas.H)


def do_clone(canvas, shape, off, opacity):
    tr = _clip(shape.rect(1), canvas.W, canvas.H)
    sr = (tr[0] + off[0], tr[1] + off[1], tr[2] + off[0], tr[3] + off[1])
    a = 1 - smoothstep(shape.inner, shape.outer, shape.dist(tr))
    return _tiles(tr, canvas.read(sr), a * opacity, canvas.W, canvas.H)


# ---------------------------------------------------------------- chain

def _norm(op):
    """Only what affects pixels."""
    s = op["shape"]
    g = [s["type"], round(float(s["r"]), 7)]
    g += [round(float(s["x"]), 7), round(float(s["y"]), 7)] if s["type"] == "spot" else [[round(float(a), 7), round(float(b), 7)] for a, b in s["pts"]]
    return {"m": op["mode"], "g": g, "f": round(float(op.get("feather", 0.5)), 4), "o": round(float(op.get("opacity", 1)), 4), "s": int(op.get("seed", 0) or 0)}


def _hash(*parts):
    return hashlib.sha1(json.dumps(parts, sort_keys=True).encode()).hexdigest()


class _Item:
    __slots__ = ("op", "id", "n", "shape", "rect", "hash", "patches", "source", "done")


def heal(key, get_linear, ops, level):
    ready = getattr(get_linear, "ready", None)
    compute = "full"
    if level != "full" and ready is not None and not ready("full"):
        compute = "preview"
    out_px = get_linear(level)
    base = out_px if level == compute else get_linear(compute)
    if base.shape == out_px.shape:
        base = out_px
    H, W = base.shape[:2]
    items: list[_Item] = []
    for op in ops:
        if not op.get("enabled", True) or float(op.get("opacity", 1)) <= 0:
            continue
        it = _Item()
        it.op, it.id, it.n, it.shape = op, op["id"], _norm(op), Shape(op, W, H)
        it.rect = it.shape.rect(2)
        it.hash = it.patches = it.source = None
        it.done = Future()
        items.append(it)
    futs = [_pool.submit(_run, key, compute, base, items, i) for i in range(len(items))]
    err = None
    for f in futs:
        try:
            f.result()
        except Exception as e:  # keep draining so no worker is left waiting
            err = err or e
    if err:
        raise err
    out, sources = [], {}
    lh, lw = out_px.shape[:2]
    for it in items:
        sources[it.id] = None if it.source is None else {"dx": it.source[0] / W, "dy": it.source[1] / H}
        if base is out_px:
            res = [(p.rect, p) for p in it.patches]
            for p in it.patches:
                h, w = p.a.shape
                rgba = np.dstack([p.rgb, p.a])
                out.append(({"opId": it.id, "x": p.x, "y": p.y, "w": w, "h": h}, rgba))
            continue
        ck = (key, it.hash, lw, lh)
        res = _levels.get(ck)
        if res is None:
            res = [_to_level(p, base, out_px, it.op["mode"]) for p in it.patches]
            _levels.put(ck, res, sum(a.nbytes for _, a in res) + 64)
        for (x, y, w, h), a in res:
            out.append(({"opId": it.id, "x": x, "y": y, "w": w, "h": h}, a))
    return out, sources


def _run(key, compute, base, items, i):
    it = items[i]
    try:
        _compute(key, compute, base, items, i)
        it.done.set_result(True)
    except Exception as e:
        it.done.set_exception(e)
        raise


def _compute(key, compute, base, items, i):
    it, W, H = items[i], base.shape[1], base.shape[0]
    shape, mode = it.shape, it.op["mode"]
    prev = items[:i]

    def deps(*rects):
        """Earlier ops visible in these rectangles, computed."""
        hit = [p for p in prev if any(_hit(p.rect, r) for r in rects)]
        for p in hit:
            p.done.result()
        return hit

    def canvas(hit):
        return Canvas(base, [q for p in hit for q in p.patches])

    def fill(shape):
        win = fillmod.window(shape, W, H)
        hit = deps(win)
        helped = lama.wanted(shape.r, max(W, H))
        it.hash = _hash(key, compute, "fill", it.n, helped, [p.hash for p in hit])
        it.patches = _results.get(it.hash)
        if it.patches is None:
            pk = _hash(key, it.n, helped, [p.n for p in hit], [p.source and [round(p.source[0] / W, 3), round(p.source[1] / H, 3)] for p in hit])
            others = [o.shape for o in items if o is not it and _hit(o.rect, win)]
            it.patches = fillmod.do_fill(canvas(hit), shape, others, it.n["s"], it.n["o"], _plans, pk)
            _results.put(it.hash, it.patches, sum(p.nbytes for p in it.patches) + 64)

    if mode == "fill":
        return fill(shape)

    others = [o for o in items if o is not it]
    later = [o.shape for o in items[i + 1:]]
    s = it.op.get("source")
    tr, _ = _heal_rects(shape, (0, 0), W, H)
    if s:
        off = int(round(float(s["dx"]) * W)), int(round(float(s["dy"]) * H))
    else:
        sk = _hash(key, it.n["m"], it.n["g"], it.n["s"])
        c = _sources.get(sk)
        if c is None:
            off = choose_source(canvas(deps(tr)), shape, [o.shape for o in others], later, it.n["s"], mode == "heal")
            _sources.put(sk, "fill" if off is None else (off[0] / W, off[1] / H))
        elif c == "fill":
            off = None
        else:
            off = int(round(c[0] * W)), int(round(c[1] * H))
    if off is None:
        return fill(Shape({**it.op, "mode": "fill"}, W, H))
    it.source = off
    tr, sr = _heal_rects(shape, off, W, H)
    hit = deps(tr, _clip(sr, W, H))
    near = [o.n["g"] for o in items[i + 1:] if _hit(o.rect, tr)] if mode == "heal" else []
    it.hash = _hash(key, compute, it.n["m"], it.n["g"], it.n["f"], it.n["o"], off, [p.hash for p in hit], near)
    it.patches = _results.get(it.hash)
    if it.patches is None:
        c = canvas(hit)
        if mode == "clone":
            it.patches = do_clone(c, shape, off, it.n["o"])
        else:
            it.patches = do_heal(c, shape, off, [o for o in later if _hit(o.rect(), tr)], it.n["o"])
        _results.put(it.hash, it.patches, sum(p.nbytes for p in it.patches) + 64)


def _to_level(p: Patch, base, lv, mode):
    """Area-average a compute-level patch onto another level's pixel grid."""
    H, W = base.shape[:2]
    h, w = lv.shape[:2]
    sx, sy = W / w, H / h
    x0, y0, x1, y1 = p.rect
    X0, Y0 = max(0, int(np.floor(x0 / sx))), max(0, int(np.floor(y0 / sy)))
    X1, Y1 = min(w, int(np.ceil(x1 / sx))), min(h, int(np.ceil(y1 / sy)))
    if sx < 1:  # preview-computed patch asked for at a larger level
        m = np.float32([[1 / sx, 0, (x0 + 0.5) / sx - 0.5 - X0], [0, 1 / sy, (y0 + 0.5) / sy - 0.5 - Y0]])
        a = p.a.astype(np.float32)
        q = np.dstack([p.rgb.astype(np.float32), a])
        q = cv2.warpAffine(q, m, (X1 - X0, Y1 - Y0), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
        return (X0, Y0, X1 - X0, Y1 - Y0), q.astype(np.float16)
    Ax = area_weights(x1 - x0, x0, X1 - X0, X0, sx)
    Ay = area_weights(y1 - y0, y0, Y1 - Y0, Y0, sy)
    a = p.a.astype(np.float32)
    pm = p.rgb.astype(np.float32) * a[..., None]
    red = lambda z: Ay @ (z @ Ax.T)
    al = red(a)
    rgb = np.stack([red(pm[..., c]) for c in range(3)], -1) / np.maximum(al, 1e-6)[..., None]
    org = np.asarray(lv[Y0:Y1, X0:X1], np.float32)
    rgb = np.where(al[..., None] > 1e-4, rgb, org)
    if mode != "clone" and min(al.shape) > 6:
        # The level may come from a different demosaic: match its local tone around the patch.
        f = np.asarray(base[y0:y1, x0:x1], np.float32)
        cov = red(np.ones_like(a))
        fd = np.stack([red(f[..., c]) for c in range(3)], -1) / np.maximum(cov, 1e-6)[..., None]
        wt = np.clip(1 - al / max(float(al.max()), 1e-6), 0, 1) ** 2 * (cov > 0.99)
        if wt.sum() > 6:
            q = np.log2((np.maximum(org, 0) + BIAS) / (np.maximum(fd, 0) + BIAS)) * wt[..., None]
            q = np.clip(q.sum((0, 1)) / wt.sum(), -0.25, 0.25)
            rgb = (rgb + BIAS) * np.exp2(q) - BIAS
    return (X0, Y0, X1 - X0, Y1 - Y0), np.dstack([rgb, al]).astype(np.float16)


def clear():
    for c in (_results, _levels, _sources, _plans):
        c.clear()
