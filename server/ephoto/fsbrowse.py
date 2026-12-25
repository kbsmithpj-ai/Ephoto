"""Folder browser for the import dialog, plus the few things that touch the desktop: reveal and trash."""
from __future__ import annotations

import ctypes
import os
import re
import shutil
import string
import subprocess
import sys
import time
from contextlib import suppress
from itertools import islice
from pathlib import Path
from typing import Any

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


def read_folder(folder: str, follow_links: bool = False, limit: int | None = None) -> tuple[list[os.DirEntry], list[str]]:
    """(subfolders worth opening, file names) of one folder, unsorted. Entries that can't be examined are left out."""
    dirs, files = [], []
    with os.scandir(folder) as it:
        for e in islice(it, limit):
            with suppress(OSError):
                if e.is_dir(follow_symlinks=follow_links):
                    if is_browsable_dir(e.name):
                        dirs.append(e)
                elif e.is_file():
                    files.append(e.name)
    return dirs, files


def pair_up(names: list[str], raw: Any) -> tuple[list[str], dict[str, str]]:
    """Splits the file names of ONE folder into (photos, {raw name: camera JPEG or HEIF beside it}).
    A RAW and its camera JPEG are one photo."""
    parts = [(n, *os.path.splitext(n.lower())) for n in names if not is_hidden(n)]
    raws = {stem: n for n, stem, ext in parts if ext[1:] in raw.RAW_EXTS}
    photos, siblings = [], {}
    for n, stem, ext in parts:
        if ext[1:] in _JPEG and stem in raws:
            siblings.setdefault(raws[stem], n)
        elif ext[1:] in raw.RAW_EXTS or ext[1:] in raw.IMAGE_EXTS:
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


def _is_private(folder: str) -> bool:
    """Whether looking inside, from a folder further up, would make macOS ask the person for permission."""
    return MAC and os.path.basename(folder).lower() in _MAC_PRIVATE and os.path.realpath(os.path.dirname(folder)) == os.path.realpath(Path.home())


def _count(path: str, raw: Any, budget: dict, depth: int = 0) -> int:
    """Photos in a folder and below it, giving up when the time or entry budget is spent."""
    if budget["left"] <= 0 or time.monotonic() > budget["end"] or _is_private(path):
        return 0
    try:
        dirs, names = read_folder(path, limit=budget["left"])
    except OSError:
        return 0
    budget["left"] -= len(dirs) + len(names)
    n = len(pair_up(names, raw)[0])
    if depth < 3:
        # the import skips Ephoto's own output too
        n += sum(_count(d.path, raw, budget, depth + 1) for d in dirs if not (names and d.name == "Exports"))
    return n


def listing(path: str, backends: Backends) -> dict:
    """An FsListing. photoCount of an entry includes its subfolders (bounded, so it can be low for huge trees);
    photoCount of the listing itself is the photos directly inside."""
    path = os.path.abspath(os.path.expanduser(path or "~"))
    raw = backends.raw
    try:
        dirs, names = read_folder(path, follow_links=True)
    except OSError as e:
        raise friendly_os_error(e, path) from e
    natural = lambda s: [int(t) if t.isdecimal() else t.casefold() for t in re.split(r"(\d+)", s)]  # noqa: E731
    photos = sorted(pair_up(names, raw)[0], key=natural)
    end = time.monotonic() + COUNT_SECONDS
    entries = [{"name": d.name, "path": d.path, "isDir": True, "photoCount": _count(d.path, raw, {"left": COUNT_ENTRIES, "end": end})}
               for d in sorted(dirs, key=lambda d: natural(d.name)) if not _win_hidden(d)]
    entries += [{"name": n, "path": os.path.join(path, n), "isDir": False, "photoCount": 1} for n in photos[:MAX_FILES]]
    parent = os.path.dirname(path)
    return {"path": path, "parent": parent if parent != path else None, "entries": entries, "places": places(),
            "photoCount": len(photos)}


# ---- places
# name: (Windows folder id, key in the Linux user-dirs file)
_USER_DIRS = {"Pictures": ("33E28130-4E1E-4676-835A-98395C3BC3BB", "PICTURES"), "Desktop": ("B4BFCC3A-DB2C-424C-B029-7FE99A87C641", "DESKTOP"),
              "Downloads": ("374DE290-123F-4565-9164-39C4925E467B", "DOWNLOAD")}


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


def _user_dir(name: str) -> str:
    home, (guid, key) = Path.home(), _USER_DIRS[name]
    found = None
    if WIN:
        found = _known_folder(guid)
    elif not MAC:
        with suppress(OSError):
            text = (Path(os.environ.get("XDG_CONFIG_HOME") or home / ".config") / "user-dirs.dirs").read_text()
            if m := re.search(rf'^XDG_{key}_DIR="(.+?)"', text, re.M):
                found = m[1].replace("$HOME", str(home))
    return found or str(home / name)


def _subdirs(root: str) -> list[str]:
    with suppress(OSError):
        return sorted(d.path for d in read_folder(root)[0])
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
            if mask >> i & 1 and k32.GetDriveTypeW(root) in (2, 3, 4) and os.path.isdir(root):  # removable, fixed, network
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
    for name in _USER_DIRS:
        path = _user_dir(name)
        if os.path.isdir(path) and path != out[0]["path"]:
            out.append({"name": name, "path": path, "kind": name.lower()})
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
            if not isdir and shutil.which("gdbus"):
                uri = Path(path).as_uri().replace("'", "%27")
                r = subprocess.run(["gdbus", "call", "--session", "--dest", "org.freedesktop.FileManager1", "--object-path",
                                    "/org/freedesktop/FileManager1", "--method", "org.freedesktop.FileManager1.ShowItems", f"['{uri}']", ""],
                                   timeout=5, **quiet)
                if r.returncode == 0:
                    return
            subprocess.Popen(["xdg-open", path if isdir else os.path.dirname(path)], start_new_session=True, **quiet)
    except (OSError, subprocess.SubprocessError) as e:
        raise UserError(f"The file manager couldn’t be opened. The file is at {path}", 501) from e


def trash(path: str) -> None:
    """Moves a file to the operating system's trash. Never deletes outright."""
    try:
        from send2trash import send2trash
    except ImportError as e:
        raise UserError("Files can’t be moved to the trash because a part of Ephoto is missing. Start Ephoto with its start file to repair it.", 500) from e
    send2trash(path)
