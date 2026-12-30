"""Google Drive through Google's own app, Drive for desktop: a folder on this computer that the app uploads.
Ephoto never signs in to Google and sends nothing itself."""
from __future__ import annotations

import os
import re
from pathlib import Path

from . import fsbrowse
from .jobs import UserError

FOLDER = "Ephoto"
# what the app calls My Drive, by the language of the Google account
_MY_DRIVE = ("My Drive", "Mon Drive", "Meine Ablage", "Mi unidad", "Il mio Drive", "Meu Drive", "O meu disco", "Mijn Drive")


def _cloud() -> Path:
    return Path.home() / "Library/CloudStorage"


def accounts() -> list[dict]:
    """[{account, path}] of the Drive folders here. Goes by names only: on a Mac, looking inside one asks the person for permission."""
    if fsbrowse.MAC:
        try:
            names = sorted(e.name for e in os.scandir(_cloud()) if e.name.startswith("GoogleDrive-"))
        except OSError:
            names = []
        found = [{"account": n.removeprefix("GoogleDrive-"), "path": str(_cloud() / n)} for n in names]
    elif fsbrowse.WIN:
        found = [{"account": name, "path": p} for name, p in fsbrowse._volumes() if name.startswith("Google Drive")]
    else:  # Google makes no Drive app for Linux
        return []
    if found:
        return found
    # the app can also keep a full copy in the home folder: "My Drive", or "My Drive (name@example.com)" for a second account
    home = Path.home()
    try:
        names = sorted(e.name for e in os.scandir(home) if re.fullmatch(r"My Drive( \(.+\))?", e.name) and e.is_dir())
    except OSError:
        names = []
    return [{"account": n, "path": str(home / n)} for n in names]


def open_folder(path: str) -> str:
    """The folder Ephoto exports to in one of `accounts()`, made if needed."""
    if path not in [a["path"] for a in accounts()]:
        raise UserError("That Google Drive isn’t on this computer any more. Open the Google Drive app and sign in, then try again.", 404)
    root = Path(path)
    try:
        if not root.name.startswith("My Drive"):
            names = set(os.listdir(root))
            mine = next((n for n in _MY_DRIVE if n in names), None)
            if mine is None:
                raise UserError("Google Drive isn’t ready. Open the Google Drive app and check that you are signed in, then try again.", 409)
            root /= mine
        folder = root / FOLDER
        folder.mkdir(exist_ok=True)
    except OSError as e:
        raise fsbrowse.friendly_os_error(e, "Google Drive") from e
    return str(folder)


def check(dest: str) -> None:
    """Refuses a folder in a Drive that has been signed out of: writing there would make an ordinary folder that is never uploaded."""
    if not (fsbrowse.MAC and dest):
        return
    try:
        first = Path(os.path.expanduser(dest)).relative_to(_cloud()).parts[:1]
    except ValueError:
        return
    if first and first[0].startswith("GoogleDrive-") and not (_cloud() / first[0]).is_dir():
        raise UserError("Google Drive isn’t signed in on this computer, so nothing was saved there. Open the Google Drive app and sign in, then export again.", 409)
