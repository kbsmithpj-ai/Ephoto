import struct
import time

import numpy as np
import pytest

from _imaging import quadrants, sample, write_jpeg
from ephoto import fuji, raw


def _meta(maker=None, fuji_=None, raf=None):
    m = fuji.Meta(is_raf=True)
    m.maker, m.fuji, m.raf = maker or {}, fuji_ or {}, raf or {}
    return m


@pytest.mark.parametrize("maker,want", [
    ({0x1401: 0}, "provia"), ({0x1401: 0x200}, "velvia"), ({0x1401: 0x120}, "astia"), ({0x1401: 0x500}, "pro-neg-std"),
    ({0x1401: 0x501}, "pro-neg-hi"), ({0x1401: 0x600}, "classic-chrome"), ({0x1401: 0x700}, "eterna"),
    ({0x1401: 0x800}, "classic-neg"), ({0x1401: 0xA00}, "nostalgic-neg"), ({0x1401: 0x900}, "eterna-bleach"),
    ({0x1401: 0xB00}, "reala-ace"), ({0x1003: 0x500}, "acros"), ({0x1003: 0x502, 0x1401: 0}, "acros-ye"),
    ({0x1003: 0x501}, "acros-r"), ({0x1003: 0x503}, "acros-g"), ({0x1003: 0x300}, "mono"), ({0x1003: 0x302}, "mono-ye"),
    ({0x1003: 0x310}, "sepia"), ({}, None)])
def test_film_simulation(maker, want):
    assert fuji.film_simulation(_meta(maker)) == want


def test_dynamic_range():
    assert fuji.dynamic_range(_meta({0x1403: 200})) == 200
    assert fuji.dynamic_range(_meta({0x140B: 400})) == 400
    assert fuji.dynamic_range(_meta({0x1000: "x"})) == 100
    assert fuji.dynamic_range(_meta()) is None


def test_lens_profile_scaling():
    k = [0.25, 0.5, 0.75, 1.0]
    m = _meta(fuji_={0xF00B: [400.0, *k, -0.5, -2.0, -4.0, -7.0], 0xF010: [400.0, *k, 98.0, 90.0, 75.0, 50.0],
                     0xF00F: [400.0, *k, *[-1e-3] * 4, *[1e-3] * 4, 0.0]})
    p = fuji.lens_profile(m, 6000, 4000)
    n = len(p["knots"])
    assert all(len(p[x]) == n for x in ("distortion", "caRed", "caBlue", "vignetting"))
    assert min(p["vignetting"]) == 1 and p["vignetting"][-1] > 1.7
    assert p["caRed"] == pytest.approx([0.999] * n) and p["caBlue"] == pytest.approx([1.001] * n)
    # barrel lens: the middle of the long edge is the frame's limit and maps onto itself
    edge = 4000 / np.hypot(6000, 4000)
    assert np.interp(edge, p["knots"], p["distortion"]) == pytest.approx(1, abs=2e-3)
    reach = np.array(p["knots"]) * np.array(p["distortion"])
    assert reach.max() <= 1.0001
    assert fuji.lens_profile(_meta(), 6000, 4000) is None
    assert fuji.lens_profile(_meta(fuji_={0xF010: [1.0, 0, 1, 100, 100]}), 6000, 4000) is None


def test_in_camera_aspect_ratio():
    m = _meta(raf={0x110: struct.pack(">HH", 13, 6), 0x111: struct.pack(">HH", 4160, 6240)})
    m.jpeg_size = (4416, 2944)
    assert raw._raf_frame(m)[0] == (13, 6, 4160, 6240)
    m.jpeg_size = (1920, 1080)
    (t, l, h, w), full = raw._raf_frame(m)
    assert (l, w, h) == (6, 6240, 3510) and t == 13 + 325 and full == (6240, 4160)


def test_exif_fields(tmp_path):
    m = raw.read_meta(write_jpeg(tmp_path / "a.jpg", quadrants(), orientation=6))
    assert (m["shutter"], m["aperture"], m["iso"], m["focal"], m["takenAt"]) == ("1/250", 2.8, 400, 50, "2024-03-09T10:11:12")
    assert m["camera"] == "Canon EOS Test" and (m["width"], m["height"], m["isRaw"]) == (300, 400, False)
    e = fuji.friendly_exif(fuji.load_meta(str(tmp_path / "a.jpg")), 300, 400)
    assert e["GPS"] == "48.500000, -2.250000" and e["Aperture"] == "f/2.8"


def test_damaged_files_do_not_raise(tmp_path):
    good = open(write_jpeg(tmp_path / "a.jpg", quadrants()), "rb").read()
    rng = np.random.default_rng(1)
    for i in range(60):
        b = bytearray(good[:int(rng.integers(20, len(good)))])
        for j in rng.integers(2, min(len(b), 400), 12):
            b[j] = int(rng.integers(256))
        p = tmp_path / f"{i}.jpg"
        p.write_bytes(b)
        m = fuji.load_meta(str(p))
        fuji.photo_fields(m)
        fuji.friendly_exif(m, 1, 1)


def test_damaged_tags_and_missing_numbers():
    m = _meta({0x1401: [1, 2], 0x1003: [3, 4], 0x1002: [5, 6]})
    m.exif = {0x8822: [1, 2], 0x9207: [1, 2], 0xA403: [1, 2], 0xA405: 0}
    assert fuji.photo_fields(m)["filmSimulation"] is None
    assert "35 mm equivalent" not in fuji.friendly_exif(m, 1, 1), "0 = not known, as with adapted lenses"


def test_xt3_meta():
    p = sample("X-T3_compressed.RAF")
    raw.read_meta(p)
    t = time.perf_counter()
    m = raw.read_meta(p)
    assert time.perf_counter() - t < 0.03
    assert m["camera"] == "Fujifilm X-T3" and m["lens"] == "XF35mmF2 R WR" and m["filmSimulation"] == "classic-chrome"
    assert (m["width"], m["height"], m["iso"], m["shutter"], m["aperture"], m["focal"]) == (6240, 4160, 160, "1/4", 3.6, 35)
