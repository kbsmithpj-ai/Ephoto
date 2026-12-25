"""Content-aware fill.

Exemplar synthesis (Wexler/PatchMatch family), arranged so numpy + cv2 is fast: instead of visiting
patches one by one, each *offset* is tested for the whole hole at once with a box filter. The
coarse solution is a map of a few coherent offsets, so the full-resolution result is copied
photo texture (real grain), with tone solved separately by a gradient-domain solve.
"""
from __future__ import annotations

import cv2
import numpy as np

from . import lama
from ._img import as3, dec, enc, membrane, shrink, soften

P = 3                 # patch half width at every synthesis scale
WORK_AREA = 11000     # unknown pixels at the finest synthesis scale
_BOX = (2 * P + 1, 2 * P + 1)


def _chunks(shape):
    """Long thin strokes are filled piece by piece along the path."""
    p = shape.p
    if len(p) < 2:
        return [p]
    seg = np.hypot(*np.diff(p, axis=0).T)
    total = float(seg.sum())
    want = max(18 * shape.r, 800.0)
    if total <= want * 1.5:
        return [p]
    n = int(np.ceil(total / want))
    cum = np.concatenate([[0], np.cumsum(seg)])
    at = np.linspace(0, total, n + 1)
    q = np.stack([np.interp(at, cum, p[:, 0]), np.interp(at, cum, p[:, 1])], 1)
    out = []
    for i in range(n):
        inner = p[(cum > at[i]) & (cum < at[i + 1])]
        out.append(np.vstack([q[i:i + 1], inner, q[i + 1:i + 2]]).astype(np.float32))
    return out


def _margin(shape, box):
    return int(max(5 * shape.r, 0.7 * max(box[2] - box[0], box[3] - box[1]), 48))


def window(shape, W, H):
    """Largest rectangle this fill may read."""
    from .heal import _clip, _grow
    rs = []
    for p in _chunks(shape):
        lo, hi = p.min(0), p.max(0)
        b = _grow((lo[0], lo[1], hi[0] + 1, hi[1] + 1), shape.outer + 2)
        rs.append(_grow(b, _margin(shape, b)))
    rs = np.array(rs)
    return _clip((np.floor(rs[:, 0].min()), np.floor(rs[:, 1].min()), np.ceil(rs[:, 2].max()), np.ceil(rs[:, 3].max())), W, H)


def do_fill(canvas, shape, others, seed, opacity, plans, plan_key):
    from .heal import Canvas, Shape, _clip, _finish, _grow, _hit
    W, H = canvas.W, canvas.H
    parts = _chunks(shape)

    def piece(i, cv, todo):
        s = Shape.__new__(Shape)
        s.p, s.r, s.inner, s.outer = parts[i], shape.r, shape.inner, shape.outer
        lo, hi = s.p.min(0), s.p.max(0)
        s.box = (int(np.floor(lo[0])), int(np.floor(lo[1])), int(np.ceil(hi[0])) + 1, int(np.ceil(hi[1])) + 1)
        box = _clip(s.rect(2), W, H)
        if box[2] - box[0] < 2 or box[3] - box[1] < 2:
            return []
        win = _clip(_grow(box, _margin(shape, box)), W, H)
        rest = None
        if len(todo):
            rest = Shape.__new__(Shape)
            rest.p, rest.r, rest.inner, rest.outer = np.vstack([parts[j] for j in todo]), shape.r, shape.inner, shape.outer
        rect, R, T = _solve(cv, s, rest, [o for o in others if _hit(o.rect(), win)], box, win, seed, plans, f"{plan_key}:{i}")
        return _finish(rect, None, T, R, s.dist(rect), s, 1.0, W, H)
    out = []
    for i in range(len(parts)):     # each piece continues what the last one made
        out.extend(piece(i, Canvas(canvas.base, list(canvas.patches) + out), range(i + 1, len(parts))))
    if opacity < 1:
        for p in out:
            p.a = (p.a.astype(np.float32) * opacity).astype(np.float16)
    return out


def _read_cells(canvas, r, k):
    """Window averaged to k x k cells; sparse sampling when cells are large."""
    if k == 1:
        return enc(canvas.read(r))
    if k >= 4 and not canvas.patches:
        x = np.asarray(canvas.base[r[1]:r[3]:2, r[0]:r[2]:2], np.float32)
        return shrink(enc(x), k // 2)
    return shrink(enc(canvas.read(r)), k)


def _solve(canvas, shape, rest, others, box, win, seed, plans, pk):
    """Returns (rect, filled log image, original log image) at compute resolution."""
    r0 = shape.outer
    area = float((shape.dist(box, max(1, int(r0 / 12))) < r0).sum()) * max(1, int(r0 / 12)) ** 2
    bw, bh = box[2] - box[0], box[3] - box[1]
    k = 1
    while area / k ** 2 > WORK_AREA or bw * bh / k ** 2 > 45000:
        k *= 2
    # align the window to the work grid
    wx0, wy0 = win[0], win[1]
    nw, nh = (win[2] - wx0) // k, (win[3] - wy0) // k
    win = (wx0, wy0, wx0 + nw * k, wy0 + nh * k)
    I = _read_cells(canvas, win, k)[:nh, :nw]
    hole = shape.dist(win, k)[:nh, :nw] < r0 + 0.75 * k
    bad = hole.copy()
    if rest is not None:
        bad |= rest.dist(win, k)[:nh, :nw] < r0 + 0.75 * k
    for o in others:
        m = o.dist(win, k)[:nh, :nw] < o.outer + 0.5 * k
        bad |= m & ~hole
    if bad.all():
        bad = hole.copy()
    S = max(canvas.W, canvas.H)
    plan = plans.get(pk)
    rng = np.random.default_rng(1000 + int(seed))
    if plan is None:
        guide = lama.structure(I, bad) if lama.wanted(shape.r, S) else None
        lab, offs, V = _synth(I, hole, bad, rng, int(seed), guide)
        offs_n = [((ox * k) / S, (oy * k) / S) for ox, oy in offs]
        plans.put(pk, (lab.astype(np.int16), offs_n, [w / S for w in win]), lab.size * 2 + 4096)
    else:
        lab0, offs_n, pw = plan
        # same solution at another decode level: resample the offset map, then settle
        lh, lw = lab0.shape
        xs = (((win[0] + (np.arange(nw) + 0.5) * k) / S - pw[0]) / (pw[2] - pw[0]) * lw).astype(int).clip(0, lw - 1)
        ys = (((win[1] + (np.arange(nh) + 0.5) * k) / S - pw[1]) / (pw[3] - pw[1]) * lh).astype(int).clip(0, lh - 1)
        lab = lab0[ys][:, xs].astype(np.int32)
        offs = [(int(round(a * S / k)), int(round(b * S / k))) for a, b in offs_n]
        lab, offs, V = _settle(I, hole, bad, lab, offs)
    G, fine = _tone(I, hole, bad, lab, offs, V, k)
    m = 3 * k
    big = max(box[0] - m, win[0]), max(box[1] - m, win[1]), min(box[2] + m, win[2]), min(box[3] + m, win[3])
    big = min(big[0], box[0]), min(big[1], box[1]), max(big[2], box[2]), max(big[3], box[3])
    return _copy_full(canvas, shape, big, win, k, I, hole, lab, fine, G)


# ---------------------------------------------------------------- synthesis

class _Level:
    """One scale: padded features so that any shifted crop can be sliced without bounds checks."""

    def __init__(self, I, hole, bad):
        h, w = hole.shape
        ys, xs = np.nonzero(hole)
        self.y0, self.y1 = max(0, ys.min() - P), min(h, ys.max() + P + 1)
        self.x0, self.x1 = max(0, xs.min() - P), min(w, xs.max() + P + 1)
        self.h, self.w = h, w
        self.pad = max(self.y1 - self.y0, self.x1 - self.x0) + 2
        self.I = I
        self.hole = hole
        ch = hole[self.y0:self.y1, self.x0:self.x1]
        self.ch = ch
        # centres whose patch touches the hole
        self.act = cv2.dilate(ch.astype(np.uint8), np.ones(_BOX, np.uint8)) > 0
        ok = cv2.erode((~bad).astype(np.uint8), np.ones(_BOX, np.uint8), borderType=cv2.BORDER_CONSTANT, borderValue=0)
        if ok.sum() < 30:
            ok = cv2.erode((~bad).astype(np.uint8), np.ones((3, 3), np.uint8), borderType=cv2.BORDER_CONSTANT, borderValue=0)
        if ok.sum() < 1:
            ok = (~bad).astype(np.uint8)
        self.ok = cv2.copyMakeBorder(ok, *[self.pad] * 4, cv2.BORDER_CONSTANT, value=0) > 0
        self.Ip = cv2.copyMakeBorder(I, *[self.pad] * 4, cv2.BORDER_REPLICATE)
        L = I.mean(2)
        self.gw = 1.3
        gx = cv2.copyMakeBorder(L, 0, 0, 0, 1, cv2.BORDER_REPLICATE)
        gy = cv2.copyMakeBorder(L, 0, 1, 0, 0, cv2.BORDER_REPLICATE)
        F = np.dstack([I * 0.75, (gx[:, 1:] - gx[:, :-1]) * self.gw, (gy[1:] - gy[:-1]) * self.gw]).astype(np.float32)
        self.Fp = cv2.copyMakeBorder(F[..., :4], *[self.pad] * 4, cv2.BORDER_REPLICATE)
        self.Fp5 = cv2.copyMakeBorder(F[..., 4], *[self.pad] * 4, cv2.BORDER_REPLICATE)
        dt = cv2.distanceTransform(ch.astype(np.uint8), cv2.DIST_L2, 3)
        self.conf = np.power(1.35, -np.minimum(dt, 12)).astype(np.float32)
        self.confn = cv2.boxFilter(self.conf, -1, _BOX, normalize=False, borderType=cv2.BORDER_CONSTANT)

    def crop(self, A, o=(0, 0)):
        y, x = self.y0 + self.pad + o[1], self.x0 + self.pad + o[0]
        return A[y:y + self.y1 - self.y0, x:x + self.x1 - self.x0]

    def legal(self, o):
        y, x = self.y0 + self.pad + o[1], self.x0 + self.pad + o[0]
        return y >= 0 and x >= 0 and y + self.y1 - self.y0 <= self.ok.shape[0] and x + self.x1 - self.x0 <= self.ok.shape[1]

    def features(self, V):
        """Features of the current estimate over the crop."""
        L = V.mean(2)
        a = cv2.copyMakeBorder(L, 0, 1, 0, 1, cv2.BORDER_REPLICATE)
        F = np.dstack([V * 0.75, (a[:-1, 1:] - a[:-1, :-1]) * self.gw]).astype(np.float32)
        return F, ((a[1:, :-1] - a[:-1, :-1]) * self.gw).astype(np.float32)

    def cost(self, FV, o):
        d = cv2.subtract(FV[0], self.crop(self.Fp, o))
        e = cv2.transform(cv2.multiply(d, d), np.ones((1, 4), np.float32))
        d5 = cv2.subtract(FV[1], self.crop(self.Fp5, o))
        e = cv2.multiply(e + d5 * d5, self.conf)
        return cv2.boxFilter(e, -1, _BOX, normalize=False, borderType=cv2.BORDER_CONSTANT) / self.confn

    def vote(self, lab, offs, best, grads=False):
        """Weighted average of all overlapping patches; box-filtering each offset's support."""
        s = max(float(np.median(best[self.act])), 1e-5)
        wmap = np.exp(-np.minimum(best / (1.5 * s), 8)).astype(np.float32) + 1e-4
        num = np.zeros(lab.shape + (3,), np.float32)
        den = np.zeros(lab.shape, np.float32)
        gx, gy = (np.zeros_like(num), np.zeros_like(num)) if grads else (None, None)
        H, W = lab.shape
        for i in np.unique(lab[self.act]):
            if i < 0:
                continue
            m = (lab == i) & self.act
            ys, xs = np.nonzero(m.any(1))[0], np.nonzero(m.any(0))[0]
            a, b, c, d = max(0, ys[0] - P), min(H, ys[-1] + P + 1), max(0, xs[0] - P), min(W, xs[-1] + P + 1)
            sl = np.s_[a:b, c:d]
            w = cv2.boxFilter(m[sl] * wmap[sl], -1, _BOX, normalize=False, borderType=cv2.BORDER_CONSTANT)
            src = self.crop(self.Ip, offs[i])[sl]
            num[sl] += w[..., None] * src
            den[sl] += w
            if grads:
                y, x = self.y0 + self.pad + offs[i][1], self.x0 + self.pad + offs[i][0]
                y2, x2 = min(y + 1, self.Ip.shape[0] - H), min(x + 1, self.Ip.shape[1] - W)
                gx[sl] += w[..., None] * (self.Ip[y:y + H, x2:x2 + W][sl] - src)
                gy[sl] += w[..., None] * (self.Ip[y2:y2 + H, x:x + W][sl] - src)
        n = np.maximum(den, 1e-12)[..., None]
        V = self.crop(self.Ip).copy()
        put = self.ch & (den > 0)
        V[put] = (num / n)[put]
        return (V, gx / n, gy / n) if grads else V

    def search(self, V, cands, lab=None, offs=None, coh=0.0):
        """Best candidate offset for every patch; ties and near-ties favour coherent regions."""
        FV = self.features(V)
        best = np.full(self.ch.shape, 1e9, np.float32)
        out = np.full(self.ch.shape, -1, np.int32)
        prev = {}
        bonus = 0.0
        if lab is not None and coh > 0:
            prev = {o: i for i, o in enumerate(offs)}
            bonus = coh
        raw = best.copy()
        kept = []
        for o in cands:
            if not self.legal(o):
                continue
            ok = self.crop(self.ok, o)
            if not ok.any():
                continue
            c = self.cost(FV, o)
            j = prev.get(o)
            e = c
            if j is not None:
                sup = cv2.boxFilter((lab == j).astype(np.float32), -1, (5, 5), normalize=True, borderType=cv2.BORDER_REPLICATE)
                e = c * (1 - bonus * sup)
            m = ok & (e < best)
            if m.any():
                n = len(kept)
                kept.append(o)
                best[m] = e[m]
                raw[m] = c[m]
                out[m] = n
        out[~self.act] = -1
        return out, kept, raw


def _compact(lab, offs, act, cap=None):
    """Drop unused offsets; most used first."""
    ids, cnt = np.unique(lab[act & (lab >= 0)], return_counts=True)
    order = ids[np.argsort(-cnt)]
    if cap:
        order = order[:cap]
    remap = np.full(len(offs) + 1, -1, np.int32)
    remap[order] = np.arange(len(order))
    return np.where(lab >= 0, remap[lab], -1), [offs[i] for i in order]


def _pyramid(I, hole, bad):
    lv = [(I, hole, bad)]
    while True:
        I, hole, bad = lv[-1]
        th = 2 * float(cv2.distanceTransform(cv2.copyMakeBorder(hole.astype(np.uint8), 1, 1, 1, 1, cv2.BORDER_CONSTANT, value=0), cv2.DIST_L2, 3).max())
        if th < 7 or min(hole.shape) < 34 or len(lv) >= 7:
            return lv
        up = lambda m: shrink(m.astype(np.float32), 2) > 0.25
        # average only trustworthy pixels so the removed object cannot leak into coarse sources
        g = (~bad).astype(np.float32)
        gw = shrink(g, 2)
        J = shrink(I * g[..., None], 2) / np.maximum(gw, 1e-6)[..., None]
        J = np.where(gw[..., None] > 0, J, shrink(I, 2))
        lv.append((J.astype(np.float32), up(hole), up(bad)))


def _init(I, hole, bad):
    """Smooth first guess from the surroundings."""
    w = (~(hole | bad)).astype(np.float32)
    if w.sum() < 1:
        w = (~hole).astype(np.float32) + 1e-3
    return np.where(hole[..., None], membrane(I * (w[..., None] > 0), w, 3.0), I).astype(np.float32)


def _synth(I, hole, bad, rng, seed, guide=None):
    lv = _pyramid(I, hole, bad)
    gd = [guide]
    for _ in lv[1:]:
        gd.append(None if guide is None else shrink(gd[-1], 2))
    V = lab = offs = None
    n = len(lv)
    for li in range(n - 1, -1, -1):
        J, hh, bb = lv[li]
        if not hh.any():
            continue
        L = _Level(J, hh, bb)
        H, W = hh.shape
        near = np.array([(dx, dy) for dy in (-1, 0, 1) for dx in (-1, 0, 1)])
        if V is None:
            V = (_init(J, hh, bb) if guide is None else np.where(hh[..., None], gd[li], J))[L.y0:L.y1, L.x0:L.x1]
            ch, cw = L.ch.shape
            oy = np.arange(-(L.y0 + ch - P), H - L.y0 - P)
            ox = np.arange(-(L.x0 + cw - P), W - L.x0 - P)
            allo = np.stack(np.meshgrid(ox, oy), -1).reshape(-1, 2)
            it = 5
            pool = allo
        else:
            # carry the solution one octave up
            pl, po = lab, offs
            ph, pw = pl.shape
            yy = np.clip((np.arange(L.y0, L.y1) // 2) - py0, 0, ph - 1)
            xx = np.clip((np.arange(L.x0, L.x1) // 2) - px0, 0, pw - 1)
            lab = pl[yy][:, xx]
            offs = [(2 * a, 2 * b) for a, b in po]
            lab = _fill_labels(lab)
            V = L.vote(lab, offs, np.ones(lab.shape, np.float32))
            it = 2 if li == 0 else 3
            pool = None
        for t in range(it):
            if offs is None or lab is None:
                sel = pool if len(pool) <= 900 else pool[rng.permutation(len(pool))[:900]]
                cands = [tuple(int(v) for v in o) for o in sel]
            else:
                used = np.array(offs[:150 if t else 220])
                ex = [used]
                if t == 0 or pool is not None:
                    ex.append((used[:24 if li == 0 else 36][:, None] + near[None]).reshape(-1, 2))
                if pool is not None:
                    ex.append(pool[rng.permutation(len(pool))[:160]])
                elif t == 0:  # a few fresh ideas at each scale
                    m = 40
                    ex.append(np.stack([rng.integers(-L.x0 - L.ch.shape[1] + P, W - L.x0 - P + 1, m), rng.integers(-L.y0 - L.ch.shape[0] + P, H - L.y0 - P + 1, m)], 1))
                c = np.unique(np.vstack(ex), axis=0)
                cands = [tuple(int(v) for v in o) for o in c]
            if guide is not None:  # look for photo texture that follows the suggested structure
                L.conf = np.maximum(L.conf, 0.35)
                L.confn = cv2.boxFilter(L.conf, -1, _BOX, normalize=False, borderType=cv2.BORDER_CONSTANT)
                g = 0.75 if li > 1 else 0.5
                V = np.where(L.ch[..., None], (1 - g) * V + g * gd[li][L.y0:L.y1, L.x0:L.x1], V).astype(np.float32)
            nl, no, best = L.search(V, cands, lab, offs, 0.35 if li else 0.5)
            if not len(no):
                break
            lab, offs = _compact(nl, no, L.act)
            lab = _fill_labels(lab)
            V = L.vote(lab, offs, best)
        if lab is None or offs is None:
            lab, offs = np.zeros(L.ch.shape, np.int32), [(0, 0)]
        py0, px0 = L.y0, L.x0
    full = np.full(hole.shape, -1, np.int32)
    full[L.y0:L.y1, L.x0:L.x1] = lab
    return full, offs, V


def _fill_labels(lab):
    """Give unlabelled cells their nearest label."""
    m = lab < 0
    if not m.any() or m.all():
        return np.where(m, 0, lab)
    _, idx = cv2.distanceTransformWithLabels(m.astype(np.uint8), cv2.DIST_L2, 3, labelType=cv2.DIST_LABEL_PIXEL)
    flat = np.zeros(idx.max() + 1, np.int32)
    flat[idx[~m]] = lab[~m]
    return flat[idx]


def _settle(I, hole, bad, lab, offs):
    L = _Level(I, hole, bad)
    l = _fill_labels(lab[L.y0:L.y1, L.x0:L.x1])
    V = L.vote(l, offs, np.ones(l.shape, np.float32))
    top = np.array(offs[:24])
    near = np.array([(dx, dy) for dy in (-1, 0, 1) for dx in (-1, 0, 1)])
    c = np.unique(np.vstack([(top[:, None] + near[None]).reshape(-1, 2), np.array(offs)]), axis=0)
    nl, no, best = L.search(V, [tuple(int(v) for v in o) for o in c], l, offs, 0.6)
    if len(no):
        l, offs = _compact(nl, no, L.act)
        l = _fill_labels(l)
        V = L.vote(l, offs, best)
    full = np.full(hole.shape, -1, np.int32)
    full[L.y0:L.y1, L.x0:L.x1] = l
    return full, offs, V


def _tone(I, hole, bad, lab, offs, V, k):
    """Seam-free tone at the work scale (Poisson), and sub-cell offsets for the full-res copy."""
    L = _Level(I, hole, bad)
    l = lab[L.y0:L.y1, L.x0:L.x1]
    V, gx, gy = L.vote(l, offs, np.ones(l.shape, np.float32), grads=True)
    # the copy continued past the hole edge: its mismatch there is what the solve has to remove
    ext = _extend(L, l, offs)
    V = np.where(L.ch[..., None], V, ext)
    v = np.pad(V, ((1, 1), (1, 1), (0, 0)), mode="edge")
    lap = v[:-2, 1:-1] + v[2:, 1:-1] + v[1:-1, :-2] + v[1:-1, 2:] - 4 * V
    gx[:, -1] = 0           # nothing flows through the frame's own edge
    gy[-1] = 0
    div = gx.copy()
    div[:, 1:] -= gx[:, :-1]
    div += gy
    div[1:] -= gy[:-1]
    use = ~bad[L.y0:L.y1, L.x0:L.x1]
    known = use.astype(np.float32)
    D = as3(cv2.GaussianBlur((L.crop(L.Ip) - ext) * known[..., None], (0, 0), 1.0)) / np.maximum(cv2.GaussianBlur(known, (0, 0), 1.0), 1e-3)[..., None]
    # a leftover of the removed object at the rim is not a tone difference: do not let it bleed in
    known = known / (1 + np.abs(D).max(-1) ** 2 / 0.9 ** 2) ** 3
    rhs = np.where(L.ch[..., None], div - lap, 0)
    E = _poisson(D, known, rhs)
    E = soften(E, D.astype(np.float32), known.astype(np.float32), 1.0, 8.0, rhs.astype(np.float32))
    # brightness may follow the surroundings freely, colour only so far: a leaf must not turn teal
    m = E.mean(-1, keepdims=True)
    hue = E - m
    G = V + m + hue / np.sqrt(1 + (hue / 0.45) ** 2)
    FV = L.features(np.where(L.ch[..., None], V, L.crop(L.Ip)))
    fine = []
    for i, o in enumerate(offs):
        m = (l == i) & L.act
        n = int(m.sum())
        dx = dy = 0.0
        if k > 1 and n >= 6:
            f = lambda q: float(L.cost(FV, q)[m].mean()) if L.legal(q) else np.inf
            c0, xm, xp, ym, yp = f(o), f((o[0] - 1, o[1])), f((o[0] + 1, o[1])), f((o[0], o[1] - 1)), f((o[0], o[1] + 1))
            dx, dy = _vertex(xm, c0, xp), _vertex(ym, c0, yp)
        fine.append((int(round((o[0] + dx) * k)), int(round((o[1] + dy) * k))))
    return (G, V, (L.x0, L.y0)), fine


def _extend(L, l, offs):
    """What the chosen offsets predict for the known rim (to measure tone mismatch there)."""
    out = L.crop(L.Ip).copy()
    for i in np.unique(l[L.act]):
        m = (l == i) & L.act
        out[m] = L.crop(L.Ip, offs[i])[m]
    return out


def _vertex(a, b, c):
    if not (np.isfinite(a) and np.isfinite(c)) or b > min(a, c):
        return 0.0
    d = a - 2 * b + c
    return float(np.clip(0.5 * (a - c) / d, -0.5, 0.5)) if d > 1e-9 else 0.0


def _poisson(D, known, rhs, keep=0.0005):
    """lap E = rhs in the hole, E close to D where known (and weakly to 0). Cascadic multigrid."""
    h, w = known.shape
    if min(h, w) > 10:
        kk = shrink(known, 2)
        Dc = as3(shrink(D * known[..., None], 2)) / np.maximum(kk, 1e-6)[..., None]
        u = _poisson(Dc, kk, as3(shrink(rhs, 2)) * 4, min(keep * 4, 0.3))
        u = as3(cv2.resize(u, (u.shape[1] * 2, u.shape[0] * 2), interpolation=cv2.INTER_LINEAR))[:h, :w]
        it = 16
    else:
        u = np.zeros_like(D)
        it = 50
    lw = 0.8 * known[..., None]
    yy, xx = np.indices((h, w))
    red = ((yy + xx) & 1).astype(np.float32)[..., None]
    b = lw * D - rhs
    d = 1 / (4 + lw + keep)
    for _ in range(it):
        for m in (red, 1 - red):
            p = as3(cv2.copyMakeBorder(u, 1, 1, 1, 1, cv2.BORDER_REPLICATE))
            u = u + m * 1.4 * ((p[:-2, 1:-1] + p[2:, 1:-1] + p[1:-1, :-2] + p[1:-1, 2:] + b) * d - u)
    return u.astype(np.float32)


# ---------------------------------------------------------------- full resolution

def _copy_full(canvas, shape, box, win, k, I, hole, lab, fine, tone):
    G, V, (lx, ly) = tone
    T = enc(canvas.read(box))
    h, w = T.shape[:2]
    lh, lw = G.shape[:2]
    l = lab[ly:ly + lh, lx:lx + lw]
    # position of the box inside the label crop, in cells
    ax, ay = (box[0] - win[0]) / k - lx, (box[1] - win[1]) / k - ly
    M = np.float32([[1 / k, 0, ax + 0.5 / k - 0.5], [0, 1 / k, ay + 0.5 / k - 0.5]])
    up = lambda a, inter=cv2.INTER_LINEAR: cv2.warpAffine(a, M, (w, h), flags=inter | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REPLICATE)
    need = shape.dist(box) < shape.outer + 2.5 * k  # a little past the rim so tone meets it exactly
    if k == 1:
        xs = np.clip(np.arange(w) + int(round(ax)), 0, lw - 1)
        ys = np.clip(np.arange(h) + int(round(ay)), 0, lh - 1)
        L = l[ys][:, xs]
    else:
        best = np.full((h, w), -1.0, np.float32)
        L = np.zeros((h, w), np.int32)
        for i in np.unique(l):
            sup = cv2.GaussianBlur((l == i).astype(np.float32), (0, 0), 0.7)
            ys, xs = np.nonzero(sup.max(1) > 0.02)[0], np.nonzero(sup.max(0) > 0.02)[0]
            if not len(ys):
                continue
            s = _span(ys, xs, ax, ay, k, w, h)
            if s is None:
                continue
            q = _up_part(sup, M, s)
            m = q > best[s]
            best[s][m] = q[m]
            L[s][m] = i
    C = T.copy()
    E = np.zeros_like(T)
    W, H = canvas.W, canvas.H
    for i in np.unique(L[need]):
        m = (L == i) & need
        ys, xs = np.nonzero(m.any(1))[0], np.nonzero(m.any(0))[0]
        s = np.s_[ys[0]:ys[-1] + 1, xs[0]:xs[-1] + 1]
        ox, oy = fine[i]
        src = enc(canvas.read((box[0] + s[1].start + ox, box[1] + s[0].start + oy, box[0] + s[1].stop + ox, box[1] + s[0].stop + oy)))
        mm = m[s]
        C[s][mm] = src[mm]
        # tone correction, smooth inside this offset's region only, so seams stay invisible
        cell = max(k, 2)
        mf = mm.astype(np.float32)
        nm = shrink(mf, cell)
        g = _up_part(G, M, s)
        d = as3(shrink((g - src) * mf[..., None], cell))
        pad = 3
        nb = cv2.GaussianBlur(cv2.copyMakeBorder(nm, *[pad] * 4, cv2.BORDER_CONSTANT), (0, 0), 1.1)[pad:-pad, pad:-pad]
        db = as3(cv2.GaussianBlur(cv2.copyMakeBorder(d, *[pad] * 4, cv2.BORDER_CONSTANT), (0, 0), 1.1))[pad:-pad, pad:-pad]
        e = db / np.maximum(nb, 1e-4)[..., None]
        sh, sw = mm.shape
        e = as3(cv2.resize(e, (e.shape[1] * cell, e.shape[0] * cell), interpolation=cv2.INTER_LINEAR))[:sh, :sw]
        E[s][mm] = e[mm]
    return box, C + E, T


def _span(ys, xs, ax, ay, k, w, h):
    y0, y1 = int(np.floor((ys[0] - ay - 1) * k)), int(np.ceil((ys[-1] + 2 - ay) * k))
    x0, x1 = int(np.floor((xs[0] - ax - 1) * k)), int(np.ceil((xs[-1] + 2 - ax) * k))
    y0, x0, y1, x1 = max(0, y0), max(0, x0), min(h, y1), min(w, x1)
    return None if y0 >= y1 or x0 >= x1 else np.s_[y0:y1, x0:x1]


def _up_part(a, M, s):
    m = M.copy()
    m[:, 2] += M[:, 0] * s[1].start + M[:, 1] * s[0].start
    return cv2.warpAffine(a, m, (s[1].stop - s[1].start, s[0].stop - s[0].start), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REPLICATE)
