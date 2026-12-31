"""Automatic masks: subject, background, sky, skin, face, and the object under a click."""
import threading
from concurrent.futures import ThreadPoolExecutor

import cv2
import numpy as np

from . import modelstore
from ._img import LRU, LUMA, area, bbox, blur, close, dilate, enc, erode, guided, resize_long, shrink, smoothstep, srgb8, weighted

LONG = 1600
_masks = LRU(160 << 20)
_views = LRU(120 << 20)
_face_lock = threading.Lock()
_pool = ThreadPoolExecutor(2, thread_name_prefix="mask")


def view(key, get_linear):
    """(linear f32, display sRGB u8, ev) at mask resolution, shared by all detectors."""
    def make():
        lin = resize_long(get_linear("preview"), LONG)
        y = np.maximum(lin @ LUMA, 1e-4)
        ev = float(np.clip(np.log2(0.18) - np.log2(y[::4, ::4]).mean(), -4, 6))
        return lin, srgb8(lin, ev), ev
    return _views.once(key, make)


def _u8(a):
    return (np.clip(a, 0, 1) * 255 + 0.5).astype(np.uint8)


def _snap(p, lin, ev, radii, lo=0.12, hi=0.88):
    """Pull a soft probability map onto image edges, then firm it up."""
    g = np.clip((enc(lin) + ev + 6) / 7, 0, 1.2)
    for r, eps in radii:
        p = np.clip(guided(g, p, r, eps, 4 if r > 12 else 2), 0, 1)
    return smoothstep(lo, hi, p)


def _pieces(m):
    """Labels of the connected parts of a mask, 0 outside, and OpenCV's statistics of every label."""
    return cv2.connectedComponentsWithStats(m.astype(np.uint8), connectivity=4)[1:3]


def _largest(m):
    lab, st = _pieces(m)
    return lab == 1 + np.argmax(st[1:, cv2.CC_STAT_AREA]) if len(st) > 1 else m


def _touching(lab, top):
    """Labels found in the first `top` rows."""
    ids = np.unique(lab[:top])
    return ids[ids > 0]


def _grab_cut(img, gc, rounds):
    """Refine the seeds `gc` (GrabCut's four classes) on a u8 image; None when it finds nothing to separate."""
    cv2.setRNGSeed(1)       # its colour clusters start from random picks: the same photo must always get the same mask
    try:
        cv2.grabCut(img, gc, None, np.zeros((1, 65)), np.zeros((1, 65)), rounds, cv2.GC_INIT_WITH_MASK)
    except cv2.error:
        return None
    return gc % 2 == 1      # GC_FGD or GC_PR_FGD


# ---------------------------------------------------------------- faces

# sets OpenCV's log level and returns the old one; it moved in version 5
_log_level = getattr(cv2, "setLogLevel", None) or cv2.utils.logging.setLogLevel


def faces(key, get_linear):
    """[{box:(x0,y0,x1,y1), pts: 5x2 (eyes, nose, mouth corners), score}] in pixels of `view`."""
    return _masks.once((key, "faces"), lambda: _find_faces(*view(key, get_linear)[:2]))


def _find_faces(lin, rgb):
    p = modelstore.path_of("yunet")
    if p is None:
        return []
    found = []
    for long_edge in (1120, 448):  # small faces, then faces that fill the frame
        s = min(1.0, long_edge / max(rgb.shape))
        im = area(rgb, max(1, round(rgb.shape[1] * s)), max(1, round(rgb.shape[0] * s)))[..., ::-1].copy()
        s = rgb.shape[1] / im.shape[1]
        with _face_lock:
            old = _log_level(2)      # errors only: the model loader is chatty
            try:
                hits = cv2.FaceDetectorYN.create(str(p), "", (im.shape[1], im.shape[0]), 0.7, 0.3, 200).detect(im)[1]
            except cv2.error:
                return []
            finally:
                _log_level(old)
        for q in hits if hits is not None else []:
            b = np.array([q[0], q[1], q[0] + q[2], q[1] + q[3]]) * s
            f = {"box": b, "pts": q[4:14].reshape(5, 2) * s, "score": float(q[14])}
            known = any(np.hypot(*((b[:2] + b[2:]) / 2 - (g["box"][:2] + g["box"][2:]) / 2)) < 0.4 * (g["box"][2] - g["box"][0]) for g in found)
            if b[2] - b[0] >= 12 and not known and _plausible(f, lin):
                found.append(f)
    return found


def _plausible(f, lin):
    """Reject the detector's mistakes on foliage and texture: skin is never as red or green as those."""
    if f["score"] > 0.92:
        return True
    m = _face_skin(lin, f)
    return m is not None and 0.0 < m[0][0] < 1.5 and -0.4 < m[0][1] < 2.4 and f["score"] >= 0.75


def _face_frame(f):
    """(centre between eyes, unit x towards the picture's right eye, unit y down the face, eye distance)."""
    a, b = f["pts"][:2]
    if a[0] > b[0]:
        a, b = b, a
    c = (a + b) / 2
    m = (f["pts"][3] + f["pts"][4]) / 2
    apart = np.hypot(*(b - a))
    ln = max(apart, 0.28 * (f["box"][2] - f["box"][0]))
    ex = (b - a) / max(apart, 1e-3)
    ey = np.array([-ex[1], ex[0]])
    if ey @ (m - c) < 0:
        ey = -ey
    return c, ex, ey, float(ln)


def _ell(crop, c, rx, ry, ex):
    """Distance from c for every pixel of the crop, 1 on the ellipse whose half axis rx lies along ex."""
    yy, xx = np.mgrid[crop]
    dx, dy = xx - c[0], yy - c[1]
    return np.sqrt(((dx * ex[0] + dy * ex[1]) / rx) ** 2 + ((-dx * ex[1] + dy * ex[0]) / ry) ** 2)


def _face_crop(f, shape, grow=0.7):
    b = f["box"]
    m = grow * (b[2] - b[0])
    return np.s_[max(0, int(b[1] - m)):min(shape[0], int(b[3] + m) + 1), max(0, int(b[0] - m)):min(shape[1], int(b[2] + m) + 1)]


def feature_zones(f, shape):
    """(crop, zone, near, hard) for one face: eyes, nostrils and lips; how careful to be around them (1 creases, 2 brows and rims); eyes and lips proper."""
    crop = _face_crop(f, shape)
    _, ex, ey, d = _face_frame(f)
    p = f["pts"]
    mouth, mw = (p[3] + p[4]) / 2, max(np.hypot(*(p[3] - p[4])), 0.6 * d)

    def ells(*parts):
        """Union of ellipses: centre, how far down from it, half width, half height."""
        return np.any([_ell(crop, c + down * d * ey, rx, ry * d, ex) < 1 for c, down, rx, ry in parts], 0)
    zone = ells(*((e, -0.03, 0.31 * d, 0.21) for e in p[:2]), (p[2], 0.10, 0.23 * d, 0.11), (mouth, 0.02, 0.5 * mw, min(0.16, 0.2 * mw / d)))
    # people do have moles in a brow, beside the nose and under the lip, but it takes a very clear one to tell
    rim = zone | ells(*((e, -0.15, 0.38 * d, 0.34) for e in p[:2]), (p[2], 0.10, 0.32 * d, 0.13), (mouth, 0.04, 0.49 * mw, 0.22))
    # around eyes and mouth creases and shadows are normal: only clearly red marks count there
    near = rim | ells(*((e, 0.06, 0.62 * d, 0.48) for e in p[:2]), (mouth, 0.04, 0.78 * mw, 0.42))
    near = near.astype(np.uint8) + rim
    hard = ells(*((e, 0, 0.27 * d, 0.14) for e in p[:2]), (mouth, 0.02, 0.55 * mw, 0.17))
    return crop, zone, near, hard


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
    crop = _face_crop(f, lin.shape, 0.1)
    m = np.any([_ell(crop, c + side * d * ex + down * d * ey, rx * d, 0.24 * d, ex) < 1
                for side, down, rx in ((-0.45, 0.62, 0.26), (0.45, 0.62, 0.26), (0, 0.25, 0.14))], 0)
    if m.sum() < 12:
        return None
    px = lin[crop][m]
    ch = _chroma(px)
    y = np.log2(np.maximum(px @ LUMA, 0) + 0.002)
    mu = np.median(ch, 0)
    q = ch - mu
    k = (np.abs(q) < 0.35).all(1)
    cov = np.cov(q[k].T) if k.sum() > 8 else np.eye(2) * 0.01
    return mu, (cov + np.eye(2) * 0.006).astype(np.float32), float(np.median(y))


def skin_prob(lin, fs):
    """Per-pixel skin likelihood 0..1, adapted to each found face when there is one."""
    s = blur(lin, 1.2)
    ch = _chroma(s)
    y = np.log2(np.maximum(s @ LUMA, 0) + 0.002)
    models = [m for m in (_face_skin(lin, f) for f in fs) if m]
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
    p = p * smoothstep(0.25, 0.6, blur(p, max(2.0, 0.004 * max(p.shape))))
    for f in fs:        # eyes and lips are never skin, whatever their colour
        crop, _, _, hard = feature_zones(f, p.shape)
        p[crop][hard] = 0
    if known:   # a pale backdrop can share the face's chroma: skin has to belong to the subject
        sp = ahead.result()
        if sp is not None and sp[1] > 0.35:
            noses = np.clip([f["pts"][2] for f in fs], 0, (p.shape[1] - 1, p.shape[0] - 1)).astype(int)
            if sp[0][noses[:, 1], noses[:, 0]].min() > 0.5:
                p = p * smoothstep(0.1, 0.4, sp[0])
    p = _snap(p, lin, ev, ((6, 4e-4),), 0.25, 0.75)
    share = float((p > 0.5).mean())
    return _u8(p), 0.9 * min(1.0, share / 0.002) if known else 0.35 * min(1.0, share / 0.02)


def _face(key, gl):
    lin, rgb, ev = view(key, gl)
    fs = faces(key, gl)
    out = np.zeros(lin.shape[:2], np.float32)
    for f in fs:
        crop, b = _face_crop(f, lin.shape, 0.45), f["box"]
        w, h = b[2] - b[0], b[3] - b[1]
        e = _ell(crop, (b[:2] + b[2:]) / 2, 0.54 * w, 0.56 * h, _face_frame(f)[1])
        sh = e.shape
        s = min(1.0, 260 / max(sh))
        sz = (max(8, round(sh[1] * s)), max(8, round(sh[0] * s)))
        se = cv2.resize(e, sz)
        gc = np.select([se < 0.55, se < 1, se < 1.25], [cv2.GC_FGD, cv2.GC_PR_FGD, cv2.GC_PR_BGD], cv2.GC_BGD).astype(np.uint8)
        m = _grab_cut(area(rgb[crop], *sz)[..., ::-1].copy(), gc, 4)
        m = (se < 1 if m is None else _largest(m)).astype(np.float32)
        m = cv2.resize(blur(close(m, max(3, int(0.05 * max(sz)) | 1)), 1.0), sh[::-1])
        m = _snap(m * (e < 1.25), lin[crop], ev, ((max(2, int(0.03 * w)), 5e-4),), 0.2, 0.8)
        out[crop] = np.maximum(out[crop], m)
    return _u8(out), max((f["score"] for f in fs), default=0.0)


# ---------------------------------------------------------------- subject

def _saliency(rgb):
    """(0..1 map in the net's own size, whether it comes from the small net) from the best installed net, or None."""
    s = modelstore.session("isnet")
    small = s is None
    if small:
        s = modelstore.session("u2netp")
        if s is None:
            return None
        x = area(rgb, 320, 320).astype(np.float32)
        x = (x / max(float(x.max()), 1) - np.array([0.485, 0.456, 0.406], np.float32)) / np.array([0.229, 0.224, 0.225], np.float32)
    else:
        x = cv2.resize(rgb, (1024, 1024), interpolation=cv2.INTER_AREA if max(rgb.shape) > 1024 else cv2.INTER_LINEAR).astype(np.float32) / 255 - 0.5
    return s.run([s.get_outputs()[0].name], {s.get_inputs()[0].name: x.transpose(2, 0, 1)[None]})[0][0, 0], small


def _subject_prob(key, gl):
    """(probability map, confidence), or None without a net."""
    return _masks.once((key, "prob", modelstore.installed("isnet")), lambda: _find_subject(view(key, gl)[1]))


def _find_subject(rgb):
    h, w = rgb.shape[:2]
    r = _saliency(rgb)
    if r is None:
        return None
    enlarge = lambda q, w, h: cv2.resize(np.clip(q, 0, 1), (w, h), interpolation=cv2.INTER_CUBIC)
    p = enlarge(r[0], w, h)
    b = bbox(p > 0.4) if r[1] and r[0].max() > 0.5 else None
    if b:       # second look at just the subject doubles the working resolution of the small net
        y0, y1, x0, x1 = b[0], b[1] - 1, b[2], b[3] - 1
        m = int(0.16 * max(y1 - y0, x1 - x0)) + 8
        y0, y1, x0, x1 = max(0, y0 - m), min(h, y1 + m), max(0, x0 - m), min(w, x1 + m)
        if (y1 - y0) * (x1 - x0) < 0.7 * h * w:
            q = enlarge(_saliency(rgb[y0:y1, x0:x1])[0], x1 - x0, y1 - y0)
            c = p[y0:y1, x0:x1]
            a = min(1.0, _iou(q > 0.5, c > 0.5) * 1.3)
            p[y0:y1, x0:x1] = c * (1 - 0.7 * a) + q * 0.7 * a
    p = np.clip(p, 0, 1).astype(np.float32)
    sure = float((np.abs(p - 0.5) > 0.35).mean())
    on = p > 0.5
    share = float(on.mean())
    firm = float(p[on].mean()) if on.any() else 0.0
    conf = np.clip((firm - 0.6) / 0.35, 0, 1) * np.clip(sure * 1.6 - 0.6, 0, 1) * np.clip(share / 0.004, 0, 1) * np.clip((0.97 - share) / 0.1, 0, 1)
    return p, float(conf)


def _iou(a, b):
    return float((a & b).sum()) / max(1.0, float((a | b).sum()))


def _subject(key, gl):
    r = _subject_prob(key, gl)
    if r is None:
        return _object(key, gl)
    lin, _, ev = view(key, gl)
    p, conf = r
    # let the edge refinement act only near the boundary, so flat dark clothes keep full weight
    s = _snap(p, lin, ev, ((14, 2e-4), (5, 1e-4)))
    band = blur(dilate((p > 0.08) & (p < 0.92), 9).astype(np.float32), 3)
    return _u8(s * band + (p > 0.5) * (1 - band)), conf


# ---------------------------------------------------------------- sky

def _sky(key, gl):
    lin, rgb, ev = view(key, gl)
    H, W = lin.shape[:2]
    k = max(1, round(max(H, W) / 400))
    L = shrink(enc(lin), k)
    h, w = L.shape[:2]
    y = L @ LUMA
    ch = _chroma(np.exp2(L) - 0.004)
    # fine texture relative to the scene: water, foliage and buildings have it, clouds and sky do not
    fy = enc(lin) @ LUMA
    tex = cv2.blur(shrink(np.abs(fy - blur(fy, 2.5)), k), (5, 5))
    ys = blur(y, 1.0)
    g = cv2.magnitude(cv2.Sobel(ys, cv2.CV_32F, 1, 0) / 8, cv2.Sobel(ys, cv2.CV_32F, 0, 1) / 8)
    top = max(2, h // 25)
    # foliage green, and colours too saturated towards orange/red to be anything but a sunset
    green = (ch[..., 0] < -0.05) & (ch[..., 1] > 0.15)
    warm = (ch[..., 0] > 0.9) | (ch[..., 1] > 1.6)
    med = float(np.median(y))
    calm = (tex < 0.06) & (g < 0.10) & ~green & ~warm & (y > med - 2.5)
    lab, _ = _pieces(calm)
    ids = _touching(lab, top)
    empty = np.zeros((H, W), np.uint8)
    if len(ids):
        # the brightest large piece leads; much darker pieces at the top are roofs, walls or objects
        tone = np.array([np.median(y[lab == i]) for i in ids])
        size = np.array([(lab == i).sum() for i in ids])
        lead = np.argmax(np.sqrt(size) * np.exp2(0.7 * (tone - tone.max())))
        ids = ids[np.abs(tone - tone[lead]) < 1.4]
    grown = np.isin(lab, ids)
    cover = float(grown[:top].any(0).mean())
    if grown.sum() < 0.01 * h * w or cover < 0.12:
        return empty, 0.03
    # Sky changes slowly from place to place: predict its tone and colour everywhere from the calm
    # part, and keep what is close to the prediction. Water, walls and ground break it.
    G3 = np.dstack([y, ch])
    core = erode(grown, 3)
    if core.sum() < 20:
        core = grown
    sg = 0.06 * max(h, w)
    wide = lambda a: blur(a, sg) + 0.02 * blur(a, 4 * sg)
    for _ in range(3):
        w0 = core.astype(np.float32)
        d = G3 - weighted(G3, w0, 1e-6, wide)
        off = np.abs(d[..., 0]) / 0.75 + np.hypot(d[..., 1], d[..., 2]) / 0.45 + np.maximum(tex - 0.05, 0) / 0.05
        lab, _ = _pieces((off < 1.0) & ~green)
        m = np.isin(lab, _touching(lab, top))
        nc = erode(m, 3)
        if nc.sum() < 20 or abs(nc.sum() - core.sum()) < 0.003 * h * w:
            break
        core = nc
    gc = np.where(m, cv2.GC_PR_FGD, np.where(off > 2.2, cv2.GC_BGD, cv2.GC_PR_BGD)).astype(np.uint8)
    gc[erode(m, 5) & (off < 0.6)] = cv2.GC_FGD
    gc[~dilate(m, 9)] = cv2.GC_BGD
    img = _u8(np.dstack([d[..., 0] / 3 + 0.5, d[..., 1] / 2 + 0.5, tex * 5]))
    cut = _grab_cut(img, gc, 3)
    m = m if cut is None else cut
    # everything must hang from the top edge
    lab, st = _pieces(m)
    keep = [i for i in _touching(lab, top) if st[i, cv2.CC_STAT_AREA] > 0.002 * h * w]
    m = np.isin(lab, keep)
    if m.sum() < 0.01 * h * w:
        return empty, 0.03
    # gaps between branches or lamp posts: sky-coloured islands well above the skyline
    bottom = np.where(m.any(0), h - np.argmax(m[::-1], 0), 0)
    sk = float(np.median(bottom[bottom > 0]))
    for i in range(1, len(st)):
        if i not in keep and st[i, 1] + st[i, 3] < sk and st[i, cv2.CC_STAT_AREA] > 12:
            m |= lab == i
    a_tex, a_other = float(np.median(tex[m])), float(np.median(tex[~m])) if (~m).any() else 0.0
    ym, yo = float(np.median(y[m])), float(np.median(y[~m])) if (~m).any() else med
    rim = dilate(m, 3) & ~m
    edge = float(np.median(dilate(g, 5)[rim])) if rim.any() else 0.0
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
    up = lambda a: cv2.resize(a, None, fx=k, fy=k)[:H, :W]
    # the texture test keeps a few cells clear of lamp posts and branches; at full mask resolution
    # tone alone decides there
    w0 = m.astype(np.float32)
    mean = weighted(G3, w0, 1e-3, blur, 5)
    near = up(dilate(w0, 9))
    fine = np.abs(blur(fy, 0.8) - up(mean[..., 0]))
    noise = float(np.median(fine[up(w0) > 0.9]))
    like = 1 - smoothstep(0.12 + 2 * noise, 0.3 + 4 * noise, fine)
    fc = _chroma(blur(lin, 1.0)) - up(mean[..., 1:])
    like = like * (1 - smoothstep(0.2, 0.5, np.hypot(fc[..., 0], fc[..., 1])))
    # wide rough areas are ground or water; a narrow rough strip is only the post itself
    rough = up(smoothstep(0.4, 0.6, cv2.blur((tex > 0.07).astype(np.float32), (21, 21))))
    p = np.maximum(up(blur(w0, 0.7)), near * like * (1 - rough))
    return _u8(_snap(p, lin, ev, ((4, 1e-4),), 0.2, 0.8)), conf


# ---------------------------------------------------------------- object under a point

def _sam(rgb, pt):
    s = modelstore.session("efficientsam")
    if s is None:
        return None
    h, w = rgb.shape[:2]
    x = cv2.resize(rgb, (1024, 1024)).astype(np.float32).transpose(2, 0, 1)[None] / 255
    c = np.zeros((1, 1, 6, 2), np.float32)
    c[0, 0, 0] = pt[0] * 1024, pt[1] * 1024
    lb = np.full((1, 1, 6), -1, np.float32)
    lb[0, 0, 0] = 1
    m, iou = s.run(["output_masks", "iou_predictions"], {"batched_images": x, "batched_point_coords": c, "batched_point_labels": lb})
    m, iou = m[0, 0], iou[0, 0].copy()
    share = (m > 0).mean((1, 2))
    iou[share < 2e-4] -= 1
    iou += 0.06 * (share > 0.01)      # prefer whole things to parts when it is a close call
    i = np.argmax(iou)
    return cv2.resize(1 / (1 + np.exp(-np.clip(m[i], -12, 12))), (w, h)), float(np.clip(iou[i], 0, 1))


def _object(key, gl, point=(0.5, 0.5)):
    lin, rgb, ev = view(key, gl)
    H, W = lin.shape[:2]
    pt = np.clip(point, 0, 1).tolist()
    r = _sam(rgb, pt)
    if r is not None:
        return _u8(_snap(r[0], lin, ev, ((5, 1e-4),))), r[1]
    k = max(1, round(max(H, W) / 420))
    L = shrink(enc(lin), k)
    h, w = L.shape[:2]
    px, py = min(w - 1, int(pt[0] * W / k)), min(h - 1, int(pt[1] * H / k))
    lab8 = cv2.cvtColor(shrink(rgb, k), cv2.COLOR_RGB2LAB)
    lab = blur(lab8.astype(np.float32), 1.0) * np.array([0.6, 1.3, 1.3], np.float32)
    # cost of walking away from the click: colour steps along the way plus drift from the clicked colour
    g = np.sqrt((cv2.Sobel(lab, cv2.CV_32F, 1, 0) ** 2 + cv2.Sobel(lab, cv2.CV_32F, 0, 1) ** 2).sum(-1)) / 8
    r0 = max(2, h // 80)
    clicked = np.median(lab[max(0, py - r0):py + r0 + 1, max(0, px - r0):px + r0 + 1].reshape(-1, 3), 0)
    drift = np.sqrt(((lab - clicked) ** 2).sum(-1))
    geo = _geodesic(0.12 + np.maximum(g - 1.0, 0) + 0.03 * np.maximum(drift - 8, 0), px, py)
    sp = _subject_prob(key, gl)
    prior = area(sp[0], w, h) if sp and sp[1] > 0.3 else None
    if prior is not None and prior[py, px] > 0.55:
        m = _component(prior > 0.5, px, py)
    else:
        m = _natural_size(geo, g)
        m = drift < 12 if m is None else m
    y0, y1, x0, x1 = bbox(m)
    gc = np.full((h, w), cv2.GC_BGD, np.uint8)
    pad = int(0.35 * max(y1 - y0 - 1, x1 - x0 - 1)) + 6
    gc[max(0, y0 - pad):y1 - 1 + pad, max(0, x0 - pad):x1 - 1 + pad] = cv2.GC_PR_BGD
    gc[m] = cv2.GC_PR_FGD
    gc[erode(erode(m, 3), 3) & (drift < 14)] = cv2.GC_FGD
    gc[max(0, py - 2):py + 3, max(0, px - 2):px + 3] = cv2.GC_FGD
    if (gc % 2 == 1).all():     # GrabCut needs some background
        gc[[0, -1]] = cv2.GC_PR_BGD
    m2 = _grab_cut(lab8, gc, 5)
    if m2 is None:
        m2, iou = m, 0.3
    else:
        m2 = _component(m2, px, py)
        iou = _iou(m2, m)
    m2 = cv2.morphologyEx(m2.astype(np.uint8), cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8)) > 0
    rim = dilate(m2, 3) & dilate(~m2, 3)
    edge = float(np.median(dilate(g, 3)[rim])) if rim.any() else 0.0
    conf = min(0.9, 0.25 + 0.4 * iou + 0.3 * min(edge / 6, 1))
    p = cv2.resize(blur(m2.astype(np.float32), 0.7), None, fx=k, fy=k)[:H, :W]
    return _u8(_snap(p, lin, ev, ((8, 2e-4), (4, 1e-4)), 0.2, 0.8)), conf


def _natural_size(geo, g):
    """The area around the click whose outline sits best on edges, or None."""
    best, found = 0.0, None
    order = np.sort(geo.ravel())
    edges = dilate(g, 3)
    for frac in (0.01, 0.03, 0.08, 0.18, 0.35):
        m = geo <= order[min(len(order) - 1, int(frac * geo.shape[0] * geo.shape[1]))]
        grown = dilate(m, 3)
        if (grown & ~m).sum() < 8:
            continue
        s = float(np.median(edges[grown & dilate(~m, 3)]))
        s *= 1 - 0.5 * float((m[0].mean() + m[-1].mean() + m[:, 0].mean() + m[:, -1].mean()) / 4)
        if found is None or s > best * 1.1:
            best, found = s, m
    return found


def _component(m, x, y):
    lab, _ = _pieces(m)
    return lab == lab[y, x] if lab[y, x] > 0 else _largest(m)


def _geodesic(cost, x, y):
    """Cheap raster-scan geodesic distance; column recurrences are done with cumulative minima."""
    D = np.full(cost.shape, 1e6, np.float32)
    D[y, x] = 0
    cx, cy = np.cumsum(cost, 1), np.cumsum(cost, 0)
    for _ in range(12):
        old = D
        for c, axis in ((cx, 1), (cy, 0)):
            D = np.minimum(D, np.minimum.accumulate(D - c, axis) + c)
            D = np.minimum(D, np.flip(np.minimum.accumulate(np.flip(D + c, axis), axis), axis) - c)
        if float(np.abs(old - D).max()) < 0.5:
            break
    return D


# ---------------------------------------------------------------- entry

def ai_mask(key, get_linear, info, kind, point=None):
    find = {"subject": _subject, "background": _subject, "sky": _sky, "skin": _skin, "face": _face, "object": _object}.get(kind)
    if find is None:
        raise ValueError(f"Unknown mask kind: {kind}")
    at = [point] if kind == "object" and point else []

    def make():
        a, c = find(key, get_linear, *at)
        a.setflags(write=False)
        return a, float(c)
    a, c = _masks.once((key, find, *at, modelstore.installed("isnet"), modelstore.installed("efficientsam")), make)
    return (255 - a if kind == "background" else a), c
