"""Decoded-pixel cache: memory LRU bounded by bytes, disk store bounded by bytes, single-flight computation."""
from __future__ import annotations

import json
import os
import re
import threading
import time
from collections import OrderedDict
from concurrent.futures import Future
from pathlib import Path
from typing import Any, Callable

import numpy as np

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
        self._mem_bytes = 0
        self._lock = threading.Lock()
        self._flight: dict[str, Future] = {}
        self._disk_total: int | None = None
        self._disk_lock = threading.Lock()
        self._writes: OrderedDict[str, np.ndarray] = OrderedDict()
        self._write_wake = threading.Condition()
        self._writer: threading.Thread | None = None
        self._writing = False
        self._epoch = 0

    # ---- memory
    def peek(self, key: str) -> np.ndarray | None:
        with self._lock:
            a = self._mem.get(key)
            if a is not None:
                self._mem.move_to_end(key)
            return a

    def _remember(self, key: str, a: np.ndarray) -> None:
        with self._lock:
            old = self._mem.pop(key, None)
            if old is not None:
                self._mem_bytes -= old.nbytes
            self._mem[key] = a
            self._mem_bytes += a.nbytes
            while self._mem_bytes > self.memory_limit and len(self._mem) > 1:
                _, gone = self._mem.popitem(last=False)
                self._mem_bytes -= gone.nbytes

    # ---- single flight
    def once(self, key: str, fn: Callable[[], Any]) -> Any:
        """Runs fn once even when several threads ask for the same key at the same time; all get its result or error."""
        with self._lock:
            fut = self._flight.get(key)
            mine = fut is None
            if mine:
                fut = self._flight[key] = Future()
        if not mine:
            return fut.result()
        try:
            r = fn()
        except BaseException as e:
            with self._lock:
                self._flight.pop(key, None)
            fut.set_exception(e)
            raise
        with self._lock:
            self._flight.pop(key, None)
        fut.set_result(r)
        return r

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
                b.flags.writeable = False
                if store:
                    self._write_later(key, b)
            self._remember(key, b)
            return b
        return self.once(key, work)

    def has(self, key: str) -> bool:
        return self.peek(key) is not None or self._find(key) is not None

    # ---- disk
    def _find(self, key: str) -> Path | None:
        d = cache_dir() / key[:2]
        try:
            with os.scandir(d) as it:
                for e in it:
                    if e.name.startswith(key + "-") and e.name.endswith(".f16"):
                        return Path(e.path)
        except OSError:
            pass
        return None

    def _read(self, key: str) -> np.ndarray | None:
        p = self._find(key)
        g = p and _NAME.search(p.name)
        if not g:
            return None
        w, h = int(g.group(1)), int(g.group(2))
        try:
            a = np.fromfile(p, np.float16)
            if a.size != w * h * 3:
                p.unlink(missing_ok=True)
                return None
            os.utime(p)
        except OSError:
            return None
        a = a.reshape(h, w, 3)
        a.flags.writeable = False
        return a

    def _write_later(self, key: str, a: np.ndarray) -> None:
        if self.disk_limit <= 0:
            return
        with self._write_wake:
            self._writes[key] = a
            while len(self._writes) > 8:  # a slow disk must not hold on to memory
                self._writes.popitem(last=False)
            if self._writer is None:
                self._writer = threading.Thread(target=self._write_loop, name="pixel-writer", daemon=True)
                self._writer.start()
            self._write_wake.notify()

    def _write_loop(self) -> None:
        while True:
            with self._write_wake:
                while not self._writes:
                    self._writing = False
                    self._write_wake.notify_all()
                    self._write_wake.wait()
                key, a = self._writes.popitem(last=False)
                self._writing = True
                epoch = self._epoch
            try:
                self._write(key, a, epoch)
            except OSError:
                pass  # full or read-only disk: the cache is optional
            del a

    def _write(self, key: str, a: np.ndarray, epoch: int) -> None:
        d = cache_dir() / key[:2]
        d.mkdir(parents=True, exist_ok=True)
        p = d / f"{key}-{a.shape[1]}x{a.shape[0]}.f16"
        tmp = p.with_suffix(f".{os.getpid()}.part")
        try:
            with open(tmp, "wb") as f:
                f.write(memoryview(np.ascontiguousarray(a)).cast("B"))
            with self._disk_lock:
                if epoch != self._epoch:
                    tmp.unlink(missing_ok=True)
                    return
                os.replace(tmp, p)
                if self._disk_total is not None:
                    self._disk_total += a.nbytes
        except OSError:
            tmp.unlink(missing_ok=True)
            raise
        if self.disk_bytes() > self.disk_limit:
            self._prune()

    def flush(self, timeout: float = 30) -> None:
        """Waits until pending disk writes are done."""
        end = time.monotonic() + timeout
        with self._write_wake:
            while (self._writes or self._writing) and time.monotonic() < end:
                self._write_wake.wait(0.05)

    @staticmethod
    def _files() -> list[tuple[float, int, str]]:
        out = []
        for root, _, names in os.walk(cache_dir()):
            for n in names:
                p = os.path.join(root, n)
                try:
                    s = os.stat(p)
                except OSError:
                    continue
                if n.endswith(".part") and time.time() - s.st_mtime > 3600:
                    Path(p).unlink(missing_ok=True)
                    continue
                out.append((s.st_mtime, s.st_size, p))
        return out

    def disk_bytes(self) -> int:
        with self._disk_lock:
            if self._disk_total is None:
                self._disk_total = sum(s for _, s, _ in self._files())
            return self._disk_total

    def _prune(self) -> None:
        with self._disk_lock:
            files = sorted(self._files())
            total = sum(s for _, s, _ in files)
            for _, size, p in files:  # oldest use first, down to 90 %
                if total <= self.disk_limit * 0.9:
                    break
                if not p.endswith(".f16"):
                    continue
                try:
                    os.unlink(p)
                    total -= size
                except OSError:
                    pass
            self._disk_total = total

    # ---- small JSON facts that belong to a file
    def read_json(self, key: str) -> dict | None:
        try:
            return json.loads((cache_dir() / key[:2] / f"{key}.json").read_text("utf-8"))
        except (OSError, ValueError):
            return None

    def write_json(self, key: str, value: dict) -> None:
        if self.disk_limit <= 0:
            return
        try:
            d = cache_dir() / key[:2]
            d.mkdir(parents=True, exist_ok=True)
            tmp = d / f"{key}.{threading.get_ident()}.part"
            tmp.write_text(json.dumps(value), "utf-8")
            os.replace(tmp, d / f"{key}.json")
        except OSError:
            pass

    # ---- upkeep
    def stats(self) -> dict:
        with self._lock:
            mem, n = self._mem_bytes, len(self._mem)
        return {"cacheBytes": self.disk_bytes(), "cacheLimitBytes": self.disk_limit,
                "memoryBytes": mem, "memoryLimitBytes": self.memory_limit, "memoryItems": n}

    def clear(self) -> None:
        with self._write_wake:
            self._writes.clear()
            self._epoch += 1
        with self._lock:
            self._mem.clear()
            self._mem_bytes = 0
        with self._disk_lock:
            for _, _, p in self._files():
                try:
                    os.unlink(p)
                except OSError:
                    pass
            self._disk_total = None
