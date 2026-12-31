"""Heals, fills, blemish finder, masks and analysis on synthetic pictures (no sample files needed)."""
import hashlib
import io
import ssl
import urllib.request

import cv2
import numpy as np
import pytest

from ephoto import retouch
from ephoto.retouch import modelstore
from ephoto.retouch._img import enc, resize_long

W, H = 1500, 1000


@pytest.fixture(autouse=True)
def _fresh(tmp_path, monkeypatch):
    monkeypatch.setenv("EPHOTO_HOME", str(tmp_path))
    retouch.clear()
    yield
    retouch.clear()


def scene(seed=0, noise=0.03):
    """A soft two-axis gradient with grain, like out-of-focus wall or sky."""
    rng = np.random.default_rng(seed)
    y, x = np.mgrid[:H, :W].astype(np.float32)
    g = 0.18 * np.exp2(0.8 * x / W - 0.6 * y / H)
    a = g[..., None] * np.array([1.05, 1.0, 0.9], np.float32)
    return a * (1 + noise * rng.normal(size=a.shape).astype(np.float32))


def spot(a, x, y, r, stops, soft=0.12):
    yy, xx = np.mgrid[:a.shape[0], :a.shape[1]]
    d = np.hypot(xx - x, yy - y) / r
    k = 1 / (1 + np.exp(np.clip((d - 1) / soft, -30, 30)))
    return (a * np.exp2(k[..., None] * np.asarray(stops, np.float32))).astype(np.float32)


def getter(a, ready=None):
    c = {"full": a.astype(np.float16)}

    def gl(level):
        if level not in c:
            c[level] = resize_long(c["full"], {"preview": 600, "small": 300}[level]).astype(np.float16)
        return c[level]
    if ready:
        gl.ready = ready
    return gl


def op(i, mode="heal", x=None, y=None, r=14, pts=None, **k):
    s = {"type": "spot", "x": (x + 0.5) / W, "y": (y + 0.5) / H, "r": r / W} if pts is None else {"type": "stroke", "pts": [[a / W, b / H] for a, b in pts], "r": r / W}
    return {"id": i, "mode": mode, "shape": s, "source": None, "feather": 0.5, "opacity": 1, "seed": 0, "enabled": True, **k}


def paint(a, patches):
    a = a.astype(np.float32).copy()
    for m, p in patches:
        assert p.dtype == np.float16 and p.shape == (m["h"], m["w"], 4)
        assert m["x"] >= 0 and m["y"] >= 0 and m["x"] + m["w"] <= a.shape[1] and m["y"] + m["h"] <= a.shape[0]
        assert np.isfinite(p).all()
        s = np.s_[m["y"]:m["y"] + m["h"], m["x"]:m["x"] + m["w"]]
        a[s] += (p[..., :3].astype(np.float32) - a[s]) * p[..., 3:].astype(np.float32)
    return a


def off(a, b, x, y, r):
    """Largest smooth difference in stops within 2r of a point: what a strong curve would show."""
    s = np.s_[max(0, y - 2 * r):y + 2 * r, max(0, x - 2 * r):x + 2 * r]
    return float(np.abs(cv2.GaussianBlur(enc(a[s]) - enc(b[s]), (0, 0), 4)).max())


@pytest.mark.parametrize("mode", ["heal", "fill"])
@pytest.mark.parametrize("x,y", [(700, 500), (8, 300), (1490, 990)])
def test_spot_disappears(mode, x, y):
    clean = scene()
    dirty = spot(clean, x, y, 10, (-0.9, -1.1, -1.1))
    res, src = retouch.heal("k", getter(dirty), [op("a", mode, x, y, 18)], "full")
    out = paint(dirty, res)
    assert off(dirty, clean, x, y, 18) > 0.5
    assert off(out, clean, x, y, 18) < 0.05
    if mode == "fill":
        assert src["a"] is None
    # grain must survive: the patch may be neither smoother nor rougher than the photo
    s = np.s_[max(0, y - 9):y + 9, max(0, x - 9):x + 9]
    hp = lambda q: float(np.std((enc(q) - cv2.GaussianBlur(enc(q), (0, 0), 2))[s]))
    assert 0.75 < hp(out) / hp(clean) < 1.3


def test_stroke_across_an_edge_keeps_the_edge():
    a = scene(noise=0.02)
    a[600:] *= 0.3                                   # a horizon
    d = a.copy()
    d[400:800, 745:755] = 0.01                       # a post in front of it
    res, _ = retouch.heal("k", getter(d), [op("a", "fill", pts=[(750, 390), (750, 810)], r=16)], "full")
    out = paint(d, res)
    e = np.abs(cv2.GaussianBlur(enc(out) - enc(a), (0, 0), 3))[380:820, 720:780]
    assert e[:200].max() < 0.12 and e[250:].max() < 0.12
    assert np.median(e[210:235]) < 0.1


def test_preview_matches_full_and_works_without_it():
    d = spot(scene(), 700, 500, 14, (-1, -1, -1))
    full = getter(d)
    f = paint(full("full"), retouch.heal("k", full, [op("a", x=700, y=500, r=22)], "full")[0])
    p = paint(full("preview"), retouch.heal("k", full, [op("a", x=700, y=500, r=22)], "preview")[0])
    assert np.abs(enc(p) - enc(resize_long(f, 600))).max() < 0.12
    asked = []

    def only_preview(level):
        asked.append(level)
        return full(level)
    only_preview.ready = lambda level: level != "full"
    q = paint(full("preview"), retouch.heal("k2", only_preview, [op("a", x=700, y=500, r=22)], "preview")[0])
    assert "full" not in asked
    assert np.abs(cv2.GaussianBlur(enc(q) - enc(p), (0, 0), 2)).max() < 0.08


def test_fill_made_on_the_preview_carries_over_to_full():
    a = scene()
    full = getter(a)
    waiting = getter(a, ready=lambda level: level != "full")
    for i in range(24):     # rounding to the finer grid used to push some offsets off the picture
        x, y, r = 60 + 57 * i, 80 + (i * 331) % 840, 5 + i % 14
        o = op("a", "fill", x, y, r)
        retouch.heal(f"p{i}", waiting, [o], "preview")
        out = paint(full("full"), retouch.heal(f"p{i}", full, [o], "full")[0])
        assert off(out, a, x, y, r) < 0.08


def test_heals_off_the_photo_leave_the_others_alone():
    d = spot(scene(), 700, 500, 12, (-1, -1, -1))
    good = op("a", x=700, y=500, r=18)
    want = paint(d, retouch.heal("k", getter(d), [good], "full")[0])
    away = [op(f"{m}{x}", m, x=x, y=y, r=6, source=src) for m, src in (("heal", None), ("fill", None), ("clone", {"dx": 0.1, "dy": 0.0}))
            for x, y in ((-40, 300), (-7, -7), (700, H + 40))]
    out, sources = retouch.heal("k", getter(d), [good, *away], "full")
    assert np.array_equal(paint(d, out), want) and sources["a"]


def test_seed_source_opacity_and_disabled():
    d = spot(scene(), 700, 500, 12, (-1, -1, -1))
    gl = getter(d)
    a, b, c = (retouch.heal("k", gl, [op("a", x=700, y=500, r=18, seed=s)], "full")[1]["a"] for s in (0, 1, 2))
    assert None not in (a, b, c) and b != c
    got = retouch.heal("k", gl, [op("a", "clone", x=700, y=500, r=18, source={"dx": 0.1, "dy": 0.0})], "full")
    assert got[1]["a"]["dx"] == pytest.approx(0.1, abs=1 / W) and got[1]["a"]["dy"] == 0
    assert np.allclose(paint(d, got[0])[500, 700], gl("full")[500, 850], rtol=2e-3)
    half = paint(d, retouch.heal("k", gl, [op("a", x=700, y=500, r=18, opacity=0.5)], "full")[0])
    whole = paint(d, retouch.heal("k", gl, [op("a", x=700, y=500, r=18)], "full")[0])
    assert np.allclose(half[495:505, 695:705], (whole + d)[495:505, 695:705] / 2, rtol=0.02)
    assert retouch.heal("k", gl, [op("a", x=700, y=500, enabled=False), op("b", x=1, y=1, opacity=0)], "full")[0] == []


def test_chain_order_and_cache_after_editing_an_earlier_op():
    d = spot(scene(), 700, 500, 12, (-1.5, -1.5, -1.5))
    gl = getter(d)
    # b clones from where a has just healed, so it has to see a's result, and follow when a changes
    b = op("b", "clone", x=850, y=500, r=12, source={"dx": -150 / W, "dy": 0.0})
    one = paint(d, retouch.heal("k", gl, [op("a", x=700, y=500, r=18), b], "full")[0])
    assert one[500, 850, 1] == pytest.approx(one[500, 700, 1], rel=0.02) and one[500, 850, 1] > 0.12
    two = paint(d, retouch.heal("k", gl, [op("a", x=700, y=500, r=18, enabled=False), b], "full")[0])
    assert two[500, 850, 1] < 0.09
    again = paint(d, retouch.heal("k", gl, [op("a", x=700, y=500, r=18), b], "full")[0])
    assert np.array_equal(again, one)
    retouch.clear()
    fresh = paint(d, retouch.heal("k", gl, [op("a", x=700, y=500, r=18), b], "full")[0])
    assert np.allclose(fresh, one, rtol=1e-3)


def test_odd_inputs_do_not_break():
    tiny = np.full((40, 60, 3), 0.2, np.float16)
    ops = [{"id": m, "mode": m, "shape": {"type": "spot", "x": 0.5, "y": 0.5, "r": r}, "source": None, "feather": f, "opacity": 1, "seed": 0, "enabled": True}
           for m, r, f in (("heal", 0.4, 0), ("fill", 0.6, 1), ("clone", 0.001, 0.5))]
    for o in ops:
        res, _ = retouch.heal("t", lambda level: tiny, [o], "full")
        assert np.allclose(paint(tiny, res), 0.2, atol=2e-3)
    black = np.zeros((200, 300, 3), np.float16)
    line = {**ops[0], "shape": {"type": "stroke", "pts": [[0.5, 0.5]], "r": 0.03}}
    assert np.abs(paint(black, retouch.heal("z", lambda level: black, [line], "full")[0])).max() < 1e-3


def test_finds_dust_but_not_ripples():
    a = scene(1, 0.02)
    rng = np.random.default_rng(2)
    n = cv2.GaussianBlur(rng.normal(size=(300, W)).astype(np.float32), (0, 0), sigmaX=7, sigmaY=2)
    a[700:] = a[700:] * 0.5 * np.exp2(n / n.std() * 0.5)[..., None]     # choppy water
    dust = [(200, 150, 6), (640, 400, 9), (1100, 260, 5), (1350, 560, 8), (420, 520, 7)]
    d = a
    for x, y, r in dust:
        d = spot(d, x, y, r, (-0.22,) * 3, 0.2)
    gl = getter(d)
    native = lambda level: gl("full")
    f = retouch.find_blemishes("d", native, "dust", 50)
    for x, y, r in dust:
        m = [q for q in f if np.hypot(q["x"] * W - x, q["y"] * H - y) < r]
        assert m and m[0]["kind"] == "dust" and r <= m[0]["r"] * W < 3.2 * r
    assert len(f) <= len(dust) + 1 and not [q for q in f if q["y"] > 0.7]
    assert len(retouch.find_blemishes("c", lambda level: a.astype(np.float16), "dust", 50)) <= 1
    part = retouch.find_blemishes("d", native, "dust", 50, {"x": 0, "y": 0, "w": 0.5, "h": 0.3})
    assert len(part) == 1 and 0 < part[0]["score"] <= 1
    # what was found must heal away
    o = op("a", x=0, y=0)
    o["shape"] = {"type": "spot", **{k: part[0][k] for k in ("x", "y", "r")}}
    assert off(paint(d, retouch.heal("d", gl, [o], "full")[0]), a, 200, 150, 14) < 0.05


@pytest.mark.parametrize("scope", ["dust", "all"])
def test_one_search_at_100_answers_every_sensitivity(scope):
    d = scene(6, 0.02)
    for i in range(8):
        d = spot(d, 150 + 170 * i, 200 + 80 * (i % 5), 5 + i % 4, (-0.06 - 0.05 * i,) * 3, 0.2)
    gl = lambda level: d.astype(np.float16)
    top = retouch.find_blemishes("q", gl, scope, 100)
    assert top and all(0 <= q["minSensitivity"] <= 100 for q in top)
    for s in (10, 40, 75):
        retouch.clear()
        assert retouch.find_blemishes("q", gl, scope, s) == [q for q in top if q["minSensitivity"] <= s]


def test_skin_without_faces_and_plain_pictures():
    a = scene() * np.array([1.35, 0.85, 0.6], np.float32)               # skin-like patch filling the frame
    d = spot(a, 700, 500, 9, (-0.1, -0.7, -0.7))
    f = retouch.find_blemishes("s", lambda level: d.astype(np.float16), "skin", 50)
    assert [q for q in f if np.hypot(q["x"] * W - 700, q["y"] * H - 500) < 6 and q["kind"] == "skin"]
    assert len(f) <= 4
    blue = scene() * np.array([0.5, 0.9, 1.6], np.float32)
    assert retouch.find_blemishes("b", lambda level: blue.astype(np.float16), "skin", 50) == []


def test_skin_marks_beside_hair_and_small_ones():
    """Hair next to the skin must not hide the marks on it, nor count as marks; small dark marks count although they are small."""
    a = scene(noise=0.015) * np.array([1.35, 0.85, 0.6], np.float32)
    rng = np.random.default_rng(5)
    strands = cv2.GaussianBlur(rng.normal(0, 1, (H, W)).astype(np.float32), (0, 0), 2)
    strands = cv2.GaussianBlur(strands, (1, 61), 0, sigmaY=20)
    strands *= 0.6 / strands.std()
    side = np.clip((np.arange(W) - 0.72 * W) / 30, 0, 1)[None, :]           # the right side is covered in hair
    a = a * (2 ** ((strands - 0.8) * side))[..., None].astype(np.float32)
    marks = [(0.69, 0.1, 9, 0.35), (0.69, 0.4, 9, 0.8), (0.66, 0.55, 14, 0.3), (0.66, 0.88, 14, 0.8), (0.1, 0.2, 2.2, 0.8), (0.3, 0.4, 2.6, 0.8), (0.5, 0.6, 3, 0.8)]
    for x, y, r, stops in marks:
        a = spot(a, x * W, y * H, r, -stops)
    f = retouch.find_blemishes("hair", lambda level: a.astype(np.float16), "skin", 30)
    for x, y, r, _ in marks:
        assert [q for q in f if np.hypot((q["x"] - x) * W, (q["y"] - y) * H) < max(r, 4)], (x, y)
    assert len([q for q in f if q["x"] > 0.74]) <= 3


def test_masks():
    a = scene(3, 0.02)
    a[:550] = np.array([0.35, 0.5, 0.8], np.float32) * np.exp2(-0.6 * np.mgrid[:550, :W][0][..., None] / 550)
    t = cv2.GaussianBlur(np.random.default_rng(4).normal(size=(H - 550, W)).astype(np.float32), (0, 0), 2)
    a[550:] = np.array([0.05, 0.09, 0.03], np.float32) * np.exp2(t / t.std() * 0.8)[..., None]
    m, c = retouch.ai_mask("m", lambda level: a.astype(np.float16), {}, "sky")
    assert m.dtype == np.uint8 and m.shape == (H, W) and c > 0.6
    assert m[:520].mean() > 245 and m[580:].mean() < 5
    ground = np.tile(a[560:], (3, 1, 1))[:H].astype(np.float16)
    m, c = retouch.ai_mask("g", lambda level: ground, {}, "sky")
    assert c < 0.3 and m.mean() < 5
    disc = scene(5, 0.01)
    yy, xx = np.mgrid[:H, :W]
    on = np.hypot(xx - 900, yy - 480) < 170
    disc[on] = disc[on] * np.array([2.2, 0.5, 0.3], np.float32)
    gl = lambda level: disc.astype(np.float16)
    iou = lambda m: (on & (m > 127)).sum() / (on | (m > 127)).sum()
    m, c = retouch.ai_mask("o", gl, {}, "object", (900 / W, 480 / H))
    assert iou(m) > 0.93 and c > 0.4
    s, c1 = retouch.ai_mask("o", gl, {}, "subject")
    b, c2 = retouch.ai_mask("o", gl, {}, "background")
    assert c1 == c2 and np.array_equal(b, 255 - s)
    if retouch.capabilities()["subject"]:
        assert iou(s) > 0.9 and c1 > 0.5
    m, c = retouch.ai_mask("o", gl, {}, "face")
    assert m.max() == 0 and c == 0
    with pytest.raises(ValueError):
        retouch.ai_mask("o", gl, {}, "nothing")


def test_the_same_photo_always_gets_the_same_mask():
    rng = np.random.default_rng(5)
    blotches = np.dstack([cv2.GaussianBlur(rng.normal(size=(H, W)).astype(np.float32), (0, 0), g) for g in (30, 12, 12)])
    a = scene(5, 0.05) * np.exp2(blotches / blotches.std((0, 1)))
    got = []
    for seed in (1, 2, 3):      # whatever OpenCV was used for before
        retouch.clear()
        cv2.setRNGSeed(seed)
        got.append(retouch.ai_mask("m", lambda level: a.astype(np.float16), {}, "object", (0.3, 0.35))[0])
    assert np.array_equal(got[0], got[1]) and np.array_equal(got[0], got[2])


def tilted(deg):
    """Falls to the right by deg."""
    y, x = np.mgrid[:H, :W].astype(np.float32)
    line = H * 0.45 + np.tan(np.radians(deg)) * (x - W / 2)
    a = np.where(y < line, 0.5, 0.12) * (1 + 0.03 * np.random.default_rng(0).normal(size=(H, W)))
    return cv2.GaussianBlur(np.repeat(a[..., None], 3, 2).astype(np.float32), (0, 0), 0.8)


@pytest.mark.parametrize("deg", [-3.0, -0.8, 1.6, 4.0])
def test_straighten(deg):
    r = retouch.analyze(f"h{deg}", lambda level: tilted(deg).astype(np.float16), {"baselineEv": 0.0})["straighten"]
    assert r["angle"] == pytest.approx(-deg, abs=0.15) and r["confidence"] >= 0.5


def test_analyze_is_restrained_and_uses_baseline():
    info = {"baselineEv": 1.0, "asShot": {"temp": 5000, "tint": 5}, "autoWb": {"temp": 5200, "tint": 3}}
    a = scene()
    r = retouch.analyze("a", lambda level: a.astype(np.float16), info)
    assert r["wb"] == {"temp": 5200, "tint": 3} and r["straighten"] == {"angle": 0.0, "confidence": 0.0}
    assert r["medianEv"] == pytest.approx(float(np.log2(np.median(a @ np.array([0.2627, 0.678, 0.0593])))) + 1, abs=0.05)
    ex = [retouch.analyze(f"e{e}", lambda level: (a * 2.0 ** e).astype(np.float16), {"baselineEv": 0.0})["tone"]["exposure"] for e in (-3, -1, 0, 1.5)]
    assert ex[0] > 0.4 and ex == sorted(ex, reverse=True) and max(map(abs, ex)) <= 1.25
    t = r["tone"]
    assert set(t) <= {"exposure", "contrast", "highlights", "shadows", "whites", "blacks", "vibrance"}
    assert all(abs(v) <= 60 for v in t.values())
    assert retouch.analyze("bk", lambda level: np.zeros((200, 300, 3), np.float16), {})["straighten"]["angle"] == 0


def test_bundled_models_are_the_pinned_ones():
    for n, m in modelstore.MODELS.items():
        if m["bundled"]:
            assert hashlib.sha256(modelstore.path_of(n).read_bytes()).hexdigest() == m["sha256"]
    assert {"name", "installed", "bytes", "licence"} <= set(retouch.model_status()[0])
    assert retouch.capabilities()["inpaint"] is False


def test_download_checks_the_hash(tmp_path, monkeypatch):
    good = b"x" * 700_000
    monkeypatch.setitem(modelstore.MODELS, "t", {"file": "t.onnx", "bundled": False, "purpose": "test", "title": "Test", "licence": "MIT", "bytes": len(good),
                                                "sha256": hashlib.sha256(good).hexdigest(), "url": "https://example.invalid/t"})
    body = {"b": b"y" * len(good)}

    def urlopen(req, timeout=None, context=None):
        assert isinstance(context, ssl.SSLContext) and context.verify_mode == ssl.CERT_REQUIRED
        return io.BytesIO(body["b"])
    monkeypatch.setattr(urllib.request, "urlopen", urlopen)
    with pytest.raises(RuntimeError, match="did not match"):
        retouch.download_model("t")
    assert not list((tmp_path / "models").iterdir())
    body["b"] = good
    seen = []
    with pytest.raises(RuntimeError, match="cancelled"):
        retouch.download_model("t", lambda d, n: False)
    p = retouch.download_model("t", lambda d, n: seen.append((d, n)))
    assert seen[-1] == (len(good), len(good)) and open(p, "rb").read() == good
    assert retouch.remove_model("t") and not modelstore.installed("t")
