"""Bringing photos in. Originals are only ever read: 'add' references them where they are, 'copy' makes verified copies."""
from __future__ import annotations

import datetime as dt
import errno
import hashlib
import logging
import os
import re
import shutil
import threading
import time
from collections import Counter, deque
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from .backends import Backends
from .catalog import Catalog, new_id, now_iso, path_key
from .fsbrowse import friendly_os_error, is_browsable_dir, pair_up
from .jobs import Job, JobCancelled, UserError
from .thumbs import Thumbs

log = logging.getLogger("ephoto")
WORKERS = max(2, min(4, os.cpu_count() or 2))
_SAMPLE = 1 << 16
_COPY_CHUNK = 1 << 22
META_TEXT = ("camera", "lens", "shutter", "filmSimulation")


def quick_hash(path: str, size: int) -> str:
    """Identifies content cheaply: size + first, middle and last 64 KB (a RAW file differs in all three)."""
    h = hashlib.sha1(str(size).encode())
    with open(path, "rb") as f:
        for at in sorted({0, max(0, size // 2 - _SAMPLE // 2), max(0, size - _SAMPLE)}):
            f.seek(at)
            h.update(f.read(_SAMPLE))
    return h.hexdigest()


def photo_record(raw: Any, path: str) -> dict:
    """read_meta() output as catalog fields, with every type made safe for JSON and SQLite."""
    m = raw.read_meta(path)

    def num(k: str, kind: type) -> Any:
        try:
            return None if m.get(k) is None else kind(m[k])
        except (TypeError, ValueError):
            return None
    rec: dict[str, Any] = {"path": path, "width": num("width", int) or 0, "height": num("height", int) or 0, "isRaw": bool(m.get("isRaw")),
                           "takenAt": str(m["takenAt"]) if m.get("takenAt") else None, "iso": num("iso", int),
                           "aperture": num("aperture", float), "focal": num("focal", float),
                           "rating": min(5, max(0, num("rating", int) or 0))}
    rec |= {k: str(m[k]) if m.get(k) else None for k in META_TEXT}
    rec |= {k: str(m.get(k) or "") for k in ("title", "caption", "copyright")}
    rec["keywords"] = [str(k) for k in m.get("keywords") or []]
    if not rec["width"] or not rec["height"]:
        raise ValueError("no picture size")
    return rec


def is_other_photo(old: dict, rec: dict) -> bool:
    """The file at a known path has new content. Is it another photo (a card that was formatted, numbering that started over),
    rather than the same one saved again by some other program?"""
    if (old["takenAt"], old["camera"]) != (rec["takenAt"], rec["camera"]):
        return True
    return rec["isRaw"] and (not rec["takenAt"] or (old["width"], old["height"]) != (rec["width"], rec["height"]))


@dataclass
class Scan:
    files: list[tuple[str, str | None]]  # (path, camera JPEG beside it)
    exports_skipped: int = 0


def scan(paths: list[str], recursive: bool, backends: Backends, job: Job | None = None) -> Scan:
    exts = backends.exts()
    out, seen, result = [], set(), Scan([])

    def take(folder: str, names: list[str]) -> None:
        photos, sib = pair_up(names, *exts)
        for n in sorted(photos, key=str.casefold):
            p = os.path.join(folder, n)
            if path_key(p) not in seen:
                seen.add(path_key(p))
                out.append((p, os.path.join(folder, sib[n]) if n in sib else None))

    def walk(folder: str, top: bool) -> None:
        if job:
            job.check()
        names, dirs = [], []
        try:
            with os.scandir(folder) as it:
                for e in it:
                    try:
                        if e.is_dir(follow_symlinks=False):
                            dirs.append(e.name)
                        elif e.is_file():
                            names.append(e.name)
                    except OSError:
                        pass
        except OSError as e:
            if top:
                raise friendly_os_error(e, folder) from e
            log.warning("skipped folder %s: %s", folder, e)
            return
        take(folder, names)
        if job:
            job.update(message=f"Looking for photos… {len(out)} found")
        if recursive:
            for d in sorted(dirs, key=str.casefold):
                if not is_browsable_dir(d):
                    continue
                if d == "Exports" and names:  # Ephoto's own output beside the originals
                    result.exports_skipped += 1
                    continue
                walk(os.path.join(folder, d), False)

    loose: dict[str, list[str]] = {}
    for p in paths:
        p = os.path.abspath(os.path.expanduser(p))
        if os.path.isdir(p):
            walk(p, True)
        elif os.path.isfile(p):
            loose.setdefault(os.path.dirname(p), []).append(os.path.basename(p))
        else:
            raise friendly_os_error(FileNotFoundError(), p)
    for folder, names in loose.items():
        take(folder, names)
    result.files = out
    return result


# ---- verified copy
def _digest(path: str) -> str:
    h = hashlib.blake2b(digest_size=20)
    with open(path, "rb") as f:
        while chunk := f.read(_COPY_CHUNK):
            h.update(chunk)
    return h.hexdigest()


def place_without_overwriting(tmp: Path, final: Path) -> bool:
    """Atomically gives tmp its final name. False when that name is taken."""
    try:
        os.link(tmp, final)
    except FileExistsError:
        return False
    except OSError:  # exFAT and some network drives have no hard links: claim the name first
        try:
            os.close(os.open(final, os.O_CREAT | os.O_EXCL | os.O_WRONLY))
        except FileExistsError:
            return False
        try:
            os.replace(tmp, final)
        except OSError:
            final.unlink(missing_ok=True)
            raise
        return True
    tmp.unlink()
    return True


def verified_copy(src: str, folder: Path, name: str, cancelled: Callable[[], bool] = lambda: False) -> tuple[str, bool]:
    """Copies src into folder and reads the copy back to compare. Never replaces a file: an identical one already there is
    reused, a different one makes the copy 'name-1'. Returns (path, True if a new file was written)."""
    folder.mkdir(parents=True, exist_ok=True)
    tmp = folder / f".{new_id()}.ephoto-part"
    h = hashlib.blake2b(digest_size=20)
    try:
        with open(src, "rb") as i, open(tmp, "wb") as o:
            while chunk := i.read(_COPY_CHUNK):
                if cancelled():
                    raise JobCancelled()
                h.update(chunk)
                o.write(chunk)
            o.flush()
            os.fsync(o.fileno())
            if hasattr(os, "posix_fadvise"):  # so that checking reads the disk, not memory
                os.posix_fadvise(o.fileno(), 0, 0, os.POSIX_FADV_DONTNEED)
        want = h.hexdigest()
        if _digest(str(tmp)) != want:
            raise UserError(f"{name} didn’t copy correctly. Check the card and the destination drive.", 500)
        try:
            shutil.copystat(src, tmp)
            os.chmod(tmp, 0o644)  # cards often present files as read-only or executable
        except OSError:
            pass
        stem, ext = os.path.splitext(name)
        for n in range(10_000):
            final = folder / (f"{stem}-{n}{ext}" if n else name)
            if final.exists():
                if final.stat().st_size == tmp.stat().st_size and _digest(str(final)) == want:
                    return str(final), False
                continue
            if place_without_overwriting(tmp, final):
                return str(final), True
        raise UserError(f"There are too many files called {name} in {folder}.", 409)
    finally:
        tmp.unlink(missing_ok=True)


def dated_folder(dest: Path, taken: str | None, mtime: float) -> Path:
    m = re.match(r"(\d{4})-(\d\d)-(\d\d)", taken or "")
    day = f"{m[1]}-{m[2]}-{m[3]}" if m and m[1] != "0000" else dt.date.fromtimestamp(mtime).isoformat()
    return dest / day[:4] / day


def plural(n: int, one: str, many: str | None = None) -> str:
    return f"{n:,} {one if n == 1 else many or one + 's'}"


class Importer:
    def __init__(self, catalog: Catalog, thumbs: Thumbs, backends: Backends, publish: Callable[[dict], None]):
        self.catalog, self.thumbs, self.backends, self.publish = catalog, thumbs, backends, publish

    # ---- one file
    def _known(self, path: str, st: os.stat_result) -> list[dict] | None:
        """The catalog already has this path: refresh it if the file was changed or has come back. None when the path is new,
        or now holds a different photo; the old one then stays in the library as missing, with its edits."""
        p = self.catalog.find_path(path)
        if p is None:
            return None
        priv = self.catalog.private(p["id"])
        if p["missing"] or (priv["size"], priv["mtime_ns"]) != (st.st_size, st.st_mtime_ns):
            h, size = quick_hash(path, st.st_size), {}
            if h != priv["content_hash"]:
                rec = photo_record(self.backends.raw, path)
                if priv["content_hash"] and is_other_photo(p, rec):
                    self.publish({"type": "photos", "photos": self.catalog.retire(p["id"])})
                    return None
                size = {"width": rec["width"], "height": rec["height"]}
            return self.catalog.relink(p["id"], p["path"], size=st.st_size, mtime_ns=st.st_mtime_ns, content_hash=h, **size)
        return []

    def bring_in(self, path: str, sibling: str | None, mode: str, dest: Path | None, claimed: set, lock: Any, job: Job) -> tuple[str, Any]:
        """('new', (record, private)) | ('known' | 'moved', changed photos) | ('failed', reason)"""
        job.check()
        try:
            path.encode("utf-8")
            st = os.stat(path)
            known = self._known(path, st)
            if known is not None and mode != "copy":
                return "known", known
            h = quick_hash(path, st.st_size)
            same = self.catalog.find_hash(h)
            # copying a file the library so far only points to (say, on the card): the copy takes over, edits and all
            lost = next((p for p in same if p["missing"] or path_key(p["path"]) == path_key(path) or not os.path.exists(p["path"])), None)
            with lock:
                if lost and lost["id"] in claimed:
                    lost = None
                if lost:
                    claimed.add(lost["id"])
                elif mode == "copy":
                    if same or h in claimed:
                        return "known", []
                    claimed.add(h)
            rec = photo_record(self.backends.raw, path)
            target = path
            if mode == "copy" and dest is not None:
                target, _ = verified_copy(path, dated_folder(dest, rec["takenAt"], st.st_mtime), os.path.basename(path), lambda: job.cancelled)
                st = os.stat(target)
                if (known := self._known(target, st)) is not None:
                    return "known", known
            self.thumbs.warm(target, st.st_size, st.st_mtime_ns)
            if lost:  # the file was moved: keep its edits
                return "moved", self.catalog.relink(lost["id"], target, size=st.st_size, mtime_ns=st.st_mtime_ns, content_hash=h)
            rec["path"] = target
            return "new", (rec, {"size": st.st_size, "mtime_ns": st.st_mtime_ns, "content_hash": h, "sibling": sibling})
        except JobCancelled:
            raise
        except UserError as e:
            return "failed", str(e)
        except OSError as e:
            if e.errno == errno.ENOSPC:
                raise UserError("The destination drive is full. Photos copied so far are in the library.") from e
            return "failed", str(friendly_os_error(e, path)) if e.errno else "not a readable photo"
        except UnicodeEncodeError:
            return "failed", "its name can’t be read"
        except Exception as e:
            log.warning("could not import %s: %s", path, e)
            return "failed", "not a readable photo"

    # ---- the job
    def run(self, job: Job, paths: list[str], recursive: bool, mode: str, dest: str | None, keywords: list[str], copyright: str) -> None:
        found = scan(paths, recursive, self.backends, job)
        files = found.files
        job.update(total=len(files), message="", force=True)
        dest_dir = Path(os.path.abspath(os.path.expanduser(dest))) if mode == "copy" and dest else None
        if dest_dir is not None and files:
            self._check_room(dest_dir, files)
        import_id, claimed, lock = new_id(), set(), threading.Lock()
        job.extra["importId"] = import_id
        n, failures, siblings, done = Counter(), [], 0, 0
        batch: list[tuple[dict, dict]] = []
        last_flush = time.monotonic()

        def take(new: tuple[dict, dict]) -> None:
            rec = new[0]
            rec.update(importId=import_id, importedAt=now_iso(), keywords=list(dict.fromkeys([*rec["keywords"], *keywords])))
            if copyright:
                rec["copyright"] = copyright
            batch.append(new)

        def flush() -> None:
            nonlocal last_flush
            last_flush = time.monotonic()
            if batch:
                added = self.catalog.add_photos(batch)
                batch.clear()
                n["added"] += len(added)
                self.publish({"type": "photos", "photos": added})

        pool = ThreadPoolExecutor(WORKERS, thread_name_prefix="import")
        queue: deque[tuple[str, str | None, Future]] = deque()
        todo = iter(files)
        try:
            while True:
                while len(queue) < WORKERS * 3 and (nxt := next(todo, None)) is not None:
                    queue.append((*nxt, pool.submit(self.bring_in, *nxt, mode, dest_dir, claimed, lock, job)))
                if not queue:
                    break
                path, sib, fut = queue.popleft()
                what, val = fut.result()
                done += 1
                siblings += sib is not None and what != "failed"
                if what == "new":
                    take(val)
                elif what in ("known", "moved"):
                    n[what] += 1
                    if val:
                        self.publish({"type": "photos", "photos": val})
                else:
                    failures.append((os.path.basename(path), val))
                if len(batch) >= 50 or batch and time.monotonic() - last_flush > 0.3:
                    flush()
                job.update(done=done, message=os.path.basename(path))
        finally:
            for *_, f in queue:
                f.cancel()
            pool.shutdown(wait=True, cancel_futures=True)
            # files finished while we were stopping are already on disk: keep them
            for _, _, f in queue:
                if f.done() and not f.cancelled() and f.exception() is None and f.result()[0] == "new":
                    take(f.result()[1])
            flush()
            job.message = self._summary(job, len(files), n, siblings, failures, found, mode)

    @staticmethod
    def _summary(job: Job, total: int, n: Counter, siblings: int, failures: list, found: Scan, mode: str) -> str:
        if not total:
            return "No photos found there."
        out = [f"Added {plural(n['added'], 'photo')}." if n["added"] or not (n["known"] or n["moved"]) else "No new photos."]
        if n["known"]:
            out.append(f"{plural(n['known'], 'was', 'were')} already in the library.")
        if n["moved"]:
            out.append(f"{plural(n['moved'], 'photo')} already in the library now {'uses' if n['moved'] == 1 else 'use'} the {'new copy' if n['moved'] == 1 else 'new copies'}."
                       if mode == "copy" else f"Found {plural(n['moved'], 'photo')} again that had moved; the edits are kept.")
        if siblings:
            left = " and stayed where {} not copied".format("it was," if siblings == 1 else "they were,") if mode == "copy" else ""
            out.append(f"1 camera JPEG goes with its RAW photo{left}." if siblings == 1 else f"{siblings:,} camera JPEGs go with their RAW photos{left}.")
        if found.exports_skipped:
            out.append("Skipped the Exports folder." if found.exports_skipped == 1 else f"Skipped {found.exports_skipped} Exports folders.")
        if failures:
            shown = "; ".join(f"{name} ({why.rstrip('.')})" for name, why in failures[:3])
            more = f" and {len(failures) - 3} more" if len(failures) > 3 else ""
            out.append(f"{plural(len(failures), 'file')} couldn’t be imported: {shown}{more}.")
        return " ".join(out)

    @staticmethod
    def _check_room(dest: Path, files: list[tuple[str, str | None]]) -> None:
        try:
            dest.mkdir(parents=True, exist_ok=True)
        except OSError as e:
            raise friendly_os_error(e, str(dest)) from e
        if not os.access(dest, os.W_OK):
            raise UserError(f"Ephoto can’t write to “{dest}”. Choose another folder.")
        need = 0
        for p, _ in files:
            try:
                need += os.path.getsize(p)
            except OSError:
                pass
        free = shutil.disk_usage(dest).free
        if need > free:
            raise UserError(f"Not enough room in “{dest}”: these photos need {need / 1e9:.1f} GB and {free / 1e9:.1f} GB is free. Nothing was copied.")

    # ---- a file dropped onto the window
    def adopt_upload(self, tmp: Path, name: str, import_id: str) -> dict:
        """Files an uploaded photo into Uploads/ and adds it. tmp is moved or removed."""
        try:
            size = tmp.stat().st_size
            h = quick_hash(str(tmp), size)
            for p in self.catalog.find_hash(h):
                if os.path.exists(p["path"]):
                    return p
            for n in range(10_000):
                stem, ext = os.path.splitext(name)
                final = tmp.parent / (f"{stem}-{n}{ext}" if n else name)
                if self.catalog.find_path(str(final)):  # belongs to a photo whose file is gone for now
                    continue
                if place_without_overwriting(tmp, final):
                    break
            else:
                raise UserError(f"There are too many uploads called {name}.", 409)
        finally:
            tmp.unlink(missing_ok=True)
        try:
            rec = photo_record(self.backends.raw, str(final))
        except Exception as e:
            final.unlink(missing_ok=True)  # our own copy, never the person's original
            raise UserError(f"{name} isn’t a photo Ephoto can read.", 415) from e
        st = final.stat()
        lost = next((p for p in self.catalog.find_hash(h)), None)
        if lost:
            changed = self.catalog.relink(lost["id"], str(final), size=st.st_size, mtime_ns=st.st_mtime_ns, content_hash=h)
            return changed[0]
        self.thumbs.warm(str(final), st.st_size, st.st_mtime_ns)
        rec.update(importId=import_id or new_id())
        return self.catalog.add_photos([(rec, {"size": st.st_size, "mtime_ns": st.st_mtime_ns, "content_hash": h})])[0]


# ---- finding moved files
def _split(p: str) -> list[str]:
    return re.split(r"[\\/]", p)


def relink_siblings(catalog: Catalog, old_path: str, new_path: str) -> list[dict]:
    """After one missing photo is located, finds the others that moved with it: same folder change, same name, same content."""
    a, b = _split(os.path.dirname(old_path)), _split(os.path.dirname(new_path))
    while a and b and a[-1] == b[-1]:
        a.pop()
        b.pop()
    old_root, changed = "/".join(a), []
    for p in catalog.photos():
        if p["masterId"]:
            continue
        parts = _split(p["path"])
        if "/".join(parts[: len(a)]) != old_root or len(parts) <= len(a) or os.path.exists(p["path"]):
            continue
        cand = os.path.join(os.sep.join(b) or os.sep, *parts[len(a):])
        try:
            st = os.stat(cand)
            priv = catalog.private(p["id"])
            if priv["content_hash"] and quick_hash(cand, st.st_size) != priv["content_hash"]:
                continue
            changed += catalog.relink(p["id"], cand, size=st.st_size, mtime_ns=st.st_mtime_ns)
        except (OSError, UserError):
            continue
    return changed

