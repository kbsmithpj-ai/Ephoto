"""Decoded-pixel cache: memory LRU bounded by bytes, disk store bounded by bytes, single-flight computation."""
from __future__ import annotations

import json
import math
import os
import queue
import re
import threading
from collections import OrderedDict
from concurrent.futures import Future
from contextlib import suppress
from pathlib import Path
from typing import Any, Callable

import numpy as np

from .thumbs import drop_oldest, files_in, total_size, write_file

MB = 1024 * 1024
_NAME = re.compile(r"-(\d+)x(\d+)\.f16$")


def _env_mb(name: str, default: int) -> int:
    try:
        return max(0, int(float(os.environ[name]) * MB))
    except (KeyError, ValueError):
        return default * MB


def cache_dir() -> Path:
    """Looked up on every use, because the app sets EPHOTO_HOME after import."""
    return Path(os.environ.get("EPHOTO_HOME") or Path.home() / "Ephoto").expanduser() / "cache" / "pixels"


class PixelCache:
    """Arrays are HxWx3 float16 and read-only. `key` must be filename-safe."""

    def __init__(self, memory_bytes: int | None = None, disk_bytes: int | None = None):
        self.memory_limit = _env_mb("EPHOTO_MEMORY_MB", 1200) if memory_bytes is None else memory_bytes
        self.disk_limit = _env_mb("EPHOTO_DISK_CACHE_MB", 12000) if disk_bytes is None else disk_bytes
        self._mem: OrderedDict[str, np.ndarray] = OrderedDict()
        self._json: dict[str, dict] = {}
        self._lock = threading.Lock()
        self._flight: dict[str, Future] = {}
        self._disk_total: float | None = None
        self._disk_lock = threading.Lock()
        self._epoch = 0  # goes up when the cache is cleared
        self._writes: queue.Queue[tuple[str, np.ndarray, int]] = queue.Queue()
        threading.Thread(target=self._write_loop, name="pixel-writer", daemon=True).start()

    # ---- memory
    def peek(self, key: str) -> np.ndarray | None:
        with self._lock:
            if key in self._mem:
                self._mem.move_to_end(key)
            return self._mem.get(key)

    def _memory_bytes(self) -> int:
        return sum(a.nbytes for a in self._mem.values())

    # ---- single flight
    def once(self, key: str, fn: Callable[[], Any]) -> Any:
        """Runs fn once even when several threads ask for the same key at the same time; all get its result or error."""
        mine: Future = Future()
        with self._lock:
            fut = self._flight.setdefault(key, mine)
        if fut is mine:
            try:
                tell, r = fut.set_result, fn()
            except BaseException as e:
                tell, r = fut.set_exception, e
            with self._lock:
                self._flight.pop(key, None)
            tell(r)
        return fut.result()

    def get(self, key: str, make: Callable[[], np.ndarray], store: bool = True) -> np.ndarray:
        a = self.peek(key)
        if a is not None:
            return a

        def work() -> np.ndarray:
            b = self.peek(key)
            if b is not None:
                return b
            b = self._read(key) if store else None
            if b is None:
                b = make()
                if store:
                    self._write_later(key, b)
            b.flags.writeable = False
            with self._lock:
                self._mem[key] = b
                while self._memory_bytes() > self.memory_limit and len(self._mem) > 1:
                    self._mem.popitem(last=False)
            return b
        return self.once(key, work)

    def has(self, key: str) -> bool:
        return self.peek(key) is not None or self._find(key) is not None

    # ---- disk
    def _find(self, key: str) -> Path | None:
        return next((cache_dir() / key[:2]).glob(f"{key}-*.f16"), None)

    def _read(self, key: str) -> np.ndarray | None:
        p = self._find(key)
        g = p and _NAME.search(p.name)
        if g:
            w, h = map(int, g.groups())
            with suppress(OSError, ValueError):  # unreadable or cut short: the photo is decoded again, which replaces the file
                a = np.fromfile(p, np.float16).reshape(h, w, 3)
                os.utime(p)
                return a
        return None

    def _write_later(self, key: str, a: np.ndarray) -> None:
        if self.disk_limit <= 0:
            return
        self._writes.put((key, a, self._epoch))
        while self._writes.qsize() > 8:  # a slow disk must not hold on to memory
            with suppress(queue.Empty):
                self._writes.get_nowait()
                self._writes.task_done()

    def _write_loop(self) -> None:
        while True:
            item = self._writes.get()
            with suppress(OSError):  # full or read-only disk: the cache is optional
                self._write(*item)
            del item
            self._writes.task_done()

    def _write(self, key: str, a: np.ndarray, epoch: int) -> None:
        if epoch != self._epoch:  # cleared while it waited: don't keep the disk busy for nothing
            return
        d = cache_dir() / key[:2]
        d.mkdir(parents=True, exist_ok=True)
        p = d / f"{key}-{a.shape[1]}x{a.shape[0]}.f16"
        tmp = p.with_suffix(f".{os.getpid()}.part")
        try:
            a.tofile(tmp)
            with self._disk_lock:
                if epoch != self._epoch:
                    return
                os.replace(tmp, p)
                if self._disk_total is not None:
                    self._disk_total += a.nbytes
        finally:
            tmp.unlink(missing_ok=True)
        if self.disk_bytes() > self.disk_limit:
            with self._disk_lock:
                files = files_in(cache_dir())
                pixels = [f for f in files if f[2].endswith(".f16")]
                self._disk_total = drop_oldest(pixels, total_size(files), self.disk_limit * 0.9)

    def flush(self) -> None:
        """Waits until pending disk writes are done."""
        self._writes.join()

    def disk_bytes(self) -> float:
        with self._disk_lock:
            if self._disk_total is None:
                self._disk_total = total_size(files_in(cache_dir()))
            return self._disk_total

    # ---- small JSON facts that belong to a file
    def read_json(self, key: str) -> dict | None:
        """Shared: copy it before changing it."""
        if key not in self._json:
            if len(self._json) > 5000:
                self._json.clear()
            with suppress(OSError, ValueError):
                self._json[key] = json.loads((cache_dir() / key[:2] / f"{key}.json").read_text("utf-8"))
        return self._json.get(key)

    def write_json(self, key: str, value: dict) -> None:
        self._json[key] = value
        if self.disk_limit > 0:
            with suppress(OSError):
                write_file(cache_dir() / key[:2] / f"{key}.json", json.dumps(value).encode())

    # ---- upkeep
    def stats(self) -> dict:
        with self._lock:
            mem, n = self._memory_bytes(), len(self._mem)
        return {"cacheBytes": self.disk_bytes(), "cacheLimitBytes": self.disk_limit,
                "memoryBytes": mem, "memoryLimitBytes": self.memory_limit, "memoryItems": n}

    def clear(self) -> None:
        self._json.clear()
        with self._lock:
            self._mem.clear()
        with self._disk_lock:
            self._epoch += 1
            drop_oldest(files_in(cache_dir()), math.inf, 0)
            self._disk_total = None
