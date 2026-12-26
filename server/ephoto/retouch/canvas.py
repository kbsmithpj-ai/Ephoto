"""Where retouching happens: brush shapes, pictures read through earlier patches, and finished patches."""
import copy

import cv2
import numpy as np

from ._img import bbox, blur, dec, smoothstep

TILE = 1024           # long strokes are split so a diagonal wire does not ship a huge empty box
SPLIT_AREA = 2.5e6


def overlap(a, b):
    """The common part of two rectangles, or None."""
    r = max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3])
    return r if r[0] < r[2] and r[1] < r[3] else None


def grow(r, m):
    return r[0] - m, r[1] - m, r[2] + m, r[3] + m


def clip(r, W, H):
    return max(0, int(r[0])), max(0, int(r[1])), min(W, int(r[2])), min(H, int(r[3]))


class Patch:
    """RGBA half floats at (x, y)."""
    __slots__ = ("x", "y", "px", "nbytes")

    def __init__(self, x, y, px):
        self.x, self.y, self.px, self.nbytes = int(x), int(y), px.astype(np.float16), px.size * 2

    @property
    def rect(self):
        h, w = self.px.shape[:2]
        return self.x, self.y, self.x + w, self.y + h


class Canvas:
    """Base pixels plus the patches of earlier ops, read by rectangle as linear float32."""

    def __init__(self, base, patches=()):
        self.base = base
        self.H, self.W = base.shape[:2]
        self.patches = patches

    def read(self, r):
        """Any rectangle; parts outside the frame are mirrored."""
        x0, y0, x1, y1 = (int(v) for v in r)
        cx0, cy0 = min(max(x0, 0), self.W - 1), min(max(y0, 0), self.H - 1)
        inside = cx0, cy0, max(min(x1, self.W), cx0 + 1), max(min(y1, self.H), cy0 + 1)
        out = np.array(self.base[cy0:inside[3], cx0:inside[2]], dtype=np.float32)
        for p in self.patches:
            q = overlap(inside, p.rect)
            if q:
                px = p.px[q[1] - p.y:q[3] - p.y, q[0] - p.x:q[2] - p.x].astype(np.float32)
                d = out[q[1] - cy0:q[3] - cy0, q[0] - cx0:q[2] - cx0]
                d += (px[..., :3] - d) * px[..., 3:]
        if inside != (x0, y0, x1, y1):
            out = out[_mirror(y0, y1, cy0, inside[3])][:, _mirror(x0, x1, cx0, inside[2])]
        return out


def _mirror(a, b, lo, hi):
    """Indices from lo for positions a..b when what lies in lo..hi is repeated by reflection."""
    n = hi - lo
    j = np.mod(np.arange(a, b) - lo, 2 * n)
    return np.where(j < n, j, 2 * n - 1 - j)


def covered(shapes, rect, k, extra=0.0):
    """Which k x k cells of `rect` any of these brushes touches, each made wider by `extra`."""
    m = np.False_
    for s in shapes:
        if overlap(s.rect(), rect):
            m = m | (s.dist(rect, k) < s.outer + extra)
    return m


class Shape:
    """Op geometry in compute-level pixels."""

    def __init__(self, op, W, H):
        L = max(W, H)
        s = op["shape"]
        self.r = max(1.5, float(s["r"]) * L)
        pts = [[s["x"], s["y"]]] if s["type"] == "spot" else s["pts"] or [[0.5, 0.5]]
        p = np.array(pts, np.float32) * np.float32([W, H]) - 0.5
        if len(p) > 2:
            p = cv2.approxPolyDP(p[:, None], max(0.35, 0.02 * self.r), False)[:, 0]
        f = float(np.clip(op.get("feather", 0.5), 0, 1))
        if op["mode"] == "clone":
            self.inner, self.outer = self.r * (1 - 0.9 * f), self.r + 1
        elif op["mode"] == "fill":
            self.outer = self.r + 1.5
            self.inner = self.outer - 1.5 - 2 * f * min(0.1 * self.r, 8)
        else:
            self.inner, self.outer = self.r * (1 - 0.3 * f), self.r * (1 + 0.2 * f) + 1
        self._follow(p)

    def _follow(self, p):
        self.p = p
        self.box = (*(int(v) for v in np.floor(p.min(0))), *(int(v) + 1 for v in np.ceil(p.max(0))))

    def along(self, p):
        """The same brush on another path."""
        s = copy.copy(self)
        s._follow(p)
        return s

    def rect(self, extra=0.0):
        return grow(self.box, int(np.ceil(self.outer + extra)))

    def dist(self, rect, k: int = 1):
        """Distance to the centre line (in compute pixels) on a grid of k x k cells of `rect`."""
        x0, y0, x1, y1 = rect
        w, h = -(-(x1 - x0) // k), -(-(y1 - y0) // k)
        xs = (x0 + (np.arange(w, dtype=np.float32) + 0.5) * k - 0.5)[None]
        ys = (y0 + (np.arange(h, dtype=np.float32) + 0.5) * k - 0.5)[:, None]
        if len(self.p) == 1:        # most brushes are spots: three times as fast as the general way
            return np.sqrt((xs - self.p[0, 0]) ** 2 + (ys - self.p[0, 1]) ** 2)
        if len(self.p) <= 12:
            best = np.full((h, w), np.inf, np.float32)
            for a, b in zip(self.p, self.p[1:]):
                d = b - a
                t = np.clip(((xs - a[0]) * d[0] + (ys - a[1]) * d[1]) / (float(d @ d) or 1), 0, 1)
                best = np.minimum(best, (xs - a[0] - t * d[0]) ** 2 + (ys - a[1] - t * d[1]) ** 2)
            return np.sqrt(best)
        m = np.full((h, w), 255, np.uint8)
        q = np.round(((self.p - [x0, y0]) + 0.5) / k * 16 - 8).astype(np.int32)
        cv2.polylines(m, [q[:, None]], False, 0, 1, cv2.LINE_8, 4)
        return cv2.distanceTransform(m, cv2.DIST_L2, 5) * k


def finish(rect, T, R, d, shape, opacity):
    """Bake the feathered composite of log images; alpha is only support (soft at the rim) times opacity."""
    a = 1 - smoothstep(shape.inner, shape.outer, d)[..., None]
    # Blend in log space; low frequencies linearly, grain with constant power so no smooth halo.
    lt, lr = blur(T, 1.6), blur(R, 1.6)
    mix = lt + (lr - lt) * a + ((T - lt) * (1 - a) + (R - lr) * a) / np.sqrt(a * a + (1 - a) ** 2)
    # The rim equals the original already; a short alpha ramp hides decode differences between levels.
    return tiles(rect, dec(mix), smoothstep(0, 0.12, a[..., 0]) * opacity)


def tiles(rect, rgb, al):
    b = bbox(al > 0)
    if b is None:
        return []
    y0, y1, x0, x1 = b
    step = TILE if (y1 - y0) * (x1 - x0) > SPLIT_AREA else max(y1 - y0, x1 - x0)
    parts = [np.s_[y:min(y + step, y1), x:min(x + step, x1)] for y in range(y0, y1, step) for x in range(x0, x1, step)]
    return [Patch(rect[0] + s[1].start, rect[1] + s[0].start, np.dstack([rgb[s], al[s]])) for s in parts if al[s].max() > 0]
