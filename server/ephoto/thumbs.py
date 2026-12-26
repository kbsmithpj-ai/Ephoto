"""Thumbnails on disk.

Unedited photos: from the JPEG inside the RAW file, cached per original (cache/thumbs, safe to delete).
Edited photos: rendered by the browser and uploaded (thumbs/, kept, because only the browser can remake them);
smaller sizes are derived into the cache.
"""
from __future__ import annotations

import io
import os
import shutil
import threading
import time
from contextlib import suppress
from pathlib import Path
from typing import Callable

from PIL import Image

from .backends import Backends
from .catalog import content_key
from .jobs import UserError

SIZES = (256, 512, 1600)
MAX_LARGE_BYTES = 1_500_000_000  # room for the 1600 px files before the oldest are dropped


# ---- files of a cache folder, also used for decoded pixels
Files = list[tuple[float, int, str]]  # time of last use, size, path


def write_file(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{threading.get_ident()}.part")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def files_in(folder: Path) -> Files:
    """Every file below a folder. Removes what a crash left half written."""
    out = []
    for root, _, names in os.walk(folder):
        for p in (os.path.join(root, n) for n in names):
            with suppress(OSError):
                s = os.stat(p)
                if p.endswith(".part") and time.time() - s.st_mtime > 3600:
                    os.unlink(p)
                else:
                    out.append((s.st_mtime, s.st_size, p))
    return out


def total_size(files: Files) -> int:
    return sum(size for _, size, _ in files)


def drop_oldest(files: Files, total: float, room: float) -> float:
    """Deletes files, oldest first, until `total` has come down to `room`. Returns the new total."""
    for _, size, p in sorted(files):
        if total <= room:
            break
        with suppress(OSError):
            os.unlink(p)
            total -= size
    return total


def _shrink(data: bytes, size: int) -> bytes:
    with Image.open(io.BytesIO(data)) as im:
        if max(im.size) <= size:
            return data
        icc = im.info.get("icc_profile")
        im.draft("RGB", (size * 2, size * 2))
        im = im.convert("RGB")
        im.thumbnail((size, size), Image.Resampling.LANCZOS)
        out = io.BytesIO()
        im.save(out, "JPEG", quality=86, icc_profile=icc)
        return out.getvalue()


class Thumbs:
    def __init__(self, home: Path, backends: Backends):
        self.rendered_dir = home / "thumbs"
        self.cache_dir = home / "cache" / "thumbs"
        self._b = backends
        self._locks = [threading.Lock() for _ in range(64)]

    def _lock(self, key: str) -> threading.Lock:
        return self._locks[int(key[:8], 16) % 64]

    def _kept(self, f: Path, key: str, make: Callable[[], bytes]) -> bytes:
        """The file f, made first if it isn't there yet."""
        with suppress(OSError):
            return f.read_bytes()
        with self._lock(key):
            if f.exists():
                return f.read_bytes()
            data = make()
            write_file(f, data)
            return data

    # ---- unedited
    def original(self, path: str, key: str, size: int) -> bytes:
        def cached(s: int) -> Path:
            return self.cache_dir / key[:2] / f"{key}-{s}.jpg"

        def make() -> bytes:
            for bigger in SIZES:
                if bigger > size and cached(bigger).exists():
                    return _shrink(cached(bigger).read_bytes(), size)
            return self._b.raw.embedded_jpeg(path, size)
        return self._kept(cached(size), key, make)

    def warm(self, path: str, size: int, mtime_ns: int) -> None:
        """Makes the grid sizes at import time, so the photo has its picture the moment it appears."""
        key = content_key(path, size, mtime_ns)
        self.original(path, key, 512)
        self.original(path, key, 256)

    # ---- edited
    def _rendered(self, photo_id: str) -> Path:
        return self.rendered_dir / photo_id[:2] / f"{photo_id}.jpg"

    def put_rendered(self, photo_id: str, data: bytes) -> None:
        try:
            with Image.open(io.BytesIO(data)) as im:
                if im.format != "JPEG":
                    raise ValueError
                im.load()
        except Exception as e:
            raise UserError("That thumbnail isn’t a JPEG picture.") from e
        with self._lock(photo_id):
            write_file(self._rendered(photo_id), data)
            self._drop_derived(photo_id)

    def rendered(self, photo_id: str, rev: int, size: int) -> bytes | None:
        def make() -> bytes:
            return _shrink(self._rendered(photo_id).read_bytes(), size)
        try:
            if size > 1024:  # as large as the render itself: not worth a second copy
                with self._lock(photo_id):
                    return make()
            return self._kept(self.cache_dir / "edited" / photo_id[:2] / f"{photo_id}-{rev}-{size}.jpg", photo_id, make)
        except FileNotFoundError:
            return None

    def _drop_derived(self, photo_id: str) -> None:
        for f in (self.cache_dir / "edited" / photo_id[:2]).glob(f"{photo_id}-*.jpg"):
            f.unlink(missing_ok=True)

    def drop_rendered(self, photo_id: str) -> None:
        with self._lock(photo_id):
            self._rendered(photo_id).unlink(missing_ok=True)
            self._drop_derived(photo_id)

    def copy_rendered(self, src_id: str, dst_id: str) -> None:
        with suppress(FileNotFoundError):
            write_file(self._rendered(dst_id), self._rendered(src_id).read_bytes())

    # ---- upkeep
    def cache_bytes(self) -> int:
        return total_size(files_in(self.cache_dir))

    def prune(self) -> None:
        large = [f for f in files_in(self.cache_dir) if f[2].endswith("-1600.jpg")]
        drop_oldest(large, total_size(large), MAX_LARGE_BYTES)

    def clear(self) -> None:
        shutil.rmtree(self.cache_dir, ignore_errors=True)
