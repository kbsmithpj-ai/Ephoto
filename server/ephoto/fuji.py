"""Metadata without external tools: a small TIFF/EXIF reader, the Fujifilm maker note, and the RAF container.

Reads only headers (a few hundred KB at most), never pixel data.
"""
from __future__ import annotations

import datetime as _dt
import mmap
import os
import re
import struct
from collections.abc import Iterator
from dataclasses import dataclass, field
from html import unescape
from typing import Any

import numpy as np

# ------------------------------------------------------------------ TIFF / EXIF
# struct codes of the TIFF value types; rationals are pairs
TYPES = {1: "B", 2: "B", 3: "H", 4: "I", 5: "II", 6: "b", 7: "B", 8: "h", 9: "i", 10: "ii", 11: "f", 12: "d", 13: "I"}


class Tiff:
    """Random access to the IFDs of a TIFF block that starts at `base` in `buf`."""

    def __init__(self, buf, base: int = 0, end: int | None = None):
        self.buf, self.base = buf, base
        self.end = len(buf) if end is None else min(end, len(buf))
        mark = bytes(buf[base:base + 2])
        if mark not in (b"II", b"MM"):
            raise ValueError("not a TIFF block")
        self.e = "<" if mark == b"II" else ">"
        self.first = struct.unpack_from(self.e + "I", buf, base + 4)[0]

    def entries(self, off: int, limit: int = 65536) -> Iterator[tuple[int, int, int, bytes]]:
        """(tag, type, count, bytes as stored) of each readable entry of the IFD at `off`, leaving out values above `limit` bytes."""
        p = self.base + off
        if off <= 0 or p + 2 > self.end:
            return
        n = struct.unpack_from(self.e + "H", self.buf, p)[0]
        if n > 1000 or p + 2 + 12 * n > self.end:
            return
        for q in range(p + 2, p + 2 + 12 * n, 12):
            tag, typ, cnt = struct.unpack_from(self.e + "HHI", self.buf, q)
            size = struct.calcsize("<" + TYPES.get(typ, "")) * cnt
            at = q + 8 if size <= 4 else self.base + struct.unpack_from(self.e + "I", self.buf, q + 8)[0]
            if 0 < size <= limit and at + size <= self.end:
                yield tag, typ, cnt, bytes(self.buf[at:at + size])

    def ifd(self, off: int, limit: int = 65536) -> dict[int, Any]:
        """{tag: value}: a text, bytes, a number, or a list when there are several numbers."""
        return {tag: self._value(typ, cnt, raw) for tag, typ, cnt, raw in self.entries(off, limit)}

    def _value(self, typ: int, cnt: int, raw: bytes):
        if typ == 2:
            raw = raw.split(b"\0")[0]
            try:
                return raw.decode("utf-8").strip()
            except UnicodeDecodeError:
                return raw.decode("latin-1").strip()
        if typ == 7:
            return raw
        code = TYPES[typ]
        v = struct.unpack(f"{self.e}{cnt * len(code)}{code[0]}", raw)
        if len(code) == 2:
            v = [n / d if d else 0.0 for n, d in zip(v[::2], v[1::2])]
        return v[0] if cnt == 1 else list(v)


@dataclass
class Meta:
    """Raw tag dictionaries of one file."""
    ifd0: dict[int, Any] = field(default_factory=dict)
    exif: dict[int, Any] = field(default_factory=dict)
    gps: dict[int, Any] = field(default_factory=dict)
    maker: dict[int, Any] = field(default_factory=dict)      # Fujifilm maker note only
    raf: dict[int, bytes] = field(default_factory=dict)      # RAF directory, raw bytes
    fuji: dict[int, Any] = field(default_factory=dict)       # TIFF directory at the start of the RAF raw data
    xmp: str = ""
    jpeg: tuple[int, int] | None = None                      # offset, length of the embedded JPEG in a RAF
    exif_block: tuple[int, int] | None = None                # offset, length of the TIFF block inside the file
    jpeg_size: tuple[int, int] | None = None                 # stored (unrotated) size of the embedded JPEG
    is_raf: bool = False

    @property
    def orientation(self) -> int:
        o = self.ifd0.get(0x0112, 1)
        return o if isinstance(o, int) and 1 <= o <= 8 else 1


def _read_exif(m: Meta, buf, base: int, end: int | None = None) -> None:
    t = Tiff(buf, base, end)
    m.ifd0 = t.ifd(t.first)
    m.exif_block = (base, t.end - base)
    ptr = m.ifd0.get(0x8769)
    if isinstance(ptr, int):
        m.exif = t.ifd(ptr, limit=1 << 20)
    ptr = m.ifd0.get(0x8825)
    if isinstance(ptr, int):
        m.gps = t.ifd(ptr)
    mk = m.exif.pop(0x927C, None)
    if isinstance(mk, bytes) and mk[:8] == b"FUJIFILM":
        # a little-endian TIFF block but for its first 8 bytes; offsets count from the start of the note
        note = Tiff(b"II*\0" + mk[8:12] + mk[8:])
        m.maker = note.ifd(note.first)
    x = m.ifd0.get(0x02BC)
    if isinstance(x, bytes):
        m.xmp = x.decode("utf-8", "ignore")


def _walk_jpeg(m: Meta, buf, start: int, end: int) -> None:
    """Find EXIF, XMP and the frame size in a JPEG at buf[start:end]."""
    p = start + 2
    while p + 4 <= end:
        if buf[p] != 0xFF:
            p += 1
            continue
        mk = buf[p + 1]
        if mk in (0xFF, 0x00, 0x01) or 0xD0 <= mk <= 0xD8:
            p += 1 if mk == 0xFF else 2
            continue
        if mk in (0xD9, 0xDA):
            break
        ln = struct.unpack_from(">H", buf, p + 2)[0]
        d = p + 4
        if mk == 0xE1:
            if bytes(buf[d:d + 6]) == b"Exif\0\0" and not m.exif_block:
                try:
                    _read_exif(m, buf, d + 6, min(p + 2 + ln, end))
                except (ValueError, struct.error):
                    pass
            elif bytes(buf[d:d + 28]) == b"http://ns.adobe.com/xap/1.0/":
                m.xmp = bytes(buf[d + 29:p + 2 + ln]).decode("utf-8", "ignore")
        elif 0xC0 <= mk <= 0xCF and mk not in (0xC4, 0xC8, 0xCC):
            h, w = struct.unpack_from(">HH", buf, d + 1)
            m.jpeg_size = (w, h)
            break
        p += 2 + ln


def _read_raf(m: Meta, buf) -> None:
    m.is_raf = True
    jo, jl, ho, hl, co, cl = struct.unpack_from(">6I", buf, 84)
    if jl and jo + jl <= len(buf):
        m.jpeg = (jo, jl)
        _walk_jpeg(m, buf, jo, jo + jl)
    if hl and ho + 4 <= len(buf):
        n = struct.unpack_from(">I", buf, ho)[0]
        p = ho + 4
        for _ in range(min(n, 255)):
            if p + 4 > len(buf):
                break
            tag, sz = struct.unpack_from(">HH", buf, p)
            m.raf[tag] = bytes(buf[p + 4:p + 4 + sz])
            p += 4 + sz
    if co and co + 8 <= len(buf):
        try:
            t = Tiff(buf, co)
            d = t.ifd(t.first)
            sub = _num(d.get(0xF000))
            m.fuji = d if sub is None else t.ifd(int(sub))
        except (ValueError, struct.error):
            pass


def load_meta(path: str) -> Meta:
    """Tags of any supported file. Missing or odd parts are left empty; only I/O errors raise."""
    m = Meta()
    with open(path, "rb") as f:
        if os.fstat(f.fileno()).st_size < 16:
            return m
        with mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as buf:
            head = buf[:16]
            try:
                if head[:15] == b"FUJIFILMCCD-RAW":
                    _read_raf(m, buf)
                elif head[:2] == b"\xff\xd8":
                    _walk_jpeg(m, buf, 0, len(buf))
                elif head[:2] in (b"II", b"MM"):
                    _read_exif(m, buf, 0)
            except (ValueError, struct.error, IndexError):
                pass
    return m


# ------------------------------------------------------------------ Fujifilm specifics
FILM_MODES = {
    0x000: "provia", 0x100: "pro-neg-std", 0x110: "pro-neg-hi", 0x120: "astia", 0x130: "pro-neg-hi",
    0x200: "velvia", 0x300: "pro-neg-hi", 0x400: "velvia", 0x500: "pro-neg-std", 0x501: "pro-neg-hi",
    0x600: "classic-chrome", 0x700: "eterna", 0x800: "classic-neg", 0x900: "eterna-bleach",
    0xA00: "nostalgic-neg", 0xB00: "reala-ace",
}
# monochrome simulations are recorded in the Saturation tag
MONO_MODES = {
    0x300: "mono", 0x301: "mono-r", 0x302: "mono-ye", 0x303: "mono-g", 0x310: "sepia",
    0x500: "acros", 0x501: "acros-r", 0x502: "acros-ye", 0x503: "acros-g",
}
FILM_NAMES = {
    "provia": "Provia / Standard", "velvia": "Velvia / Vivid", "astia": "Astia / Soft",
    "classic-chrome": "Classic Chrome", "pro-neg-std": "PRO Neg. Std", "pro-neg-hi": "PRO Neg. Hi",
    "eterna": "Eterna / Cinema", "classic-neg": "Classic Neg.", "nostalgic-neg": "Nostalgic Neg.",
    "eterna-bleach": "Eterna Bleach Bypass", "reala-ace": "Reala Ace",
    "acros": "Acros", "acros-ye": "Acros + yellow filter", "acros-r": "Acros + red filter", "acros-g": "Acros + green filter",
    "mono": "Monochrome", "mono-ye": "Monochrome + yellow filter", "mono-r": "Monochrome + red filter",
    "mono-g": "Monochrome + green filter", "sepia": "Sepia",
}
_WB_NAMES = {
    0x0: "Auto", 0x1: "Auto (white priority)", 0x2: "Auto (ambience priority)", 0x100: "Daylight", 0x200: "Cloudy",
    0x300: "Daylight fluorescent", 0x301: "Day white fluorescent", 0x302: "White fluorescent",
    0x303: "Warm white fluorescent", 0x304: "Living room warm white fluorescent", 0x400: "Incandescent", 0x500: "Flash",
    0x600: "Underwater", 0xF00: "Custom 1", 0xF01: "Custom 2", 0xF02: "Custom 3", 0xF03: "Custom 4", 0xF04: "Custom 5",
    0xFF0: "Colour temperature",
}


def film_simulation(m: Meta) -> str | None:
    return MONO_MODES.get(_num(m.maker.get(0x1003))) or FILM_MODES.get(_num(m.maker.get(0x1401)))


def dynamic_range(m: Meta) -> int | None:
    """100, 200 or 400 as used for the exposure; None when not recorded."""
    for tag in (0x1403, 0x140B):  # chosen by hand, chosen by the camera
        v = m.maker.get(tag)
        if isinstance(v, int) and v in (100, 200, 400, 800):
            return min(v, 400)
    return 100 if m.maker else None


def raw_exposure_bias(m: Meta) -> float | None:
    """EV by which the camera under-exposed the raw data relative to its JPEG (negative)."""
    b = m.raf.get(0x9650, b"")
    if len(b) < 4:
        return None
    n, d = struct.unpack(">hh", b[:4])
    return n / d if d and abs(n / d) < 8 else None


def raw_crop(m: Meta) -> tuple[int, int, int, int] | None:
    """(top, left, height, width) of the camera JPEG frame in full-sensor raw coordinates."""
    b = m.raf.get(0x0110, b"")[:4] + m.raf.get(0x0111, b"")[:4]
    if len(b) < 8:
        return None
    top, left, h, w = struct.unpack(">4H", b)
    return (top, left, h, w) if h and w else None


LENS_KNOTS = 17


def lens_profile(m: Meta, width: int, height: int, ratio: float = 1.0) -> dict | None:
    """LensProfile (web/src/types/models.ts) from the correction tables the camera wrote into the RAF.

    The camera's knots are fractions of the half diagonal; distortion is a percentage added to the radius, vignetting the
    transmitted light in percent. Like the camera, the correction is scaled so the farthest-reaching point of the frame edge
    lands exactly on the source edge. Checked against embedded JPEGs of X-T3, X-E2 and X-E1 files.
    All arrays are indexed by the radius in the corrected picture. width/height = the frame the tables describe (unrotated);
    caRed/caBlue are radial scales relative to green (1 = none).
    ratio = half diagonal of the photo's own frame / half diagonal of that frame, below 1 for in-camera crops.
    """
    def table(tag, cols):
        v = m.fuji.get(tag)
        if not isinstance(v, list) or len(v) < 1 + 2 * (cols + 1):
            return None
        n = (len(v) - 1) // (cols + 1)
        t = np.array(v[1:1 + n * (cols + 1)], float).reshape(cols + 1, n)
        return t if np.isfinite(t).all() and (np.diff(t[0]) > 0).all() else None

    knots = np.linspace(0.0, 1.0, LENS_KNOTS)
    r = knots * ratio
    dist = ca_r = ca_b = vig = np.ones_like(r)
    found = False
    t = table(0xF00B, 1)
    if t is not None and np.abs(t[1]).max() < 40:
        k, d = t
        if k[0] > 0:  # the tables of newer bodies start at 0.35: continue to the centre quadratically
            c = np.linspace(0, k[0], 12, endpoint=False)
            k, d = np.r_[c, k], np.r_[d[0] * (c / k[0]) ** 2, d]
        f = 1 + np.interp(np.linspace(0, 1, 401), k, d) / 100
        edge = min(width, height) / float(np.hypot(width, height))
        s = 1 / f[int(edge * 400):].max()
        dist = (1 + np.interp(r, k, d) / 100) * s
        found = np.abs(d).max() > 1e-6
    t = table(0xF00F, 2)
    if t is not None and np.abs(t[1:]).max() < 0.05:
        ca_r, ca_b = (1 + np.interp(r, t[0], c) for c in t[1:])
        found |= np.abs(t[1:]).max() > 1e-7
    t = table(0xF010, 1)
    if t is not None and t[1].min() > 5:
        k, v = t
        if k[0] > 0:
            k, v = np.r_[0.0, k], np.r_[100.0, v]
        vig = np.maximum(100.0 / np.interp(r * dist, k, v), 1.0)
        found |= vig.max() > 1.0001
    if not found:
        return None
    curves = {"knots": knots, "distortion": dist, "caRed": ca_r, "caBlue": ca_b, "vignetting": vig}
    return {"name": lens_name(m) or "Lens", **{k: [round(x, 7) for x in v.tolist()] for k, v in curves.items()}}


# ------------------------------------------------------------------ friendly fields
def _num(v) -> float | None:
    if isinstance(v, (list, tuple)):
        v = v[0] if v else None
    return float(v) if isinstance(v, (int, float)) else None


def _text(v) -> str:
    return v if isinstance(v, str) else ""


def lens_name(m: Meta) -> str | None:
    n = _text(m.exif.get(0xA434))
    if n not in ("", "----"):
        return n
    lo, hi = _num(m.maker.get(0x1404)), _num(m.maker.get(0x1405))
    if lo and hi:
        a = f"{lo:g}mm" if lo == hi else f"{lo:g}-{hi:g}mm"
        f = _num(m.maker.get(0x1406))
        return a + (f" f/{f:g}" if f else "")
    return None


def camera_name(m: Meta) -> str | None:
    make, model = (_text(m.ifd0.get(t)) for t in (0x010F, 0x0110))
    if not model:
        return None
    if make.upper().startswith("FUJI"):
        return "Fujifilm " + model
    first = make.split(" ")[0]
    return model if not first or model.upper().startswith(first.upper()) else f"{first.title()} {model}"


def shutter_text(t: float | None) -> str | None:
    if not t or t <= 0:
        return None
    if t >= 0.3:
        return f"{round(t, 1):g}"
    return f"1/{round(1 / t)}"


def taken_at(m: Meta) -> str | None:
    s = m.exif.get(0x9003) or m.exif.get(0x9004) or m.ifd0.get(0x0132)
    try:
        return _dt.datetime.strptime(str(s)[:19].replace("-", ":").replace("T", " "), "%Y:%m:%d %H:%M:%S").isoformat()
    except ValueError:
        return None


def _dms(v, ref) -> float | None:
    if not isinstance(v, list) or len(v) < 3:
        return None
    d = v[0] + v[1] / 60 + v[2] / 3600
    if 0 < d <= 180:
        return -d if ref in ("S", "W") else d
    return None


def _xmp_list(x: str, tag: str) -> list[str]:
    g = re.search(rf"<{tag}\b[^>]*>(.*?)</{tag}>", x, re.S)
    items = re.findall(r"<rdf:li\b[^>]*>(.*?)</rdf:li>", g.group(1), re.S) if g else []
    return [unescape(i).strip() for i in items if i.strip()]


def photo_fields(m: Meta) -> dict:
    """The metadata part of a Photo record (no pixel size)."""
    e, x = m.exif, m.xmp
    iso = _num(e.get(0x8827))
    if iso in (None, 65535.0):
        iso = _num(e.get(0x8831)) or _num(e.get(0x8832)) or iso
    ap, fl = _num(e.get(0x829D)), _num(e.get(0x920A))
    rating = _num(m.maker.get(0x1431)) or _num(m.ifd0.get(0x4746)) or 0
    g = re.search(r"xmp:Rating(?:=\"|>)\s*(-?\d)", x)
    if g:
        rating = int(g.group(1))
    first = lambda t: (_xmp_list(x, t) or [""])[0]
    return {
        "takenAt": taken_at(m), "camera": camera_name(m), "lens": lens_name(m),
        "iso": int(iso) if iso else None, "shutter": shutter_text(_num(e.get(0x829A))),
        "aperture": round(ap, 1) if ap else None, "focal": round(fl, 1) if fl else None,
        "filmSimulation": film_simulation(m),
        "title": first("dc:title"), "caption": first("dc:description") or _text(m.ifd0.get(0x010E)),
        "copyright": _text(m.ifd0.get(0x8298)) or first("dc:rights"),
        "keywords": list(dict.fromkeys(_xmp_list(x, "dc:subject"))),
        "rating": int(min(max(rating, 0), 5)),
    }


_PROGRAM = {1: "Manual", 2: "Program", 3: "Aperture priority", 4: "Shutter priority"}
_METERING = {1: "Average", 2: "Centre-weighted", 3: "Spot", 4: "Multi-spot", 5: "Multi", 6: "Partial"}


def friendly_exif(m: Meta, width: int, height: int) -> dict:
    """Ordered name -> value table for the info panel. Only entries that exist."""
    p, e, mk = photo_fields(m), m.exif, m.maker
    eq, ev, flash, dr = _num(e.get(0xA405)), _num(e.get(0x9204)), e.get(0x9209), dynamic_range(m)
    wb, kelvin = _num(mk.get(0x1002)), mk.get(0x1005)
    if wb == 0xFF0 and isinstance(kelvin, int) and kelvin:
        balance = f"{kelvin} K"
    else:
        balance = {0: "Auto", 1: "Manual"}.get(_num(e.get(0xA403))) if wb is None else _WB_NAMES.get(wb)
    ft = mk.get(0x100A)
    shift = None
    if isinstance(ft, list) and len(ft) == 2 and any(ft):
        r, b = (v / 20 if abs(v) >= 20 else v for v in ft)
        shift = f"R{r:+g} B{b:+g}"
    lat, lon, alt = _dms(m.gps.get(2), m.gps.get(1)), _dms(m.gps.get(4), m.gps.get(3)), _num(m.gps.get(6))
    placed = lat is not None and lon is not None
    rows = {
        "Camera": p["camera"],
        "Lens": p["lens"],
        "Shutter": p["shutter"] and p["shutter"] + " s",
        "Aperture": p["aperture"] and f"f/{p['aperture']:g}",
        "ISO": p["iso"],
        "Focal length": p["focal"] and f"{p['focal']:g} mm",
        "35 mm equivalent": eq and f"{eq:g} mm",
        "Exposure compensation": None if ev is None else (f"{ev:+.1f} EV" if round(ev, 1) else "0 EV"),
        "Exposure mode": _PROGRAM.get(_num(e.get(0x8822))),
        "Metering": _METERING.get(_num(e.get(0x9207))),
        "Flash": ("Fired" if flash & 1 else "Off") if isinstance(flash, int) else None,
        "Film simulation": FILM_NAMES.get(p["filmSimulation"]),
        "Dynamic range": dr and f"DR{dr}",
        "White balance": balance,
        "White balance shift": shift,
        "Date": p["takenAt"] and p["takenAt"].replace("T", " "),
        "GPS": f"{lat:.6f}, {lon:.6f}" if placed else None,
        "Altitude": alt and f"{alt:.0f} m" if placed else None,
        "Artist": _text(m.ifd0.get(0x013B)),
        "Copyright": p["copyright"],
        "Software": _text(m.ifd0.get(0x0131)),
        "Dimensions": f"{width} x {height}",
    }
    return {k: v for k, v in rows.items() if v}
