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
from ._img import bbox, blur, dilate, enc, neighbours, relax, shrink, smooth_over, soften
from .canvas import Canvas, clip, finish, grow, overlap

P = 3                 # patch half width at every synthesis scale
WORK_AREA = 11000     # unknown pixels at the finest synthesis scale
_BOX = (2 * P + 1, 2 * P + 1)
_NEAR = np.array([(dx, dy) for dy in (-1, 0, 1) for dx in (-1, 0, 1)])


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
    return [np.vstack([q[i], p[(cum > at[i]) & (cum < at[i + 1])], q[i + 1]]).astype(np.float32) for i in range(n)]


def _pieces(shape, W, H):
    """(path, its box, the window it may read) for every piece of a stroke."""
    out = []
    for p in _chunks(shape):
        box = clip(shape.along(p).rect(2), W, H)
        margin = int(max(5 * shape.r, 0.7 * max(box[2] - box[0], box[3] - box[1]), 48))
        out.append((p, box, clip(grow(box, margin), W, H)))
    return out


def window(shape, W, H):
    """Largest rectangle this fill may read."""
    a = np.array([win for _, _, win in _pieces(shape, W, H)])
    return (*a[:, :2].min(0).tolist(), *a[:, 2:].max(0).tolist())


def do_fill(canvas, shape, others, seed, opacity, plans, plan_key):
    pieces = _pieces(shape, canvas.W, canvas.H)
    out = []
    for i, (path, box, win) in enumerate(pieces):     # each piece continues what the last one made
        if box[2] - box[0] < 2 or box[3] - box[1] < 2:
            continue
        cv, s = Canvas(canvas.base, canvas.patches + out), shape.along(path)
        rest = shape.along(np.vstack([p for p, _, _ in pieces[i + 1:]])) if i + 1 < len(pieces) else None
        got = _solve(cv, s, rest, [o for o in others if overlap(o.rect(), win)], box, win, seed, plans, f"{plan_key}:{i}")
        if got:
            rect, R, T = got
            out += finish(rect, T, R, s.dist(rect), s, 1.0)
    if opacity < 1:
        for p in out:
            p.px[..., 3] = p.px[..., 3].astype(np.float32) * opacity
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
    c = max(1, int(r0 / 12))
    area = float((shape.dist(box, c) < r0).sum()) * c ** 2
    bw, bh = box[2] - box[0], box[3] - box[1]
    k = 1
    while area / k ** 2 > WORK_AREA or bw * bh / k ** 2 > 45000:
        k *= 2
    # align the window to the work grid
    nw, nh = (win[2] - win[0]) // k, (win[3] - win[1]) // k
    win = (win[0], win[1], win[0] + nw * k, win[1] + nh * k)
    I = _read_cells(canvas, win, k)
    hole = shape.dist(win, k) < r0 + 0.75 * k
    if not hole.any():      # only the corner of its box is on the photo
        return None
    bad = hole.copy()
    if rest is not None:
        bad |= rest.dist(win, k) < r0 + 0.75 * k
    for o in others:
        bad |= o.dist(win, k) < o.outer + 0.5 * k
    if bad.all():
        bad = hole
    S = max(canvas.W, canvas.H)
    L = _Level(I, hole, bad)
    plan = plans.get(pk)
    if plan is None:
        guide = lama.structure(I, bad) if lama.wanted(shape.r, S) else None
        lab, offs = _synth(I, hole, bad, seed, guide)
        full = np.full(hole.shape, -1, np.int16)
        full[L.y0:L.y1, L.x0:L.x1] = lab
        plans.put(pk, (full, np.array(offs) * k / S, np.array(win) / S), full.nbytes + 4096)
    else:
        # same solution at another decode level: resample the offset map, then settle
        full, offs, old = plan

        def at(i, n, size):
            """Column (i=0) or row (i=1) of the stored map for each of our n cells."""
            q = ((win[i] + (np.arange(n) + 0.5) * k) / S - old[i]) / (old[i + 2] - old[i])
            return (q * size).astype(int).clip(0, size - 1)
        lab = full[at(1, nh, full.shape[0])][:, at(0, nw, full.shape[1])].astype(np.int32)
        lab, offs = _settle(L, lab, np.round(offs * S / k).astype(int))
    G, fine = _tone(L, bad, lab, offs, k)
    m = 3 * k
    big = max(box[0] - m, win[0]), max(box[1] - m, win[1]), min(box[2] + m, win[2]), min(box[3] + m, win[3])
    big = min(big[0], box[0]), min(big[1], box[1]), max(big[2], box[2]), max(big[3], box[3])
    return _copy_full(canvas, shape, big, win, k, L, lab, fine, G)


# ---------------------------------------------------------------- synthesis

class _Level:
    """One scale: padded features so that any shifted crop can be sliced without bounds checks."""

    def __init__(self, I, hole, bad):
        h, w = hole.shape
        y0, y1, x0, x1 = bbox(hole)
        self.y0, self.y1, self.x0, self.x1 = max(0, y0 - P), min(h, y1 + P), max(0, x0 - P), min(w, x1 + P)
        self.pad = pad = max(self.y1 - self.y0, self.x1 - self.x0) + 2
        # offsets (x, y) for which the shifted crop still lies in the padded picture
        self.lo, self.hi = (-self.x0 - pad, -self.y0 - pad), (w + pad - self.x1, h + pad - self.y1)
        self.ch = hole[self.y0:self.y1, self.x0:self.x1]
        self.act = dilate(self.ch, 2 * P + 1)       # centres whose patch touches the hole
        for n, enough in ((2 * P + 1, 30), (3, 1), (1, 0)):
            ok = cv2.erode((~bad).astype(np.uint8), np.ones((n, n), np.uint8), borderType=cv2.BORDER_CONSTANT, borderValue=0)
            if ok.sum() >= enough:
                break
        self.ok = cv2.copyMakeBorder(ok, *[pad] * 4, cv2.BORDER_CONSTANT) > 0
        self.Ip, self.Fp, self.Fp5 = (cv2.copyMakeBorder(a, *[pad] * 4, cv2.BORDER_REPLICATE) for a in (I, *self.features(I)))
        dt = cv2.distanceTransform(self.ch.astype(np.uint8), cv2.DIST_L2, 3)
        self.trust(np.power(1.35, -np.minimum(dt, 12)).astype(np.float32))

    def trust(self, conf):
        """Set how much each cell of the current estimate counts."""
        self.conf = conf
        self.confn = cv2.boxFilter(conf, -1, _BOX, normalize=False, borderType=cv2.BORDER_CONSTANT)

    def crop(self, A, o=(0, 0)):
        y, x = self.y0 + self.pad + o[1], self.x0 + self.pad + o[0]
        return A[y:y + self.y1 - self.y0, x:x + self.x1 - self.x0]

    def features(self, V):
        """Colour and horizontal slope (4 channels), and vertical slope."""
        a = cv2.copyMakeBorder(V.mean(2), 0, 1, 0, 1, cv2.BORDER_REPLICATE)
        F = np.dstack([V * 0.75, (a[:-1, 1:] - a[:-1, :-1]) * 1.3]).astype(np.float32)
        return F, ((a[1:, :-1] - a[:-1, :-1]) * 1.3).astype(np.float32)

    def cost(self, FV, o):
        d = cv2.subtract(FV[0], self.crop(self.Fp, o))
        e = cv2.transform(cv2.multiply(d, d), np.ones((1, 4), np.float32))
        d5 = cv2.subtract(FV[1], self.crop(self.Fp5, o))
        e = cv2.multiply(e + d5 * d5, self.conf)
        return cv2.boxFilter(e, -1, _BOX, normalize=False, borderType=cv2.BORDER_CONSTANT) / self.confn

    def vote(self, lab, offs, best=None):
        """Weighted average of all overlapping patches, by box-filtering each offset's support: the picture and its two slopes."""
        best = np.ones(lab.shape, np.float32) if best is None else best
        s = max(float(np.median(best[self.act])), 1e-5)
        wmap = np.exp(-np.minimum(best / (1.5 * s), 8)).astype(np.float32) + 1e-4
        num, gx, gy = np.zeros((3, *lab.shape, 3), np.float32)
        den = np.zeros(lab.shape, np.float32)
        for i in np.unique(lab[self.act]):
            m = (lab == i) & self.act
            y0, y1, x0, x1 = bbox(m)
            sl = np.s_[max(0, y0 - P):y1 + P, max(0, x0 - P):x1 + P]
            w = cv2.boxFilter(m[sl] * wmap[sl], -1, _BOX, normalize=False, borderType=cv2.BORDER_CONSTANT)
            o = offs[i]
            src = self.crop(self.Ip, o)[sl]
            num[sl] += w[..., None] * src
            den[sl] += w
            gx[sl] += w[..., None] * (self.crop(self.Ip, (min(o[0] + 1, self.hi[0]), o[1]))[sl] - src)
            gy[sl] += w[..., None] * (self.crop(self.Ip, (o[0], min(o[1] + 1, self.hi[1])))[sl] - src)
        n = np.maximum(den, 1e-12)[..., None]
        return np.where((self.ch & (den > 0))[..., None], num / n, self.crop(self.Ip)), gx / n, gy / n

    def search(self, V, cands, lab=None, offs=(), coh=0.0):
        """Best candidate offset for every patch; ties and near-ties favour coherent regions of `lab`.
        Returns labels, the offsets they stand for (most used first) and the costs."""
        FV = self.features(V)
        raw, best = np.full((2, *self.ch.shape), 1e9, np.float32)
        out = np.full(self.ch.shape, -1, np.int32)
        prev = {tuple(o): i for i, o in enumerate(np.array(offs).tolist())}
        kept = []
        for o in cands[((cands >= self.lo) & (cands <= self.hi)).all(1)].tolist():
            ok = self.crop(self.ok, o)
            if not ok.any():
                continue
            c = e = self.cost(FV, o)
            j = prev.get(tuple(o))
            if j is not None:
                e = c * (1 - coh * cv2.blur((lab == j).astype(np.float32), (5, 5), borderType=cv2.BORDER_REPLICATE))
            m = ok & (e < best)
            if m.any():
                best[m], raw[m], out[m] = e[m], c[m], len(kept)
                kept.append(o)
        out[~self.act] = -1
        ids, n = np.unique(out[out >= 0], return_counts=True)
        ids = ids[np.argsort(-n)]
        remap = np.full(len(kept) + 1, -1, np.int32)        # the last one is for "none"
        remap[ids] = np.arange(len(ids))
        return _fill_labels(remap[out]), np.array(kept, int).reshape(-1, 2)[ids], raw


def _pyramid(I, hole, bad):
    lv = [(I, hole, bad)]
    while True:
        I, hole, bad = lv[-1]
        th = 2 * float(cv2.distanceTransform(cv2.copyMakeBorder(hole.astype(np.uint8), 1, 1, 1, 1, cv2.BORDER_CONSTANT), cv2.DIST_L2, 3).max())
        if th < 7 or min(hole.shape) < 34 or len(lv) >= 7:
            return lv
        up = lambda m: shrink(m.astype(np.float32), 2) > 0.25
        # average only trustworthy pixels so the removed object cannot leak into coarse sources
        g = (~bad).astype(np.float32)
        gw = shrink(g, 2)
        J = shrink(I * g[..., None], 2) / np.maximum(gw, 1e-6)[..., None]
        J = np.where(gw[..., None] > 0, J, shrink(I, 2))
        lv.append((J.astype(np.float32), up(hole), up(bad)))


def _around(offs):
    return (offs[:, None] + _NEAR[None]).reshape(-1, 2)


def _synth(I, hole, bad, seed, guide):
    rng = np.random.default_rng(1000 + seed)
    lv = _pyramid(I, hole, bad)
    gd = [guide]
    for _ in lv[1:]:
        gd.append(None if guide is None else shrink(gd[-1], 2))
    lab = coarse = None
    for li in range(len(lv) - 1, -1, -1):
        J, hh, bb = lv[li]
        if not hh.any():
            continue
        L = _Level(J, hh, bb)
        (H, W), (h, w) = hh.shape, L.ch.shape
        x0, y0 = P - L.x0, P - L.y0         # smallest offsets that keep part of the patch in the picture: x0 - w, y0 - h
        if coarse is None:
            w0 = (~bb).astype(np.float32)
            if w0.sum() < 1:
                w0 = (~hh).astype(np.float32) + 1e-3
            V = (smooth_over(J, hh, w0) if guide is None else np.where(hh[..., None], gd[li], J))[L.y0:L.y1, L.x0:L.x1]
            pool = np.stack(np.meshgrid(np.arange(x0 - w, W - L.x0 - P), np.arange(y0 - h, H - L.y0 - P)), -1).reshape(-1, 2)
        else:
            # carry the solution one octave up
            yy = np.clip(np.arange(L.y0, L.y1) // 2 - coarse.y0, 0, lab.shape[0] - 1)
            xx = np.clip(np.arange(L.x0, L.x1) // 2 - coarse.x0, 0, lab.shape[1] - 1)
            lab, offs, pool = lab[yy][:, xx], 2 * offs, None
            V = L.vote(lab, offs)[0]
        for t in range(5 if coarse is None else 3 if li else 2):
            if t:
                V = L.vote(lab, offs, best)[0]
            if lab is None:
                cands = pool if len(pool) <= 900 else pool[rng.permutation(len(pool))[:900]]
            else:
                ex = [offs[:150 if t else 220]]
                if t == 0 or pool is not None:
                    ex.append(_around(offs[:24 if li == 0 else 36]))
                if pool is not None:
                    ex.append(pool[rng.permutation(len(pool))[:160]])
                elif t == 0:  # a few fresh ideas at each scale
                    ex.append(np.stack([rng.integers(x0 - w, W - L.x0 - P + 1, 40), rng.integers(y0 - h, H - L.y0 - P + 1, 40)], 1))
                cands = np.unique(np.vstack(ex), axis=0)
            if guide is not None:  # look for photo texture that follows the suggested structure
                L.trust(np.maximum(L.conf, 0.35))
                g = 0.75 if li > 1 else 0.5
                V = np.where(L.ch[..., None], (1 - g) * V + g * gd[li][L.y0:L.y1, L.x0:L.x1], V).astype(np.float32)
            found = L.search(V, cands, lab, () if lab is None else offs, 0.35 if li else 0.5)
            if not len(found[1]):
                break
            lab, offs, best = found
        if lab is None:
            lab, offs = np.zeros(L.ch.shape, np.int32), np.zeros((1, 2), int)
        coarse = L
    return lab, offs


def _fill_labels(lab):
    """Give unlabelled cells their nearest label."""
    m = lab < 0
    if not m.any() or m.all():
        return np.where(m, 0, lab)
    _, idx = cv2.distanceTransformWithLabels(m.astype(np.uint8), cv2.DIST_L2, 3, labelType=cv2.DIST_LABEL_PIXEL)
    flat = np.zeros(idx.max() + 1, np.int32)
    flat[idx[~m]] = lab[~m]
    return flat[idx]


def _settle(L, lab, offs):
    lab = _fill_labels(lab[L.y0:L.y1, L.x0:L.x1])
    offs = np.clip(offs, L.lo, L.hi)        # the window can be narrower at this scale, which leaves some offsets outside it
    found = L.search(L.vote(lab, offs)[0], np.unique(np.vstack([_around(offs[:24]), offs]), axis=0), lab, offs, 0.6)
    return found[:2] if len(found[1]) else (lab, offs)


def _tone(L, bad, l, offs, k):
    """Seam-free tone at the work scale (Poisson), and sub-cell offsets for the full-res copy."""
    V, gx, gy = L.vote(l, offs)
    # the copy continued past the hole edge: its mismatch there is what the solve has to remove
    seen = L.crop(L.Ip)
    ext = seen.copy()
    for i in np.unique(l[L.act]):
        m = (l == i) & L.act
        ext[m] = L.crop(L.Ip, offs[i])[m]
    hole = L.ch[..., None]
    V = np.where(hole, V, ext)
    lap = neighbours(V) - 4 * V
    gx[:, -1] = 0           # nothing flows through the frame's own edge
    gy[-1] = 0
    div = gx.copy()
    div[:, 1:] -= gx[:, :-1]
    div += gy
    div[1:] -= gy[:-1]
    known = (~bad[L.y0:L.y1, L.x0:L.x1]).astype(np.float32)
    D = blur((seen - ext) * known[..., None], 1.0) / np.maximum(blur(known, 1.0), 1e-3)[..., None]
    # a leftover of the removed object at the rim is not a tone difference: do not let it bleed in
    known = known / (1 + np.abs(D).max(-1) ** 2 / 0.9 ** 2) ** 3
    rhs = np.where(hole, div - lap, 0)
    E = soften(_poisson(D, known, rhs), D, known, 1.0, 8.0, rhs)
    # brightness may follow the surroundings freely, colour only so far: a leaf must not turn teal
    m = E.mean(-1, keepdims=True)
    hue = E - m
    G = V + m + hue / np.sqrt(1 + (hue / 0.45) ** 2)
    FV = L.features(np.where(hole, V, seen))
    fine = []
    for i, (x, y) in enumerate(offs.tolist()):
        m = (l == i) & L.act
        dx = dy = 0.0
        if k > 1 and m.sum() >= 6:
            f = lambda x, y: float(L.cost(FV, (x, y))[m].mean()) if L.lo[0] <= x <= L.hi[0] and L.lo[1] <= y <= L.hi[1] else np.inf
            c = f(x, y)
            dx, dy = _vertex(f(x - 1, y), c, f(x + 1, y)), _vertex(f(x, y - 1), c, f(x, y + 1))
        fine.append((int(round((x + dx) * k)), int(round((y + dy) * k))))
    return G, fine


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
        Dc = shrink(D * known[..., None], 2) / np.maximum(kk, 1e-6)[..., None]
        u = _poisson(Dc, kk, shrink(rhs, 2) * 4, min(keep * 4, 0.3))
        u, it = cv2.resize(u, (u.shape[1] * 2, u.shape[0] * 2))[:h, :w], 16
    else:
        u, it = np.zeros_like(D), 50
    lw = 0.8 * known[..., None]
    return relax(u, lw * D - rhs, 1 / (4 + lw + keep), it)


# ---------------------------------------------------------------- full resolution

def _copy_full(canvas, shape, box, win, k, L, l, fine, G):
    T = enc(canvas.read(box))
    h, w = T.shape[:2]
    # position of the box inside the label crop, in cells
    ax, ay = (box[0] - win[0]) / k - L.x0, (box[1] - win[1]) / k - L.y0

    def enlarge(a, s):
        """The part `s` of the box from an array of cells."""
        M = np.float32([[1 / k, 0, ax + 0.5 / k - 0.5], [0, 1 / k, ay + 0.5 / k - 0.5]])
        M[:, 2] += M[:, 0] * s[1].start + M[:, 1] * s[0].start
        return cv2.warpAffine(a, M, (s[1].stop - s[1].start, s[0].stop - s[0].start), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REPLICATE)

    if k == 1:
        xs = np.clip(np.arange(w) + int(round(ax)), 0, l.shape[1] - 1)
        ys = np.clip(np.arange(h) + int(round(ay)), 0, l.shape[0] - 1)
        full = l[ys][:, xs]
    else:
        best = np.full((h, w), -1.0, np.float32)
        full = np.zeros((h, w), np.int32)
        for i in np.unique(l):
            sup = blur((l == i).astype(np.float32), 0.7)
            b = bbox(sup > 0.02)
            if b is None:
                continue
            span = lambda a, z, at, n: slice(max(0, int(np.floor((a - at - 1) * k))), min(n, int(np.ceil((z + 1 - at) * k))))
            s = span(b[0], b[1], ay, h), span(b[2], b[3], ax, w)
            if s[0].start >= s[0].stop or s[1].start >= s[1].stop:
                continue
            q = enlarge(sup, s)
            m = q > best[s]
            best[s][m] = q[m]
            full[s][m] = i
    need = shape.dist(box) < shape.outer + 2.5 * k  # a little past the rim so tone meets it exactly
    R = T.copy()
    for i in np.unique(full[need]):
        m = (full == i) & need
        y0, y1, x0, x1 = bbox(m)
        s = np.s_[y0:y1, x0:x1]
        ox, oy = box[0] + fine[i][0], box[1] + fine[i][1]
        src = enc(canvas.read((x0 + ox, y0 + oy, x1 + ox, y1 + oy)))
        m = m[s]
        # tone correction, smooth inside this offset's region only, so seams stay invisible
        cell = max(k, 2)
        mf = m.astype(np.float32)
        soft = lambda a: blur(cv2.copyMakeBorder(shrink(a, cell), 3, 3, 3, 3, cv2.BORDER_CONSTANT), 1.1)[3:-3, 3:-3]
        e = soft((enlarge(G, s) - src) * mf[..., None]) / np.maximum(soft(mf), 1e-4)[..., None]
        e = cv2.resize(e, (e.shape[1] * cell, e.shape[0] * cell))[:y1 - y0, :x1 - x0]
        R[s][m] = src[m] + e[m]
    return box, R, T
