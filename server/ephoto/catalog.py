"""The catalog: one SQLite file holding everything Ephoto knows, never the photos themselves.

Photo records are also kept in memory, each with its JSON already encoded, so sending the whole
library to the browser is a single join. Every change goes to SQLite first, then to memory, under one lock.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import logging
import os
import re
import sqlite3
import sys
import threading
import unicodedata
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterable, Iterator

import orjson

from .jobs import UserError

log = logging.getLogger("ephoto")

FLAGS = (None, "pick", "reject")
LABELS = (None, "red", "yellow", "green", "blue", "purple")
KEEP_BACKUPS = 14

# (public field, column). Order = SELECT order.
_FIELDS = [
    ("id", "id"), ("masterId", "master_id"), ("copyName", "copy_name"), ("path", "path"), ("fileName", "file_name"),
    ("folder", "folder"), ("ext", "ext"), ("isRaw", "is_raw"), ("missing", "missing"), ("width", "width"), ("height", "height"),
    ("takenAt", "taken_at"), ("importedAt", "imported_at"), ("importId", "import_id"), ("camera", "camera"), ("lens", "lens"),
    ("iso", "iso"), ("shutter", "shutter"), ("aperture", "aperture"), ("focal", "focal"), ("filmSimulation", "film_simulation"),
    ("rating", "rating"), ("flag", "flag"), ("label", "label"), ("keywords", "keywords"), ("title", "title"),
    ("caption", "caption"), ("copyright", "copyright"), ("edited", "edited"), ("thumbRev", "thumb_rev"), ("aspect", "aspect"),
]
_COL = dict(_FIELDS)
_BOOL = {"isRaw", "missing", "edited"}
# server-side bookkeeping, not sent to the client
_PRIVATE = ["path_key", "size", "mtime_ns", "content_hash", "sibling"]
_ALL_COLS = [c for _, c in _FIELDS] + _PRIVATE

MIGRATIONS = [
    """
    CREATE TABLE photos(
        id TEXT PRIMARY KEY, master_id TEXT, copy_name TEXT, path TEXT NOT NULL, file_name TEXT NOT NULL, folder TEXT NOT NULL,
        ext TEXT NOT NULL, is_raw INTEGER NOT NULL, missing INTEGER NOT NULL DEFAULT 0, width INTEGER NOT NULL, height INTEGER NOT NULL,
        taken_at TEXT, imported_at TEXT NOT NULL, import_id TEXT NOT NULL, camera TEXT, lens TEXT, iso INTEGER, shutter TEXT,
        aperture REAL, focal REAL, film_simulation TEXT, rating INTEGER NOT NULL DEFAULT 0, flag TEXT, label TEXT,
        keywords TEXT NOT NULL DEFAULT '[]', title TEXT NOT NULL DEFAULT '', caption TEXT NOT NULL DEFAULT '',
        copyright TEXT NOT NULL DEFAULT '', edited INTEGER NOT NULL DEFAULT 0, thumb_rev INTEGER NOT NULL DEFAULT 1, aspect REAL NOT NULL,
        path_key TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0, mtime_ns INTEGER NOT NULL DEFAULT 0, content_hash TEXT, sibling TEXT);
    CREATE UNIQUE INDEX photos_path ON photos(path_key) WHERE master_id IS NULL;
    CREATE INDEX photos_master ON photos(master_id);
    CREATE TABLE edits(photo_id TEXT PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE, edit TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE snapshots(id TEXT PRIMARY KEY, photo_id TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE, name TEXT NOT NULL,
        created_at TEXT NOT NULL, edit TEXT NOT NULL);
    CREATE INDEX snapshots_photo ON snapshots(photo_id);
    CREATE TABLE collections(id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, rules TEXT, created_at TEXT NOT NULL);
    CREATE TABLE collection_photos(seq INTEGER PRIMARY KEY AUTOINCREMENT,
        collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
        photo_id TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE, UNIQUE(collection_id, photo_id));
    CREATE INDEX collection_photos_photo ON collection_photos(photo_id);
    CREATE TABLE presets(id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE recipes(id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE luts(id TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    """,
]


def now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def new_id() -> str:
    return uuid.uuid4().hex[:16]


def path_key(path: str) -> str:
    """One key per file, whatever capitals or accent encoding the path was typed with."""
    p = unicodedata.normalize("NFC", os.path.normpath(path))
    return p.casefold() if sys.platform in ("darwin", "win32") else p


def content_key(path: str, size: int, mtime_ns: int) -> str:
    """Stable cache key of an original file."""
    return hashlib.sha1(f"{path}|{size}|{mtime_ns}".encode("utf-8", "surrogatepass")).hexdigest()


def _public(row: sqlite3.Row) -> dict:
    p = {f: row[c] for f, c in _FIELDS}
    for f in _BOOL:
        p[f] = bool(p[f])
    p["keywords"] = orjson.loads(p["keywords"])
    return p


def _clean_keywords(v: Any) -> list[str]:
    if not isinstance(v, (list, tuple)) or not all(isinstance(k, str) for k in v):
        raise UserError("Keywords must be a list of words.")
    return list(dict.fromkeys(k.strip() for k in v if k.strip()))


def validate_meta(s: dict) -> dict:
    """Checks a metadata change from the client; returns it cleaned."""
    out: dict[str, Any] = {}
    for k, v in s.items():
        if k == "rating":
            if isinstance(v, bool) or not isinstance(v, int) or not 0 <= v <= 5:
                raise UserError("A rating must be a whole number from 0 to 5.")
        elif k == "flag":
            if v not in FLAGS:
                raise UserError("A flag must be pick, reject or none.")
        elif k == "label":
            if v not in LABELS:
                raise UserError("That color label doesn’t exist.")
        elif k in ("title", "caption", "copyright"):
            if not isinstance(v, str):
                raise UserError(f"The {k} must be text.")
        elif k in ("keywords", "addKeywords", "removeKeywords"):
            v = _clean_keywords(v)
        else:
            raise UserError(f"“{k}” can’t be changed.")
        out[k] = v
    return out


class Catalog:
    def __init__(self, path: str | os.PathLike, backup_dir: str | os.PathLike | None = None):
        self.path = Path(path)
        self.backup_dir = Path(backup_dir) if backup_dir else self.path.parent / "backups"
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._db = sqlite3.connect(self.path, check_same_thread=False, isolation_level=None, timeout=15)
        self._db.row_factory = sqlite3.Row
        try:
            self._db.execute("PRAGMA journal_mode=WAL")
            self._db.execute("PRAGMA synchronous=NORMAL")
            self._db.execute("PRAGMA foreign_keys=ON")
            if self._db.execute("PRAGMA quick_check(1)").fetchone()[0] != "ok":
                raise sqlite3.DatabaseError("quick_check failed")
            self._migrate()
        except sqlite3.DatabaseError as e:
            self._db.close()
            raise UserError(f"The catalog file {self.path} is damaged ({e}). Your photos are not affected. To recover, replace it "
                            f"with the newest file in {self.backup_dir}.", 500) from e
        self._touched: set[str] = set()
        self._photos: dict[str, dict] = {}
        self._json: dict[str, bytes] = {}
        self._priv: dict[str, dict] = {}
        self._by_path: dict[str, str] = {}
        self._by_hash: dict[str, set[str]] = {}
        self._copies: dict[str, dict[str, None]] = {}  # master id -> its virtual copies
        for row in self._db.execute(f"SELECT {','.join(_ALL_COLS)} FROM photos ORDER BY imported_at, rowid"):
            self._remember(row)

    # ---- plumbing
    def _migrate(self) -> None:
        have = self._db.execute("PRAGMA user_version").fetchone()[0]
        if have > len(MIGRATIONS):
            self._db.close()
            raise UserError("This catalog was made by a newer version of Ephoto. Update Ephoto to open it.", 500)
        if have and have < len(MIGRATIONS):
            self.backup(tag=f"before-v{len(MIGRATIONS)}")
        for v in range(have, len(MIGRATIONS)):
            with self._tx():
                for stmt in MIGRATIONS[v].split(";"):
                    if stmt.strip():
                        self._db.execute(stmt)
                self._db.execute(f"PRAGMA user_version={v + 1}")

    @contextmanager
    def _tx(self) -> Iterator[sqlite3.Connection]:
        with self._lock:
            if self._db.in_transaction:  # nested: the outer block commits
                yield self._db
                return
            self._touched = set()
            self._db.execute("BEGIN IMMEDIATE")
            try:
                yield self._db
                self._db.execute("COMMIT")
            except BaseException:
                if self._db.in_transaction:
                    self._db.execute("ROLLBACK")
                for i in list(self._touched):  # memory follows the database back
                    if not self._reload([i]):
                        self._drop(i)
                raise

    def _remember(self, row: sqlite3.Row) -> dict:
        self._forget(row["id"])
        p = _public(row)
        i = p["id"]
        self._photos[i] = p
        self._json[i] = orjson.dumps(p)
        self._priv[i] = {k: row[k] for k in _PRIVATE}
        if p["masterId"]:
            self._copies.setdefault(p["masterId"], {})[i] = None
        else:
            self._by_path[row["path_key"]] = i
            if row["content_hash"]:
                self._by_hash.setdefault(row["content_hash"], set()).add(i)
        return p

    def _forget(self, i: str) -> None:
        """Drops the look-ups; the record keeps its place in the list until it is popped or replaced."""
        priv = self._priv.get(i)
        if priv is None:
            return
        master = self._photos[i]["masterId"]
        if master in self._copies:
            self._copies[master].pop(i, None)
            if not self._copies[master]:
                del self._copies[master]
        if self._by_path.get(priv["path_key"]) == i:
            del self._by_path[priv["path_key"]]
        if priv["content_hash"] in self._by_hash:
            self._by_hash[priv["content_hash"]].discard(i)

    def _drop(self, i: str) -> None:
        self._forget(i)
        for d in (self._photos, self._json, self._priv):
            d.pop(i, None)

    def _reload(self, ids: Iterable[str]) -> list[dict]:
        out = []
        for i in list(ids):
            self._touched.add(i)
            row = self._db.execute(f"SELECT {','.join(_ALL_COLS)} FROM photos WHERE id=?", (i,)).fetchone()
            if row:
                out.append(self._remember(row))
        return out

    def close(self) -> None:
        with self._lock:
            try:
                self._db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            except sqlite3.Error:
                pass
            self._db.close()

    def backup(self, tag: str | None = None) -> Path | None:
        """Writes today's backup if there is none yet. Keeps the newest KEEP_BACKUPS daily files."""
        self.backup_dir.mkdir(parents=True, exist_ok=True)
        dest = self.backup_dir / f"catalog-{tag or dt.date.today().isoformat()}.db"
        if dest.exists():
            return None
        tmp = dest.with_suffix(".part")
        tmp.unlink(missing_ok=True)
        src = sqlite3.connect(self.path, timeout=15)  # own connection: the app keeps working meanwhile
        out = sqlite3.connect(tmp)
        try:
            src.backup(out)
            out.execute("PRAGMA journal_mode=DELETE")
        finally:
            out.close()
            src.close()
        os.replace(tmp, dest)
        daily = sorted(f for f in self.backup_dir.glob("catalog-*.db") if re.fullmatch(r"catalog-\d{4}-\d\d-\d\d\.db", f.name))
        for old in daily[:-KEEP_BACKUPS]:
            old.unlink(missing_ok=True)
        return dest

    # ---- photos: read
    def photos_json(self) -> bytes:
        with self._lock:
            return b"[" + b",".join(self._json.values()) + b"]"

    def json_of(self, ids: Iterable[str]) -> bytes:
        with self._lock:
            return b"[" + b",".join(self._json[i] for i in ids if i in self._json) + b"]"

    def photo(self, i: str) -> dict:
        p = self._photos.get(i)
        if p is None:
            raise UserError("That photo is no longer in the library.", 404)
        return p

    def private(self, i: str) -> dict:
        self.photo(i)
        return self._priv[i]

    def photos(self) -> list[dict]:
        with self._lock:
            return list(self._photos.values())

    def find_path(self, path: str) -> dict | None:
        with self._lock:
            return self._photos.get(self._by_path.get(path_key(path), ""))

    def find_hash(self, content_hash: str | None) -> list[dict]:
        with self._lock:
            return [self._photos[i] for i in self._by_hash.get(content_hash or "", ())]

    def copies(self, i: str) -> list[dict]:
        with self._lock:
            out = [self._photos[j] for j in self._copies.get(i, ())]
        return sorted(out, key=lambda p: (len(p["copyName"] or ""), p["copyName"] or ""))  # Copy 2 before Copy 10

    def content_key(self, i: str) -> str:
        p, v = self.photo(i), self._priv[i]
        return content_key(p["path"], v["size"], v["mtime_ns"])

    # ---- photos: write
    def _insert(self, rec: dict, priv: dict) -> None:
        vals = []
        for f, _ in _FIELDS:
            v = rec[f]
            vals.append(orjson.dumps(v).decode() if f == "keywords" else int(v) if f in _BOOL else v)
        vals += [priv.get(k) for k in _PRIVATE]
        self._db.execute(f"INSERT INTO photos({','.join(_ALL_COLS)}) VALUES({','.join('?' * len(_ALL_COLS))})", vals)

    def add_photos(self, recs: list[tuple[dict, dict]]) -> list[dict]:
        """Each item is (photo fields, private fields). Files already in the catalog are left out of the result."""
        added = []
        with self._tx():
            for rec, priv in recs:
                key = path_key(rec["path"])
                if key in self._by_path:
                    continue
                full = {
                    "id": new_id(), "masterId": None, "copyName": None, "fileName": os.path.basename(rec["path"]),
                    "folder": os.path.dirname(rec["path"]), "ext": os.path.splitext(rec["path"])[1].lower().lstrip("."),
                    "isRaw": False, "missing": False, "width": 0, "height": 0, "takenAt": None, "importedAt": now_iso(), "importId": "",
                    "camera": None, "lens": None, "iso": None, "shutter": None, "aperture": None, "focal": None, "filmSimulation": None,
                    "rating": 0, "flag": None, "label": None, "keywords": [], "title": "", "caption": "", "copyright": "",
                    "edited": False, "thumbRev": 1, **rec,
                }
                full["aspect"] = full["width"] / full["height"] if full["width"] and full["height"] else 1.5
                self._insert(full, {**priv, "path_key": key})
                added += self._reload([full["id"]])
        return added

    def patch_photos(self, ids: list[str], change: dict) -> list[dict]:
        change = validate_meta(change)
        add, remove = change.pop("addKeywords", []), set(change.pop("removeKeywords", []))
        with self._tx() as db:
            ids = [i for i in dict.fromkeys(ids) if i in self._photos]
            for i in ids:
                vals = dict(change)
                if add or remove or "keywords" in vals:
                    base = vals.get("keywords", self._photos[i]["keywords"])
                    vals["keywords"] = orjson.dumps([k for k in dict.fromkeys([*base, *add]) if k not in remove]).decode()
                if vals:
                    db.execute(f"UPDATE photos SET {','.join(_COL[k] + '=?' for k in vals)} WHERE id=?", (*vals.values(), i))
            return self._reload(ids)

    def update(self, i: str, **vals: Any) -> dict:
        """Internal update by public field name or private column name."""
        self.photo(i)
        cols = {_COL.get(k, k): int(v) if isinstance(v, bool) else v for k, v in vals.items()}
        with self._tx() as db:
            db.execute(f"UPDATE photos SET {','.join(c + '=?' for c in cols)} WHERE id=?", (*cols.values(), i))
            return self._reload([i])[0]

    def set_missing(self, changes: dict[str, bool]) -> list[dict]:
        with self._tx() as db:
            ids = [i for i, m in changes.items() if i in self._photos and self._photos[i]["missing"] != m]
            db.executemany("UPDATE photos SET missing=? WHERE id=?", [(int(changes[i]), i) for i in ids])
            return self._reload(ids)

    def relink(self, i: str, path: str, **extra: Any) -> list[dict]:
        """Points a master photo and all its virtual copies at a new file."""
        with self._tx():
            other = self.find_path(path)
            master = self.photo(i)["masterId"] or i
            if other and other["id"] != master:
                raise UserError(f"{os.path.basename(path)} is already in the library as another photo.", 409)
            ids = [master, *(p["id"] for p in self.copies(master))]
            if extra.get("content_hash") and extra["content_hash"] != self._priv[master]["content_hash"]:
                extra["thumbRev"] = max(self._photos[j]["thumbRev"] for j in ids) + 1  # a different picture
            out = []
            for j in ids:
                out.append(self.update(j, path=path, fileName=os.path.basename(path), folder=os.path.dirname(path), missing=False,
                                       ext=os.path.splitext(path)[1].lower().lstrip("."), path_key=path_key(path), **extra))
            return out

    def retire(self, i: str) -> list[dict]:
        """Another picture now has this photo's file name: keep the record, its edits and copies as a missing photo, off that path."""
        with self._tx():
            master = self.photo(i)["masterId"] or i
            p = self._photos[master]
            path = os.path.join(p["folder"], f".replaced-{master[:8]}", p["fileName"])  # never exists; "Find original file" sets a real one
            return [self.update(j, path=path, path_key=path_key(path), missing=True) for j in (master, *(q["id"] for q in self.copies(master)))]

    def remove(self, ids: list[str]) -> tuple[list[str], list[dict]]:
        """Forgets photos. If a master goes but its copies stay, the oldest copy takes its place.
        Returns (removed ids, records that changed as a result)."""
        with self._tx() as db:
            gone = [i for i in dict.fromkeys(ids) if i in self._photos]
            goneset, changed = set(gone), []
            for i in gone:
                if self._photos[i]["masterId"] is None:
                    changed.append([p["id"] for p in self.copies(i) if p["id"] not in goneset])
            for i in gone:
                db.execute("DELETE FROM photos WHERE id=?", (i,))
                self._touched.add(i)
                self._drop(i)
            for heirs in changed:
                if heirs:
                    db.execute("UPDATE photos SET master_id=NULL WHERE id=?", (heirs[0],))
                    db.executemany("UPDATE photos SET master_id=? WHERE id=?", [(heirs[0], j) for j in heirs[1:]])
            return gone, self._reload(j for heirs in changed for j in heirs)

    def virtual_copy(self, i: str) -> dict:
        with self._tx() as db:
            src = self.photo(i)
            master = src["masterId"] or i
            used = [int(m[1]) for p in self.copies(master) if (m := re.fullmatch(r"Copy (\d+)", p["copyName"] or ""))]
            rec = {**src, "id": new_id(), "masterId": master, "copyName": f"Copy {max(used, default=0) + 1}", "thumbRev": 1}
            self._insert(rec, self._priv[i])
            db.execute("INSERT INTO edits SELECT ?, edit, ? FROM edits WHERE photo_id=?", (rec["id"], now_iso(), i))
            return self._reload([rec["id"]])[0]

    # ---- edits. The JSON text is passed through untouched.
    def edits_json(self, ids: list[str]) -> bytes:
        """{"id": edit|null, ...} without parsing any edit."""
        out = []
        with self._lock:
            for i in dict.fromkeys(ids):
                if i in self._photos:
                    row = self._db.execute("SELECT edit FROM edits WHERE photo_id=?", (i,)).fetchone()
                    out.append(orjson.dumps(i) + b":" + (row[0].encode() if row else b"null"))
        return b"{" + b",".join(out) + b"}"

    def edit_json(self, i: str) -> bytes:
        self.photo(i)
        with self._lock:
            row = self._db.execute("SELECT edit FROM edits WHERE photo_id=?", (i,)).fetchone()
        return row[0].encode() if row else b"null"

    def put_edits(self, edits: dict[str, dict | None]) -> list[dict]:
        if any(e is not None and not isinstance(e, dict) for e in edits.values()):
            raise UserError("Those edit settings aren’t in a form Ephoto understands.")
        with self._tx() as db:
            now, ids = now_iso(), [i for i in edits if i in self._photos]
            for i in ids:
                e, p = edits[i], self._photos[i]
                if e is None:
                    db.execute("DELETE FROM edits WHERE photo_id=?", (i,))
                    if p["edited"]:  # back to the camera's own picture
                        db.execute("UPDATE photos SET edited=0, thumb_rev=thumb_rev+1, aspect=? WHERE id=?",
                                   (p["width"] / p["height"] if p["height"] else 1.5, i))
                else:
                    db.execute("INSERT INTO edits VALUES(?,?,?) ON CONFLICT(photo_id) DO UPDATE SET edit=excluded.edit, updated_at=excluded.updated_at",
                               (i, orjson.dumps(e).decode(), now))
                    if not p["edited"]:
                        db.execute("UPDATE photos SET edited=1 WHERE id=?", (i,))
            return self._reload(ids)

    def snapshots(self, i: str) -> list[dict]:
        self.photo(i)
        with self._lock:
            rows = self._db.execute("SELECT * FROM snapshots WHERE photo_id=? ORDER BY created_at DESC, rowid DESC", (i,)).fetchall()
        return [self._snap(r) for r in rows]

    @staticmethod
    def _snap(r: sqlite3.Row) -> dict:
        return {"id": r["id"], "photoId": r["photo_id"], "name": r["name"], "createdAt": r["created_at"], "edit": orjson.loads(r["edit"])}

    def add_snapshot(self, i: str, name: str, edit: dict) -> dict:
        self.photo(i)
        snap = {"id": new_id(), "photoId": i, "name": name.strip() or "Snapshot", "createdAt": now_iso(), "edit": edit}
        with self._tx() as db:
            db.execute("INSERT INTO snapshots(id,photo_id,name,created_at,edit) VALUES(?,?,?,?,?)",
                       (snap["id"], i, snap["name"], snap["createdAt"], orjson.dumps(edit).decode()))
        return snap

    def delete_snapshot(self, i: str, sid: str) -> None:
        with self._tx() as db:
            db.execute("DELETE FROM snapshots WHERE id=? AND photo_id=?", (sid, i))

    # ---- collections
    def _collection(self, r: sqlite3.Row) -> dict:
        ids = [x[0] for x in self._db.execute("SELECT photo_id FROM collection_photos WHERE collection_id=? ORDER BY seq", (r["id"],))]
        return {"id": r["id"], "name": r["name"], "kind": r["kind"], "rules": orjson.loads(r["rules"]) if r["rules"] else None,
                "photoIds": ids, "createdAt": r["created_at"]}

    def collections(self) -> list[dict]:
        with self._lock:
            return [self._collection(r) for r in self._db.execute("SELECT * FROM collections ORDER BY name COLLATE NOCASE").fetchall()]

    def collection(self, cid: str) -> dict:
        with self._lock:
            r = self._db.execute("SELECT * FROM collections WHERE id=?", (cid,)).fetchone()
            if r is None:
                raise UserError("That collection no longer exists.", 404)
            return self._collection(r)

    def save_collection(self, c: dict) -> dict:
        with self._tx() as db:
            cid = c.get("id") or new_id()
            old = db.execute("SELECT * FROM collections WHERE id=?", (cid,)).fetchone()
            name = str(c.get("name") or (old["name"] if old else "")).strip()
            if not name:
                raise UserError("A collection needs a name.")
            kind = c.get("kind") or (old["kind"] if old else "manual")
            if kind not in ("manual", "smart"):
                raise UserError("A collection is either manual or smart.")
            rules = (orjson.dumps(c["rules"]).decode() if c["rules"] is not None else None) if "rules" in c else (old["rules"] if old else None)
            db.execute("INSERT INTO collections VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind, rules=excluded.rules",
                       (cid, name, kind, rules, now_iso()))
            if c.get("photoIds") is not None:
                db.execute("DELETE FROM collection_photos WHERE collection_id=?", (cid,))
                self._add_to(cid, c["photoIds"])
            return self.collection(cid)

    def _add_to(self, cid: str, ids: list[str]) -> None:
        self._db.executemany("INSERT OR IGNORE INTO collection_photos(collection_id,photo_id) VALUES(?,?)",
                             [(cid, i) for i in ids if i in self._photos])

    def collection_photos(self, cid: str, add: list[str], remove: list[str]) -> dict:
        with self._tx() as db:
            self.collection(cid)
            db.executemany("DELETE FROM collection_photos WHERE collection_id=? AND photo_id=?", [(cid, i) for i in remove])
            self._add_to(cid, add)
            return self.collection(cid)

    def delete_collection(self, cid: str) -> None:
        with self._tx() as db:
            db.execute("DELETE FROM collections WHERE id=?", (cid,))

    # ---- presets and recipes: named JSON documents
    def docs(self, table: str) -> list[dict]:
        assert table in ("presets", "recipes")
        with self._lock:
            return [orjson.loads(r[0]) for r in self._db.execute(f"SELECT data FROM {table} ORDER BY rowid").fetchall()]

    def save_doc(self, table: str, d: dict) -> dict:
        assert table in ("presets", "recipes")
        if not str(d.get("name") or "").strip():
            raise UserError(f"A {table[:-1]} needs a name.")
        d = {**d, "id": d.get("id") or new_id(), "builtin": False}
        with self._tx() as db:
            db.execute(f"INSERT INTO {table} VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
                       (d["id"], orjson.dumps(d).decode(), now_iso()))
        return d

    def delete_doc(self, table: str, i: str) -> None:
        assert table in ("presets", "recipes")
        with self._tx() as db:
            db.execute(f"DELETE FROM {table} WHERE id=?", (i,))

    # ---- LUT index (the .cube files live in luts/)
    def luts(self) -> list[dict]:
        with self._lock:
            return [{"id": r["id"], "name": r["name"], "size": r["size"]} for r in
                    self._db.execute("SELECT * FROM luts ORDER BY name COLLATE NOCASE").fetchall()]

    def add_lut(self, i: str, name: str, size: int) -> dict:
        with self._tx() as db:
            db.execute("INSERT INTO luts VALUES(?,?,?,?)", (i, name, size, now_iso()))
        return {"id": i, "name": name, "size": size}

    def delete_lut(self, i: str) -> None:
        with self._tx() as db:
            db.execute("DELETE FROM luts WHERE id=?", (i,))

    # ---- settings
    def settings(self) -> dict:
        with self._lock:
            return {r["key"]: orjson.loads(r["value"]) for r in self._db.execute("SELECT * FROM settings").fetchall()}

    def save_settings(self, s: dict) -> None:
        with self._tx() as db:
            db.executemany("INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                           [(k, orjson.dumps(v).decode()) for k, v in s.items()])
