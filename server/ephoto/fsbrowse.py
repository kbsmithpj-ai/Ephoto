"""Folder browser for the import dialog, plus the few things that touch the desktop: reveal and trash."""
from __future__ import annotations

import ctypes
import os
import re
import string
import subprocess
import sys
import time
from pathlib import Path
from typing import Iterable

from .backends import Backends
from .jobs import UserError

MAC, WIN = sys.platform == "darwin", sys.platform == "win32"
# folders that are really single documents or apps
_BUNDLES = (".app", ".photoslibrary", ".photolibrary", ".aplibrary", ".lrdata", ".lrlibrary", ".cocatalog", ".cocatalogdb", ".bundle", ".framework")
_SKIP_DIRS = {"$recycle.bin", "system volume information", "lost+found", "node_modules", "__macosx", "@eadir"}
# listing these from their parent would raise a macOS permission prompt for each of them
_MAC_PRIVATE = {"desktop", "documents", "downloads", "pictures", "movies", "music", "library"}
_JPEG = {"jpg", "jpeg", "heic", "heif", "hif"}

MAX_FILES = 5000
COUNT_SECONDS = 0.25
COUNT_ENTRIES = 3000


def ext_of(name: str) -> str:
    return os.path.splitext(name)[1].lower().lstrip(".")


def is_hidden(name: str) -> bool:
    return name.startswith((".", "~$"))


def is_browsable_dir(name: str) -> bool:
    low = name.lower()
    return not is_hidden(name) and low not in _SKIP_DIRS and not low.endswith(_BUNDLES)


def _win_hidden(e: os.DirEntry) -> bool:
    if not WIN:
        return False
    try:
        return bool(e.stat(follow_symlinks=False).st_file_attributes & 0x6)  # hidden | system
    except OSError:
        return True


def pair_up(names: Iterable[str], raw_exts: frozenset[str], other_exts: frozenset[str]) -> tuple[list[str], dict[str, str]]:
    """Splits the file names of ONE folder into (photos, {raw name: camera JPEG or HEIF beside it}).
    A RAW and its camera JPEG are one photo."""
    raws: dict[str, str] = {}
    others: list[str] = []
    for n in names:
        if is_hidden(n):
            continue
        e = ext_of(n)
        if e in raw_exts:
            raws[os.path.splitext(n)[0].lower()] = n
            others.append(n)
        elif e in other_exts:
            others.append(n)
    photos, siblings = [], {}
    for n in others:
        raw = raws.get(os.path.splitext(n)[0].lower())
        if raw and raw != n and ext_of(n) in _JPEG:
            siblings.setdefault(raw, n)
        else:
            photos.append(n)
    return photos, siblings


def friendly_os_error(e: OSError, path: str) -> UserError:
    name = os.path.basename(path.rstrip("/\\")) or path
    if isinstance(e, FileNotFoundError):
        return UserError(f"“{name}” can’t be found. It may have been moved, or its drive isn’t connected.", 404)
    if isinstance(e, NotADirectoryError):
        return UserError(f"“{name}” is a file, not a folder.")
    if isinstance(e, PermissionError):
        hint = " Allow it in System Settings > Privacy & Security > Files and Folders, then try again." if MAC else ""
        return UserError(f"Ephoto isn’t allowed to open “{name}”.{hint}", 403)
    return UserError(f"“{name}” can’t be read: {e.strerror or e}.", 400)


def _count(path: str, exts: tuple[frozenset[str], frozenset[str]], budget: dict, depth: int = 0) -> int:
    """Photos in a folder and below it, giving up when the time or entry budget is spent."""
    if budget["left"] <= 0 or time.monotonic() > budget["end"]:
        return 0
    names, dirs = [], []
    try:
        with os.scandir(path) as it:
            for e in it:
                budget["left"] -= 1
                if budget["left"] <= 0:
                    break
                try:
                    if e.is_dir(follow_symlinks=False):
                        if is_browsable_dir(e.name):
                            dirs.append(e.path)
                    else:
                        names.append(e.name)
                except OSError:
                    pass
    except OSError:
        return 0
    n = len(pair_up(names, *exts)[0])
    if depth < 3:
        for d in dirs:
            if names and os.path.basename(d) == "Exports":  # the import skips Ephoto's own output too
                continue
            n += _count(d, exts, budget, depth + 1)
    return n


def listing(path: str, backends: Backends) -> dict:
    """An FsListing. photoCount of an entry includes its subfolders (bounded, so it can be low for huge trees);
    photoCount of the listing itself is the photos directly inside."""
    home = str(Path.home())
    path = os.path.abspath(os.path.expanduser(path)) if path else home
    exts = backends.exts()
    dirs, names = [], []
    try:
        with os.scandir(path) as it:
            for e in it:
                try:
                    if e.is_dir():
                        if is_browsable_dir(e.name) and not _win_hidden(e):
                            dirs.append((e.name, e.path))
                    else:
                        names.append(e.name)
                except OSError:
                    pass
    except OSError as e:
        raise friendly_os_error(e, path) from e
    natural = lambda s: [int(t) if t.isdigit() else t.casefold() for t in re.split(r"(\d+)", s)]  # noqa: E731
    dirs.sort(key=lambda d: natural(d[0]))
    photos, _ = pair_up(names, *exts)
    photos.sort(key=natural)
    entries, end = [], time.monotonic() + COUNT_SECONDS
    at_home = MAC and os.path.realpath(path) == os.path.realpath(home)
    for name, full in dirs:
        n = 0
        if not (at_home and name.lower() in _MAC_PRIVATE):
            n = _count(full, exts, {"left": COUNT_ENTRIES, "end": end})
        entries.append({"name": name, "path": full, "isDir": True, "photoCount": n})
    entries += [{"name": n, "path": os.path.join(path, n), "isDir": False, "photoCount": 1} for n in photos[:MAX_FILES]]
    parent = os.path.dirname(path)
    return {"path": path, "parent": parent if parent and parent != path else None, "entries": entries, "places": places(),
            "photoCount": len(photos)}


# ---- places
def _known_folder(guid: str) -> str | None:
    """Windows can keep Pictures or Desktop elsewhere (OneDrive); ask it."""
    try:
        from ctypes import wintypes
        import uuid
        buf = ctypes.c_wchar_p()
        g = (ctypes.c_byte * 16).from_buffer_copy(uuid.UUID(guid).bytes_le)
        if ctypes.windll.shell32.SHGetKnownFolderPath(ctypes.byref(g), wintypes.DWORD(0), None, ctypes.byref(buf)) == 0:
            path = buf.value
            ctypes.windll.ole32.CoTaskMemFree(buf)
            return path
    except Exception:
        pass
    return None


def _user_dirs() -> dict[str, str]:
    home = Path.home()
    out = {"pictures": str(home / "Pictures"), "desktop": str(home / "Desktop"), "downloads": str(home / "Downloads")}
    if WIN:
        for k, guid in (("pictures", "33E28130-4E1E-4676-835A-98395C3BC3BB"), ("desktop", "B4BFCC3A-DB2C-424C-B029-7FE99A87C641"),
                        ("downloads", "374DE290-123F-4565-9164-39C4925E467B")):
            out[k] = _known_folder(guid) or out[k]
    elif not MAC:
        try:
            text = (Path(os.environ.get("XDG_CONFIG_HOME") or home / ".config") / "user-dirs.dirs").read_text()
            for k, key in (("pictures", "PICTURES"), ("desktop", "DESKTOP"), ("downloads", "DOWNLOAD")):
                if m := re.search(rf'^XDG_{key}_DIR="(.+?)"', text, re.M):
                    out[k] = m[1].replace("$HOME", str(home))
        except OSError:
            pass
    return out


def _subdirs(root: str) -> list[str]:
    try:
        with os.scandir(root) as it:
            return sorted(e.path for e in it if not is_hidden(e.name) and not e.is_symlink() and e.is_dir())
    except OSError:
        return []


def _volumes() -> list[tuple[str, str]]:
    if MAC:  # the start-up disk is a symlink in /Volumes, so it is left out
        return [(os.path.basename(p), p) for p in _subdirs("/Volumes") if not os.path.basename(p).startswith("com.apple.")]
    if WIN:
        k32 = ctypes.windll.kernel32
        k32.SetErrorMode(1)  # no "insert a disk" pop-ups for empty card readers
        out, mask = [], k32.GetLogicalDrives()
        for i, letter in enumerate(string.ascii_uppercase):
            root = f"{letter}:\\"
            if not mask >> i & 1 or k32.GetDriveTypeW(root) not in (2, 3, 4):  # removable, fixed, network
                continue
            if not os.path.isdir(root):
                continue
            label = ctypes.create_unicode_buffer(261)
            k32.GetVolumeInformationW(root, label, 261, None, None, None, None, 0)
            out.append((f"{label.value or 'Drive'} ({letter}:)", root))
        return out
    user, vols = os.environ.get("USER", ""), []
    for base in ("/media", "/run/media"):
        for p in _subdirs(base):
            if os.path.basename(p) == user or not os.path.ismount(p) and _subdirs(p):
                vols += _subdirs(p)
            else:
                vols.append(p)
    vols += [p for p in _subdirs("/mnt") if os.path.ismount(p)]
    return [(os.path.basename(p), p) for p in vols]


def places() -> list[dict]:
    out = [{"name": "Home", "path": str(Path.home()), "kind": "home"}]
    dirs = _user_dirs()
    for kind, name in (("pictures", "Pictures"), ("desktop", "Desktop"), ("downloads", "Downloads")):
        if os.path.isdir(dirs[kind]) and dirs[kind] != out[0]["path"]:
            out.append({"name": name, "path": dirs[kind], "kind": kind})
    cams, vols = [], []
    for name, p in _volumes():
        camera = os.path.isdir(os.path.join(p, "DCIM"))
        (cams if camera else vols).append({"name": name, "path": p, "kind": "camera" if camera else "volume"})
    return cams + out + vols


# ---- desktop
def reveal(path: str) -> None:
    """Shows a file or folder in Finder, Explorer or the Linux file manager."""
    if not os.path.exists(path):
        raise friendly_os_error(FileNotFoundError(), path)
    path = os.path.abspath(path)
    isdir = os.path.isdir(path)
    quiet = {"stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
    try:
        if MAC:
            subprocess.Popen(["open", path] if isdir else ["open", "-R", path], **quiet)
        elif WIN:
            # explorer needs its own quoting, which list2cmdline would break; a path can't contain a double quote
            subprocess.Popen(f'explorer "{path}"' if isdir else f'explorer /select,"{path}"')
        else:
            if not isdir:
                uri = Path(path).as_uri().replace("'", "%27")
                r = subprocess.run(["gdbus", "call", "--session", "--dest", "org.freedesktop.FileManager1", "--object-path",
                                    "/org/freedesktop/FileManager1", "--method", "org.freedesktop.FileManager1.ShowItems", f"['{uri}']", ""],
                                   timeout=5, **quiet) if _which("gdbus") else None
                if r is not None and r.returncode == 0:
                    return
                path = os.path.dirname(path)
            subprocess.Popen(["xdg-open", path], start_new_session=True, **quiet)
    except (OSError, subprocess.SubprocessError) as e:
        raise UserError(f"The file manager couldn’t be opened. The file is at {path}", 501) from e


def _which(name: str) -> str | None:
    import shutil
    return shutil.which(name)


def trash(path: str) -> None:
    """Moves a file to the operating system's trash. Never deletes outright."""
    try:
        from send2trash import send2trash
    except ImportError as e:
        raise UserError("Files can’t be moved to the trash because a part of Ephoto is missing. Start Ephoto with its start file to repair it.", 500) from e
    send2trash(path)
