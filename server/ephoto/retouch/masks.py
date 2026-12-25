"""Automatic masks: subject, background, sky, skin, face, and the object under a click."""
from __future__ import annotations

import threading
from concurrent.futures import ThreadPoolExecutor

import cv2
import numpy as np

from . import modelstore
from ._img import LRU, blur, enc, guided, resize_long, shrink, smoothstep, srgb8

LONG = 1600
_masks = LRU(160 << 20)
_views = LRU(120 << 20)
_locks: dict = {}
_guard = threading.Lock()
_face_lock = threading.Lock()
_pool = ThreadPoolExecutor(2, thread_name_prefix="mask")


def _lock_for(k):
    with _guard:
        if len(_locks) > 256:
            _locks.clear()
        return _locks.setdefault(k, threading.Lock())


def view(key, get_linear):
    """(linear f32, display sRGB u8, ev) at mask resolution, shared by all detectors."""
    v = _views.get(key)
    if v is None:
        with _lock_for(("v", key)):
            v = _views.get(key)
            if v is None:
                lin = resize_long(get_linear("preview"), LONG)
                y = np.maximum(lin @ np.array([0.2627, 0.678, 0.0593], np.float32), 1e-4)
                ev = float(np.clip(np.log2(0.18) - np.log2(y[::4, ::4]).mean(), -4, 6))
                v = (lin, srgb8(lin, ev, shoulder=True), ev)
                _views.put(key, v, lin.nbytes + v[1].nbytes)
    return v


def _fit(img, long_edge):
    h, w = img.shape[:2]
    s = min(1.0, long_edge / max(h, w))
    return cv2.resize(img, (max(1, round(w * s)), max(1, round(h * s))), interpolation=cv2.INTER_AREA)


def _guide(lin, ev):
    return np.clip((enc(lin) + ev + 6) / 7, 0, 1.2)


def _u8(a):
    return (np.clip(a, 0, 1) * 255 + 0.5).astype(np.uint8)


def _snap(p, lin, ev, radii=((24, 3e-4), (7, 1e-4)), lo=0.12, hi=0.88):
    """Pull a soft probability map onto image edges, then firm it up."""
    g = _guide(lin, ev)
    for r, eps in radii:
        p = np.clip(guided(g, p, r, eps, 4 if r > 12 else 2), 0, 1)
    return smoothstep(lo, hi, p)


def _largest(m, seeds=None):
    n, lab, st, _ = cv2.connectedComponentsWithStats(m.astype(np.uint8), connectivity=4)
    if n <= 1:
        return m.astype(bool)
    return lab == 1 + int(np.argmax(st[1:, cv2.CC_STAT_AREA]))


# ---------------------------------------------------------------- faces

def _log_level(v):
    """Set OpenCV's log level and return the old one; where that lives differs between versions."""
    f = getattr(getattr(cv2.utils, "logging", None), "setLogLevel", None) or getattr(cv2, "setLogLevel", None)
    return f(v) if f is not None and v is not None else None


def faces(key, get_linear):
    """[{box:(x0,y0,x1,y1), pts: 5x2 (eyes, nose, mouth corners), score}] in pixels of `view`."""
    k = (key, "faces")
    r = _masks.get(k)
    if r is not None:
        return r
    p = modelstore.path_of("yunet")
    if p is None or not hasattr(cv2, "FaceDetectorYN"):
        return []
    lin, rgb, _ = view(key, get_linear)
    found = []
    try:
        for long_edge in (1120, 448):  # small faces, then faces that fill the frame
            im = _fit(rgb, long_edge)[..., ::-1].copy()
            s = rgb.shape[1] / im.shape[1]
            with _face_lock:
                old = _log_level(2)      # errors only: the model loader is chatty
                try:
                    d = cv2.FaceDetectorYN.create(str(p), "", (im.shape[1], im.shape[0]), 0.7, 0.3, 200)
                    _, f = d.detect(im)
                finally:
                    _log_level(old)
            for q in (f if f is not None else []):
                b = np.array([q[0], q[1], q[0] + q[2], q[1] + q[3]]) * s
                if b[2] - b[0] < 12:
                    continue
                c = (b[:2] + b[2:]) / 2
                if any(np.hypot(*(c - (g["box"][:2] + g["box"][2:]) / 2)) < 0.4 * (g["box"][2] - g["box"][0]) for g in found):
                    continue
                f1 = {"box": b, "pts": q[4:14].reshape(5, 2) * s, "score": float(q[14])}
                if not _plausible(f1, lin):
                    continue
                found.append(f1)
    except cv2.error:
        found = []
    _masks.put(k, found, 512 * (1 + len(found)))
    return found


def _plausible(f, lin):
    """Reject the detector's mistakes on foliage and texture: skin is never as red or green as those."""
    if f["score"] > 0.92:
        return True
    m = _face_skin(lin, f)
    return m is not None and 0.0 < m[0][0] < 1.5 and -0.4 < m[0][1] < 2.4 and f["score"] >= 0.75


def _face_frame(f):
    """(centre between eyes, unit x towards the picture's right eye, unit y down the face, eye distance)."""
    a, b = f["pts"][0], f["pts"][1]
    if a[0] > b[0]:
        a, b = b, a
    c = (a + b) / 2
    m = (f["pts"][3] + f["pts"][4]) / 2
    ex = b - a
    ln = max(np.hypot(*ex), 0.28 * (f["box"][2] - f["box"][0]))
    ex = ex / max(np.hypot(*ex), 1e-3)
    ey = np.array([-ex[1], ex[0]])
    if ey @ (m - c) < 0:
        ey = -ey
    return c, ex, ey, float(ln)


def _ell(shape, c, rx, ry, ex):
    yy, xx = np.mgrid[:shape[0], :shape[1]].astype(np.float32)
    dx, dy = xx - c[0], yy - c[1]
    return np.sqrt(((dx * ex[0] + dy * ex[1]) / rx) ** 2 + ((-dx * ex[1] + dy * ex[0]) / ry) ** 2)


def _face_crop(f, shape, grow=0.7):
    b = f["box"]
    m = grow * (b[2] - b[0])
    x0, y0 = max(0, int(b[0] - m)), max(0, int(b[1] - m))
    return x0, y0, min(shape[1], int(b[2] + m) + 1), min(shape[0], int(b[3] + m) + 1)


def feature_zones(f, shape):
    """One face's eyes+brows, nostrils and lips, and the wider area around them: (crop rect, zone, near)."""
    x0, y0, x1, y1 = _face_crop(f, shape)
    c, ex, ey, d = _face_frame(f)
    o = np.array([x0, y0])
    sh = (y1 - y0, x1 - x0)
    z = np.zeros(sh, bool)
    p = f["pts"]
    for e in p[:2]:
        z |= _ell(sh, e - 0.14 * d * ey - o, 0.37 * d, 0.32 * d, ex) < 1     # eye and brow
    z |= _ell(sh, p[2] + 0.10 * d * ey - o, 0.32 * d, 0.13 * d, ex) < 1      # nostrils
    mc = (p[3] + p[4]) / 2
    mw = max(np.hypot(*(p[3] - p[4])), 0.6 * d)
    z |= _ell(sh, mc + 0.04 * d * ey - o, 0.49 * mw, 0.22 * d, ex) < 1       # mouth
    # around eyes and mouth creases and shadows are normal: only clearly red marks count there
    near = z.copy()
    for e in p[:2]:
        near |= _ell(sh, e + 0.06 * d * ey - o, 0.62 * d, 0.48 * d, ex) < 1
    near |= _ell(sh, mc + 0.04 * d * ey - o, 0.78 * mw, 0.42 * d, ex) < 1
    return (x0, y0, x1, y1), z, near


# ---------------------------------------------------------------- skin

def _chroma(lin):
    """Exposure-independent colour: log2 R/G and G/B, with a floor so noise does not explode."""
    x = np.maximum(lin, 0) + 0.002
    return np.stack([np.log2(x[..., 0] / x[..., 1]), np.log2(x[..., 1] / x[..., 2])], -1)


# skin of all depths under neutral white balance sits in one tilted cloud of log-chroma (Rec.2020)
_SKIN_MU = np.array([0.62, 0.72], np.float32)
_SKIN_COV = np.array([[0.060, 0.030], [0.030, 0.110]], np.float32)


def _maha(ch, mu, cov):
    d = ch - mu
    ic = np.linalg.inv(cov).astype(np.float32)
    return ic[0, 0] * d[..., 0] ** 2 + 2 * ic[0, 1] * d[..., 0] * d[..., 1] + ic[1, 1] * d[..., 1] ** 2


def _face_skin(lin, f):
    """Median and spread of this face's own skin colour and brightness (cheeks, nose bridge)."""
    c, ex, ey, d = _face_frame(f)
    x0, y0, x1, y1 = _face_crop(f, lin.shape, 0.1)
    sh = (y1 - y0, x1 - x0)
    o = np.array([x0, y0])
    m = np.zeros(sh, bool)
    for s in (-1, 1):
        m |= _ell(sh, c + 0.45 * s * d * ex + 0.62 * d * ey - o, 0.26 * d, 0.24 * d, ex) < 1
    m |= _ell(sh, c + 0.25 * d * ey - o, 0.14 * d, 0.24 * d, ex) < 1
    if m.sum() < 12:
        return None
    px = lin[y0:y1, x0:x1][m]
    ch = _chroma(px)
    y = np.log2(np.maximum(px @ np.array([0.2627, 0.678, 0.0593], np.float32), 0) + 0.002)
    mu = np.median(ch, 0)
    q = ch - mu
    k = (np.abs(q) < 0.35).all(1)
    cov = np.cov(q[k].T) if k.sum() > 8 else np.eye(2) * 0.01
    return mu.astype(np.float32), (cov + np.eye(2) * 0.006).astype(np.float32), float(np.median(y))


def skin_prob(lin, fs):
    """Per-pixel skin likelihood 0..1, adapted to each found face when there is one."""
    s = blur(lin, 1.2)
    ch = _chroma(s)
    y = np.log2(np.maximum(s @ np.array([0.2627, 0.678, 0.0593], np.float32), 0) + 0.002)
    models = [m for m in (_face_skin(lin, f) for f in fs) if m is not None]
    if not models:
        return np.exp(-0.5 * np.maximum(_maha(ch, _SKIN_MU, _SKIN_COV) - 1.5, 0)), False
    p = np.zeros(y.shape, np.float32)
    for mu, cov, ym in models:
        q = np.exp(-0.5 * np.maximum(_maha(ch, mu, cov * 2.2) - 2.5, 0) - 0.5 * np.maximum(np.abs(y - ym) - 1.6, 0) ** 2 / 0.35)
        p = np.maximum(p, q)
    return p, True


def _skin(key, gl):
    lin, _, ev = view(key, gl)
    ahead = _pool.submit(_subject_prob, key, gl)      # needed when there is a face, and slow
    fs = faces(key, gl)
    p, known = skin_prob(lin, fs)
    # skin comes in smooth, sizeable patches
    core = blur(p, max(2.0, 0.004 * max(p.shape)))
    p = p * smoothstep(0.25, 0.6, core)
    for f in fs:
        (x0, y0, x1, y1), z, _ = feature_zones(f, p.shape)
        c, ex, ey, d = _face_frame(f)
        # only the parts of those zones that do not look like this skin are dropped, plus eyes and lips proper
        hard = np.zeros(z.shape, bool)
        o = np.array([x0, y0])
        for e in f["pts"][:2]:
            hard |= _ell(z.shape, e - o, 0.27 * d, 0.14 * d, ex) < 1
        mc = (f["pts"][3] + f["pts"][4]) / 2
        mw = max(np.hypot(*(f["pts"][3] - f["pts"][4])), 0.6 * d)
        hard |= _ell(z.shape, mc + 0.02 * d * ey - o, 0.55 * mw, 0.17 * d, ex) < 1
        p[y0:y1, x0:x1][hard] = 0
    if known:   # a pale backdrop can share the face's chroma: skin has to belong to the subject
        sp = ahead.result()
        if sp is not None and sp[1] > 0.35:
            hits = [sp[0][int(np.clip(f["pts"][2][1], 0, p.shape[0] - 1)), int(np.clip(f["pts"][2][0], 0, p.shape[1] - 1))] for f in fs]
            if min(hits) > 0.5:
                p = p * smoothstep(0.1, 0.4, sp[0])
    p = _snap(p, lin, ev, ((6, 4e-4),), 0.25, 0.75)
    area = float((p > 0.5).mean())
    if known:
        conf = 0.9 * min(1.0, area / 0.002)
    else:
        conf = 0.35 * min(1.0, area / 0.02)
    return _u8(p), conf


def _face(key, gl):
    lin, rgb, ev = view(key, gl)
    fs = faces(key, gl)
    out = np.zeros(lin.shape[:2], np.float32)
    for f in fs:
        x0, y0, x1, y1 = _face_crop(f, lin.shape, 0.45)
        c, ex, ey, d = _face_frame(f)
        o = np.array([x0, y0])
        sh = (y1 - y0, x1 - x0)
        b = f["box"]
        fc = np.array([(b[0] + b[2]) / 2, (b[1] + b[3]) / 2])
        w, h = b[2] - b[0], b[3] - b[1]
        e = _ell(sh, fc - o, 0.54 * w, 0.56 * h, ex)
        crop = rgb[y0:y1, x0:x1]
        s = min(1.0, 260 / max(sh))
        sz = (max(8, round(sh[1] * s)), max(8, round(sh[0] * s)))
        se = cv2.resize(e, sz)
        gc = np.full(se.shape, cv2.GC_BGD, np.uint8)
        gc[se < 1.25] = cv2.GC_PR_BGD
        gc[se < 1.0] = cv2.GC_PR_FGD
        gc[se < 0.55] = cv2.GC_FGD
        try:
            cv2.grabCut(cv2.resize(crop, sz, interpolation=cv2.INTER_AREA)[..., ::-1].copy(), gc, None, np.zeros((1, 65)), np.zeros((1, 65)), 4, cv2.GC_INIT_WITH_MASK)
            m = _largest((gc == cv2.GC_FGD) | (gc == cv2.GC_PR_FGD)).astype(np.float32)
        except cv2.error:
            m = (se < 1).astype(np.float32)
        k = max(3, int(0.05 * max(sz)) | 1)
        m = cv2.morphologyEx(m, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k)))
        m = cv2.resize(blur(m, 1.0), sh[::-1], interpolation=cv2.INTER_LINEAR)
        r = max(2, int(0.03 * w))
        m = _snap(m * (e < 1.25), lin[y0:y1, x0:x1], ev, ((r, 5e-4),), 0.2, 0.8)
        out[y0:y1, x0:x1] = np.maximum(out[y0:y1, x0:x1], m)
    return _u8(out), max((f["score"] for f in fs), default=0.0)


# ---------------------------------------------------------------- subject

def _saliency(rgb):
    """0..1 map at the size of rgb from the best installed net."""
    h, w = rgb.shape[:2]
    s = modelstore.session("isnet") if modelstore.installed("isnet") else None
    if s is not None:
        x = cv2.resize(rgb, (1024, 1024), interpolation=cv2.INTER_AREA if max(h, w) > 1024 else cv2.INTER_LINEAR).astype(np.float32) / 255 - 0.5
        size = "isnet"
    else:
        s = modelstore.session("u2netp")
        if s is None:
            return None, ""
        x = cv2.resize(rgb, (320, 320), interpolation=cv2.INTER_AREA).astype(np.float32)
        x = (x / max(float(x.max()), 1) - np.array([0.485, 0.456, 0.406], np.float32)) / np.array([0.229, 0.224, 0.225], np.float32)
        size = "u2netp"
    y = s.run([s.get_outputs()[0].name], {s.get_inputs()[0].name: x.transpose(2, 0, 1)[None]})[0][0, 0]
    return y, size


def _subject_prob(key, gl):
    k = (key, "prob", modelstore.installed("isnet"))
    r = _masks.get(k)
    if r is not None:
        return r
    lin, rgb, ev = view(key, gl)
    h, w = rgb.shape[:2]
    p, net = _saliency(rgb)
    if p is None:
        return None
    raw_peak = float(p.max())
    p = cv2.resize(np.clip(p, 0, 1), (w, h), interpolation=cv2.INTER_CUBIC)
    if net == "u2netp" and raw_peak > 0.5:
        # second look at just the subject doubles the working resolution of the small net
        ys, xs = np.nonzero(p > 0.4)
        if len(ys):
            y0, y1, x0, x1 = ys.min(), ys.max(), xs.min(), xs.max()
            m = int(0.16 * max(y1 - y0, x1 - x0)) + 8
            y0, y1, x0, x1 = max(0, y0 - m), min(h, y1 + m), max(0, x0 - m), min(w, x1 + m)
            if (y1 - y0) * (x1 - x0) < 0.7 * h * w:
                q, _ = _saliency(rgb[y0:y1, x0:x1])
                q = cv2.resize(np.clip(q, 0, 1), (x1 - x0, y1 - y0), interpolation=cv2.INTER_CUBIC)
                c = p[y0:y1, x0:x1]
                a = min(1.0, float(((q > 0.5) & (c > 0.5)).sum()) / max(1.0, float(((q > 0.5) | (c > 0.5)).sum())) * 1.3)
                p[y0:y1, x0:x1] = c * (1 - 0.7 * a) + q * 0.7 * a
    p = np.clip(p, 0, 1).astype(np.float32)
    sure = float((np.abs(p - 0.5) > 0.35).mean())
    area = float((p > 0.5).mean())
    on = p > 0.5
    firm = float(p[on].mean()) if on.any() else 0.0
    conf = np.clip((firm - 0.6) / 0.35, 0, 1) * np.clip(sure * 1.6 - 0.6, 0, 1) * np.clip(area / 0.004, 0, 1) * np.clip((0.97 - area) / 0.1, 0, 1)
    r = (p, float(conf))
    _masks.put(k, r, p.nbytes)
    return r


def _subject(key, gl):
    r = _subject_prob(key, gl)
    if r is None:
        return _object(key, gl, (0.5, 0.5))
    lin, _, ev = view(key, gl)
    p, conf = r
    # let the edge refinement act only near the boundary, so flat dark clothes keep full weight
    s = _snap(p, lin, ev, ((14, 2e-4), (5, 1e-4)))
    band = cv2.dilate(((p > 0.08) & (p < 0.92)).astype(np.uint8), np.ones((9, 9), np.uint8)).astype(np.float32)
    band = blur(band, 3)
    return _u8(s * band + (p > 0.5) * (1 - band)), conf


# ---------------------------------------------------------------- sky

def _sky(key, gl):
    lin, rgb, ev = view(key, gl)
    H, W = lin.shape[:2]
    k = max(1, round(max(H, W) / 400))
    L = shrink(enc(lin), k)
    h, w = L.shape[:2]
    y = L @ np.array([0.2627, 0.678, 0.0593], np.float32)
    ch = _chroma(np.exp2(L) - 0.004)
    # fine texture relative to the scene: water, foliage and buildings have it, clouds and sky do not
    fy = enc(lin) @ np.array([0.2627, 0.678, 0.0593], np.float32)
    hp = shrink(np.abs(fy - blur(fy, 2.5)), k)[:h, :w]
    tex = cv2.boxFilter(hp, -1, (5, 5))
    ys = blur(y, 1.0)
    g = cv2.magnitude(cv2.Sobel(ys, cv2.CV_32F, 1, 0) / 8, cv2.Sobel(ys, cv2.CV_32F, 0, 1) / 8)
    top = max(2, h // 25)
    # foliage green, and colours too saturated towards orange/red to be anything but a sunset
    green = (ch[..., 0] < -0.05) & (ch[..., 1] > 0.15)
    warm = (ch[..., 0] > 0.9) | (ch[..., 1] > 1.6)
    med = float(np.median(y))
    calm = (tex < 0.06) & (g < 0.10) & ~green & ~warm & (y > med - 2.5)
    n, lab = cv2.connectedComponents(calm.astype(np.uint8), connectivity=4)
    ids = np.unique(lab[:top][calm[:top]])
    ids = ids[ids > 0]
    empty = np.zeros((H, W), np.uint8)
    if len(ids):
        # the brightest large piece leads; much darker pieces at the top are roofs, walls or objects
        tone = np.array([np.median(y[lab == i]) for i in ids])
        size = np.array([(lab == i).sum() for i in ids])
        lead = int(np.argmax(np.sqrt(size) * np.exp2(0.7 * (tone - tone.max()))))
        ids = ids[np.abs(tone - tone[lead]) < 1.4]
    grown = np.isin(lab, ids)
    cover = float(grown[:top].any(0).mean())
    if grown.sum() < 0.01 * h * w or cover < 0.12:
        return empty, 0.03
    # Sky changes slowly from place to place: predict its tone and colour everywhere from the calm
    # part, and keep what is close to the prediction. Water, walls and ground break it.
    G3 = np.dstack([y, ch])
    core = cv2.erode(grown.astype(np.uint8), np.ones((3, 3), np.uint8)) > 0
    if core.sum() < 20:
        core = grown
    for _ in range(3):
        w0 = core.astype(np.float32)
        sg = 0.06 * max(h, w)
        den = blur(w0, sg)
        far = blur(w0, 4 * sg)
        mean = (blur(G3 * w0[..., None], sg) + 0.02 * blur(G3 * w0[..., None], 4 * sg)) / np.maximum(den + 0.02 * far, 1e-6)[..., None]
        d = G3 - mean
        off = np.abs(d[..., 0]) / 0.75 + np.hypot(d[..., 1], d[..., 2]) / 0.45 + np.maximum(tex - 0.05, 0) / 0.05
        m = (off < 1.0) & ~green
        n, lab = cv2.connectedComponents(m.astype(np.uint8), connectivity=4)
        ids = np.unique(lab[:top][m[:top]])
        m = np.isin(lab, ids[ids > 0])
        nc = cv2.erode(m.astype(np.uint8), np.ones((3, 3), np.uint8)) > 0
        if nc.sum() < 20 or abs(int(nc.sum()) - int(core.sum())) < 0.003 * h * w:
            break
        core = nc
    core = cv2.erode(m.astype(np.uint8), np.ones((5, 5), np.uint8)) > 0
    gc = np.where(m, cv2.GC_PR_FGD, np.where(off > 2.2, cv2.GC_BGD, cv2.GC_PR_BGD)).astype(np.uint8)
    gc[core & (off < 0.6)] = cv2.GC_FGD
    band = cv2.dilate(m.astype(np.uint8), np.ones((9, 9), np.uint8)) > 0
    gc[~band] = cv2.GC_BGD
    img = _u8(np.dstack([d[..., 0] / 3 + 0.5, d[..., 1] / 2 + 0.5, np.clip(tex * 5, 0, 1)]))
    try:
        cv2.grabCut(img, gc, None, np.zeros((1, 65)), np.zeros((1, 65)), 3, cv2.GC_INIT_WITH_MASK)
        m = (gc == cv2.GC_FGD) | (gc == cv2.GC_PR_FGD)
    except cv2.error:
        pass
    # everything must hang from the top edge
    n, lab, st, _ = cv2.connectedComponentsWithStats(m.astype(np.uint8), connectivity=4)
    keep = [i for i in np.unique(lab[:top]) if i > 0 and st[i, cv2.CC_STAT_AREA] > 0.002 * h * w]
    m = np.isin(lab, keep)
    if m.sum() < 0.01 * h * w:
        return empty, 0.03
    # gaps between branches or lamp posts: sky-coloured islands well above the skyline
    bottom = np.where(m.any(0), h - np.argmax(m[::-1], 0), 0)
    sk = float(np.percentile(bottom[bottom > 0], 50))
    for i in range(1, n):
        if i not in keep and st[i, 1] + st[i, 3] < sk and st[i, cv2.CC_STAT_AREA] > 12:
            m |= lab == i
    a_tex, a_other = float(np.median(tex[m])), float(np.median(tex[~m])) if (~m).any() else 0.0
    ym, yo = float(np.median(y[m])), float(np.median(y[~m])) if (~m).any() else med
    rim = cv2.dilate(m.astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool) & ~m
    edge = float(np.median(cv2.dilate(g, np.ones((5, 5), np.uint8))[rim])) if rim.any() else 0.0
    cyan = float(np.median(ch[..., 0][m]))
    cover = float(m[:top].any(0).mean())
    conf = (np.clip(cover * 1.3, 0, 1) * np.clip((0.05 - a_tex) / 0.03, 0, 1) * np.clip(a_other / max(a_tex, 1e-3) / 2.2, 0.15, 1)
            * np.clip((ym - yo + 0.6) / 1.2, 0.1, 1) * np.clip(edge / 0.06, 0.4, 1) * (1.0 if cyan < 0.45 else 0.6))
    conf = float(np.clip(conf, 0, 1) ** 0.6)
    blue = float(np.median(ch[..., 1][m])) < -0.25
    if not blue and cover < 0.9:   # a pale wall behind the subject looks much like this
        conf *= 0.6
    if conf < 0.2:
        return empty, conf
    up = lambda a: cv2.resize(a, (w * k, h * k), interpolation=cv2.INTER_LINEAR)[:H, :W]
    # the texture test keeps a few cells clear of lamp posts and branches; at full mask resolution
    # tone alone decides there
    w0 = m.astype(np.float32)
    mean = blur(G3 * w0[..., None], 5) / np.maximum(blur(w0, 5), 1e-3)[..., None]
    near = up(cv2.dilate(w0, np.ones((9, 9), np.uint8)))
    fine = np.abs(blur(fy, 0.8) - up(mean[..., 0]))
    noise = float(np.median(np.abs(blur(fy, 0.8) - up(mean[..., 0]))[up(w0) > 0.9])) if m.any() else 0.05
    like = 1 - smoothstep(0.12 + 2 * noise, 0.3 + 4 * noise, fine)
    fc = _chroma(blur(lin, 1.0)) - up(mean[..., 1:])
    like = like * (1 - smoothstep(0.2, 0.5, np.hypot(fc[..., 0], fc[..., 1])))
    # wide rough areas are ground or water; a narrow rough strip is only the post itself
    rough = up(smoothstep(0.4, 0.6, cv2.boxFilter((tex > 0.07).astype(np.float32), -1, (21, 21))))
    p = np.maximum(up(blur(w0, 0.7)), near * like * (1 - rough))
    return _u8(_snap(p, lin, ev, ((4, 1e-4),), 0.2, 0.8)), conf


# ---------------------------------------------------------------- object under a point

def _sam(rgb, pt):
    s = modelstore.session("efficientsam") if modelstore.installed("efficientsam") else None
    if s is None:
        return None
    h, w = rgb.shape[:2]
    x = cv2.resize(rgb, (1024, 1024), interpolation=cv2.INTER_LINEAR).astype(np.float32).transpose(2, 0, 1)[None] / 255
    c = np.zeros((1, 1, 6, 2), np.float32)
    c[0, 0, 0] = pt[0] * 1024, pt[1] * 1024
    lb = np.full((1, 1, 6), -1, np.float32)
    lb[0, 0, 0] = 1
    m, iou = s.run(["output_masks", "iou_predictions"], {"batched_images": x, "batched_point_coords": c, "batched_point_labels": lb})
    m, iou = m[0, 0], iou[0, 0].copy()
    area = (m > 0).mean((1, 2))
    iou[area < 2e-4] -= 1
    iou += 0.06 * (area > 0.01)      # prefer whole things to parts when it is a close call
    i = int(np.argmax(iou))
    return cv2.resize(1 / (1 + np.exp(-np.clip(m[i], -12, 12))), (w, h), interpolation=cv2.INTER_LINEAR), float(np.clip(iou[i], 0, 1))


def _object(key, gl, point):
    lin, rgb, ev = view(key, gl)
    H, W = lin.shape[:2]
    pt = (float(np.clip(point[0], 0, 1)), float(np.clip(point[1], 0, 1))) if point else (0.5, 0.5)
    r = _sam(rgb, pt)
    if r is not None:
        return _u8(_snap(r[0], lin, ev, ((5, 1e-4),))), r[1]
    k = max(1, round(max(H, W) / 420))
    L = shrink(enc(lin), k)
    h, w = L.shape[:2]
    px, py = min(w - 1, int(pt[0] * W / k)), min(h - 1, int(pt[1] * H / k))
    lab8 = cv2.cvtColor(shrink(rgb, k), cv2.COLOR_RGB2LAB)[:h, :w]
    lab = blur(lab8.astype(np.float32), 1.0) * np.array([0.6, 1.3, 1.3], np.float32)
    # cost of walking away from the click: colour steps along the way plus drift from the clicked colour
    g = np.sqrt((cv2.Sobel(lab, cv2.CV_32F, 1, 0) ** 2 + cv2.Sobel(lab, cv2.CV_32F, 0, 1) ** 2).sum(-1)) / 8
    r0 = max(2, h // 80)
    patch = lab[max(0, py - r0):py + r0 + 1, max(0, px - r0):px + r0 + 1].reshape(-1, 3)
    c0 = np.median(patch, 0)
    drift = np.sqrt(((lab - c0) ** 2).sum(-1))
    geo = _geodesic(0.12 + np.maximum(g - 1.0, 0) + 0.03 * np.maximum(drift - 8, 0), px, py)
    prior = None
    sp = _subject_prob(key, gl)
    if sp is not None:
        q = cv2.resize(sp[0], (w, h), interpolation=cv2.INTER_AREA)
        if q[py, px] > 0.55 and sp[1] > 0.3:
            prior = q
    best = None
    order = np.sort(geo.ravel())
    for frac in (0.01, 0.03, 0.08, 0.18, 0.35):
        t = order[min(len(order) - 1, int(frac * h * w))]
        m = geo <= t
        rim = cv2.dilate(m.astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool) & ~m
        inner = m & ~(cv2.erode(m.astype(np.uint8), np.ones((3, 3), np.uint8)) > 0)
        if rim.sum() < 8:
            continue
        # a natural size is one whose outline sits on edges
        s = float(np.median(cv2.dilate(g, np.ones((3, 3), np.uint8))[rim | inner]))
        s *= 1 - 0.5 * float((m[0].mean() + m[-1].mean() + m[:, 0].mean() + m[:, -1].mean()) / 4)
        if best is None or s > best[0] * 1.1:
            best = (s, m)
    m = best[1] if best else drift < 12
    if prior is not None:
        m = _component(prior > 0.5, px, py)
    ys, xs = np.nonzero(m)
    gc = np.full((h, w), cv2.GC_BGD, np.uint8)
    pad = int(0.35 * max(np.ptp(ys), np.ptp(xs))) + 6
    gc[max(0, ys.min() - pad):ys.max() + pad, max(0, xs.min() - pad):xs.max() + pad] = cv2.GC_PR_BGD
    gc[m] = cv2.GC_PR_FGD
    core = cv2.erode(m.astype(np.uint8), np.ones((3, 3), np.uint8), iterations=2) > 0
    gc[core & (drift < 14)] = cv2.GC_FGD
    gc[max(0, py - 2):py + 3, max(0, px - 2):px + 3] = cv2.GC_FGD
    if not (gc == cv2.GC_BGD).any() and not (gc == cv2.GC_PR_BGD).any():
        gc[0], gc[-1] = cv2.GC_PR_BGD, cv2.GC_PR_BGD
    try:
        cv2.grabCut(lab8.copy(), gc, None, np.zeros((1, 65)), np.zeros((1, 65)), 5, cv2.GC_INIT_WITH_MASK)
        m2 = _component((gc == cv2.GC_FGD) | (gc == cv2.GC_PR_FGD), px, py)
        iou = float((m2 & m).sum()) / max(1.0, float((m2 | m).sum()))
    except cv2.error:
        m2, iou = m, 0.3
    m2 = cv2.morphologyEx(m2.astype(np.uint8), cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8)).astype(np.float32)
    rim = cv2.morphologyEx(m2.astype(np.uint8), cv2.MORPH_GRADIENT, np.ones((3, 3), np.uint8)) > 0
    edge = float(np.median(cv2.dilate(g, np.ones((3, 3), np.uint8))[rim])) if rim.any() else 0.0
    conf = float(np.clip(0.25 + 0.4 * iou + 0.3 * np.clip(edge / 6, 0, 1), 0, 0.9))
    p = cv2.resize(blur(m2, 0.7), (w * k, h * k), interpolation=cv2.INTER_LINEAR)[:H, :W]
    return _u8(_snap(p, lin, ev, ((8, 2e-4), (4, 1e-4)), 0.2, 0.8)), conf


def _component(m, x, y):
    n, lab = cv2.connectedComponents(m.astype(np.uint8), connectivity=4)
    if lab[y, x] > 0:
        return lab == lab[y, x]
    return _largest(m)


def _geodesic(cost, x, y, passes=3):
    """Cheap raster-scan geodesic distance; column recurrences are done with cumulative minima."""
    h, w = cost.shape
    D = np.full((h, w), 1e6, np.float32)
    D[y, x] = 0
    cx = np.cumsum(cost, 1)
    cy = np.cumsum(cost, 0)
    for _ in range(passes * 4):
        old = D
        D = np.minimum(D, np.minimum.accumulate(D - cx, 1) + cx)
        D = np.minimum(D, (np.minimum.accumulate((D + cx)[:, ::-1], 1))[:, ::-1] - cx)
        D = np.minimum(D, np.minimum.accumulate(D - cy, 0) + cy)
        D = np.minimum(D, (np.minimum.accumulate((D + cy)[::-1], 0))[::-1] - cy)
        if float(np.abs(old - D).max()) < 0.5:
            break
    return D


# ---------------------------------------------------------------- entry

def ai_mask(key, get_linear, info, kind, point=None):
    if kind not in ("subject", "background", "sky", "skin", "face", "object"):
        raise ValueError(f"Unknown mask kind: {kind}")
    opt = (modelstore.installed("isnet"), modelstore.installed("efficientsam"))
    pk = tuple(round(float(v), 4) for v in point) if kind == "object" and point else None
    k = (key, kind if kind != "background" else "subject", pk, opt)
    r = _masks.get(k)
    if r is None:
        with _lock_for(k):
            r = _masks.get(k)
            if r is None:
                fn = {"subject": _subject, "background": _subject, "sky": _sky, "skin": _skin, "face": _face}.get(kind)
                a, c = fn(key, get_linear) if fn else _object(key, get_linear, point)
                a.setflags(write=False)
                r = _masks.put(k, (a, float(c)), a.nbytes)
    a, c = r
    return (255 - a if kind == "background" else a), c


def clear():
    _masks.clear()
    _views.clear()
