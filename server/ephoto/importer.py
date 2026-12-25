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
from contextlib import suppress
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterator

from .backends import Backends
from .catalog import Catalog, file_facts, new_id, now_iso, path_key
from .fsbrowse import friendly_os_error, pair_up, read_folder
from .jobs import Job, JobCancelled, UserError
from .thumbs import Thumbs

log = logging.getLogger("ephoto")
WORKERS = max(2, min(4, os.cpu_count() or 2))
_SAMPLE = 1 << 16
_COPY_CHUNK = 1 << 22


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
    rec: dict[str, Any] = {"path": path, "isRaw": bool(m.get("isRaw")), "keywords": [str(k) for k in m.get("keywords") or []]}
    rec |= {k: num(k, int) for k in ("width", "height", "iso", "rating")}
    rec |= {k: num(k, float) for k in ("aperture", "focal")}
    rec |= {k: str(m[k]) if m.get(k) else None for k in ("takenAt", "camera", "lens", "shutter", "filmSimulation")}
    rec |= {k: str(m.get(k) or "") for k in ("title", "caption", "copyright")}
    rec["rating"] = min(5, max(0, rec["rating"] or 0))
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
    files: list[tuple[str, str | None]] = field(default_factory=list)  # (path, camera JPEG beside it)
    exports_skipped: int = 0


def scan(paths: list[str], recursive: bool, backends: Backends, job: Job) -> Scan:
    found, seen = Scan(), set()

    def take(folder: str, names: list[str]) -> None:
        photos, sib = pair_up(names, backends.raw)
        for n in sorted(photos, key=str.casefold):
            p = os.path.join(folder, n)
            if path_key(p) not in seen:
                seen.add(path_key(p))
                found.files.append((p, os.path.join(folder, sib[n]) if n in sib else None))

    def walk(folder: str, top: bool) -> None:
        job.check()
        try:
            dirs, names = read_folder(folder)
        except OSError as e:
            if top:
                raise friendly_os_error(e, folder) from e
            log.warning("skipped folder %s: %s", folder, e)
            return
        take(folder, names)
        job.update(message=f"Looking for photos… {len(found.files)} found")
        for d in sorted(dirs, key=lambda d: d.name.casefold()) if recursive else ():
            if d.name == "Exports" and names:  # Ephoto's own output beside the originals
                found.exports_skipped += 1
            else:
                walk(d.path, False)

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
    return found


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
            open(final, "xb").close()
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


def numbered(name: str) -> Iterator[str]:
    """name, name-1, name-2 …"""
    stem, ext = os.path.splitext(name)
    yield name
    for n in range(1, 10_000):
        yield f"{stem}-{n}{ext}"


def verified_copy(src: str, folder: Path, name: str, job: Job) -> str:
    """Copies src into folder and reads the copy back to compare. Never replaces a file: an identical one already there is
    reused, a different one makes the copy 'name-1'. Returns the path."""
    folder.mkdir(parents=True, exist_ok=True)
    tmp = folder / f".{new_id()}.ephoto-part"
    h = hashlib.blake2b(digest_size=20)
    try:
        with open(src, "rb") as i, open(tmp, "wb") as o:
            while chunk := i.read(_COPY_CHUNK):
                job.check()
                h.update(chunk)
                o.write(chunk)
            o.flush()
            os.fsync(o.fileno())
            if hasattr(os, "posix_fadvise"):  # so that checking reads the disk, not memory
                os.posix_fadvise(o.fileno(), 0, 0, os.POSIX_FADV_DONTNEED)
            st = os.fstat(i.fileno())
        want = h.hexdigest()
        if _digest(str(tmp)) != want:
            raise UserError(f"{name} didn’t copy correctly. Check the card and the destination drive.", 500)
        with suppress(OSError):
            # only the dates: a photo protected in the camera is "locked" on a Mac, and a locked copy could not get its name
            os.utime(tmp, ns=(st.st_atime_ns, st.st_mtime_ns))
        for n in numbered(name):
            final = folder / n
            if final.exists():
                if final.stat().st_size == tmp.stat().st_size and _digest(str(final)) == want:
                    return str(final)
            elif place_without_overwriting(tmp, final):
                return str(final)
        raise UserError(f"There are too many files called {name} in {folder}.", 409)
    finally:
        tmp.unlink(missing_ok=True)


def dated_folder(dest: Path, taken: str | None, mtime: float) -> Path:
    m = re.match(r"(\d{4})-(\d\d)-(\d\d)", taken or "")
    day = f"{m[1]}-{m[2]}-{m[3]}" if m and m[1] != "0000" else dt.date.fromtimestamp(mtime).isoformat()
    return dest / day[:4] / day


def plural(n: int, one: str, many: str | None = None) -> str:
    return f"{n:,} {one if n == 1 else many or one + 's'}"


def some(failures: list[str], sep: str) -> str:
    """The first three, and how many more there are."""
    return sep.join(failures[:3]) + (f" and {len(failures) - 3} more" if len(failures) > 3 else "")


class Importer:
    def __init__(self, catalog: Catalog, thumbs: Thumbs, backends: Backends, publish: Callable[[dict], None]):
        self.catalog, self.thumbs, self.backends, self.publish = catalog, thumbs, backends, publish

    def announce(self, photos: list[dict]) -> None:
        """Tells every open window about photos that are new or have changed."""
        if photos:
            self.publish({"type": "photos", "photos": photos})

    # ---- one file
    def refresh(self, p: dict, st: os.stat_result) -> list[dict] | None:
        """Brings a record in line with its file, if that was changed or has come back. Returns the changed photos. None when the
        file now holds a different photo; the record then stays in the library as missing, with its edits."""
        priv = self.catalog.private(p["id"])
        if not p["missing"] and (priv["size"], priv["mtime_ns"]) == (st.st_size, st.st_mtime_ns):
            return []
        h, size = quick_hash(p["path"], st.st_size), {}
        if h != priv["content_hash"]:
            rec = photo_record(self.backends.raw, p["path"])
            if is_other_photo(p, rec):
                self.announce(self.catalog.retire(p["id"]))
                return None
            size = {"width": rec["width"], "height": rec["height"]}
        return self.catalog.relink(p["id"], p["path"], **file_facts(st, h), **size)

    def _known(self, path: str, st: os.stat_result) -> list[dict] | None:
        """What changed about the photo the catalog has at this path. None when the path is new, or holds a different photo now."""
        p = self.catalog.find_path(path)
        return p and self.refresh(p, st)

    @staticmethod
    def _to_relink(same: list[dict], path: str) -> dict | None:
        """Of the library photos with this file's content, one whose file is gone or is this very file."""
        return next((p for p in same if p["missing"] or path_key(p["path"]) == path_key(path) or not os.path.exists(p["path"])), None)

    def bring_in(self, path: str, sibling: str | None, dest: Path | None, claimed: set, lock: Any, job: Job) -> tuple[str, Any]:
        """dest is None to leave the file where it is. Returns ('new', (record, private)) | ('known' | 'moved', changed photos) | ('failed', reason)"""
        job.check()
        try:
            path.encode()
            st = os.stat(path)
            known = self._known(path, st)
            if known is not None and not dest:
                return "known", known
            h = quick_hash(path, st.st_size)
            same = self.catalog.find_hash(h)
            # copying a file the library so far only points to (say, on the card): the copy takes over, edits and all
            lost = self._to_relink(same, path)
            with lock:
                if lost and lost["id"] in claimed:
                    lost = None
                if lost:
                    claimed.add(lost["id"])
                elif dest:
                    if same or h in claimed:
                        return "known", []
                    claimed.add(h)
            rec = photo_record(self.backends.raw, path)
            target = path
            if dest:
                target = verified_copy(path, dated_folder(dest, rec["takenAt"], st.st_mtime), os.path.basename(path), job)
                st = os.stat(target)
                if (known := self._known(target, st)) is not None:
                    return "known", known
            self.thumbs.warm(target, st.st_size, st.st_mtime_ns)
            if lost:  # the file was moved: keep its edits
                return "moved", self.catalog.relink(lost["id"], target, **file_facts(st, h))
            rec["path"] = target
            return "new", (rec, {**file_facts(st, h), "sibling": sibling})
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
        dest_dir = Path(os.path.abspath(os.path.expanduser(dest))) if mode == "copy" else None
        if dest_dir and files:
            self._check_room(dest_dir, files)
        import_id, claimed, lock = new_id(), set(), threading.Lock()
        job.extra["importId"] = import_id
        n, failures = Counter(), []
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
            added = self.catalog.add_photos(batch)
            batch.clear()
            n["added"] += len(added)
            self.announce(added)

        pool = ThreadPoolExecutor(WORKERS, thread_name_prefix="import")
        queue: deque[tuple[str, str | None, Future]] = deque()
        todo = iter(files)
        try:
            while True:
                while len(queue) < WORKERS * 3 and (nxt := next(todo, None)) is not None:
                    queue.append((*nxt, pool.submit(self.bring_in, *nxt, dest_dir, claimed, lock, job)))
                if not queue:
                    break
                path, sib, fut = queue.popleft()
                what, val = fut.result()
                n["done"] += 1
                n["siblings"] += sib is not None and what != "failed"
                if what == "new":
                    take(val)
                elif what == "failed":
                    failures.append(f"{os.path.basename(path)} ({val.rstrip('.')})")
                else:
                    n[what] += 1
                    self.announce(val)
                if len(batch) >= 50 or batch and time.monotonic() - last_flush > 0.3:
                    flush()
                job.update(done=n["done"], message=os.path.basename(path))
        finally:
            for *_, f in queue:
                f.cancel()
            pool.shutdown(wait=True, cancel_futures=True)
            # files finished while we were stopping are already on disk: keep them
            for _, _, f in queue:
                if f.done() and not f.cancelled() and f.exception() is None and f.result()[0] == "new":
                    take(f.result()[1])
            flush()
            job.message = self._summary(n, failures, found, mode)

    @staticmethod
    def _summary(n: Counter, failures: list[str], found: Scan, mode: str) -> str:
        if not found.files:
            return "No photos found there."
        out = [f"Added {plural(n['added'], 'photo')}." if n["added"] or not (n["known"] or n["moved"]) else "No new photos."]
        if n["known"]:
            out.append(f"{plural(n['known'], 'was', 'were')} already in the library.")
        if n["moved"]:
            out.append(plural(n["moved"], "photo already in the library now uses the new copy.", "photos already in the library now use the new copies.")
                       if mode == "copy" else f"Found {plural(n['moved'], 'photo')} again that had moved; the edits are kept.")
        if n["siblings"]:
            left = f" and stayed where {'it was' if n['siblings'] == 1 else 'they were'}, not copied" if mode == "copy" else ""
            out.append(plural(n["siblings"], "camera JPEG goes with its RAW photo", "camera JPEGs go with their RAW photos") + left + ".")
        if found.exports_skipped:
            out.append("Skipped the Exports folder." if found.exports_skipped == 1 else f"Skipped {found.exports_skipped} Exports folders.")
        if failures:
            out.append(f"{plural(len(failures), 'file')} couldn’t be imported: {some(failures, '; ')}.")
        return " ".join(out)

    def _check_room(self, dest: Path, files: list[tuple[str, str | None]]) -> None:
        try:
            dest.mkdir(parents=True, exist_ok=True)
        except OSError as e:
            raise friendly_os_error(e, str(dest)) from e
        if not os.access(dest, os.W_OK):
            raise UserError(f"Ephoto can’t write to “{dest}”. Choose another folder.")

        def need(only_new: bool) -> int:
            total = 0
            for path, _ in files:
                with suppress(OSError):
                    size = os.path.getsize(path)
                    if only_new and (same := self.catalog.find_hash(quick_hash(path, size))) and not self._to_relink(same, path):
                        continue
                    total += size
            return total
        free = shutil.disk_usage(dest).free
        # reading every file takes a while, so photos from earlier imports still on the card are only looked for when it matters
        if need(False) > free and (short := need(True)) > free:
            raise UserError(f"Not enough room in “{dest}”: these photos need {short / 1e9:.1f} GB and {free / 1e9:.1f} GB is free. Nothing was copied.")

    # ---- a file dropped onto the window
    def adopt_upload(self, tmp: Path, name: str, import_id: str) -> dict:
        """Files an uploaded photo into Uploads/ and adds it. tmp is moved or removed."""
        try:
            h = quick_hash(str(tmp), tmp.stat().st_size)
            same = self.catalog.find_hash(h)
            for p in same:
                if os.path.exists(p["path"]):
                    return p
            for n in numbered(name):
                final = tmp.parent / n
                # a name can belong to a photo whose file is gone for now
                if not self.catalog.find_path(str(final)) and place_without_overwriting(tmp, final):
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
        facts = file_facts(final.stat(), h)
        if same:
            return self.catalog.relink(same[0]["id"], str(final), **facts)[0]
        self.thumbs.warm(str(final), facts["size"], facts["mtime_ns"])
        return self.catalog.add_photos([({**rec, "importId": import_id or new_id()}, facts)])[0]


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
            h = quick_hash(cand, st.st_size)
            if h == catalog.private(p["id"])["content_hash"]:
                changed += catalog.relink(p["id"], cand, **file_facts(st, h))
        except (OSError, UserError):
            continue
    return changed

