"""Auto tone, white balance, horizon and the photo's middle brightness."""
import cv2
import numpy as np

from ._img import LRU, LUMA, area, blur, resize_long, smoothstep, vertex

_cache = LRU(1 << 20)
GREY = float(np.log2(0.18))


def _tone(lin, ev):
    """Restrained settings in Lightroom-like units, judged on log2 brightness after baselineEv."""
    s = blur(resize_long(lin, 512), 0.7)
    s = s[int(0.02 * s.shape[0]):]
    h, w = s.shape[:2]
    y = (np.log2(np.maximum(s @ LUMA, 2.0 ** -14)) + ev).ravel()
    yy, xx = np.mgrid[-1:1:h * 1j, -1:1:w * 1j]
    weight = (0.45 + np.exp(-(xx ** 2 + yy ** 2) / 0.7)).ravel()       # the middle of the frame counts for more
    o = np.argsort(y)
    c = np.cumsum(weight[o])
    p1, p5, p25, p50, p75, p95, p99 = y[o][np.searchsorted(c / c[-1], (0.01, 0.05, 0.25, 0.5, 0.75, 0.95, 0.99))].tolist()
    top = float(np.percentile(np.log2(np.maximum(s.max(2), 2.0 ** -14)) + ev, 99.0))
    # Where should the middle sit? A little under grey, keeping part of the mood of night or snow.
    key = 0.5 * p50 + 0.25 * (p25 + p75)
    d = GREY - 0.45 - key
    e = 0.45 * np.sign(d) * max(0.0, abs(d) - 0.35)
    e *= 1 - 0.55 * float(smoothstep(GREY - 2.2, GREY - 4.5, key))
    # exposure may not push the brightest few percent far over; highlights can bring back about a stop
    if e > 0:
        e = min(e, max(0.0, 1.5 - p99))
    e = float(np.clip(e, -1.0, 1.25))
    # flat, dull colour gains a little; anything already colourful is left alone
    mx, mn = s.max(2), s.min(2)
    lit = mx > 2.0 ** (-6 - ev)
    sat = float(np.mean(((mx - mn) / np.maximum(mx, 1e-4))[lit])) if lit.any() else 0.0
    whole = {"contrast": np.clip((3.6 - (p95 - p5)) * 7, -6, 16),
             "highlights": -np.clip((p95 + e - (GREY + 1.6)) * 32, 0, 60),
             "shadows": np.clip(((GREY - 3.0) - (0.6 * (p5 + e) + 0.4 * (p25 + e))) * 14, 0, 35),
             "whites": np.clip((0.1 - (top + e)) * 14, -20, 22) if top + e > GREY else 8.0,
             "blacks": np.clip((GREY - 5.2 - (p1 + e)) * 8, -18, 14),
             "vibrance": 0.0 if sat < 0.015 else np.clip((0.55 - sat) * 26, 0, 12)}      # nothing for monochrome
    return {"exposure": round(round(e / 0.05) * 0.05, 2), **{k: float(round(v)) for k, v in whole.items()}}


def _coherence(d, angles):
    """For every angle, the best row of |mean signed gradient| along lines at that angle.

    An edge that crosses the frame keeps its sign from side to side; ripples, leaves and grass cancel."""
    h, w = d.shape
    best = np.zeros(len(angles), np.float32)
    m = max(2, int(0.06 * h))
    nx = max(8, w // 40)
    for i, a in enumerate(angles):
        t = float(np.tan(np.radians(a)))
        r = cv2.warpAffine(d, np.float32([[1, 0, 0], [t, 1, -t * w / 2]]), (w, h), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP)
        # mean over short runs, then the share of runs that agree: a short strong edge must not win
        best[i] = np.abs(np.clip(area(r, nx, h) * 1.5, -1, 1).mean(1))[m:h - m].max(initial=0)
    return best


def _signed(y, sigma):
    """Vertical derivative squashed to -1..1 against its own typical size nearby."""
    y = blur(y, sigma)
    d = cv2.Sobel(y, cv2.CV_32F, 0, 1, ksize=3) / 8
    d = d - cv2.blur(d, (1, 2 * int(5 * sigma) + 1))      # smooth shading is not an edge
    lvl = blur(np.abs(d), 12 * sigma) + 0.006
    return d / (np.abs(d) + 1.5 * lvl)


def _peak(d, rng):
    """(angle within +-rng of the strongest line, its coherence, that of the best clearly different angle)"""
    h, w = d.shape
    c = np.arange(-rng, rng + 0.01, 0.4)
    s = _coherence(area(d, w // 2, h // 2), c)
    a0 = c[np.argmax(s)]
    f = np.arange(a0 - 0.5, a0 + 0.51, 0.1)
    q = _coherence(d, f)
    i = np.argmax(q)
    between = 0.1 * vertex(*-q[i - 1:i + 2]) if 0 < i < len(f) - 1 else 0
    return float(f[i]) + between, float(q[i]), float(s[np.abs(c - a0) > 1.6].max())


def _plumb(y):
    """(angle, evidence 0..1) from long upright edges near the middle: posts, corners, door frames."""
    H, W = y.shape
    lo, hi = np.percentile(y[::4, ::4], (1, 99))
    g = (np.clip((blur(y, 0.8) - lo) / max(hi - lo, 0.5), 0, 1) * 255).astype(np.uint8)
    s = cv2.createLineSegmentDetector(cv2.LSD_REFINE_STD).detect(g)[0]
    s = np.zeros((0, 4)) if s is None else s.reshape(-1, 4)
    dx, dy = s[:, 2] - s[:, 0], s[:, 3] - s[:, 1]
    ln = np.hypot(dx, dy)
    a = (np.degrees(np.arctan2(dy, dx)) + 180) % 180 - 90
    ok = (ln > 0.035 * H) & (np.abs(a) < 12)
    if ok.sum() < 4:
        return 0.0, 0.0
    a, ln, x = a[ok], ln[ok] / H, (s[ok, 0] + s[ok, 2]) / 2
    wt = ln * np.exp(-((x - W / 2) / (0.4 * W)) ** 2)
    # converging uprights lean opposite ways left and right: allow for that, read the value in the middle
    u = (x - W / 2) / (W / 2)
    grid = np.arange(-12, 12.01, 0.1)
    best = 0.0, 0.0, 0.0
    for k in np.arange(-8, 8.1, 1.0):
        v = np.exp(-0.5 * ((grid[:, None] - (a - k * u)) / 0.35) ** 2) @ wt - 0.03 * abs(k) * wt.sum()
        if v.max() > best[0]:
            best = v.max(), grid[np.argmax(v)], k
    _, c, k = best
    a = a - k * u
    near = np.abs(a - c) < 0.9
    ang = float(np.average(a[near], weights=wt[near]))
    share = float(wt[near].sum() / wt.sum())
    return ang, float(smoothstep(0.2, 0.5, share) * smoothstep(0.4, 1.5, wt[near].sum()) * min(1.0, near.sum() / 10))


def _straighten(lin, ev):
    """Rotation that levels the picture. Confidence 0.5 = sure enough to rotate it unasked."""
    a = resize_long(lin, 900)
    y = np.log2(np.maximum(a @ LUMA, 0) + 0.004)
    h, s, s2 = _peak(_signed(y, 1.2), 11.0)
    p, up = _plumb(y)
    level = float(smoothstep(0.32, 0.64, s) * (1 - smoothstep(0.7, 1.0, s2 / max(s, 1e-6))))
    agree = np.abs(h - p) < 0.9
    if agree and up > 0.15 and s > 0.27:          # edges and uprights tell the same story
        ang, conf = (h * (level + 0.1) + p * up) / (level + 0.1 + up), min(1.0, 0.2 + level + 0.6 * up)
    elif level >= 0.8 * up:
        ang, conf = h, level * (1 - 0.5 * up)
    else:
        ang, conf = p, 0.6 * up * (1 - 0.5 * level)
    conf *= float(1 - 0.8 * smoothstep(5.0, 9.5, abs(ang)))     # big tilts are usually on purpose
    if conf < 0.12:
        return {"angle": 0.0, "confidence": 0.0}
    # a picture falling to the right by ang is levelled by turning it back
    return {"angle": round(-ang, 2) + 0.0, "confidence": round(float(conf), 3)}


def analyze(key, get_linear, info):
    """What the editor's automatic settings start from. The result is the cached one, so it is only for reading."""
    ev = float(info.get("baselineEv") or 0.0)

    def make():
        lin = resize_long(get_linear("preview"), 1400)
        wb = info.get("autoWb") or info.get("asShot") or {"temp": 6500.0, "tint": 0.0}
        y = np.maximum(lin[::3, ::3] @ LUMA, 2.0 ** -14)
        return {"tone": _tone(lin, ev), "wb": {"temp": float(wb["temp"]), "tint": float(wb["tint"])},
                "straighten": _straighten(lin, ev), "medianEv": round(float(np.log2(np.median(y)) + ev), 3)}
    return _cache.once((key, ev), make)
