"""X-Trans sensor data on every core.

LibRaw does the work, but on its own it uses one core on a Mac (rawpy is built there without OpenMP), and elsewhere its
threads race where demosaic tiles meet. Here each thread gets a LibRaw of its own with one piece of the photo:
- compressed RAFs are independent columns 768 pixels wide, so each column is unpacked as a small RAF;
- the demosaic runs on pieces one LibRaw tile high, each wrapped as a small DNG. Same result on every computer, every time.
"""
from __future__ import annotations

import io
import struct
from concurrent.futures import Executor

import numpy as np
import rawpy

HEADER = ">HBBBHHHHBH"  # signature, lossless, sensor type, bits, height, padded width, width, column width, columns, lines
TILE, MARGIN = 516, 18  # rows of a piece: LibRaw wants at least 512, and from 519 on starts a second row of tiles.
                        # The margin covers its border (8) and the reach of its filters. Both are whole mosaic periods


def unpack(path: str, at: int, pool: Executor) -> tuple[np.ndarray, rawpy.RawPy] | None:
    """(sensor values, an open RawPy that knows the camera facts) of a losslessly compressed RAF whose sensor data starts
    `at` bytes into the raw block. None for anything else; the caller then leaves the whole file to LibRaw."""
    with open(path, "rb") as f:
        f.seek(100)
        at += int.from_bytes(f.read(4), "big")
        f.seek(at)
        head = f.read(struct.calcsize(HEADER))
        if len(head) < 16:
            return None
        sig, lossless, kind, bits, h, _, w, col, n, lines = struct.unpack(HEADER, head)
        if (sig, lossless, kind) != (0x4953, 1, 16) or n < 3 or not (n - 1) * col < w <= n * col:
            return None
        f.seek(0)
        data = f.read()
    pad = lambda b: b.ljust((len(b) + 15) & ~15, b"\0")
    sizes = struct.unpack_from(f">{n}I", data, at + 16)
    first = at + 16 + len(pad(bytes(4 * n)))
    if first + sum(sizes) > len(data):
        return None
    last = n if w == n * col else n - 1  # LibRaw refuses pictures narrower than a column: a narrow last one joins its neighbour
    out = np.empty((h, w), np.uint16)

    def job(i: int) -> rawpy.RawPy:
        j = n if i == last - 1 else i + 1
        x, end = i * col, min(j * col, w)
        head = struct.pack(HEADER, sig, lossless, kind, bits, h, (j - i) * col, end - x, col, j - i, lines)
        start = first + sum(sizes[:i])
        r = rawpy.RawPy()
        r.open_buffer(io.BytesIO(b"".join((data[:at], head, pad(struct.pack(f">{j - i}I", *sizes[i:j])),
                                           data[start:start + sum(sizes[i:j])]))))
        out[:, x:end] = r.raw_image
        return r
    return out, list(pool.map(job, range(last)))[0]


def _dng(mosaic: np.ndarray, pattern: np.ndarray, black: int, white: int, xyz_to_cam: np.ndarray) -> bytes:
    """The smallest DNG that LibRaw demosaics exactly like the RAF. The matrix matters: directions are chosen in Lab."""
    h, w = mosaic.shape
    at = 1024
    matrix = np.stack([np.rint(xyz_to_cam * 10000), np.full((3, 3), 10000)], axis=-1)
    tags = [(254, "I", [0]), (256, "I", [w]), (257, "I", [h]), (258, "H", [16]), (259, "H", [1]), (262, "H", [32803]),
            (273, "I", [at]), (277, "H", [1]), (278, "I", [h]), (279, "I", [2 * h * w]), (33421, "H", [6, 6]), (33422, "B", pattern.ravel()),
            (50706, "B", [1, 4, 0, 0]), (50714, "I", [black]), (50717, "I", [white]), (50721, "i", matrix.ravel()), (50778, "H", [21])]
    ifd, extra = struct.pack("<H", len(tags)), b""
    for tag, code, v in tags:
        b = struct.pack(f"<{len(v)}{code}", *(int(x) for x in v))
        count, kind = (len(v) // 2, 10) if code == "i" else (len(v), {"B": 1, "H": 3, "I": 4}[code])
        if len(b) > 4:
            b, extra = struct.pack("<I", 14 + 12 * len(tags) + len(extra)), extra + b
        ifd += struct.pack("<HHI", tag, kind, count) + b.ljust(4, b"\0")
    return (b"II*\0\x08\0\0\0" + ifd + b"\0\0\0\0" + extra).ljust(at, b"\0") + mosaic.astype("<u2").tobytes()


def demosaic(vis: np.ndarray, pattern: np.ndarray, black: np.ndarray, white: int, wb: np.ndarray, xyz_to_cam: np.ndarray,
             pool: Executor) -> np.ndarray:
    """The visible sensor area as uint16 white-balanced camera RGB; 65535 = clipped, in the channel with the largest multiplier.
    Markesteijn, 1 pass: hard to tell from 3 passes at 200 % in under half the time."""
    h, w = vis.shape
    if np.ptp(black):  # a piece has one black level: move the other colours to that of green
        lift = np.tile((black[1] - black).astype(np.int32)[pattern], (h // 6 + 1, w // 6 + 1))
        vis = np.clip(vis + lift[:h, :w], 0, 65535)
    out = np.empty((h, w, 3), np.uint16)
    rows, cols = TILE - 2 * MARGIN, w // 12 * 6

    def job(at: tuple[int, int]) -> None:
        y, x = at
        y1, x1 = min(y + rows, h), min(x + cols, w) if x + 2 * cols <= w else w
        top, left = max(0, min(y - MARGIN, (h - TILE + 5) // 6 * 6)), max(0, x - MARGIN)
        part = vis[top:top + TILE, left:x1 + MARGIN]
        with rawpy.RawPy() as r:
            r.open_buffer(io.BytesIO(_dng(part, pattern, int(black[1]), white, xyz_to_cam)))
            img = r.postprocess(demosaic_algorithm=rawpy.DemosaicAlgorithm.PPG, **linear_params(wb))
        out[y:y1, x:x1] = img[y - top:y1 - top, x - left:x1 - left]
    list(pool.map(job, [(y, x) for y in range(0, h, rows) for x in (0, cols)]))
    return out


def linear_params(wb: np.ndarray) -> dict:
    """LibRaw settings for untouched linear camera RGB."""
    return dict(user_wb=[*map(float, wb), 1.0], output_color=rawpy.ColorSpace.raw, output_bps=16, gamma=(1, 1), no_auto_bright=True,
                adjust_maximum_thr=0.0,  # otherwise LibRaw rescales by the brightest pixel of each photo
                highlight_mode=rawpy.HighlightMode.Ignore, user_flip=0)
