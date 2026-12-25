import io
import os
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import cv2
import numpy as np
import pytest
from PIL import Image, ImageCms

from _imaging import quadrants, sample, write_jpeg
from ephoto import color, encode, fuji

PHOTO = {"fileName": "DSCF0001.JPG", "takenAt": "2024-03-09T10:11:12", "camera": "Canon EOS Test", "rating": 4, "title": "Pier",
         "caption": "Evening & wind", "copyright": "© Ana", "keywords": ["sea", "a<b"], "lens": None}
PX = np.dstack([np.tile(np.linspace(0, 65535, 320), (200, 1))] * 3).astype(np.uint16)


@pytest.fixture
def src(tmp_path):
    return write_jpeg(tmp_path / "DSCF0001.JPG", quadrants(), orientation=6)


def _go(src, px=PX, photo=PHOTO, seq=1, **s):
    return encode.export_image(px, src, photo, s, seq)


@pytest.mark.parametrize("space,mat", [("srgb", color.SRGB_TO_XYZ), ("display-p3", color.P3_TO_XYZ), ("adobe-rgb", color.ADOBE_TO_XYZ)])
def test_profiles_are_valid(space, mat):
    b = encode.icc_profile(space)
    assert len(b) < 1000
    prof = ImageCms.ImageCmsProfile(io.BytesIO(b))
    assert ImageCms.getProfileDescription(prof).strip()
    im = Image.fromarray(np.array([[[255, 255, 255], [128, 128, 128], [200, 90, 60], [10, 20, 30]]], np.uint8))
    out = np.asarray(ImageCms.profileToProfile(im, prof, ImageCms.createProfile("sRGB"), outputMode="RGB")).astype(int)
    v = np.asarray(im)[0] / 255
    lin = v ** (563 / 256) if space == "adobe-rgb" else color.srgb_decode(v)
    want = color.srgb_encode(np.clip(lin @ (np.linalg.inv(color.SRGB_TO_XYZ) @ mat).T, 0, 1)) * 255
    assert np.abs(out[0] - want).max() <= 1.6


def test_jpeg_metadata(src):
    r = _go(src, quality=92, colorSpace="display-p3")
    assert r["path"] == str(Path(src).parent / "Exports" / "DSCF0001.jpg") and r["bytes"] == os.path.getsize(r["path"]) and not r["skipped"]
    im = Image.open(r["path"])
    im.load()
    assert im.size == (320, 200) and im.info["icc_profile"] == encode.icc_profile("display-p3")
    assert im.layer[0][1:3] == (1, 1), "4:4:4 at high quality"
    e = im.getexif()
    x, g = e.get_ifd(0x8769), e.get_ifd(0x8825)
    assert e[0x0112] == 1 and e[0x010F] == "Canon" and e[0x0131] == "Ephoto" and e[0x4746] == 4
    assert float(x[0x829A]) == 1 / 250 and x[0x8827] == 400 and (x[0xA002], x[0xA003]) == (320, 200)
    assert [float(v) for v in g[2]] == [48, 30, 0]
    m = fuji.photo_fields(fuji.load_meta(r["path"]))
    assert m["title"] == "Pier" and m["caption"] == "Evening & wind" and m["keywords"] == ["sea", "a<b"] and m["copyright"] == "© Ana"


@pytest.mark.parametrize("fmt", ["jpeg", "tiff", "png", "webp"])
def test_metadata_modes_and_gps(src, fmt):
    a = Image.open(_go(src, format=fmt, stripGps=True)["path"]).getexif()
    assert not a.get_ifd(0x8825) and a.get(0x0110) == "EOS Test"
    c = Image.open(_go(src, format=fmt, metadata="copyright")["path"]).getexif()
    assert c.get(0x0110) is None and not c.get_ifd(0x8825) and "Ana" in c[0x8298]
    p = _go(src, format=fmt, metadata="none")["path"]
    b = Path(p).read_bytes()
    assert b"Canon" not in b and b"Ana" not in b and Image.open(p).info["icc_profile"]


@pytest.mark.parametrize("fmt", ["tiff", "png"])
@pytest.mark.parametrize("bits", [8, 16])
def test_lossless_formats(src, fmt, bits):
    rng = np.random.default_rng(3)
    px = rng.integers(0, 65536, (301, 203, 3), np.uint16)
    r = _go(src, px, format=fmt, bits=bits)
    a = cv2.cvtColor(cv2.imread(r["path"], cv2.IMREAD_UNCHANGED), cv2.COLOR_BGR2RGB)
    want = px if bits == 16 else np.round(px / 257).astype(np.uint8)
    assert a.dtype == want.dtype and np.array_equal(a, want)
    im = Image.open(r["path"])
    assert im.info["icc_profile"] == encode.icc_profile("srgb") and im.getexif()[0x0110] == "EOS Test"


def test_conflicts(src):
    a, b = _go(src), _go(src)
    assert Path(b["path"]).name == "DSCF0001-2.jpg"
    n = len(os.listdir(Path(a["path"]).parent))
    s = _go(src, conflict="skip")
    assert s["skipped"] and s["path"] == a["path"] and len(os.listdir(Path(a["path"]).parent)) == n
    o = _go(src, PX[:100], conflict="overwrite")
    assert o["path"] == a["path"] and Image.open(o["path"]).size == (320, 100)


@pytest.mark.parametrize("conflict", ["overwrite", "skip"])
def test_photos_of_one_export_never_replace_each_other(src, tmp_path, conflict):
    out = str(tmp_path / "out")
    def names(run):
        return [(Path(r["path"]).name, r["skipped"]) for r in (_go(src, dest=out, conflict=conflict, run=run) for _ in range(3))]
    new = ["DSCF0001.jpg", "DSCF0001-2.jpg", "DSCF0001-3.jpg"]
    assert names("one") == [(n, False) for n in new]
    assert names("two") == [(n, conflict == "skip") for n in new]  # the next export treats them as already there
    assert sorted(os.listdir(out)) == sorted(new)


def test_names_of_one_export_stay_apart(tmp_path):
    claim = lambda name, **k: encode._claim("apart", tmp_path, name, "jpg", **k).name
    assert [claim("X"), claim("x")] == ["X.jpg", "x-2.jpg"]
    # X-2 is not on the disk yet, but another photo is about to write it
    assert claim("X", create=True) == "X-3.jpg"
    # Mac disks take both spellings of é for the same file
    assert [claim(unicodedata.normalize(f, "é")) for f in ("NFC", "NFD")][1].endswith("-2.jpg")


@pytest.mark.parametrize("mode", ["all", "copyright"])
def test_what_the_user_cleared_stays_out_of_the_file(tmp_path, mode):
    ifd0 = {0x010F: encode._ascii("Canon"), 0x010E: encode._ascii("private"), 0x013B: encode._ascii("Ana  "), 0x4746: encode._short(5),
            0x8298: encode._ascii("(c) Ana")}
    p = tmp_path / "a.jpg"
    Image.fromarray(quadrants()).save(p, exif=b"Exif\0\0" + encode._exif_block((ifd0, {}, {})))
    m = fuji.load_meta(_go(str(p), photo={"fileName": "a.jpg", "caption": "", "copyright": "", "rating": 0}, metadata=mode)["path"])
    f = fuji.photo_fields(m)
    assert (f["caption"], f["copyright"], f["rating"], m.ifd0[0x013B]) == ("", "", 0, "Ana")


def test_parallel_rename_never_collides(src):
    with ThreadPoolExecutor(8) as ex:
        out = list(ex.map(lambda i: _go(src, naming="same")["path"], range(24)))
    assert len(set(out)) == 24 and all(Image.open(p).size == (320, 200) for p in out)
    assert not [f for f in os.listdir(Path(out[0]).parent) if f.endswith(".part")]


def test_originals_are_never_overwritten(src, tmp_path):
    other = write_jpeg(tmp_path / "DSCF0002.jpg", quadrants())
    lower = tmp_path / "DSCF0001.jpg"
    if not lower.exists():
        os.link(src, lower)  # what a case-insensitive disk does
    before = Path(src).read_bytes(), Path(other).read_bytes()
    r = _go(src, dest=str(tmp_path), conflict="overwrite")
    q = _go(src, dest=str(tmp_path), naming="DSCF0002", conflict="overwrite")
    assert (Path(src).read_bytes(), Path(other).read_bytes()) == before
    assert Path(r["path"]).name == "DSCF0001-2.jpg" and Path(q["path"]).name == "DSCF0002-2.jpg"
    # but our own earlier export is replaced
    assert _go(src, dest=str(tmp_path), naming="DSCF0002-2", conflict="overwrite")["path"] == q["path"]


def test_naming():
    f = lambda n, **s: encode.file_stem(n, "/x/DSCF0001.RAF", PHOTO, s, 7)
    assert f("{name}") == "DSCF0001" and f("") == "DSCF0001"
    assert f("{date}_{seq}_{name}_{rating}") == "2024-03-09_007_DSCF0001_4"
    assert f("{name}-{preset}") == "DSCF0001" and f("{name}-{preset}", presetName="Soft / warm") == "DSCF0001-Soft - warm"
    assert "/" not in f("../../etc/{name}") and f("con") == "con_" and f("...") == "photo"
    assert len(f("é" * 400).encode()) <= 200


@pytest.mark.parametrize("pos", ["br", "bl", "tr", "tl", "center"])
@pytest.mark.parametrize("bits", [8, 16])
def test_watermark(pos, bits):
    px = np.full((400, 600, 3), 80, np.uint8) if bits == 8 else np.full((400, 600, 3), 80 * 257, np.uint16)
    out = encode._watermark(px, {"enabled": True, "text": "© Ana 2024", "position": pos, "opacity": 100, "size": 6})
    ys, xs = np.nonzero((out != px).any(axis=2))
    assert out.max() > px.max() * 2.5 and (px == px[0, 0]).all()
    cy, cx = ys.mean() / 400, xs.mean() / 600
    assert (cy > 0.8) == (pos in ("br", "bl")) and (cy < 0.2) == (pos in ("tr", "tl"))
    if pos != "center":
        assert (cx > 0.6) == pos.endswith("r")
    assert encode._watermark(px, {"enabled": False, "text": "x"}) is px


def test_raf_exif():
    p = sample("X-T3_compressed.RAF")
    parts = encode._exif_parts(p, {}, {}, 100, 50)
    im = Image.open(io.BytesIO(encode._pillow(np.zeros((50, 100, 3), np.uint8), "JPEG", encode._exif_block(parts), b"")))
    x = im.getexif().get_ifd(0x8769)
    assert im.getexif()[0x0110] == "X-T3" and x[0xA434] == "XF35mmF2 R WR" and 0x927C not in x
