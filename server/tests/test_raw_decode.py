import io
import os
import threading
import time

import numpy as np
import pytest
from PIL import Image

from _imaging import XYZ_TO_CAM, quadrants, sample, temp_tint_to_mul, write_dng, write_jpeg
from ephoto import color, encode, raw
from ephoto.cache import cache_dir


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("EPHOTO_HOME", str(tmp_path / "home"))
    raw.clear_cache()
    yield
    raw._cache.flush()
    raw.clear_cache()


# ---- white balance
def test_temp_tint_round_trip():
    for t in (2000, 2850, 4000, 5500, 6507, 12000, 49000):
        for tint in (-150, -20, 0, 35, 150):
            mul = temp_tint_to_mul(t, tint, XYZ_TO_CAM)
            back = temp_tint_to_mul(*color.mul_to_temp_tint(mul, XYZ_TO_CAM), XYZ_TO_CAM)
            assert np.allclose(back, mul, rtol=1e-4)


def test_documented_vectors():
    m = temp_tint_to_mul(5500, 10, XYZ_TO_CAM)
    assert m == pytest.approx([1.889182, 1, 1.639104], abs=1e-5)
    assert np.allclose(color.cam_to_work(XYZ_TO_CAM) @ np.ones(3), 1)
    t, tint = color.d65_temp_tint()
    assert (t, tint) == pytest.approx((6507, 9.8), abs=1)


# ---- synthetic RAW
def _grey(level, neutral=(0.5, 1.0, 0.6), h=1200, w=1800):
    a = np.empty((h, w, 3))
    a[:] = np.array(neutral) * level
    return a


def test_dng_neutral_exposure_and_levels(tmp_path):
    rng = np.random.default_rng(0)
    img = _grey(0.25) * (1 + 0.01 * rng.standard_normal((1200, 1800, 1)))
    img[600:, 900:] *= 2
    p = write_dng(tmp_path / "a.dng", img)
    full, prev, small = (raw.linear(p, k).astype(np.float32) for k in ("full", "preview", "small"))
    assert full.shape[:2] == raw.linear(p, "preview").shape[:2] and max(small.shape) == 1024
    for a in (full, prev, small):
        h, w = a.shape[:2]
        assert np.allclose(a[20:h // 2 - 20, 20:w // 2 - 20].mean((0, 1)), 0.25, atol=0.002)
        assert np.allclose(a[h // 2 + 20:-20, w // 2 + 20:-20].mean((0, 1)), 0.5, atol=0.004)
        for edge in (a[0], a[-1], a[:, 0], a[:, -1]):
            assert 0.2 < edge.min() and edge.max() < 0.56
    m = raw.read_meta(p)
    assert (m["width"], m["height"], m["isRaw"], m["camera"]) == (full.shape[1], full.shape[0], True, "Test Cam")


def test_exposure_does_not_depend_on_brightest_pixel(tmp_path):
    a, b = _grey(0.2), _grey(0.2)
    b[100:140, 100:140] = np.array((0.5, 1, 0.6)) * 0.85
    pa, pb = write_dng(tmp_path / "a.dng", a), write_dng(tmp_path / "b.dng", b)
    for level in ("preview", "full"):
        x, y = raw.linear(pa, level), raw.linear(pb, level)
        assert np.allclose(x[-200:, -200:].astype(float).mean((0, 1)), y[-200:, -200:].astype(float).mean((0, 1)), rtol=1e-3)


@pytest.mark.parametrize("level", ["preview", "full"])
def test_clipped_highlights_stay_neutral(tmp_path, level):
    ramp = np.linspace(0.05, 6, 1800)[None, :, None] * np.array((0.5, 1.0, 0.6)) * np.ones((1200, 1, 1))
    a = raw.linear(write_dng(tmp_path / "r.dng", ramp), level).astype(np.float32)
    row = a[a.shape[0] // 2, 4:-4]
    sat = (row.max(1) - row.min(1)) / row.max(1)
    assert sat.max() < 0.04, "clipped neutral light must not turn pink"
    g = np.convolve(row[:, 1], np.ones(9) / 9, "valid")
    assert (np.diff(g) > -0.01).all(), "brightness must not fall back where channels clip"
    assert row[-20:].min() > 1.5


@pytest.mark.parametrize("flip", [1, 3, 6, 8])
def test_raw_orientation(tmp_path, flip):
    img = _grey(0.1, h=800, w=1200)
    img[:200, :300] *= 5  # bright corner: top left as stored
    p = write_dng(tmp_path / "o.dng", img, orientation=flip)
    for level in ("preview", "full"):
        a = raw.linear(p, level)[:, :, 1].astype(float)
        h, w = a.shape
        assert (h > w) == (flip in (6, 8))
        c = {1: a[:90, :90], 3: a[-90:, -90:], 6: a[:90, -90:], 8: a[-90:, :90]}[flip]
        assert c.mean() > 0.45 and a.mean() < 0.2
    m = raw.read_meta(p)
    assert (m["height"], m["width"]) == raw.linear(p, "full").shape[:2]


def test_info_of_plain_raw(tmp_path):
    p = write_dng(tmp_path / "i.dng", _grey(0.2))
    i = raw.photo_info(p)
    assert i["asShotMul"] == pytest.approx([2, 1, 1 / 0.6], rel=2e-3)
    assert temp_tint_to_mul(i["asShot"]["temp"], i["asShot"]["tint"], i["xyzToCam"]) == pytest.approx(i["asShotMul"], rel=1e-3)
    assert i["lens"] is None and i["filmSimulation"] == "standard"
    raw.photo_info(p)["exif"].clear()
    assert raw.photo_info(p)["exif"]


# ---- cache
def test_cache_single_flight_readonly_and_disk(tmp_path, monkeypatch):
    p = write_dng(tmp_path / "c.dng", _grey(0.2))
    calls = []
    real = raw._decode_preview
    monkeypatch.setattr(raw, "_decode_preview", lambda *a: (calls.append(1), time.sleep(0.05), real(*a))[2])
    got = []
    ts = [threading.Thread(target=lambda: got.append(raw.linear(p, "preview"))) for _ in range(6)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert len(calls) == 1 and all(g is got[0] for g in got)
    with pytest.raises(ValueError):
        got[0][0, 0, 0] = 1
    raw._cache.flush()
    assert raw.cache_stats()["cacheBytes"] >= got[0].nbytes
    with raw._cache._lock:
        raw._cache._mem.clear()
    assert np.array_equal(raw.linear(p, "preview"), got[0]) and len(calls) == 1
    os.utime(p, (1, 1))  # a changed file is decoded again
    raw.linear(p, "preview")
    assert len(calls) == 2
    raw.clear_cache()
    raw._cache.flush()
    assert raw.cache_stats()["cacheBytes"] == 0


def test_cache_limits(tmp_path):
    c = raw.PixelCache(memory_bytes=3000, disk_bytes=5000)
    mk = lambda v: lambda: np.full((10, 20, 3), v, np.float16)  # 1200 bytes
    for i in range(6):
        c.get(f"{i:02d}key", mk(i))
        c.flush()
    assert c.stats()["memoryBytes"] <= 3000
    assert c.disk_bytes() <= 5000
    assert c.get("05key", mk(99))[0, 0, 0] == 5
    c.clear()


def test_clearing_drops_waiting_writes():
    c, gate = raw.PixelCache(), threading.Event()
    write = c._write
    c._write = lambda *a: (gate.wait(10), write(*a))
    for i in range(4):
        c.get(f"{i:02d}key", lambda: np.ones((10, 20, 3), np.float16))
    c.clear()
    gate.set()
    c.flush()
    assert not list(cache_dir().glob("*"))


def test_errors_reach_every_waiter(tmp_path):
    p = tmp_path / "bad.raf"
    p.write_bytes(b"FUJIFILMCCD-RAW " + b"\0" * 500)
    for _ in range(2):
        with pytest.raises(Exception):
            raw.linear(str(p), "preview")


def test_prefetch(tmp_path):
    p = write_dng(tmp_path / "p.dng", _grey(0.2))
    raw.prefetch([p, str(tmp_path / "missing.dng")])
    key = raw._key(p)
    end = time.time() + 20
    while time.time() < end and raw._cache.peek(key + "-preview") is None:
        time.sleep(0.02)
    assert raw._cache.peek(key + "-preview") is not None


# ---- ordinary pictures
@pytest.mark.parametrize("o", range(1, 9))
def test_jpeg_orientations(tmp_path, o):
    p = write_jpeg(tmp_path / f"{o}.jpg", quadrants(), orientation=o)
    want = np.asarray(Image.open(p).convert("RGB"))
    from PIL import ImageOps
    want = np.asarray(ImageOps.exif_transpose(Image.open(p)).convert("RGB")).astype(int)
    m = raw.read_meta(p)
    assert (m["height"], m["width"]) == want.shape[:2]
    got = np.asarray(Image.open(io.BytesIO(raw.embedded_jpeg(p, None))).convert("RGB")).astype(int)
    assert got.shape == want.shape and np.abs(got - want).mean() < 3
    lin = raw.linear(p, "full").astype(np.float32)
    srgb = color.srgb_encode(np.clip(lin @ (np.linalg.inv(color.SRGB_TO_XYZ) @ color.WORK_TO_XYZ).T, 0, 1)) * 255
    assert np.abs(srgb - want).mean() < 1.5


@pytest.mark.parametrize("space,mat", [("display-p3", color.P3_TO_XYZ), ("adobe-rgb", color.ADOBE_TO_XYZ)])
def test_icc_input(tmp_path, space, mat):
    rgb = np.full((64, 64, 3), (60, 200, 90), np.uint8)
    p = tmp_path / "w.png"
    Image.fromarray(rgb).save(p, icc_profile=encode.icc_profile(space))
    v = np.array([60, 200, 90]) / 255
    lin = v ** (563 / 256) if space == "adobe-rgb" else color.srgb_decode(v)
    assert raw.linear(str(p), "full")[5, 5].astype(float) == pytest.approx(color.XYZ_TO_WORK @ mat @ lin, abs=2e-3)


def test_16bit_tiff_round_trip(tmp_path):
    px = np.linspace(0, 65535, 300 * 200 * 3).reshape(200, 300, 3).astype(np.uint16)
    photo = {"fileName": "x.raf"}
    r = encode.export_image(px, str(tmp_path / "x.raf"), photo, {"format": "tiff", "bits": 16}, 1)
    lin = raw.linear(r["path"], "full").astype(np.float64)
    want = color.srgb_decode(px / 65535.0) @ (color.XYZ_TO_WORK @ color.SRGB_TO_XYZ).T
    assert np.abs(lin - want).max() < 1e-3
    assert raw.embedded_jpeg(r["path"], 100)[:2] == b"\xff\xd8"


# ---- real files
def test_xt3():
    p = sample("X-T3_compressed.RAF")
    a, i = raw.linear(p, "preview"), raw.photo_info(p)
    assert a.shape == (1707, 2560, 3) and (i["width"], i["height"]) == (6240, 4160)
    assert 0.6 < i["baselineEv"] < 1.2 and i["filmSimulation"] == "classic-chrome" and i["dynamicRange"] == 100
    assert i["asShot"]["temp"] == pytest.approx(5046, abs=2) and i["asShot"]["tint"] == pytest.approx(36.2, abs=0.2)  # with every LibRaw
    assert Image.open(io.BytesIO(raw.embedded_jpeg(p, 512))).size == (512, 341)


@pytest.mark.parametrize("name", ["X-T3_uncompressed.RAF", "FujiFilm_EX-2.raf"])
def test_full_agrees_with_preview_and_camera_jpeg(name):
    import cv2
    p = sample(name)
    prev, full = raw.linear(p, "preview").astype(np.float32), raw.linear(p, "full")
    h, w = prev.shape[:2]
    f = cv2.resize(full.astype(np.float32), (w, h), interpolation=cv2.INTER_AREA)
    assert np.allclose(prev.mean((0, 1)) / f.mean((0, 1)), 1, atol=0.003)
    g = lambda x: cv2.GaussianBlur(np.sqrt(np.maximum(x[:, :, 1], 0)), (0, 0), 1.5).astype(np.float64)
    (dx, dy), _ = cv2.phaseCorrelate(g(f), g(prev), cv2.createHanningWindow((w, h), cv2.CV_64F))
    assert abs(dx) < 0.1 and abs(dy) < 0.1

    # the lens profile must bring the RAW onto the camera's own JPEG
    i = raw.photo_info(p)
    jpg = cv2.imdecode(np.frombuffer(raw.embedded_jpeg(p, 2560), np.uint8), 0)
    jpg = cv2.resize(jpg, (w, h))
    clahe = cv2.createCLAHE(3, (8, 8))

    def miss(x):
        y = np.clip(x[:, :, 1] * 2 ** i["baselineEv"], 0, 1) ** (1 / 2.2)
        a, b = clahe.apply(jpg), clahe.apply((y * 255).astype(np.uint8))
        q = cv2.goodFeaturesToTrack(a, 1500, 0.01, 10)
        r, _, _ = cv2.calcOpticalFlowPyrLK(a, b, q, None, winSize=(21, 21), maxLevel=4)
        s, _, _ = cv2.calcOpticalFlowPyrLK(b, a, r, None, winSize=(21, 21), maxLevel=4)
        ok = np.linalg.norm(s - q, axis=2)[:, 0] < 0.2
        return float(np.median(np.linalg.norm(r - q, axis=2)[ok, 0]))
    with_, without = miss(raw._warp_like_camera(prev, i["lens"])), miss(prev)
    assert with_ < 1.2 and with_ < without / 3
