"""Healing engine: heal / clone / fill operations on linear source pixels.

Each op becomes one or more RGBA patches at the compute level. Later ops see earlier results.
A result is cached under a hash of the op and of the earlier results it can actually see, so
adding or moving one spot never recomputes unrelated ones.
"""
from __future__ import annotations

import hashlib
import json
import os
from concurrent.futures import ThreadPoolExecutor, wait

import cv2
import numpy as np

from . import fill as fillmod, lama
from ._img import BIAS, LRU, area, area_weights, blur, cell_grain, dilate, enc, membrane, shrink, smoothstep, soften
from .canvas import Canvas, Patch, Shape, clip, finish, grow, overlap, tiles

_results = LRU(700 << 20)   # chain hash -> list[Patch] at compute level
_levels = LRU(400 << 20)    # (chain hash, level) -> list[Patch] at that level
_sources = LRU(4 << 20)     # auto source choices, sticky for the session
_plans = LRU(64 << 20)      # coarse fill solutions shared between levels
_pool = ThreadPoolExecutor(max_workers=max(2, min(4, (os.cpu_count() or 2))), thread_name_prefix="heal")

POOR_MATCH = 32.0      # audition cost above which heal switches to content-aware repair


# ---------------------------------------------------------------- source choice

def _corr(img, ker):
    """Correlation at the positions where the whole kernel fits."""
    (h, w), (kh, kw) = img.shape[:2], ker.shape
    m = cv2.filter2D(img, cv2.CV_32F, ker, borderType=cv2.BORDER_CONSTANT)
    y, x = kh // 2, kw // 2
    return m[y:y + h - kh + 1, x:x + w - kw + 1]


def _cells(cv, r, k):
    """Log image averaged to k x k cells, and grain energy per cell, touching few pixels when k is large."""
    h = (r[3] - r[1]) // k
    ys = (np.arange(h)[:, None] * k + np.arange(3)[:min(3, k)] * k // min(3, k)).ravel()
    if k < 4:
        e = enc(cv.read(r))
        return shrink(e, k), cell_grain(e[ys, :, 1], k)
    if cv.patches:
        x = cv.read(r)
        rows, x = x[ys, :, 1], x[::2, ::2]
    else:
        rows = np.asarray(cv.base[r[1] + ys, r[0]:r[2], 1], np.float32)
        x = np.asarray(cv.base[r[1]:r[3]:2, r[0]:r[2]:2], np.float32)
    return enc(area(x, (r[2] - r[0]) // k, h)), cell_grain(enc(rows), k)


def choose_source(canvas: Canvas, shape: Shape, others: list, later: list, seed: int, allow_none: bool):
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
        tr = clip(shape.rect(ring), W, H)
        # keep the grid of target and window aligned
        tr = (tr[0], tr[1], tr[0] + (tr[2] - tr[0]) // k * k, tr[1] + (tr[3] - tr[1]) // k * k)
        wr = clip(grow(tr, reach), W, H)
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
            if overlap(o.rect(), tr):
                rg[o.dist(tr, k) < o.outer] = 0
        if rg.sum() < 8:
            rg = (~hole).astype(np.float32)
        if rg.sum() < 4 or not hole.any():
            break
        rn = rg / rg.sum()
        hn = hole.astype(np.float32)
        hn /= hn.sum()
        # own hole and every other op's target are off limits
        ban = (shape.dist(wr, k) < shape.outer + 1).astype(np.float32)
        for o in others:
            if overlap(o.rect(), wr):
                ban = np.maximum(ban, (o.dist(wr, k) < o.outer + 0.5 * k).astype(np.float32))
        S2 = (S ** 2).sum(-1)
        mS, mD = _corr(S, rn), _corr(S, hn)        # mean and variance over the ring and over the disc
        vr, vd = (np.maximum(_corr(S2, w) - (m ** 2).sum(-1), 0) for w, m in ((rn, mS), (hn, mD)))
        dm2 = (((T * rn[..., None]).sum((0, 1)) - mS) ** 2).sum(-1)
        V = np.maximum(cv2.matchTemplate(S, T, cv2.TM_SQDIFF, mask=np.sqrt(np.dstack([rn] * 3))) - dm2, 0)
        # an unexplained bump in the middle: disc differs from its own ring by more than the ring varies
        bump = np.maximum(((mD - mS) ** 2).sum(-1) - 0.3 * vr, 0)
        g_t = float((gt * rn).sum())
        tex = np.log2((_corr(gs, hn) + 1e-5) / (g_t + 1e-5))
        nf = 0.02 ** 2 * 3 + 2 * g_t / (k * k)
        ny, nx = V.shape
        px = (np.arange(nx) * k + wr[0] - tr[0]).astype(np.float32)[None]
        py = (np.arange(ny) * k + wr[1] - tr[1]).astype(np.float32)[:, None]
        far = np.sqrt(px ** 2 + py ** 2) / (r + 0.25 * max(bw, bh))
        side = 0.06 * dm2 / nf + 0.8 * np.where(tex > 0, 1.6 * tex, -tex) ** 1.5 + 0.12 * far
        fit = (V + 1.2 * np.maximum(vd - 1.5 * vr, 0) + 2.0 * bump) / nf
        J = 8 * np.log1p(fit / 8) + side
        J[_corr(ban, hole.astype(np.float32)) > 0.5] = np.inf
        if not np.isfinite(J).any():
            continue
        cand = _audition(T, S, J, side, hole, rg > 0, nf, max(1, int(round(r / k / 3))))
        if picked is None or cand[0][0] < picked[0][0][0] * 0.6:
            picked = cand, px, py, k, tr
        if cand[0][0] < 8:   # good match nearby: no need to look further away
            break
    if picked is None:
        return _fallback_offset(shape, W, H, seed)
    cand, px, py, k, tr = picked
    # distinct alternatives for "try another source"
    sep = max(1, int(round((0.9 * r) / k)))
    alt = []
    for c in cand:
        if all(max(abs(c[1] - q[1]), abs(c[2] - q[2])) > sep for q in alt):
            alt.append(c)
    # nowhere nearby continues these surroundings: a rebuilt patch will look better than a borrowed one
    if allow_none and alt[0][0] > POOR_MATCH:
        if seed <= 0:
            return None
        seed -= 1
    _, iy, ix = alt[max(0, seed) % len(alt)]
    return _refine(canvas, base, tr, shape, ring, (int(px[0, ix]), int(py[iy, 0])), k)


def _audition(T, S, J, side, hole, rg, nf, sep):
    """Try the best-scoring positions for real at cell scale: correct the tone with a plane fitted on
    the ring, then ask whether the repaired disc holds tones its own surroundings do not have."""
    J = J.copy()
    ps = []
    for _ in range(30):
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
        mean = blur(T * m[..., None], sg) / n[..., None]
        sd = np.sqrt(np.maximum(blur(T * T * m[..., None], sg) / n[..., None] - mean ** 2, 0))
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
        return off
    d = shape.dist(tr)
    ys, xs = np.nonzero((d >= shape.outer) & (d < shape.outer + ring))
    if len(ys) < 16:
        return off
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
    best, at = np.inf, (0, 0)
    step = max(1, k // 2)
    while step:
        cy, cx = at
        for oy in (cy - step, cy, cy + step):
            for ox in (cx - step, cx, cx + step):
                if abs(oy) > m or abs(ox) > m:
                    continue
                e = T - S[ys + m + oy, xs + m + ox]
                c = float(((e - e.mean(0)) ** 2).mean()) + 1e-7 * (oy * oy + ox * ox)
                if c < best:
                    best, at = c, (oy, ox)
        step //= 2
    x, y = off[0] + at[1], off[1] + at[0]
    b = shape.rect()
    x = int(np.clip(x, -max(b[0], 0), base.W - min(b[2], base.W)))
    y = int(np.clip(y, -max(b[1], 0), base.H - min(b[3], base.H)))
    return x, y


def _fallback_offset(shape, W, H, seed):
    b = shape.rect()
    w, h = b[2] - b[0], b[3] - b[1]
    opts = [(w + 2, 0), (-w - 2, 0), (0, h + 2), (0, -h - 2)]
    ok = [o for o in opts if b[0] + o[0] >= 0 and b[2] + o[0] <= W and b[1] + o[1] >= 0 and b[3] + o[1] <= H] or opts
    return ok[max(0, seed) % len(ok)]


# ---------------------------------------------------------------- blending

def _tone_field(T, S, known, r):
    """Smooth log-tone difference T-S, measured on `known` and carried seamlessly across the hole."""
    k = max(1, int(round(r / 14)), int(np.ceil(max(known.shape) / 420)))
    kw = known.astype(np.float32)
    w = shrink(kw, k)
    D = shrink((T - S) * kw[..., None], k) / np.maximum(w, 1e-4)[..., None]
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
    sharp = smoothstep(0.1, 0.3, dilate(g, 5))
    for _ in range(4):
        c = blur(D * rw[..., None], sg) / np.maximum(blur(rw, sg), 1e-5)[..., None]
        e = np.sqrt(((D - c) ** 2).sum(-1))
        rw = w * (1 - sharp * (1 - 1 / (1 + (e / (2.5 * float(np.median(e[on])) + 0.08)) ** 2) ** 2))
    if rw.sum() < 0.6 * w.sum():
        rw = w
    # judge a ring cell against its neighbours, so a stretch that is merely curved is still followed
    top = dilate(rw.astype(np.float32), 2 * max(1, int(0.3 * r / k)) + 1)
    w2 = np.where(on, np.maximum(rw / np.maximum(top, 1e-4), 0.004), 0).astype(np.float32)
    hp = (T - S)[known] - blur(T - S, 1.0)[known]
    lam = float(np.clip(0.004 / (float((hp ** 2).mean()) / k ** 2 + 1e-5), 0.3, 6))
    D = np.where(on[..., None], D, 0).astype(np.float32)
    u = soften(membrane(D, w2, lam), D, w2, lam, 0.7 * r / k)
    if k > 1:
        h, wd = T.shape[:2]
        uh, uw = u.shape[:2]
        u = cv2.resize(u, (uw * k, uh * k), interpolation=cv2.INTER_CUBIC)[:h, :wd]
    return u


def _grain(T, S, ring, inside):
    """What to add to the source so its fine grain is as strong, per channel, as in the target's ring."""
    if ring.sum() < 24 or inside.sum() < 24:
        return 0.0
    hs = S - blur(S, 1.0)
    a = np.median(np.abs((T - blur(T, 1.0))[ring]), 0)
    b = np.median(np.abs(hs[inside]), 0)
    return (np.clip((a + 1e-4) / (b + 1e-4), 0.6, 1.7).astype(np.float32) - 1) * hs


def _moved(r, off):
    return r[0] + off[0], r[1] + off[1], r[2] + off[0], r[3] + off[1]


def do_heal(canvas, shape, tr, off, later, opacity):
    T, S = enc(canvas.read(tr)), enc(canvas.read(_moved(tr, off)))
    d = shape.dist(tr)
    known = d >= shape.outer
    for o in later:  # blemishes that will be healed next must not tint this one
        if overlap(o.rect(), tr):
            kn = known & (o.dist(tr) >= o.outer)
            if kn.sum() > 0.25 * known.sum():
                known = kn
    if known.sum() < 8:
        known = d >= shape.inner
    R = S + _tone_field(T, S, known, shape.r) + _grain(T, S, known, d < shape.outer)
    return finish(tr, T, R, d, shape, opacity)


def do_clone(canvas, shape, off, opacity):
    tr = clip(shape.rect(1), canvas.W, canvas.H)
    a = 1 - smoothstep(shape.inner, shape.outer, shape.dist(tr))
    return tiles(tr, canvas.read(_moved(tr, off)), a * opacity)


# ---------------------------------------------------------------- chain

def _norm(op):
    """Only what affects pixels."""
    s = op["shape"]
    g = [s["type"], round(float(s["r"]), 7)]
    g += [round(float(s["x"]), 7), round(float(s["y"]), 7)] if s["type"] == "spot" else [[round(float(a), 7), round(float(b), 7)] for a, b in s["pts"]]
    return {"m": op["mode"], "g": g, "f": round(float(op.get("feather", 0.5)), 4), "o": round(float(op.get("opacity", 1)), 4), "s": int(op.get("seed", 0) or 0)}


def _hash(*parts):
    return hashlib.sha1(json.dumps(parts, sort_keys=True).encode()).hexdigest()


def _sized(patches):
    return patches, sum(p.px.nbytes for p in patches) + 64


class _Item:
    """One op of the chain. `done` is its running computation, which sets hash, patches and source."""

    def __init__(self, op, W, H):
        self.op, self.n, self.shape = op, _norm(op), Shape(op, W, H)
        self.rect = self.shape.rect(2)
        self.source = None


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
    items = [_Item(op, W, H) for op in ops if op.get("enabled", True) and float(op.get("opacity", 1)) > 0]
    items = [it for it in items if overlap(it.shape.rect(), (0, 0, W, H))]      # dragged right off the photo: nothing to do
    for i, it in enumerate(items):
        it.done = _pool.submit(_compute, key, compute, base, items, i)
    wait([it.done for it in items])
    out, sources = [], {}
    for it in items:
        it.done.result()
        sources[it.op["id"]] = it.source and {"dx": it.source[0] / W, "dy": it.source[1] / H}
        res = it.patches
        if base is not out_px:
            res = _levels.once((key, it.hash, out_px.shape), lambda: _sized([_to_level(p, base, out_px, it.op["mode"]) for p in it.patches]))
        for p in res:
            h, w = p.px.shape[:2]
            out.append(({"opId": it.op["id"], "x": p.x, "y": p.y, "w": w, "h": h}, p.px))
    return out, sources


def _compute(key, compute, base, items, i):
    it, (H, W) = items[i], base.shape[:2]
    shape, n, mode = it.shape, it.n, it.n["m"]
    later = items[i + 1:]

    def deps(*rects):
        """Earlier ops visible in these rectangles, computed."""
        seen = [p for p in items[:i] if any(overlap(p.rect, r) for r in rects)]
        for p in seen:
            p.done.result()
        return seen

    def canvas(seen):
        return Canvas(base, [q for p in seen for q in p.patches])

    off = None
    if mode != "fill":
        tr = clip(shape.rect(max(5.0, 0.6 * shape.r)), W, H)
        s = it.op.get("source")
        if s:
            c = float(s["dx"]), float(s["dy"])
        else:
            sk = _hash(key, mode, n["g"], n["s"])
            c = _sources.get(sk)
            if c is None:
                off = choose_source(canvas(deps(tr)), shape, [o.shape for o in items if o is not it], [o.shape for o in later], n["s"], mode == "heal")
                c = _sources.put(sk, "fill" if off is None else (off[0] / W, off[1] / H))
        off = None if c == "fill" else (int(round(c[0] * W)), int(round(c[1] * H)))
    if off is None:
        if mode != "fill":
            shape = Shape({**it.op, "mode": "fill"}, W, H)
        win = fillmod.window(shape, W, H)
        seen = deps(win)
        helped = lama.wanted(shape.r, max(W, H))
        it.hash = _hash(key, compute, "fill", n, helped, [p.hash for p in seen])
        pk = _hash(key, n, helped, [p.n for p in seen], [p.source and [round(p.source[0] / W, 3), round(p.source[1] / H, 3)] for p in seen])
        others = [o.shape for o in items if o is not it and overlap(o.rect, win)]
        make = lambda: fillmod.do_fill(canvas(seen), shape, others, n["s"], n["o"], _plans, pk)
    else:
        it.source = off
        seen = deps(tr, clip(_moved(tr, off), W, H))
        near = [o.n["g"] for o in later if overlap(o.rect, tr)] if mode == "heal" else []
        it.hash = _hash(key, compute, mode, n["g"], n["f"], n["o"], off, [p.hash for p in seen], near)
        if mode == "clone":
            make = lambda: do_clone(canvas(seen), shape, off, n["o"])
        else:
            make = lambda: do_heal(canvas(seen), shape, tr, off, [o.shape for o in later], n["o"])
    it.patches = _results.once(it.hash, lambda: _sized(make()))


def _to_level(p: Patch, base, lv, mode):
    """Area-average a compute-level patch onto another level's pixel grid."""
    H, W = base.shape[:2]
    h, w = lv.shape[:2]
    sx, sy = W / w, H / h
    x0, y0, x1, y1 = p.rect
    X0, Y0 = int(x0 / sx), int(y0 / sy)
    X1, Y1 = min(w, int(np.ceil(x1 / sx))), min(h, int(np.ceil(y1 / sy)))
    Ax = area_weights(x1 - x0, x0, X1 - X0, X0, sx)
    Ay = area_weights(y1 - y0, y0, Y1 - Y0, Y0, sy)

    def average(rgb, weight):
        *c, total = (Ay @ (z @ Ax.T) for z in (*np.moveaxis(rgb * weight[..., None], -1, 0), weight))
        return np.stack(c, -1) / np.maximum(total, 1e-6)[..., None], total
    a = p.px[..., 3].astype(np.float32)
    rgb, al = average(p.px[..., :3].astype(np.float32), a)
    org = np.asarray(lv[Y0:Y1, X0:X1], np.float32)
    rgb = np.where(al[..., None] > 1e-4, rgb, org)
    if mode != "clone" and min(al.shape) > 6:
        # The level may come from a different demosaic: match its local tone around the patch.
        fd, cov = average(np.asarray(base[y0:y1, x0:x1], np.float32), np.ones_like(a))
        wt = np.clip(1 - al / max(float(al.max()), 1e-6), 0, 1) ** 2 * (cov > 0.99)
        if wt.sum() > 6:
            q = np.log2((np.maximum(org, 0) + BIAS) / (np.maximum(fd, 0) + BIAS)) * wt[..., None]
            q = np.clip(q.sum((0, 1)) / wt.sum(), -0.25, 0.25)
            rgb = (rgb + BIAS) * np.exp2(q) - BIAS
    return Patch(X0, Y0, np.dstack([rgb, al]))
