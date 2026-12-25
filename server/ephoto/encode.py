"""Writing finished pictures: JPEG, TIFF, PNG and WebP with ICC profile, metadata, naming and an optional text watermark.

The engine has already resized, sharpened and converted the pixels to the chosen colour space. Files are written to a
temporary name and moved into place, and neither the source photo nor any other camera original is ever replaced.
"""
from __future__ import annotations

import io
import os
import re
import secrets
import struct
import threading
import zlib
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path
from xml.sax.saxutils import escape

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

from . import color, fuji
from .jobs import UserError

SOFTWARE = "Ephoto"
_EXT = {"jpeg": "jpg", "tiff": "tif", "png": "png", "webp": "webp"}


# ------------------------------------------------------------------ ICC profiles
@lru_cache(maxsize=None)
def icc_profile(space: str) -> bytes:
    """Compact ICC v4 matrix profile for 'srgb', 'display-p3' or 'adobe-rgb'."""
    name, mat, gamma = {
        "srgb": ("sRGB", color.SRGB_TO_XYZ, None),
        "display-p3": ("Display P3", color.P3_TO_XYZ, None),
        "adobe-rgb": ("Compatible with Adobe RGB (1998)", color.ADOBE_TO_XYZ, 563 / 256),
    }[space]
    d65 = (0.3127 / 0.3290, 1.0, 0.3583 / 0.3290)
    d50 = (0.9642, 1.0, 0.8249)
    chad = color.bradford(d65, d50)
    prim = chad @ mat
    prim[:, 2] += np.array(d50) - prim.sum(axis=1)  # columns add up to the white point exactly
    s15 = lambda v: struct.pack(">i", int(round(float(v) * 65536)))
    xyz = lambda v: b"XYZ \0\0\0\0" + b"".join(s15(x) for x in v)

    def text(s: str) -> bytes:
        b = s.encode("utf-16-be")
        return b"mluc\0\0\0\0" + struct.pack(">II2s2sII", 1, 12, b"en", b"US", len(b), 28) + b

    para = lambda kind, v: b"para\0\0\0\0" + struct.pack(">HH", kind, 0) + b"".join(s15(x) for x in v)
    trc = para(0, [gamma]) if gamma else para(3, [2.4, 1 / 1.055, 0.055 / 1.055, 1 / 12.92, 0.04045])
    tags = [(b"desc", text(name)), (b"cprt", text("Public domain")), (b"wtpt", xyz(d50)),
            (b"chad", b"sf32\0\0\0\0" + b"".join(s15(x) for x in chad.ravel())),
            (b"rXYZ", xyz(prim[:, 0])), (b"gXYZ", xyz(prim[:, 1])), (b"bXYZ", xyz(prim[:, 2])),
            (b"rTRC", trc), (b"gTRC", trc), (b"bTRC", trc)]
    at = 128 + 4 + 12 * len(tags)
    table, data, seen = b"", b"", {}
    for sig, body in tags:
        if body not in seen:
            seen[body] = at + len(data)
            data += body + b"\0" * (-len(body) % 4)
        table += struct.pack(">4sII", sig, seen[body], len(body))
    head = struct.pack(">I4sI4s4s4s6H4s4sI4s4sQI", at + len(data), b"\0\0\0\0", 0x04200000, b"mntr", b"RGB ", b"XYZ ",
                       2026, 1, 1, 0, 0, 0, b"acsp", b"\0\0\0\0", 0, b"\0\0\0\0", b"\0\0\0\0", 0, 0)
    head += b"".join(s15(v) for v in d50) + b"\0" * 48
    return head + struct.pack(">I", len(tags)) + table + data


# ------------------------------------------------------------------ EXIF
# An entry is (TIFF type, count, little-endian bytes): copied without interpreting, so nothing is lost or rounded.
Entry = tuple[int, int, bytes]
_UNIT = {1: 1, 2: 1, 3: 2, 4: 4, 5: 4, 6: 1, 7: 1, 8: 2, 9: 4, 10: 4, 11: 4, 12: 8, 13: 4}
_SIZE = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4}
_IFD0_KEEP = (0x010E, 0x010F, 0x0110, 0x0132, 0x013B, 0x8298, 0x4746)
# maker note (body-specific, holds serial numbers and face positions), interop pointer, sizes and colour space (rewritten below)
_EXIF_DROP = {0x927C, 0xA005, 0xA002, 0xA003, 0xA001, 0x9102}


def _raw_ifd(buf, base: int, off: int, e: str) -> dict[int, Entry]:
    out: dict[int, Entry] = {}
    p = base + off
    if off <= 0 or p + 2 > len(buf):
        return out
    n = struct.unpack_from(e + "H", buf, p)[0]
    if n > 1000 or p + 2 + 12 * n > len(buf):
        return out
    for i in range(n):
        q = p + 2 + 12 * i
        tag, typ, cnt = struct.unpack_from(e + "HHI", buf, q)
        size = _SIZE.get(typ, 0) * cnt
        if not size or size > 1 << 16:
            continue
        at = q + 8 if size <= 4 else base + struct.unpack_from(e + "I", buf, q + 8)[0]
        if at + size > len(buf):
            continue
        raw = bytes(buf[at:at + size])
        if e == ">" and _UNIT[typ] > 1:
            raw = np.frombuffer(raw, f">u{_UNIT[typ]}").astype(f"<u{_UNIT[typ]}").tobytes()
        if typ == 2:  # cameras pad texts with zeros
            raw = raw.split(b"\0")[0] + b"\0"
            cnt = len(raw)
        out[tag] = (typ, cnt, raw)
    return out


def _source_exif(path: str) -> tuple[dict, dict, dict]:
    """(IFD0, Exif, GPS) entries of the original; empty when it has none or cannot be read."""
    import mmap
    try:
        m = fuji.load_meta(path)
        if m.exif_block:
            with open(path, "rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as buf:
                return _split_exif(buf, m.exif_block[0])
        with Image.open(path) as im:
            b = im.info.get("exif") or b""
        b = b[6:] if b[:6] == b"Exif\0\0" else b
        return _split_exif(b, 0) if b else ({}, {}, {})
    except Exception:
        return {}, {}, {}


def _split_exif(buf, base: int) -> tuple[dict, dict, dict]:
    t = fuji.Tiff(buf, base)
    ifd0 = _raw_ifd(buf, base, t.first, t.e)
    sub = lambda tag: _raw_ifd(buf, base, struct.unpack("<I", ifd0[tag][2][:4])[0], t.e) if tag in ifd0 else {}
    return ifd0, sub(0x8769), sub(0x8825)


def _ascii(s: str) -> Entry:
    b = s.encode("utf-8") + b"\0"
    return 2, len(b), b


_short = lambda *v: (3, len(v), struct.pack(f"<{len(v)}H", *v))
_long = lambda *v: (4, len(v), struct.pack(f"<{len(v)}I", *v))


def _rational(x: float, den: int = 1000) -> Entry:
    n = round(x * den)
    return 5, 1, struct.pack("<II", max(n, 0), den)


def _exif_parts(path: str, photo: dict, settings: dict, w: int, h: int) -> tuple[dict, dict, dict] | None:
    mode = settings.get("metadata", "all")
    if mode == "none":
        return None
    src0, sexif, sgps = _source_exif(path)
    ifd0: dict[int, Entry] = {}
    exif: dict[int, Entry] = {}
    gps: dict[int, Entry] = {}
    if mode == "all":
        ifd0 = {t: v for t, v in src0.items() if t in _IFD0_KEEP}
        exif = {t: v for t, v in sexif.items() if t not in _EXIF_DROP}
        gps = {} if settings.get("stripGps") else dict(sgps)
        if 0x0110 not in ifd0 and photo.get("camera"):
            ifd0[0x0110] = _ascii(photo["camera"])
        if not exif:  # e.g. CR3: rebuild the essentials from the catalog
            if photo.get("iso"):
                exif[0x8827] = _short(min(int(photo["iso"]), 65535))
            if photo.get("aperture"):
                exif[0x829D] = _rational(photo["aperture"])
            if photo.get("focal"):
                exif[0x920A] = _rational(photo["focal"])
            g = re.fullmatch(r"(?:1/)?(\d+(?:\.\d+)?)", str(photo.get("shutter") or ""))
            if g:
                v = float(g.group(1))
                if v > 0:
                    exif[0x829A] = (5, 1, struct.pack("<II", 1, round(v))) if photo["shutter"].startswith("1/") else _rational(v)
            if photo.get("takenAt"):
                exif[0x9003] = _ascii(str(photo["takenAt"])[:19].replace("-", ":").replace("T", " "))
        if photo.get("lens") and 0xA434 not in exif:
            exif[0xA434] = _ascii(photo["lens"])
        text = photo.get("caption") or photo.get("title")
        if text:
            ifd0[0x010E] = _ascii(text)
        elif not ifd0.get(0x010E, (2, 0, b""))[2].strip(b" \0"):
            ifd0.pop(0x010E, None)
        if photo.get("rating"):
            ifd0[0x4746] = _short(int(photo["rating"]))
        exif[0x9000] = (7, 4, b"0232")
        exif[0xA001] = _short(1 if settings.get("colorSpace", "srgb") == "srgb" else 0xFFFF)
        exif[0xA002], exif[0xA003] = _long(w), _long(h)
        ifd0[0x0112] = _short(1)
    else:
        for t in (0x013B, 0x8298):
            if src0.get(t, (2, 0, b""))[2].strip(b" \0"):
                ifd0[t] = src0[t]
    if photo.get("copyright"):
        ifd0[0x8298] = _ascii(photo["copyright"])
    for t in (0x013B, 0x8298):  # cameras pad these with blanks
        if t in ifd0:
            s = ifd0[t][2].split(b"\0")[0].rstrip()
            if s:
                ifd0[t] = (2, len(s) + 1, s + b"\0")
            else:
                del ifd0[t]
    ifd0[0x0131] = _ascii(SOFTWARE)
    return ifd0, exif, gps


def _put_ifd(entries: dict[int, Entry], at: int) -> bytes:
    """One IFD placed at offset `at`, values following the table, no next IFD."""
    n = len(entries)
    table, data = struct.pack("<H", n), b""
    start = at + 2 + 12 * n + 4
    for tag in sorted(entries):
        typ, cnt, raw = entries[tag]
        if len(raw) <= 4:
            table += struct.pack("<HHI", tag, typ, cnt) + raw.ljust(4, b"\0")
        else:
            table += struct.pack("<HHII", tag, typ, cnt, start + len(data))
            data += raw + b"\0" * (len(raw) & 1)
    return table + b"\0\0\0\0" + data


def _exif_block(parts: tuple[dict, dict, dict] | None) -> bytes | None:
    """Stand-alone TIFF block for JPEG, PNG and WebP."""
    if parts is None:
        return None
    ifd0, exif, gps = (dict(p) for p in parts)
    subs = [(0x8769, exif), (0x8825, gps)]
    for tag, d in subs:
        if d:
            ifd0[tag] = _long(0)
    at = 8 + len(_put_ifd(ifd0, 8))
    body = b""
    for tag, d in subs:
        if d:
            ifd0[tag] = _long(at)
            b = _put_ifd(d, at)
            body, at = body + b, at + len(b)
    return b"II*\0" + struct.pack("<I", 8) + _put_ifd(ifd0, 8) + body


def _xmp(photo: dict, settings: dict) -> bytes | None:
    mode = settings.get("metadata", "all")
    if mode == "none":
        return None
    alt = lambda tag, s: f'<dc:{tag}><rdf:Alt><rdf:li xml:lang="x-default">{escape(s)}</rdf:li></rdf:Alt></dc:{tag}>' if s else ""
    body = alt("rights", photo.get("copyright") or "")
    attr = ""
    if mode == "all":
        body += alt("title", photo.get("title") or "") + alt("description", photo.get("caption") or "")
        kw = [k for k in photo.get("keywords") or [] if k]
        if kw:
            body += "<dc:subject><rdf:Bag>" + "".join(f"<rdf:li>{escape(k)}</rdf:li>" for k in kw) + "</rdf:Bag></dc:subject>"
        if photo.get("rating"):
            attr = f' xmp:Rating="{int(photo["rating"])}"'
    if not body and not attr:
        return None
    return ('<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/">'
            '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" '
            'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/"'
            f'{attr}>{body}</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>').encode("utf-8")


# ------------------------------------------------------------------ watermark
def _fonts(text: str) -> list[str]:
    win = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts")
    mac, sup = "/System/Library/Fonts", "/System/Library/Fonts/Supplemental"
    latin = [f"{mac}/HelveticaNeue.ttc", f"{mac}/Helvetica.ttc", f"{sup}/Arial.ttf",
             rf"{win}\segoeui.ttf", rf"{win}\arial.ttf",
             "/usr/share/fonts/truetype/inter/Inter-Regular.ttf", "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
             "/usr/share/fonts/google-noto/NotoSans-Regular.ttf", "/usr/share/fonts/noto/NotoSans-Regular.ttf",
             "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
             "/usr/share/fonts/liberation-sans/LiberationSans-Regular.ttf",
             "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", "/usr/share/fonts/TTF/DejaVuSans.ttf",
             "/usr/share/fonts/dejavu-sans-fonts/DejaVuSans.ttf"]
    if all(ord(c) < 0x2E80 for c in text):
        return latin
    return [f"{mac}/Hiragino Sans GB.ttc", f"{mac}/PingFang.ttc", f"{sup}/Arial Unicode.ttf",
            rf"{win}\msyh.ttc", rf"{win}\YuGothM.ttc", rf"{win}\malgun.ttf",
            "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
            "/usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc"] + latin


def _font(text: str, size: int):
    for p in _fonts(text):
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except OSError:
                continue
    return ImageFont.load_default(size)  # Pillow's own typeface


def _watermark(px: np.ndarray, wm: dict) -> np.ndarray:
    """White text with a soft shadow. size = text size in percent of the short edge."""
    text = str(wm.get("text") or "").strip()
    alpha = min(max(float(wm.get("opacity", 60)), 0), 100) / 100
    if not wm.get("enabled") or not text or alpha == 0:
        return px
    h, w = px.shape[:2]
    size = max(8, round(min(w, h) * min(max(float(wm.get("size", 3)), 0.5), 30) / 100))
    margin = round(min(w, h) * 0.025)
    probe = ImageDraw.Draw(Image.new("L", (1, 1)))
    while True:
        font = _font(text, size)
        l, t, r, b = probe.multiline_textbbox((0, 0), text, font=font)
        if r - l <= w - 2 * margin or size <= 8:
            break
        size = max(8, min(size - 1, int(size * (w - 2 * margin) / (r - l))))
    tw, th = int(r - l) + 1, int(b - t) + 1
    pos = wm.get("position", "br")
    x = (w - tw) // 2 if pos == "center" else (margin if pos.endswith("l") else w - margin - tw)
    y = (h - th) // 2 if pos == "center" else (margin if pos.startswith("t") else h - margin - th)
    pad = max(2, size // 3)
    tile = Image.new("L", (tw + 2 * pad, th + 2 * pad))
    ImageDraw.Draw(tile).multiline_text((pad - l, pad - t), text, font=font, fill=255)
    a = np.asarray(tile, np.float32) / 255
    shade = cv2.GaussianBlur(a, (0, 0), max(1.0, size / 14))
    x0, y0 = max(x - pad, 0), max(y - pad, 0)
    x1, y1 = min(x - pad + a.shape[1], w), min(y - pad + a.shape[0], h)
    sl = np.s_[y0 - (y - pad):y1 - (y - pad), x0 - (x - pad):x1 - (x - pad)]
    a, shade = a[sl][:, :, None] * alpha, shade[sl][:, :, None] * alpha * 0.45
    top = float(np.iinfo(px.dtype).max)
    out = px.copy()
    v = out[y0:y1, x0:x1].astype(np.float32) * (1 - shade)
    out[y0:y1, x0:x1] = np.clip(v + (top - v) * a + 0.5, 0, top).astype(px.dtype)
    return out


# ------------------------------------------------------------------ formats
def _to8(px: np.ndarray) -> np.ndarray:
    return px if px.dtype == np.uint8 else ((px.astype(np.uint32) * 255 + 32895) >> 16).astype(np.uint8)


def _jpeg(px, q, icc, exif, xmp) -> bytes:
    out = io.BytesIO()
    kw = {k: v for k, v in (("exif", exif and b"Exif\0\0" + exif), ("xmp", xmp)) if v}
    Image.fromarray(_to8(px)).save(out, "JPEG", quality=q, subsampling=0 if q >= 90 else 2, icc_profile=icc, dpi=(300, 300), **kw)
    return out.getvalue()


def _webp(px, q, icc, exif, xmp) -> bytes:
    if max(px.shape[:2]) > 16383:
        raise UserError("WebP pictures can be at most 16383 pixels wide or high. Choose a smaller size or another format.")
    out = io.BytesIO()
    kw = {k: v for k, v in (("exif", exif), ("xmp", xmp)) if v}
    Image.fromarray(_to8(px)).save(out, "WEBP", quality=q, method=4, icc_profile=icc, **kw)
    return out.getvalue()


def _strips(fn, h: int, rows: int) -> list:
    with ThreadPoolExecutor(min(8, os.cpu_count() or 4)) as ex:
        return list(ex.map(fn, range(0, h, rows)))


def _png(px, icc, exif, xmp) -> bytes:
    """Sub-filtered rows, deflated in parallel strips that join into one stream."""
    h, w = px.shape[:2]
    bits = px.dtype.itemsize * 8
    bpp, rows = 3 * bits // 8, 256

    def strip(y: int) -> tuple[bytes, bytes]:
        s = px[y:y + rows]
        s = np.ascontiguousarray(s if bits == 8 else s.astype(">u2")).view(np.uint8).reshape(s.shape[0], w * bpp)
        d = np.empty((s.shape[0], 1 + w * bpp), np.uint8)
        d[:, 0] = 1
        d[:, 1:1 + bpp] = s[:, :bpp]
        np.subtract(s[:, bpp:], s[:, :-bpp], out=d[:, 1 + bpp:])
        raw = d.tobytes()
        z = zlib.compressobj(3 if bits == 8 else 1, zlib.DEFLATED, -15)
        return raw, z.compress(raw) + z.flush(zlib.Z_FINISH if y + rows >= h else zlib.Z_FULL_FLUSH)
    parts = _strips(strip, h, rows)
    check = 1
    for raw, _ in parts:
        check = zlib.adler32(raw, check)
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(d, zlib.crc32(t)))
    out = [b"\x89PNG\r\n\x1a\n", chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, bits, 2, 0, 0, 0)),
           chunk(b"iCCP", b"ICC profile\0\0" + zlib.compress(icc, 9))]
    if exif:
        out.append(chunk(b"eXIf", exif))
    if xmp:
        out.append(chunk(b"iTXt", b"XML:com.adobe.xmp\0\0\0\0\0" + xmp))
    out.append(chunk(b"IDAT", b"\x78\x01"))
    out += [chunk(b"IDAT", z) for _, z in parts]
    out += [chunk(b"IDAT", struct.pack(">I", check)), chunk(b"IEND", b"")]
    return b"".join(out)


def _tiff(px, icc, parts, xmp) -> bytes:
    """Single-image little-endian TIFF, deflate with horizontal predictor."""
    h, w = px.shape[:2]
    bits = px.dtype.itemsize * 8
    rows = 256

    def strip(y: int) -> bytes:
        s = px[y:y + rows].astype(px.dtype.newbyteorder("<"), copy=False)
        d = s.copy()
        d[:, 1:] -= s[:, :-1]
        return zlib.compress(d.tobytes(), 1)
    strips = _strips(strip, h, rows)
    ifd0, exif, gps = parts or ({}, {}, {})
    at, offs = 8, []
    for s in strips:
        offs.append(at)
        at += len(s) + (len(s) & 1)
    if at > 0xF0000000:
        raise UserError("That picture is too large for a TIFF file. Choose a smaller size.")
    body = b"".join(s + b"\0" * (len(s) & 1) for s in strips)
    tail = b""
    ifd0 = {**ifd0, 0x0100: _long(w), 0x0101: _long(h), 0x0102: _short(bits, bits, bits), 0x0103: _short(8), 0x0106: _short(2),
            0x0111: _long(*offs), 0x0112: _short(1), 0x0115: _short(3), 0x0116: _long(rows), 0x0117: _long(*map(len, strips)),
            0x011A: _rational(300, 1), 0x011B: _rational(300, 1), 0x011C: _short(1), 0x0128: _short(2), 0x013D: _short(2),
            0x0153: _short(1, 1, 1), 0x8773: (7, len(icc), icc)}
    if xmp:
        ifd0[0x02BC] = (1, len(xmp), xmp)
    for tag, d in ((0x8769, exif), (0x8825, gps)):
        if d:
            ifd0[tag] = _long(at)
            b = _put_ifd(d, at)
            tail, at = tail + b, at + len(b)
    return b"II*\0" + struct.pack("<I", at) + body + tail + _put_ifd(ifd0, at)


# ------------------------------------------------------------------ names and files
_RESERVED = {"con", "prn", "aux", "nul", *(f"com{i}" for i in range(1, 10)), *(f"lpt{i}" for i in range(1, 10))}


def file_stem(naming: str, src_path: str, photo: dict, settings: dict, seq: int) -> str:
    """Fills the naming tokens and makes the result a valid file name on every system."""
    values = {
        "name": Path(photo.get("fileName") or src_path).stem,
        "seq": f"{int(seq):03d}",
        "date": str(photo.get("takenAt") or "")[:10],
        "camera": photo.get("camera") or "",
        "rating": str(int(photo.get("rating") or 0)),
        "preset": settings.get("presetName") or settings.get("preset") or photo.get("presetName") or photo.get("preset") or "",
    }
    naming = naming or "{name}"
    gaps = any(not v and "{" + k + "}" in naming.lower() for k, v in values.items())
    s = re.sub(r"\{(\w+)\}", lambda g: str(values.get(g.group(1).lower(), g.group(0))), naming)
    s = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "-", s)
    if gaps:  # an empty token must not leave "name--01" or a trailing dash
        s = re.sub(r"([-_ ])[-_ ]*\1", r"\1", s).strip("-_ ")
    s = s.strip(" .")
    while len(s.encode("utf-8")) > 200:
        s = s[:-1]
    s = s.rstrip(" .") or "photo"
    return s + "_" if s.split(".")[0].lower() in _RESERVED else s


def _same(a: Path, b: str) -> bool:
    try:
        return os.path.samefile(a, b)
    except OSError:
        return os.path.normcase(os.path.abspath(a)) == os.path.normcase(os.path.abspath(b))


def _protected(target: Path, src_path: str) -> bool:
    """True when `target` must not be replaced: the source itself, or a picture that came out of a camera."""
    if _same(target, src_path):
        return True
    try:
        m = fuji.load_meta(str(target))
    except (OSError, ValueError):
        return True
    software = m.ifd0.get(0x0131)
    return bool(m.is_raf or m.ifd0.get(0x010F) or m.ifd0.get(0x0110)) and not str(software or "").startswith(SOFTWARE)


def _reserve(folder: Path, stem: str, ext: str) -> Path:
    """Creates and returns the first free name. Exclusive creation keeps parallel exports apart."""
    i = 1
    while True:
        p = folder / (f"{stem}.{ext}" if i == 1 else f"{stem}-{i}.{ext}")
        try:
            os.close(os.open(p, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644))
            return p
        except FileExistsError:
            i += 1
        except PermissionError:
            if not p.exists():  # Windows reports a name that is a folder this way
                raise
            i += 1


_runs: "OrderedDict[str, set[str]]" = OrderedDict()
_runs_lock = threading.Lock()


def _claim(run: str, folder: Path, stem: str, ext: str) -> Path:
    """The first of name, name-2, name-3… that no other photo of this export run has used."""
    first = folder / f"{stem}.{ext}"
    if not run:
        return first
    with _runs_lock:
        used = _runs.setdefault(run, set())
        _runs.move_to_end(run)
        while len(_runs) > 16:
            _runs.popitem(last=False)
        i, p = 1, first
        while os.path.abspath(p).casefold() in used:
            i += 1
            p = folder / f"{stem}-{i}.{ext}"
        used.add(os.path.abspath(p).casefold())
        return p


def export_image(pixels: np.ndarray, src_path: str, photo: dict, settings: dict, seq: int) -> dict:
    """Writes one finished picture; returns {path, bytes, skipped}."""
    px = np.asarray(pixels)
    if px.ndim != 3 or px.shape[2] != 3 or px.dtype not in (np.uint8, np.uint16):
        raise ValueError("The picture must be 8 or 16 bit RGB.")
    fmt = settings.get("format", "jpeg")
    if fmt not in _EXT:
        raise UserError(f"Ephoto can’t write {fmt} files.")
    if fmt in ("jpeg", "webp") or int(settings.get("bits", 8)) == 8:
        px = _to8(px)
    px = np.ascontiguousarray(px)
    dest = str(settings.get("dest") or "").strip()
    beside = Path(src_path).parent
    folder = beside / os.path.expanduser(dest) if dest else beside / "Exports"
    folder.mkdir(parents=True, exist_ok=True)
    stem, ext = file_stem(settings.get("naming") or "{name}", src_path, photo, settings, seq), _EXT[fmt]
    conflict = settings.get("conflict", "rename")
    # photos of one export that share a name are numbered, whatever happens to files that were there before
    target = _claim(str(settings.get("run") or ""), folder, stem, ext) if conflict != "rename" else folder / f"{stem}.{ext}"
    if conflict == "skip" and target.exists():
        return {"path": str(target), "bytes": target.stat().st_size, "skipped": True}
    reserved = None
    if conflict != "overwrite" or (target.exists() and _protected(target, src_path)):
        target = reserved = _reserve(folder, stem, ext)
        with _runs_lock:
            if (used := _runs.get(str(settings.get("run") or ""))) is not None:
                used.add(os.path.abspath(target).casefold())
    tmp = folder / f".{target.name}.{secrets.token_hex(4)}.part"
    try:
        px = _watermark(px, settings.get("watermark") or {})
        icc = icc_profile(settings.get("colorSpace", "srgb"))
        h, w = px.shape[:2]
        parts, xmp = _exif_parts(src_path, photo, settings, w, h), _xmp(photo, settings)
        q = min(max(int(settings.get("quality", 92)), 1), 100)
        if fmt == "tiff":
            data = _tiff(px, icc, parts, xmp)
        elif fmt == "png":
            data = _png(px, icc, _exif_block(parts), xmp)
        else:
            data = (_jpeg if fmt == "jpeg" else _webp)(px, q, icc, _exif_block(parts), xmp)
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, target)
    except BaseException:
        for p in (tmp, reserved):
            if p is not None:
                try:
                    os.unlink(p)
                except OSError:
                    pass
        raise
    return {"path": str(target), "bytes": len(data), "skipped": False}
