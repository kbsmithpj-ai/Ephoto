"""Find blemishes: skin marks, sensor dust, and isolated specks.

Works on the preview: scale-space blobs in log brightness and redness, then a polar look at every
candidate. A blemish is an island: from every direction the surroundings come back to one even
tone. Edges, leaves, ripples and features fail that in some direction, or drown in local texture.

Everything is measured once; each spot carries the lowest sensitivity at which it is accepted, so
moving the slider only filters.
"""
from concurrent.futures import ThreadPoolExecutor

import cv2
import numpy as np

from . import masks
from ._img import LRU, LUMA, area, bbox, blur, close, dilate, enc, resize_long

LONG = 1920          # dust and specks
FACE = 640           # faces are examined at about this width
LIMIT = 400
CAP = 1.7            # how far above calm skin a busy patch may raise the bar for marks beside it
_cache = LRU(8 << 20)
_pool = ThreadPoolExecutor(3, thread_name_prefix="find")
_grid = ThreadPoolExecutor(4, thread_name_prefix="scale")     # leaf work only, never waits on itself
_ANG = np.linspace(0, 2 * np.pi, 16, endpoint=False)
_RAD = np.array([0, 0.35, 0.7, 1.0, 1.4, 1.8, 2.3, 2.9, 3.6], np.float32)


# ---------------------------------------------------------------- scale space

def _sigmas(lo, hi):
    n = max(2, int(np.ceil(np.log(hi / lo) / np.log(1.32))) + 1)
    return lo * (hi / lo) ** (np.arange(n) / (n - 1))


class _Scale:
    """Difference of Gaussians on a grid just fine enough for its size; positive for a dip of radius 1.4 sigma."""

    def __init__(self, x, sg, allow=None):
        self.sg = sg
        self.k = k = max(1, int(sg / 2.2))
        h, w = x.shape
        size = (w // k, h // k)
        fit = lambda a: a if k == 1 else area(a[:size[1] * k, :size[0] * k], *size)
        s = fit(x)
        self.r = blur(s, 1.7 * sg / k) - blur(s, sg / k)
        # typical response around each cell, as a mean of roots: a lone strong mark must not raise its own bar
        g = max(1, int(14 * sg / k / 6))
        mean = lambda a: cv2.resize(cv2.blur(area(a, max(1, size[0] // g), max(1, size[1] // g)), (13, 13)), size)
        q = cv2.sqrt(np.abs(self.r))
        self.ok = None if allow is None else fit(allow)
        if allow is None:
            self.level = 1.2 * mean(q) ** 2
        else:
            # on skin: what the calmest third of it does is normal. A brow, a strand or a jaw line nearby counts no more than
            # a few times that, or it would hide the marks around it; hair is like that everywhere and still raises the bar
            n = np.maximum(mean(self.ok), 0.08)
            lv = mean(q * self.ok) / n
            on = self.ok > 0.5
            calm = float(np.quantile(lv[on], 0.3)) if on.any() else 1.0
            self.level = 1.2 * (mean(np.minimum(q, CAP * calm) * self.ok) / n) ** 2


def _peaks(S, base, mult, sign=1, border=0, limit=1500):
    """Local maxima in place and size: columns scale, y, x (full pixels), response, local level, y, x (cells); their radii;
    and what the response has to exceed at a sensitivity: base(s), or mult(s) times the local level."""
    def local(s):
        R = sign * s.r
        D = dilate(R, 3)
        m = (R > base(1)) & (R >= D)
        b = max(1, -(-border // s.k))
        m[:b] = m[-b:] = m[:, :b] = m[:, -b:] = False
        ys, xs = np.nonzero(m)
        v, lv = R[ys, xs], s.level[ys, xs]
        keep = v > mult(1) * lv
        if s.ok is not None:
            keep &= s.ok[ys, xs] > 0.5
        return D, *(a[keep] for a in (ys, xs, v, lv))
    near = list(_grid.map(local, S))
    out = []
    for i, (s, (_, ys, xs, v, lv)) in enumerate(zip(S, near)):
        y, x = (ys + 0.5) * s.k - 0.5, (xs + 0.5) * s.k - 0.5
        keep = np.ones(len(v), bool)
        for j in (i - 1, i + 1):
            if 0 <= j < len(S):
                d, k = near[j][0], S[j].k
                keep &= v >= 0.98 * d[np.minimum((y / k).astype(int), d.shape[0] - 1), np.minimum((x / k).astype(int), d.shape[1] - 1)]
        out.append(np.stack([np.full(len(v), i), y, x, v, lv, ys, xs], 1)[keep])
    a = np.concatenate(out)
    bar = lambda s: np.maximum(base(s), mult(s) * a[:, 4])
    a = a[np.argsort(-a[:, 3] / bar(1))][:limit]
    return a, 1.4 * np.array([s.sg for s in S])[a[:, 0].astype(int)], bar


def _round(S, c, sign=1):
    """Ratio of the two curvatures of the response at each peak: 1 for a disc, near 0 for a crease."""
    out = np.zeros(len(c))
    for j, (i, y, x) in enumerate(c[:, [0, 5, 6]].astype(int)):
        r = S[i].r
        d = max(1, round(S[i].sg / S[i].k))
        h, w = r.shape
        if not (d <= y < h - d and d <= x < w - d):
            continue
        q = sign * r[y - d:y + d + 1:d, x - d:x + d + 1:d]
        xx, yy = q[1, 2] + q[1, 0] - 2 * q[1, 1], q[2, 1] + q[0, 1] - 2 * q[1, 1]
        xy = (q[2, 2] + q[0, 0] - q[2, 0] - q[0, 2]) / 4
        t, z = (xx + yy) / 2, np.hypot((xx - yy) / 2, xy)
        out[j] = (t + z) / (t - z) if t - z < 0 else 0
    return out


# ---------------------------------------------------------------- a closer look

def _polar(planes, c, r, ang=_ANG):
    """N x angles x radii x channels samples around each candidate, radii in units of r."""
    rr = _RAD * r[:, None]
    mx, my = ((at[:, None, None] + turn[None, :, None] * rr[:, None]).reshape(len(c), -1).astype(np.float32) for at, turn in ((c[:, 2], np.cos(ang)), (c[:, 1], np.sin(ang))))
    return np.stack([cv2.remap(q, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT).reshape(len(c), len(ang), len(_RAD)) for q in planes], -1)


class _Look:
    """Island statistics per candidate from polar samples of one channel (dip positive)."""

    def __init__(self, P):
        # take out the slope of the background first, or nothing on a gradient ever looks like an island
        f, rr, cs, sn = P[:, :, 5:9], _RAD[5:9], np.cos(_ANG)[None, :, None], np.sin(_ANG)[None, :, None]
        bx = 2 * (f * cs).mean(1) @ rr / (rr @ rr)
        by = 2 * (f * sn).mean(1) @ rr / (rr @ rr)
        P = P - (bx[:, None, None] * cs + by[:, None, None] * sn) * _RAD
        core = P[:, :, :3].mean((1, 2))
        out = P[:, :, 6:8].mean(2)                              # per direction, just outside
        self.core, self.ring = core, np.median(out, 1)
        self.con = self.ring - core
        c = np.maximum(np.abs(self.con), 1e-6)
        self.island = np.sort(out - core[:, None], 1)[:, 1] / c   # almost every direction must recover
        self.even = np.maximum(out.std(1), 0.7 * P[:, :, 8].std(1)) / c
        self.mid = P[:, :, 3:6].std(1).max(1) / c                 # contour equally far in all directions
        self.prof = prof = (self.ring[:, None] - P.mean(1)) / c[:, None]     # 1 inside .. 0 outside
        # how much of what is there is a plain disc on an even ground, and how steep that ground was
        fit = P.mean(1).var(1) / np.maximum(P.reshape(len(P), -1).var(1), 1e-9)
        self.fit = fit + 0.3 * (np.minimum(prof[:, 2], 1) - 0.85) - 0.1 * np.hypot(bx, by) / c


def _collect(c, r0, look, gate, score, kind, grow, extra, red=None, stray=None):
    # lowest sensitivity 0..100 from which `gate(s in 0..1)` holds all the way up; 101 = never
    low = 101 - np.logical_and.accumulate([gate(q / 100) for q in range(100, -1, -1)]).sum(0)
    # radius (in units of r0) where the mark has faded to 0.16, kept within reason
    below = look.prof < 0.16
    below[:, 0], below[:, -1] = False, True
    i, j = below.argmax(1), np.arange(len(c))
    a, b = look.prof[j, i - 1], look.prof[j, i]
    t = np.clip((a - 0.16) / np.maximum(a - b, 1e-3), 0, 1)
    r = np.clip(_RAD[i - 1] + t * (_RAD[i] - _RAD[i - 1]), 1.0, 2.6) * r0 * grow + extra
    return [{"x": float(c[i, 2]), "y": float(c[i, 1]), "r": float(r[i]), "score": float(np.clip(score[i], 0, 1)), "kind": kind, "min": int(low[i]),
             "red": 0.0 if red is None else float(red[i]), "stray": stray is not None and bool(stray[i])} for i in np.nonzero(low <= 100)[0]]


def _nms(c, w=1.0, h=1.0):
    """Most obvious first, so what a lower setting shows never depends on fainter finds."""
    c.sort(key=lambda q: (q["min"], -q["score"]))
    keep: list[dict] = []
    xy = np.zeros((len(c), 3))
    for q in c:
        p = xy[:len(keep)]
        if not (np.hypot((p[:, 0] - q["x"]) * w, (p[:, 1] - q["y"]) * h) <= 0.8 * np.maximum(p[:, 2], q["r"]) + 0.25 * np.minimum(p[:, 2], q["r"])).any():
            xy[len(keep)] = q["x"], q["y"], q["r"]
            keep.append(q)
    return keep


# ---------------------------------------------------------------- skin

def _skin_at(full, m, zones, near, fw):
    """Cut out the skin, bring it to a workable size, search it; results in picture fractions."""
    H, W = full.shape[:2]
    b = bbox(m > 100)
    if b is None:
        return []
    pad, (mh, mw) = 0.12 * fw, m.shape
    x0, x1 = max(0.0, b[2] / mw - pad), min(1.0, b[3] / mw + pad)
    y0, y1 = max(0.0, b[0] / mh - pad * W / H), min(1.0, b[1] / mh + pad * W / H)
    X0, X1, Y0, Y1 = int(x0 * W), int(np.ceil(x1 * W)), int(y0 * H), int(np.ceil(y1 * H))
    a = np.asarray(full[Y0:Y1, X0:X1], np.float32)
    k = min(1.0, FACE / (fw * W))
    w, h = max(8, round((X1 - X0) * k)), max(8, round((Y1 - Y0) * k))
    if k < 1:
        a = area(a, w, h)
    sx, sy = w / (X1 - X0), h / (Y1 - Y0)
    # the masks, on exactly this cut-out
    M = np.float32([[mw / W / sx, 0, (X0 + 0.5 / sx) * mw / W - 0.5], [0, mh / H / sy, (Y0 + 0.5 / sy) * mh / H - 0.5]])
    cut = lambda q: cv2.warpAffine(q.astype(np.float32), M, (w, h), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REPLICATE)
    E = enc(a)
    found = _skin(E @ LUMA, blur(E[..., 0] - E[..., 1], 0.8), cut(m) / 255, cut(zones) > 0.5, cut(near), fw * W * sx)
    for f in found:
        f["x"], f["y"], f["r"] = (X0 + (f["x"] + 0.5) / sx) / W, (Y0 + (f["y"] + 0.5) / sy) / H, f["r"] / sx / max(W, H)
    return found


def _skin(Y, red, skin, zones, near, face_w):
    H, W = Y.shape
    # a dark or very red mark is not skin-coloured itself: close such holes, but not wide ones like hair
    q = 4
    small = area(skin, max(1, W // q), max(1, H // q))
    m = close((small > 0.5).astype(np.float32), int(np.clip(0.09 * face_w / q, 3, 21)) | 1)
    allow = (cv2.resize(m, (W, H)) > 0.6) & ~zones
    b = bbox(allow)
    if b is None:
        return []
    top = float(np.clip(0.055 * face_w, 5, 30))
    pad = int(4.5 * top)
    y0, y1, x0, x1 = max(0, b[0] - pad), min(H, b[1] - 1 + pad), max(0, b[2] - pad), min(W, b[3] - 1 + pad)
    sl = np.s_[y0:y1, x0:x1]
    Y, red, skin, near, allow = Y[sl], red[sl], skin[sl], near[sl].astype(np.float32), allow[sl].astype(np.float32)
    # darkness counts, and redness counts more: a pimple may hardly be darker than its surroundings
    M = (0.75 * Y - 0.9 * red).astype(np.float32)
    sig = _sigmas(1.3, max(2.6, top / 1.4))
    found = _skin_pass(M, Y, red, skin, near, allow, sig, face_w)
    # neighbours spoil each other's surroundings: paint out the obvious ones and look again
    sure = [f for f in _nms(found) if f["min"] <= 60]
    if sure:
        g = 6 * top
        lo = lambda k: max(0, int(min(f[k] for f in sure) - g))
        hi = lambda k: int(max(f[k] for f in sure) + g)
        part = np.s_[lo("y"):hi("y"), lo("x"):hi("x")]
        planes = [A[part].copy() for A in (M, Y, red)]
        _move(sure, -part[1].start, -part[0].start)
        for f in sure:
            r = f["r"]
            a, b, c, d = max(0, int(f["y"] - 2.2 * r)), int(f["y"] + 2.2 * r) + 2, max(0, int(f["x"] - 2.2 * r)), int(f["x"] + 2.2 * r) + 2
            for A in planes:
                p = A[a:b, c:d]
                yy, xx = np.mgrid[a:a + p.shape[0], c:c + p.shape[1]]
                dd = np.hypot(xx - f["x"], yy - f["y"]) / r
                rim = (dd > 1.0) & (dd < 1.6)
                if rim.any():
                    p += np.clip((1.12 - dd) / 0.2, 0, 1) * (np.median(p[rim]) - p)
        more = _skin_pass(*planes, skin[part], near[part], allow[part], sig, face_w)
        for f in more:      # what is left right beside a found mark is mostly its rim or the fold it sits in
            if f["red"] < 0.2 and any(np.hypot(f["x"] - q["x"], f["y"] - q["y"]) < 1.9 * (q["r"] + 0.5 * f["r"]) for q in sure):
                f["min"] += 25
        _move(sure + more, part[1].start, part[0].start)
        found += [f for f in more if f["min"] <= 100]
    _move(found, x0, y0)
    return found


def _move(found, dx, dy):
    for f in found:
        f["x"] += dx
        f["y"] += dy


def _busy(M, allow, face_w):
    """How much of the neighbourhood is fine contrast well above what this skin shows where it is calm: hair, cloth, lace."""
    h = np.abs(M - blur(M, 0.012 * face_w))
    on = h[::3, ::3][allow[::3, ::3] > 0.5]
    if not len(on):
        return np.zeros_like(M)
    w = 0.05 * face_w
    return blur((h > max(0.03, 3 * float(np.median(on)))) * allow, w) / np.maximum(blur(allow, w), 0.05)


def _skin_pass(M, Y, red, skin, near, allow, sig, face_w):
    base = lambda s: 0.085 * (1 - s) ** 1.5 + 0.022
    mult = lambda s: 4.6 - 2.2 * s
    S = list(_grid.map(lambda sg: _Scale(M, sg, allow), sig))
    c, r0, bar = _peaks(S, base, mult)
    if not len(c):
        return []
    P = _polar([M, Y, red, skin, near, _busy(M, allow, face_w), allow], c, r0)
    v = _Look(P[..., 0])
    inside, outside = lambda ch: P[:, :, :3, ch].mean((1, 2)), lambda ch: np.median(P[:, :, 6:8, ch].mean(2), 1)
    dy, dr = outside(1) - inside(1), inside(2) - outside(2)
    around = np.minimum(P[:, :, 5:8, 3].mean((1, 2)), np.sort(P[:, :, 6:8, 3].mean(2), 1)[:, 1] * 1.4)
    around0 = around
    crease, rim, busy = inside(4) > 0.5, P[:, :, :4, 4].mean((1, 2)) > 1.4, P[:, :, :, 5].mean((1, 2))
    busy = busy - (1 - np.exp(-0.5 * (1.7 * r0 / (0.05 * face_w)) ** 2))      # without the mark's own share
    rnd = _round(S, c)
    # shiny highlights are not blemishes, and hair or a nostril is far darker than any mark
    fine = (dy > -0.04) & (dy < 2.2)
    freckle = (r0 < 0.014 * face_w) & (dr < 0.05)
    # a clean, separate, round mark on calm skin: nothing on a face that belongs there looks like that
    clear = (v.island > 0.72) & (v.even < 0.22) & (v.mid < 0.28) & (rnd > 0.5) & (v.fit > 0.84) & (busy < 0.28)
    # a big dark mark takes its own surroundings out of the skin mask
    around = np.where(clear & (busy < 0.22), np.maximum(around, 0.9 * P[:, :, 5:8, 6].mean((1, 2))), around)

    def gate(s):
        ok = fine & (c[:, 3] > bar(s) * np.where(clear, 0.8, 1)) & (busy < 0.26 + 0.14 * s) & (v.con > 1.1 * base(s) * np.where(clear, 0.8, 1))
        ok &= (v.island > 0.45 - 0.25 * s) & (v.even < 0.42 + 0.30 * s) & (v.mid < 0.5 + 0.25 * s) & (around > 0.75 - 0.2 * s)
        ok &= (rnd > 0.42 - 0.17 * s) & (v.fit > 0.84 - 0.25 * s)
        # pores and noise are small and faint; a small mark that stands out is a mark
        ok &= (r0 > 0.006 * face_w * (1.3 - s)) | (clear & (v.con > 0.36 * (1 - s) + 0.06))
        ok &= ~crease | (dr > 0.24 * (1 - s)) | (clear & (dr > 0.12 * (1 - s)) & (v.con > 0.3 * (1 - s)))
        # in a brow or on the rim of an eye, nostril or lip
        ok &= ~rim | (clear & (v.island > 0.8) & (v.even < 0.16) & (rnd > 0.6) & (v.con > 0.55 - 0.4 * s) & (dr > 0.2 * (1 - s)))
        if s < 0.7:     # freckles: small, only a little darker, not redder than the skin around them
            ok &= ~(freckle & (dy < 0.55 * (1 - s) + 0.10))
        return ok
    score = 0.5 * np.clip(c[:, 3] / bar(0.5) / 3, 0, 1) + 0.25 * np.clip(v.island, 0, 1) + 0.25 * np.clip(v.con / 0.35, 0, 1)
    return _collect(c, r0, v, gate, score, "skin", 1.25, 1.2, dr, ~clear | (busy > 0.12) | (around0 < 0.9))


# ---------------------------------------------------------------- dust and specks

def _dust(Y, C, S, sky):
    L = max(Y.shape)
    use = [s for s in S if s.sg > 0.0007 * L]
    base = lambda s: 0.05 * (1 - s) ** 1.3 + 0.010
    mult = lambda s: 6.5 - 3.0 * s
    c, r0, bar = _peaks(use, base, mult, 1, max(3, int(0.002 * L)), 800)
    if not len(c):
        return []
    P = _polar([Y, *C, sky], c, r0)
    v = _Look(P[..., 0])
    # dust is a shadow on the sensor: it dims all colours alike, softly, and never by much
    dc = np.abs(np.median(P[:, :, 6:8, 1:3].mean(2), 1) - P[:, :, :3, 1:3].mean((1, 2))).max(1)
    insky = P[..., 3].mean((1, 2))
    step = np.max(v.prof[:, :-1] - v.prof[:, 1:], 1)          # a hard rim drops all at once
    room = np.where(insky > 0.8, 1, 0.55)
    fine = (v.con < 0.75) & (dc < 0.30 * v.con + 0.018) & (v.ring > np.log2(0.03)) & (v.core > np.log2(0.02)) & ((step < 0.72) | (r0 < 4))

    def gate(s):
        return (fine & (c[:, 3] > bar(s)) & (v.con > 1.3 * base(s)) & (v.island > 0.62 - 0.15 * s)
                & (v.even < (0.42 + 0.18 * s) * room) & (v.mid < 0.45 + 0.1 * s) & (v.fit > 1.0 - 0.17 * s) & ((s > 0.35) | (insky > 0.5)))
    score = 0.35 * np.clip(c[:, 3] / bar(0.5) / 2.5, 0, 1) + 0.25 * np.clip(v.island, 0, 1) + 0.2 * np.clip((v.fit - 0.8) / 0.2, 0, 1) + 0.2 * insky
    return _collect(c, r0, v, gate, score, "dust", 1.3, 1.5)


def _specks(Y, S, sign):
    """Anything small, isolated and out of place on an even surface, darker or brighter."""
    L = max(Y.shape)
    use = [s for s in S if s.sg < 0.0047 * L]
    base = lambda s: 0.22 * (1 - s) ** 1.2 + 0.04
    mult = lambda s: 11 - 5 * s
    c, r0, bar = _peaks(use, base, mult, sign, max(3, int(0.004 * L)), 800)
    if not len(c):
        return []
    Z = sign * Y
    v = _Look(_polar([Z], c, r0)[..., 0])
    wide = _polar([Z], c, 2.2 * r0, np.linspace(0, 2 * np.pi, 48, endpoint=False))[..., 0]
    calm = wide[:, :, 3:].std((1, 2)) / np.maximum(v.con, 1e-6)
    # a lamp on its post, a bud on its stem: anything attached on even one side is not a speck
    fine = (wide[:, :, 2:6].min((1, 2)) > v.ring - 0.3 * v.con) & (_round(use, c, sign) > 0.5) & (v.mid < 0.4)

    def gate(s):
        return (fine & (c[:, 3] > bar(s)) & (v.con > 1.5 * base(s)) & (v.island > 0.8 - 0.15 * s)
                & (v.even < 0.16 + 0.12 * s) & (calm < 0.16 + 0.14 * s))
    return _collect(c, r0, v, gate, np.clip(0.4 + 0.4 * v.con - calm, 0.05, 0.9), "spot", 1.3, 1.5)


# ---------------------------------------------------------------- entry

def _shift(found, k):
    """Express sensitivities of a detector that runs at k times the asked setting."""
    for q in found:
        q["min"] = int(np.ceil(q["min"] / k - 1e-9))
    return [q for q in found if q["min"] <= 100]


def _find(key, get_linear, scope):
    full = get_linear("preview")
    mask = lambda kind: _pool.submit(masks.ai_mask, key, get_linear, {}, kind)
    f_skin, f_sky = scope != "dust" and mask("skin"), scope != "skin" and mask("sky")
    out, rest = [], []
    if f_sky:
        E = enc(resize_long(full, LONG))
        H, W = E.shape[:2]
        L = max(H, W)
        Y = E @ LUMA
        S = list(_grid.map(lambda sg: _Scale(Y, sg), _sigmas(0.0006 * L, 0.0085 * L)))
        C = [E[..., 0] - E[..., 1], E[..., 2] - E[..., 1]]
        m, conf = f_sky.result()
        sky = cv2.resize(m.astype(np.float32) / 255, (W, H)) if conf > 0.4 else np.zeros((H, W), np.float32)
        rest = _shift(_dust(Y, C, S, sky), 1.0 if scope == "dust" else 0.85)
        if scope == "all":
            rest += _specks(Y, S, 1) + _specks(Y, S, -1)
        for q in rest:
            q["x"], q["y"], q["r"] = (q["x"] + 0.5) / W, (q["y"] + 0.5) / H, q["r"] / L
    if f_skin:
        m, conf = f_skin.result()
        fs = masks.faces(key, get_linear)
        if conf > 0.5 or (scope == "skin" and (m > 127).mean() > 0.004):
            zones, near = np.zeros(m.shape, bool), np.zeros(m.shape, np.uint8)
            for f in fs:
                at, z, n, _ = masks.feature_zones(f, m.shape)
                zones[at] |= z
                near[at] = np.maximum(near[at], n)
            fw = max((f["box"][2] - f["box"][0] for f in fs), default=0.25 * m.shape[1]) / m.shape[1]
            out = _shift(_skin_at(full, m, zones, near, fw), 1.0 if conf > 0.5 else 0.7)
            # hair, collars and warm backdrops pass for skin: away from the faces only clean marks on calm skin are easy to accept
            for q in out:
                if fs and q["stray"] and not any(_on_face(f["box"], q["x"] * m.shape[1], q["y"] * m.shape[0]) for f in fs):
                    q["min"] += 35
            out = [q for q in out if q["min"] <= 100]
        avoid = dilate(m > 76, 9) if conf > 0.5 else np.zeros(m.shape, bool)       # where dust and specks are not looked for
        for f in fs:
            b = f["box"]
            g = 0.25 * (b[2] - b[0])
            avoid[max(0, int(b[1] - g)):int(b[3] + g), max(0, int(b[0] - g)):int(b[2] + g)] = True
        h, w = avoid.shape
        rest = [q for q in rest if not avoid[min(h - 1, int(q["y"] * h)), min(w - 1, int(q["x"] * w))]]
    h, w = full.shape[:2]
    return [{**{k: q[k] for k in ("x", "y", "r", "kind")}, "score": round(q["score"], 3), "minSensitivity": q["min"]}
            for q in _nms(out + rest, w / max(h, w), h / max(h, w))[:LIMIT]]


def _on_face(b, x, y):
    w, h = b[2] - b[0], b[3] - b[1]
    return np.hypot((x - (b[0] + b[2]) / 2) / (0.54 * w), (y - (b[1] + b[3]) / 2) / (0.56 * h)) < 1


def find_blemishes(key, get_linear, scope, sensitivity, region=None):
    """Spots at this sensitivity. Each has minSensitivity (0..100): asking for less than that leaves it out.
    They are the cached ones, so they are only for reading."""
    out = [q for q in _cache.once((key, scope), lambda: _find(key, get_linear, scope)) if q["minSensitivity"] <= sensitivity]
    if region is not None:
        x, y, w, h = (region[k] for k in "xywh")
        out = [q for q in out if x <= q["x"] <= x + w and y <= q["y"] <= y + h]
    return out
