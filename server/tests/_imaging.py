"""Synthetic files for the imaging tests: a Bayer DNG that LibRaw accepts, and an EXIF JPEG."""
import io
import math
import os
import struct
import sys
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from ephoto import color, encode  # noqa: E402

SAMPLES = Path(__file__).resolve().parents[2] / "samples"
XYZ_TO_CAM = [1.3426, -0.6334, -0.1177, -0.4244, 1.2136, 0.2371, -0.0580, 0.1303, 0.5980]


def sample(name: str) -> str:
    import pytest
    p = SAMPLES / name
    if not p.exists():
        pytest.skip(f"sample {name} is not here")
    return str(p)


def temp_tint_to_xyz(temp: float, tint: float) -> np.ndarray:
    """XYZ (Y = 1) of the illuminant described by temp (K) and tint, as the engine computes it (docs/COLOR.md)."""
    t = min(max(float(temp), color.TEMP_MIN), color.TEMP_MAX)
    u, v, du, dv = color.locus(t)
    ln = math.hypot(du, dv)
    duv = float(tint) / color.TINT_SCALE
    u += duv * dv / ln
    v -= duv * du / ln
    # x = 3u/(2u-8v+4), y = 2v/(2u-8v+4)  =>  X/Y = x/y, Z/Y = (1-x-y)/y
    return np.array([1.5 * u / v, 1.0, (2.0 - 0.5 * u - 5.0 * v) / v])


def temp_tint_to_mul(temp: float, tint: float, xyz_to_cam) -> np.ndarray:
    """Camera multipliers (green = 1) that make the illuminant neutral, as the engine computes them."""
    cam = np.asarray(xyz_to_cam, float).reshape(3, 3) @ temp_tint_to_xyz(temp, tint)
    cam = np.maximum(cam, 0.02 * cam[1])
    return cam[1] / cam


def write_dng(path, cam: np.ndarray, neutral=(0.5, 1.0, 0.6), orientation=1, black=512, white=15000) -> str:
    """cam: HxWx3 unbalanced camera RGB, 0..1 = black..white; sampled as RGGB and clipped at white."""
    h, w = cam.shape[:2]
    m = np.empty((h, w), np.float64)
    m[0::2, 0::2], m[0::2, 1::2] = cam[0::2, 0::2, 0], cam[0::2, 1::2, 1]
    m[1::2, 0::2], m[1::2, 1::2] = cam[1::2, 0::2, 1], cam[1::2, 1::2, 2]
    data = np.clip(m * (white - black) + black, 0, white).round().astype("<u2").tobytes()
    s, l = encode._short, encode._long
    rat = lambda v, t=10: (t, len(v), b"".join(struct.pack("<ii", round(x * 10000), 10000) for x in v))
    ifd = {0x00FE: l(0), 0x0100: l(w), 0x0101: l(h), 0x0102: s(16), 0x0103: s(1), 0x0106: s(32803), 0x010F: encode._ascii("Test"),
           0x0110: encode._ascii("Test Cam"), 0x0111: l(8), 0x0112: s(orientation), 0x0115: s(1), 0x0116: l(h), 0x0117: l(len(data)),
           0x828D: s(2, 2), 0x828E: (1, 4, bytes([0, 1, 1, 2])), 0xC612: (1, 4, bytes([1, 4, 0, 0])), 0xC614: encode._ascii("Test Cam"),
           0xC61A: s(black), 0xC61D: l(white), 0xC621: rat(XYZ_TO_CAM), 0xC628: rat(neutral, 5), 0xC65A: s(21)}
    at = 8 + len(data)
    Path(path).write_bytes(b"II*\0" + struct.pack("<I", at) + data + encode._put_ifd(ifd, at))
    return str(path)


def write_jpeg(path, rgb: np.ndarray, orientation=1, icc=None, make="Canon", gps=True) -> str:
    ifd0 = {0x010F: encode._ascii(make), 0x0110: encode._ascii("EOS Test"), 0x0112: encode._short(orientation)}
    exif = {0x829A: (5, 1, struct.pack("<II", 1, 250)), 0x829D: (5, 1, struct.pack("<II", 28, 10)), 0x8827: encode._short(400),
            0x9003: encode._ascii("2024:03:09 10:11:12"), 0x920A: (5, 1, struct.pack("<II", 50, 1))}
    g = {1: encode._ascii("N"), 2: (5, 3, struct.pack("<6I", 48, 1, 30, 1, 0, 1)), 3: encode._ascii("W"),
         4: (5, 3, struct.pack("<6I", 2, 1, 15, 1, 0, 1))} if gps else {}
    out = io.BytesIO()
    Image.fromarray(rgb).save(out, "JPEG", quality=95, subsampling=0, exif=b"Exif\0\0" + encode._exif_block((ifd0, exif, g)),
                              **({"icc_profile": icc} if icc else {}))
    Path(path).write_bytes(out.getvalue())
    return str(path)


def quadrants(h=300, w=400) -> np.ndarray:
    """Red top-left, green top-right, blue bottom-left, grey bottom-right."""
    a = np.full((h, w, 3), 128, np.uint8)
    a[:h // 2, :w // 2] = (220, 40, 40)
    a[:h // 2, w // 2:] = (40, 200, 40)
    a[h // 2:, :w // 2] = (40, 60, 220)
    return a


os.environ.setdefault("EPHOTO_DISK_CACHE_MB", "2000")
