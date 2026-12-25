"""Writing finished pictures: JPEG, TIFF, PNG and WebP with ICC profile, metadata, naming and an optional text watermark.

The engine has already resized, sharpened and converted the pixels to the chosen colour space. Files are written to a
temporary name and moved into place, and neither the source photo nor any other camera original is ever replaced.
"""
from __future__ import annotations

import io
import mmap
import os
import re
import secrets
import struct
import threading
import unicodedata
import zlib
from collections import OrderedDict
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import suppress
from fractions import Fraction
from functools import lru_cache
from itertools import accumulate, count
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
    d50 = (0.9642, 1.0, 0.8249)
    chad = color.bradford(color.D65, d50)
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
    head = struct.pack(">I4xI4s4s4s6H4s28x", at + len(data), 0x04200000, b"mntr", b"RGB ", b"XYZ ", 2026, 1, 1, 0, 0, 0, b"acsp")
    head += b"".join(s15(v) for v in d50) + b"\0" * 48
    return head + struct.pack(">I", len(tags)) + table + data


# ------------------------------------------------------------------ EXIF
# An entry is (TIFF type, count, little-endian bytes): copied without interpreting, so nothing is lost or rounded.
Entry = tuple[int, int, bytes]
# caption, copyright and rating come from the catalog, where the user may have changed or cleared them
_IFD0_KEEP = (0x010F, 0x0110, 0x0132, 0x013B)
# maker note (body-specific, holds serial numbers and face positions), interop pointer, sizes and colour space (rewritten below)
_EXIF_DROP = {0x927C, 0xA005, 0xA002, 0xA003, 0xA001, 0x9102}


def _entries(t: fuji.Tiff, off: int) -> dict[int, Entry]:
    out: dict[int, Entry] = {}
    for tag, typ, cnt, raw in t.entries(off):
        if t.e == ">":
            raw = np.frombuffer(raw, f"u{struct.calcsize(fuji.TYPES[typ][0])}").byteswap().tobytes()
        if typ == 2:  # cameras pad texts with zeros and blanks
            raw = raw.split(b"\0")[0].rstrip() + b"\0"
            cnt = len(raw)
        out[tag] = (typ, cnt, raw)
    return out


def _source_exif(path: str) -> tuple[dict, dict, dict]:
    """(IFD0, Exif, GPS) entries of the original; empty when it has none or cannot be read."""
    try:
        block = fuji.load_meta(path).exif_block
        if not block:
            with Image.open(path) as im:
                return _split_exif(fuji.Tiff((im.info.get("exif") or b"").removeprefix(b"Exif\0\0")))
        with open(path, "rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as buf:
            return _split_exif(fuji.Tiff(buf, block[0], sum(block)))
    except Exception:
        return {}, {}, {}


def _split_exif(t: fuji.Tiff) -> tuple[dict, dict, dict]:
    ifd0 = _entries(t, t.first)
    sub = lambda tag: _entries(t, struct.unpack("<I", ifd0[tag][2][:4])[0]) if tag in ifd0 else {}
    return ifd0, sub(0x8769), sub(0x8825)


def _ascii(s: str) -> Entry:
    b = s.encode("utf-8") + b"\0"
    return 2, len(b), b


_short = lambda *v: (3, len(v), struct.pack(f"<{len(v)}H", *v))
_long = lambda *v: (4, len(v), struct.pack(f"<{len(v)}I", *v))


def _rational(x: float | str) -> Entry:
    """From a number or a text such as "1/250"."""
    f = Fraction(x).limit_denominator(100000)
    return 5, 1, struct.pack("<II", f.numerator, f.denominator)


# the essentials, rebuilt from the catalog for originals whose EXIF can't be read (CR3)
_FROM_CATALOG = {
    0x8827: ("iso", lambda v: _short(min(int(v), 65535))), 0x829D: ("aperture", _rational), 0x920A: ("focal", _rational),
    0x829A: ("shutter", _rational), 0x9003: ("takenAt", lambda v: _ascii(v[:19].replace("-", ":").replace("T", " "))),
}


def _exif_parts(path: str, photo: dict, settings: dict, w: int, h: int) -> tuple[dict, dict, dict] | None:
    mode = settings.get("metadata", "all")
    if mode == "none":
        return None
    src0, exif, gps = _source_exif(path)
    ifd0 = {t: src0[t] for t in (_IFD0_KEEP if mode == "all" else (0x013B,)) if t in src0 and src0[t][2] != b"\0"}
    if mode == "all":
        exif = {t: v for t, v in exif.items() if t not in _EXIF_DROP}
        if settings.get("stripGps"):
            gps = {}
        if 0x0110 not in ifd0 and photo.get("camera"):
            ifd0[0x0110] = _ascii(photo["camera"])
        if not exif:
            exif = {t: entry(photo[k]) for t, (k, entry) in _FROM_CATALOG.items() if photo.get(k)}
        if photo.get("lens"):
            exif.setdefault(0xA434, _ascii(photo["lens"]))
        text = photo.get("caption") or photo.get("title")
        if text:
            ifd0[0x010E] = _ascii(text)
        if photo.get("rating"):
            ifd0[0x4746] = _short(int(photo["rating"]))
        exif[0x9000] = (7, 4, b"0232")
        exif[0xA001] = _short(1 if settings.get("colorSpace", "srgb") == "srgb" else 0xFFFF)
        exif[0xA002], exif[0xA003] = _long(w), _long(h)
        ifd0[0x0112] = _short(1)
    else:
        exif = gps = {}
    if photo.get("copyright"):
        ifd0[0x8298] = _ascii(photo["copyright"])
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


def _put_tree(ifd0: dict, exif: dict, gps: dict, at: int) -> bytes:
    """IFD0 placed at offset `at`, followed by the Exif and GPS directories it points to."""
    subs = {tag: d for tag, d in ((0x8769, exif), (0x8825, gps)) if d}
    ifd0 = {**ifd0, **dict.fromkeys(subs, _long(0))}
    end, body = at + len(_put_ifd(ifd0, at)), b""
    for tag, d in subs.items():
        ifd0[tag] = _long(end + len(body))
        body += _put_ifd(d, end + len(body))
    return _put_ifd(ifd0, at) + body


def _exif_block(parts: tuple[dict, dict, dict] | None) -> bytes:
    """Stand-alone TIFF block for JPEG, PNG and WebP."""
    return b"II*\0\x08\0\0\0" + _put_tree(*parts, 8) if parts else b""


def _xmp(photo: dict, settings: dict) -> bytes:
    mode = settings.get("metadata", "all")
    if mode == "none":
        return b""

    def alt(tag: str, key: str) -> str:
        s = photo.get(key)
        return f'<dc:{tag}><rdf:Alt><rdf:li xml:lang="x-default">{escape(s)}</rdf:li></rdf:Alt></dc:{tag}>' if s else ""
    body = alt("rights", "copyright")
    rating = ""
    if mode == "all":
        body += alt("title", "title") + alt("description", "caption")
        keywords = "".join(f"<rdf:li>{escape(k)}</rdf:li>" for k in photo.get("keywords") or [] if k)
        if keywords:
            body += f"<dc:subject><rdf:Bag>{keywords}</rdf:Bag></dc:subject>"
        if photo.get("rating"):
            rating = f' xmp:Rating="{int(photo["rating"])}"'
    if not body and not rating:
        return b""
    return ('<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/">'
            '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" '
            'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/"'
            f'{rating}>{body}</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>').encode("utf-8")


# ------------------------------------------------------------------ watermark
_LATIN = ["HelveticaNeue.ttc", "Helvetica.ttc", "Arial.ttf", "segoeui.ttf", "arial.ttf", "Inter-Regular.ttf", "NotoSans-Regular.ttf",
          "LiberationSans-Regular.ttf", "DejaVuSans.ttf"]
_ASIAN = ["Hiragino Sans GB.ttc", "PingFang.ttc", "Arial Unicode.ttf", "msyh.ttc", "YuGothM.ttc", "malgun.ttf", "NotoSansCJK-Regular.ttc"]


def _font(text: str, size: int):
    for name in _LATIN if all(ord(c) < 0x2E80 for c in text) else _ASIAN + _LATIN:
        with suppress(OSError):
            return ImageFont.truetype(name, size)  # looks through the font folders of the system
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
    pad = max(2, size // 3)
    x = ((w - tw) // 2 if pos == "center" else margin if pos.endswith("l") else w - margin - tw) - pad
    y = ((h - th) // 2 if pos == "center" else margin if pos.startswith("t") else h - margin - th) - pad
    tile = Image.new("L", (tw + 2 * pad, th + 2 * pad))
    ImageDraw.Draw(tile).multiline_text((pad - l, pad - t), text, font=font, fill=255)
    a = np.asarray(tile, np.float32) / 255
    shade = cv2.GaussianBlur(a, (0, 0), max(1.0, size / 14))
    x0, y0, x1, y1 = max(x, 0), max(y, 0), min(x + a.shape[1], w), min(y + a.shape[0], h)
    part = np.s_[y0 - y:y1 - y, x0 - x:x1 - x, None]
    a, shade = a[part] * alpha, shade[part] * alpha * 0.45
    top = float(np.iinfo(px.dtype).max)
    out = px.copy()
    v = out[y0:y1, x0:x1].astype(np.float32) * (1 - shade)
    out[y0:y1, x0:x1] = np.clip(v + (top - v) * a + 0.5, 0, top).astype(px.dtype)
    return out


# ------------------------------------------------------------------ formats
_ROWS = 256  # per strip


def _pillow(px, fmt: str, exif: bytes, xmp: bytes, **options) -> bytes:
    out = io.BytesIO()
    Image.fromarray(px).save(out, fmt, exif=exif and b"Exif\0\0" + exif, xmp=xmp, **options)
    return out.getvalue()


def _strips(fn, h: int) -> list:
    """fn(first row) for each strip of the picture, in parallel."""
    with ThreadPoolExecutor(min(8, os.cpu_count() or 4)) as ex:
        return list(ex.map(fn, range(0, h, _ROWS)))


def _png(px, icc, exif, xmp) -> bytes:
    """Sub-filtered rows, deflated in parallel strips that join into one stream."""
    h, w = px.shape[:2]
    bits = px.dtype.itemsize * 8
    bpp = 3 * bits // 8

    def strip(y: int) -> tuple[bytes, bytes]:
        s = px[y:y + _ROWS]
        s = (s if bits == 8 else s.astype(">u2")).reshape(len(s), -1).view(np.uint8)
        d = np.hstack([np.ones((len(s), 1), np.uint8), s[:, :bpp], s[:, bpp:] - s[:, :-bpp]])
        raw = d.tobytes()
        z = zlib.compressobj(3 if bits == 8 else 1, zlib.DEFLATED, -15)
        return raw, z.compress(raw) + z.flush(zlib.Z_FINISH if y + _ROWS >= h else zlib.Z_FULL_FLUSH)
    parts = _strips(strip, h)
    check = 1
    for raw, _ in parts:
        check = zlib.adler32(raw, check)
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(d, zlib.crc32(t)))
    return b"".join([
        b"\x89PNG\r\n\x1a\n", chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, bits, 2, 0, 0, 0)),
        chunk(b"iCCP", b"ICC profile\0\0" + zlib.compress(icc, 9)),
        chunk(b"eXIf", exif) if exif else b"",
        chunk(b"iTXt", b"XML:com.adobe.xmp\0\0\0\0\0" + xmp) if xmp else b"",
        chunk(b"IDAT", b"\x78\x01"),
        *(chunk(b"IDAT", z) for _, z in parts),
        chunk(b"IDAT", struct.pack(">I", check)), chunk(b"IEND", b""),
    ])


def _tiff(px, icc, parts, xmp) -> bytes:
    """Single-image little-endian TIFF, deflate with horizontal predictor."""
    h, w = px.shape[:2]
    bits = px.dtype.itemsize * 8
    strips = _strips(lambda y: zlib.compress(np.diff(px[y:y + _ROWS], axis=1, prepend=px.dtype.type(0)).tobytes(), 1), h)
    ifd0, exif, gps = parts or ({}, {}, {})
    *offs, at = accumulate((len(s) + len(s) % 2 for s in strips), initial=8)
    if at > 0xF0000000:
        raise UserError("That picture is too large for a TIFF file. Choose a smaller size.")
    ifd0 = {**ifd0, 0x0100: _long(w), 0x0101: _long(h), 0x0102: _short(bits, bits, bits), 0x0103: _short(8), 0x0106: _short(2),
            0x0111: _long(*offs), 0x0112: _short(1), 0x0115: _short(3), 0x0116: _long(_ROWS), 0x0117: _long(*map(len, strips)),
            0x011A: _rational(300), 0x011B: _rational(300), 0x011C: _short(1), 0x0128: _short(2), 0x013D: _short(2),
            0x0153: _short(1, 1, 1), 0x8773: (7, len(icc), icc)}
    if xmp:
        ifd0[0x02BC] = (1, len(xmp), xmp)
    body = b"".join(s + b"\0" * (len(s) % 2) for s in strips)
    return b"II*\0" + struct.pack("<I", at) + body + _put_tree(ifd0, exif, gps, at)


def _encode(px: np.ndarray, fmt: str, src_path: str, photo: dict, settings: dict) -> bytes:
    h, w = px.shape[:2]
    icc = icc_profile(settings.get("colorSpace", "srgb"))
    parts, xmp = _exif_parts(src_path, photo, settings, w, h), _xmp(photo, settings)
    if fmt == "tiff":
        return _tiff(px, icc, parts, xmp)
    exif = _exif_block(parts)
    if fmt == "png":
        return _png(px, icc, exif, xmp)
    q = min(max(int(settings.get("quality", 92)), 1), 100)
    if fmt == "jpeg":
        return _pillow(px, "JPEG", exif, xmp, quality=q, subsampling=0 if q >= 90 else 2, icc_profile=icc, dpi=(300, 300))
    if max(w, h) > 16383:
        raise UserError("WebP pictures can be at most 16383 pixels wide or high. Choose a smaller size or another format.")
    return _pillow(px, "WEBP", exif, xmp, quality=q, method=4, icc_profile=icc)


# ------------------------------------------------------------------ names and files
_RESERVED = {"con", "prn", "aux", "nul", *(f"{port}{i}" for port in ("com", "lpt") for i in range(1, 10))}


def file_stem(naming: str, src_path: str, photo: dict, settings: dict, seq: int) -> str:
    """Fills the naming tokens and makes the result a valid file name on every system."""
    values = {
        "name": Path(photo.get("fileName") or src_path).stem,
        "seq": f"{int(seq):03d}",
        "date": str(photo.get("takenAt") or "")[:10],
        "camera": photo.get("camera") or "",
        "rating": str(int(photo.get("rating") or 0)),
        "preset": settings.get("presetName") or "",
    }
    naming = naming or "{name}"
    gaps = any(not v and "{" + k + "}" in naming.lower() for k, v in values.items())
    s = re.sub(r"\{(\w+)\}", lambda g: str(values.get(g.group(1).lower(), g.group(0))), naming)
    s = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "-", s)
    if gaps:  # an empty token must not leave "name--01" or a trailing dash
        s = re.sub(r"([-_ ])[-_ ]*\1", r"\1", s).strip("-_ ")
    s = s.strip(" .").encode("utf-8")[:200].decode("utf-8", "ignore").rstrip(" .") or "photo"
    return s + "_" if s.split(".")[0].lower() in _RESERVED else s


def _protected(target: Path, src_path: str) -> bool:
    """True when `target` must not be replaced: the source itself, or a picture that came out of a camera."""
    try:
        if os.path.exists(src_path) and os.path.samefile(target, src_path):
            return True
        m = fuji.load_meta(str(target))
    except (OSError, ValueError):
        return True
    return bool(m.is_raf or m.ifd0.get(0x010F) or m.ifd0.get(0x0110)) and not str(m.ifd0.get(0x0131)).startswith(SOFTWARE)


def _create(p: Path) -> bool:
    """Makes an empty file; False when the name is taken. Exclusive creation keeps parallel exports apart."""
    try:
        os.close(os.open(p, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644))
    except FileExistsError:
        return False
    except PermissionError:
        if not p.exists():  # Windows reports a name that is a folder this way
            raise
        return False
    return True


def _names(folder: Path, stem: str, ext: str) -> Iterator[Path]:
    """name, name-2, name-3…"""
    yield folder / f"{stem}.{ext}"
    for i in count(2):
        yield folder / f"{stem}-{i}.{ext}"


_runs: "OrderedDict[str, set[str]]" = OrderedDict()
_runs_lock = threading.Lock()


def _claim(run: str, folder: Path, stem: str, ext: str, create: bool = False) -> Path:
    """The first name that no other photo of this export run has used; with `create`, that is also free on the disk and now taken."""
    with _runs_lock:
        used = _runs.setdefault(run, set()) if run else set()
        if run:
            _runs.move_to_end(run)
        while len(_runs) > 16:
            _runs.popitem(last=False)
        for p in _names(folder, stem, ext):
            # Mac disks treat upper and lower case, and the two ways to write é, as the same name
            key = unicodedata.normalize("NFC", os.path.abspath(p)).casefold()
            if key not in used and (not create or _create(p)):
                used.add(key)
                return p


def export_image(pixels: np.ndarray, src_path: str, photo: dict, settings: dict, seq: int) -> dict:
    """Writes one finished picture; returns {path, bytes, skipped}."""
    px = np.asarray(pixels)
    if px.ndim != 3 or px.shape[2] != 3 or px.dtype not in (np.uint8, np.uint16):
        raise ValueError("The picture must be 8 or 16 bit RGB.")
    fmt = settings.get("format", "jpeg")
    if fmt not in _EXT:
        raise UserError(f"Ephoto can’t write {fmt} files.")
    px = np.ascontiguousarray(px)
    if px.dtype == np.uint16 and (fmt in ("jpeg", "webp") or int(settings.get("bits", 8)) == 8):
        px = cv2.convertScaleAbs(px, alpha=1 / 257)
    dest = str(settings.get("dest") or "").strip()
    folder = Path(src_path).parent / os.path.expanduser(dest or "Exports")
    folder.mkdir(parents=True, exist_ok=True)
    run, conflict = str(settings.get("run") or ""), settings.get("conflict", "rename")
    name = folder, file_stem(settings.get("naming", ""), src_path, photo, settings, seq), _EXT[fmt]
    # photos of one export that share a name are numbered, whatever happens to files that were there before
    target = _claim(run, *name)
    if conflict == "skip" and target.exists():
        return {"path": str(target), "bytes": target.stat().st_size, "skipped": True}
    data = _encode(_watermark(px, settings.get("watermark") or {}), fmt, src_path, photo, settings)
    replace = conflict == "overwrite" and not (target.exists() and _protected(target, src_path))
    if not replace and not _create(target):
        target = _claim(run, *name, create=True)
    tmp = folder / f".{target.name}.{secrets.token_hex(4)}.part"
    try:
        tmp.write_bytes(data)
        os.replace(tmp, target)
    except BaseException:
        for p in (tmp,) if replace else (tmp, target):
            with suppress(OSError):
                os.unlink(p)
        raise
    return {"path": str(target), "bytes": len(data), "skipped": False}
