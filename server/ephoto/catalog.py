"""The catalog: one SQLite file holding everything Ephoto knows, never the photos themselves.

Photo records are also kept in memory, each with its JSON already encoded, so sending the whole
library to the browser is a single join. Every change goes to SQLite first, then to memory, under one lock.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import os
import re
import sqlite3
import sys
import threading
import unicodedata
import uuid
from contextlib import contextmanager, suppress
from pathlib import Path
from typing import Any, Callable, Iterable, Iterator

import orjson

from .jobs import UserError

KEEP_BACKUPS = 14

# (public field, column). Order = SELECT order.
_FIELDS = [(f, re.sub("[A-Z]", lambda m: "_" + m[0].lower(), f)) for f in (
    "id masterId copyName path fileName folder ext isRaw missing width height takenAt importedAt importId camera lens iso shutter aperture focal "
    "filmSimulation rating flag label keywords title caption copyright edited thumbRev aspect").split()]
_COL = dict(_FIELDS)
_BOOL = ("isRaw", "missing", "edited")
# server-side bookkeeping, not sent to the client
_PRIVATE = ["path_key", "size", "mtime_ns", "content_hash", "sibling"]
_SELECT = f"SELECT {','.join([*_COL.values(), *_PRIVATE])} FROM photos"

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


def path_fields(path: str) -> dict[str, str]:
    return {"path": path, "fileName": os.path.basename(path), "folder": os.path.dirname(path),
            "ext": os.path.splitext(path)[1].lower().lstrip(".")}


def file_facts(st: os.stat_result, content_hash: str) -> dict[str, Any]:
    """What the catalog keeps about an original to notice when it changes."""
    return {"size": st.st_size, "mtime_ns": st.st_mtime_ns, "content_hash": content_hash}


def _aspect(width: int, height: int) -> float:
    return width / height if width and height else 1.5


def _cells(vals: dict) -> dict[str, Any]:
    """Public fields and private columns as {column: SQLite value}."""
    return {_COL.get(k, k): orjson.dumps(v).decode() if k == "keywords" else v for k, v in vals.items()}


def _are_words(v: Any) -> bool:
    return isinstance(v, list) and all(isinstance(k, str) for k in v)


# what the client may change: (is this value fine?, what to say if not)
_EDITABLE: dict[str, tuple[Callable[[Any], bool], str]] = {
    "rating": (lambda v: type(v) is int and 0 <= v <= 5, "A rating must be a whole number from 0 to 5."),
    "flag": (lambda v: v in (None, "pick", "reject"), "A flag must be pick, reject or none."),
    "label": (lambda v: v in (None, "red", "yellow", "green", "blue", "purple"), "That color label doesn’t exist."),
    **{k: (lambda v: isinstance(v, str), f"The {k} must be text.") for k in ("title", "caption", "copyright")},
    **{k: (_are_words, "Keywords must be a list of words.") for k in ("keywords", "addKeywords", "removeKeywords")},
}


def validate_meta(s: dict) -> dict:
    """Checks a metadata change from the client; returns it cleaned."""
    for k, v in s.items():
        if k not in _EDITABLE:
            raise UserError(f"“{k}” can’t be changed.")
        fine, complaint = _EDITABLE[k]
        if not fine(v):
            raise UserError(complaint)
    return {k: [w.strip() for w in v if w.strip()] if isinstance(v, list) else v for k, v in s.items()}


class Catalog:
    def __init__(self, path: Path):
        self.path = path
        self.backup_dir = path.parent / "backups"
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
        for row in self._db.execute(f"{_SELECT} ORDER BY imported_at, rowid"):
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
                self._reload(list(self._touched))  # memory follows the database back
                raise

    def _rows(self, sql: str, *args: Any) -> list[sqlite3.Row]:
        with self._lock:
            return self._db.execute(sql, args).fetchall()

    def _run(self, sql: str, *args: Any) -> None:
        with self._tx() as db:
            db.execute(sql, args)

    def _remember(self, row: sqlite3.Row) -> None:
        i = row["id"]
        self._forget(i)
        p: dict[str, Any] = {f: row[c] for f, c in _FIELDS}
        p.update({f: bool(p[f]) for f in _BOOL}, keywords=orjson.loads(p["keywords"]))
        self._photos[i] = p
        self._json[i] = orjson.dumps(p)
        self._priv[i] = {k: row[k] for k in _PRIVATE}
        if p["masterId"]:
            self._copies.setdefault(p["masterId"], {})[i] = None
        else:
            self._by_path[row["path_key"]] = i
            self._by_hash.setdefault(row["content_hash"], set()).add(i)

    def _forget(self, i: str) -> None:
        """Drops the look-ups; the record keeps its place in the list until it is popped or replaced."""
        priv = self._priv.get(i)
        if priv is None:
            return
        self._copies.get(self._photos[i]["masterId"], {}).pop(i, None)
        if self._by_path.get(priv["path_key"]) == i:
            del self._by_path[priv["path_key"]]
        self._by_hash.get(priv["content_hash"], set()).discard(i)

    def _reload(self, ids: Iterable[str]) -> list[dict]:
        """Brings memory in line with the database. Returns the photos that are still there."""
        out = []
        for i in ids:
            self._touched.add(i)
            if row := self._db.execute(f"{_SELECT} WHERE id=?", (i,)).fetchone():
                self._remember(row)
                out.append(self._photos[i])
            else:
                self._forget(i)
                for d in (self._photos, self._json, self._priv):
                    d.pop(i, None)
        return out

    def close(self) -> None:
        with self._lock:
            with suppress(sqlite3.Error):
                self._db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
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

    def find_hash(self, content_hash: str) -> list[dict]:
        with self._lock:
            return [self._photos[i] for i in self._by_hash.get(content_hash, ())]

    def copies(self, i: str) -> list[dict]:
        with self._lock:
            out = [self._photos[j] for j in self._copies.get(i, ())]
        return sorted(out, key=lambda p: (len(p["copyName"] or ""), p["copyName"] or ""))  # Copy 2 before Copy 10

    def family(self, i: str) -> list[str]:
        """A photo's master and all its virtual copies: the records that share one file."""
        master = self.photo(i)["masterId"] or i
        return [master, *(p["id"] for p in self.copies(master))]

    def content_key(self, i: str) -> str:
        p, v = self.photo(i), self._priv[i]
        return content_key(p["path"], v["size"], v["mtime_ns"])

    # ---- photos: write
    def _insert(self, rec: dict, priv: dict) -> dict:
        row = _cells({**rec, **priv})
        self._db.execute(f"INSERT INTO photos({','.join(row)}) VALUES({','.join('?' * len(row))})", list(row.values()))
        return self._reload([rec["id"]])[0]

    def add_photos(self, recs: list[tuple[dict, dict]]) -> list[dict]:
        """Each item is (photo fields, private fields). Files already in the catalog are left out of the result."""
        added = []
        with self._tx():
            for rec, priv in recs:
                key = path_key(rec["path"])
                if key not in self._by_path:
                    full = {"id": new_id(), **path_fields(rec["path"]), "isRaw": False, "importedAt": now_iso(), "importId": "",
                            "aspect": _aspect(rec["width"], rec["height"]), **rec}
                    added.append(self._insert(full, {**priv, "path_key": key}))
        return added

    def patch_photos(self, ids: list[str], change: dict) -> list[dict]:
        change = validate_meta(change)
        add, remove = change.pop("addKeywords", []), change.pop("removeKeywords", [])
        with self._tx():
            out = []
            for i in dict.fromkeys(ids):
                if i in self._photos:
                    words = [*change.get("keywords", self._photos[i]["keywords"]), *add]
                    out.append(self.update(i, **{**change, "keywords": [k for k in dict.fromkeys(words) if k not in remove]}))
            return out

    def update(self, i: str, **vals: Any) -> dict:
        """Internal update by public field name or private column name."""
        self.photo(i)
        cells = _cells(vals)
        with self._tx() as db:
            db.execute(f"UPDATE photos SET {','.join(c + '=?' for c in cells)} WHERE id=?", (*cells.values(), i))
            return self._reload([i])[0]

    def set_missing(self, changes: dict[str, bool]) -> list[dict]:
        with self._tx():
            return [self.update(i, missing=m) for i, m in changes.items() if i in self._photos and self._photos[i]["missing"] != m]

    def relink(self, i: str, path: str, **extra: Any) -> list[dict]:
        """Points a master photo and all its virtual copies at a new file."""
        with self._tx():
            other, ids = self.find_path(path), self.family(i)
            if other and other["id"] != ids[0]:
                raise UserError(f"{os.path.basename(path)} is already in the library as another photo.", 409)
            if extra.get("content_hash") not in (None, self._priv[ids[0]]["content_hash"]):
                extra["thumbRev"] = max(self._photos[j]["thumbRev"] for j in ids) + 1  # a different picture
            return [self.update(j, **path_fields(path), path_key=path_key(path), missing=False, **extra) for j in ids]

    def retire(self, i: str) -> list[dict]:
        """Another picture now has this photo's file name: keep the record, its edits and copies as a missing photo, off that path."""
        with self._tx():
            ids = self.family(i)
            p = self._photos[ids[0]]
            path = os.path.join(p["folder"], f".replaced-{ids[0][:8]}", p["fileName"])  # never exists; "Find original file" sets a real one
            return [self.update(j, path=path, path_key=path_key(path), missing=True) for j in ids]

    def remove(self, ids: list[str]) -> tuple[list[str], list[dict]]:
        """Forgets photos. If a master goes but its copies stay, the oldest copy takes its place.
        Returns (removed ids, records that changed as a result)."""
        with self._tx() as db:
            gone, changed = [i for i in dict.fromkeys(ids) if i in self._photos], []
            for i in gone:
                heirs = [p["id"] for p in self.copies(i) if p["id"] not in gone]
                db.execute("DELETE FROM photos WHERE id=?", (i,))
                self._reload([i])
                changed += [self.update(j, masterId=None if j == heirs[0] else heirs[0]) for j in heirs]
            return gone, changed

    def virtual_copy(self, i: str) -> dict:
        with self._tx() as db:
            src = self.photo(i)
            master = src["masterId"] or i
            used = [int(m[1]) for p in self.copies(master) if (m := re.fullmatch(r"Copy (\d+)", p["copyName"] or ""))]
            rec = {**src, "id": new_id(), "masterId": master, "copyName": f"Copy {max(used, default=0) + 1}", "thumbRev": 1}
            copy = self._insert(rec, self._priv[i])
            db.execute("INSERT INTO edits SELECT ?, edit, ? FROM edits WHERE photo_id=?", (rec["id"], now_iso(), i))
            return copy

    # ---- edits. The JSON text is passed through untouched.
    def edits_json(self, ids: list[str]) -> bytes:
        """{"id": edit|null, ...} without parsing any edit."""
        with self._lock:
            return b"{" + b",".join(orjson.dumps(i) + b":" + self.edit_json(i) for i in dict.fromkeys(ids) if i in self._photos) + b"}"

    def edit_json(self, i: str) -> bytes:
        self.photo(i)
        rows = self._rows("SELECT edit FROM edits WHERE photo_id=?", i)
        return rows[0]["edit"].encode() if rows else b"null"

    def put_edits(self, edits: dict[str, dict | None]) -> list[dict]:
        with self._tx() as db:
            now, ids = now_iso(), [i for i in edits if i in self._photos]
            for i in ids:
                e, p = edits[i], self._photos[i]
                if e is None:
                    db.execute("DELETE FROM edits WHERE photo_id=?", (i,))
                    if p["edited"]:  # back to the camera's own picture
                        self.update(i, edited=False, thumbRev=p["thumbRev"] + 1, aspect=_aspect(p["width"], p["height"]))
                else:
                    db.execute("INSERT OR REPLACE INTO edits VALUES(?,?,?)", (i, orjson.dumps(e).decode(), now))
                    if not p["edited"]:
                        self.update(i, edited=True)
            return [self._photos[i] for i in ids]

    def snapshots(self, i: str) -> list[dict]:
        self.photo(i)
        return [{**dict(r), "edit": orjson.loads(r["edit"])} for r in self._rows(
            "SELECT id, photo_id photoId, name, created_at createdAt, edit FROM snapshots WHERE photo_id=? ORDER BY created_at DESC, rowid DESC", i)]

    def add_snapshot(self, i: str, name: str, edit: dict) -> dict:
        self.photo(i)
        snap = {"id": new_id(), "photoId": i, "name": name.strip() or "Snapshot", "createdAt": now_iso(), "edit": edit}
        self._run("INSERT INTO snapshots(id,photo_id,name,created_at,edit) VALUES(?,?,?,?,?)",
                  snap["id"], i, snap["name"], snap["createdAt"], orjson.dumps(edit).decode())
        return snap

    def delete_snapshot(self, i: str, sid: str) -> None:
        self._run("DELETE FROM snapshots WHERE id=? AND photo_id=?", sid, i)

    # ---- collections
    def collections(self, cid: str | None = None) -> list[dict]:
        """All collections, or only the one with that id."""
        with self._lock:
            return [{**dict(r), "rules": orjson.loads(r["rules"] or "null"), "photoIds": [
                x["photo_id"] for x in self._rows("SELECT photo_id FROM collection_photos WHERE collection_id=? ORDER BY seq", r["id"])]}
                for r in self._rows("SELECT id, name, kind, rules, created_at createdAt FROM collections WHERE id=ifnull(?,id) ORDER BY name COLLATE NOCASE", cid)]

    def collection(self, cid: str) -> dict:
        if found := self.collections(cid):
            return found[0]
        raise UserError("That collection no longer exists.", 404)

    def save_collection(self, c: dict) -> dict:
        with self._tx() as db:
            cid = c.get("id") or new_id()
            old = next(iter(self.collections(cid)), {"name": "", "kind": "manual", "rules": None})
            name, kind = str(c.get("name") or old["name"]).strip(), c.get("kind") or old["kind"]
            if not name:
                raise UserError("A collection needs a name.")
            if kind not in ("manual", "smart"):
                raise UserError("A collection is either manual or smart.")
            rules = c.get("rules", old["rules"])
            db.execute("INSERT INTO collections VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind, rules=excluded.rules",
                       (cid, name, kind, None if rules is None else orjson.dumps(rules).decode(), now_iso()))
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
        self._run("DELETE FROM collections WHERE id=?", cid)

    # ---- presets and recipes: named JSON documents
    def docs(self, table: str) -> list[dict]:
        return [orjson.loads(r["data"]) for r in self._rows(f"SELECT data FROM {table} ORDER BY rowid")]

    def save_doc(self, table: str, d: dict) -> dict:
        if not str(d.get("name") or "").strip():
            raise UserError(f"A {table[:-1]} needs a name.")
        d = {**d, "id": d.get("id") or new_id(), "builtin": False}
        self._run(f"INSERT INTO {table} VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data", d["id"], orjson.dumps(d).decode(), now_iso())
        return d

    def delete_doc(self, table: str, i: str) -> None:
        self._run(f"DELETE FROM {table} WHERE id=?", i)

    # ---- LUT index (the .cube files live in luts/)
    def luts(self) -> list[dict]:
        return [dict(r) for r in self._rows("SELECT id, name, size FROM luts ORDER BY name COLLATE NOCASE")]

    def add_lut(self, i: str, name: str, size: int) -> dict:
        self._run("INSERT INTO luts VALUES(?,?,?,?)", i, name, size, now_iso())
        return {"id": i, "name": name, "size": size}

    def delete_lut(self, i: str) -> None:
        self._run("DELETE FROM luts WHERE id=?", i)

    # ---- settings
    def settings(self) -> dict:
        return {r["key"]: orjson.loads(r["value"]) for r in self._rows("SELECT * FROM settings")}

    def save_settings(self, s: dict) -> None:
        with self._tx() as db:
            db.executemany("INSERT OR REPLACE INTO settings VALUES(?,?)", [(k, orjson.dumps(v).decode()) for k, v in s.items()])
