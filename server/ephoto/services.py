"""Everything the routes share: catalog, jobs, caches, worker pools, and the housekeeping thread."""
from __future__ import annotations

import logging
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Callable

from .backends import Backends
from .catalog import Catalog
from .fsbrowse import friendly_os_error
from .importer import Importer
from .jobs import EventBus, JobManager, UserError
from .thumbs import Thumbs

log = logging.getLogger("ephoto")
CPUS = os.cpu_count() or 4


class Services:
    def __init__(self, home: str | os.PathLike, backends: Backends | None = None):
        self.home = Path(home).expanduser().resolve()
        self.home.mkdir(parents=True, exist_ok=True)
        for d in ("cache", "models", "luts", "backups", "Uploads"):
            (self.home / d).mkdir(exist_ok=True)
        self.backends = backends or Backends()
        self.catalog = Catalog(self.home / "catalog.db")
        self.bus = EventBus()
        self.jobs = JobManager(self.bus)
        self.thumbs = Thumbs(self.home, self.backends)
        self.importer = Importer(self.catalog, self.thumbs, self.backends, self.bus.publish)
        # full-size decodes get their own line, so they never hold up previews, and previews never hold up the grid
        self.full_pool = ThreadPoolExecutor(2, "full")
        self.work_pool = ThreadPoolExecutor(max(3, min(6, CPUS - 1)), "work")
        self.thumb_pool = ThreadPoolExecutor(max(2, min(6, CPUS)), "thumb")
        self._stop = threading.Event()
        self._keeper = threading.Thread(target=self._housekeeping, name="housekeeping", daemon=True)

    # ---- lifecycle
    def start(self) -> None:
        self._keeper.start()

    def stop(self) -> None:
        self._stop.set()
        self.bus.close()
        self.jobs.shutdown()
        for p in (self.full_pool, self.work_pool, self.thumb_pool):
            p.shutdown(wait=False, cancel_futures=True)
        if self._keeper.is_alive():
            self._keeper.join(5)
        self.catalog.close()

    def apply_cache_limit(self) -> None:
        """The person’s own cache size (setting cacheLimitGb), if they chose one."""
        n = self.catalog.settings().get("cacheLimitGb")
        if isinstance(n, (int, float)) and n > 0:
            self.backends.raw.set_limits(disk_bytes=int(n * 1e9))

    def _housekeeping(self) -> None:
        last_prune = 0.0
        try:
            self.apply_cache_limit()
        except Exception:
            log.exception("could not load the imaging library")
        while not self._stop.is_set():
            steps = [self.catalog.backup, self.check_missing]
            if time.monotonic() - last_prune > 3600:
                last_prune = time.monotonic()
                steps.append(self.thumbs.prune)
            for step in steps:
                try:
                    step()
                except Exception:
                    if not self._stop.is_set():
                        log.exception("housekeeping")
            self._stop.wait(30)

    def check_missing(self) -> None:
        """Notices originals that went away or came back (a drive unplugged, a folder renamed)."""
        by_folder: dict[str, list[dict]] = {}
        for p in self.catalog.photos():
            by_folder.setdefault(p["folder"], []).append(p)
        change: dict[str, bool] = {}
        for folder, ps in by_folder.items():
            if self._stop.is_set():
                return
            try:
                with os.scandir(folder) as it:
                    here = {e.name for e in it}
            except OSError:
                here = set()
            for p in ps:
                gone = not (p["fileName"] in here and os.path.dirname(p["path"]) == folder) and not os.path.exists(p["path"])
                if gone != p["missing"]:
                    change[p["id"]] = gone
        self.importer.announce(self.catalog.set_missing(change))

    # ---- originals
    def source(self, photo_id: str) -> dict:
        """A photo whose original is there to be read, and still holds the same picture."""
        p = self.catalog.photo(photo_id)
        try:
            st = os.stat(p["path"])
        except OSError as e:
            if not p["missing"]:
                self.importer.announce(self.catalog.set_missing({photo_id: True}))
            raise friendly_os_error(e, p["path"]) from e
        try:
            changed = self.importer.refresh(p, st)
        except Exception:  # unreadable: opening it explains why
            changed = []
        if changed is None:
            raise UserError(f"A different photo is now stored as {p['fileName']}. Your edits are kept; use “Find original file…” if you still have this one, and import the folder to add the new one.", 409)
        self.importer.announce(changed)
        return self.catalog.photo(photo_id)

    def attempt(self, photo: dict, what: str, fn: Callable[..., Any], *args: Any) -> Any:
        """Runs imaging code; anything it throws becomes a sentence naming the photo."""
        try:
            return fn(*args)
        except UserError:
            raise
        except FileNotFoundError as e:
            raise friendly_os_error(e, photo["path"]) from e
        except MemoryError as e:
            raise UserError(f"There wasn’t enough memory to {what} {photo['fileName']}. Close some other apps and try again.", 507) from e
        except Exception as e:
            log.exception("could not %s %s", what, photo["path"])
            raise UserError(f"Ephoto couldn’t {what} {photo['fileName']}. The file may be damaged or only partly copied. ({e})", 422) from e
