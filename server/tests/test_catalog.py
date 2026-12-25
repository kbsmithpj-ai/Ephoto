import sqlite3
import threading
import time

import orjson
import pytest

from ephoto import catalog as cat
from ephoto.catalog import Catalog
from ephoto.jobs import UserError


@pytest.fixture
def c(tmp_path):
    c = Catalog(tmp_path / "catalog.db")
    yield c
    c.close()


def add(c, *paths, **kw):
    return c.add_photos([({"path": p, "width": 300, "height": 200, **kw}, {"size": 1, "mtime_ns": 2, "content_hash": p}) for p in paths])


def test_photo_has_every_contract_field_and_survives_reopening(tmp_path):
    c = Catalog(tmp_path / "catalog.db")
    p = add(c, "/a/DSCF1.RAF", isRaw=True, keywords=["x"], importId="i1")[0]
    assert set(p) == {f for f, _ in cat._FIELDS} and len(p) == 31
    assert (p["fileName"], p["folder"], p["ext"], p["aspect"], p["edited"], p["missing"]) == ("DSCF1.RAF", "/a", "raf", 1.5, False, False)
    c.put_edits({p["id"]: {"v": 1, "basic": {"exposure": 0.1}}})
    c.close()
    c = Catalog(tmp_path / "catalog.db")
    q = orjson.loads(c.photos_json())
    assert q == [{**p, "edited": True}]
    assert orjson.loads(c.edit_json(p["id"])) == {"v": 1, "basic": {"exposure": 0.1}}
    c.close()


def test_same_path_is_added_once(c):
    assert len(add(c, "/a/1.raf", "/a/1.raf", "/a/2.raf")) == 2
    assert add(c, "/a/1.raf") == []


def test_ten_thousand_photos_encode_fast(c):
    add(c, *[f"/photos/2024/2024-05-06/DSCF{i:05}.RAF" for i in range(10_000)], camera="X-T3", keywords=["a", "b"])
    t = time.perf_counter()
    data = c.photos_json()
    assert time.perf_counter() - t < 0.1
    assert len(orjson.loads(data)) == 10_000


def test_patch(c):
    a, b = add(c, "/1.raf", "/2.raf", keywords=["sea"])
    out = c.patch_photos([a["id"], b["id"], "nope"], {"rating": 4, "flag": "pick", "addKeywords": ["boat", "sea", " "], "removeKeywords": ["x"]})
    assert [(p["rating"], p["flag"], p["keywords"]) for p in out] == [(4, "pick", ["sea", "boat"])] * 2
    assert c.patch_photos([a["id"]], {"flag": None, "keywords": ["only"]})[0]["keywords"] == ["only"]
    for bad in ({"rating": 6}, {"rating": True}, {"flag": "maybe"}, {"label": "pink"}, {"path": "/etc"}, {"title": 3}, {"keywords": "a"}):
        with pytest.raises(UserError):
            c.patch_photos([a["id"]], bad)


def test_edits_flag_and_reset(c):
    p = add(c, "/1.raf")[0]
    assert c.put_edits({p["id"]: {"v": 1}})[0]["edited"]
    c.update(p["id"], thumbRev=5, aspect=1.0)
    q = c.put_edits({p["id"]: None, "gone": None})[0]
    assert (q["edited"], q["thumbRev"], q["aspect"]) == (False, 6, 1.5)
    assert c.edit_json(p["id"]) == b"null"
    assert orjson.loads(c.edits_json([p["id"], "gone"])) == {p["id"]: None}


def test_snapshots(c):
    p = add(c, "/1.raf")[0]
    s = c.add_snapshot(p["id"], "Warm", {"v": 1})
    assert c.snapshots(p["id"]) == [s] and s["photoId"] == p["id"]
    c.delete_snapshot(p["id"], s["id"])
    assert c.snapshots(p["id"]) == []


def test_virtual_copies_share_the_file_and_inherit_when_the_master_goes(c):
    p = add(c, "/1.raf")[0]
    c.put_edits({p["id"]: {"v": 1, "a": 1}})
    one, two = c.virtual_copy(p["id"]), None
    two = c.virtual_copy(one["id"])
    assert (one["masterId"], one["copyName"], two["masterId"], two["copyName"]) == (p["id"], "Copy 1", p["id"], "Copy 2")
    assert one["path"] == p["path"] and one["edited"] and c.edit_json(two["id"]) == c.edit_json(p["id"])
    moved = c.relink(p["id"], "/new/1.raf")
    assert {q["path"] for q in moved} == {"/new/1.raf"} and len(moved) == 3
    gone, changed = c.remove([p["id"]])
    assert gone == [p["id"]]
    assert c.photo(one["id"])["masterId"] is None and c.photo(two["id"])["masterId"] == one["id"] and len(changed) == 2
    assert c.find_path("/new/1.raf")["id"] == one["id"]
    assert add(c, "/new/1.raf") == []


def test_relink_refuses_a_file_that_is_another_photo(c):
    a, _ = add(c, "/1.raf", "/2.raf")
    with pytest.raises(UserError, match="already in the library"):
        c.relink(a["id"], "/2.raf")
    assert c.photo(a["id"])["path"] == "/1.raf"


def test_memory_follows_a_rolled_back_change(c):
    a, b = add(c, "/1.raf", "/2.raf")
    with pytest.raises(RuntimeError):
        with c._tx():
            c.update(a["id"], rating=5)
            c.remove([b["id"]])
            raise RuntimeError
    assert c.photo(a["id"])["rating"] == 0 and c.photo(b["id"])["path"] == "/2.raf"
    assert c.find_path("/2.raf")["id"] == b["id"]


def test_collections(c):
    a, b = add(c, "/1.raf", "/2.raf")
    k = c.save_collection({"name": " Best ", "kind": "manual", "photoIds": [b["id"]]})
    assert k["name"] == "Best" and k["rules"] is None
    k = c.collection_photos(k["id"], [a["id"], b["id"], "nope"], [])
    assert k["photoIds"] == [b["id"], a["id"]]
    assert c.save_collection({"id": k["id"], "name": "Renamed"})["photoIds"] == k["photoIds"]
    c.remove([b["id"]])
    assert c.collections()[0]["photoIds"] == [a["id"]]
    smart = c.save_collection({"name": "Five", "kind": "smart", "rules": {"ratingMin": 5}})
    assert smart["rules"] == {"ratingMin": 5}
    c.delete_collection(k["id"])
    assert [x["id"] for x in c.collections()] == [smart["id"]]
    with pytest.raises(UserError):
        c.collection(k["id"])


def test_docs_and_settings(c):
    p = c.save_doc("presets", {"name": "Mine", "group": "User", "builtin": True, "edit": {"basic": {"contrast": 5}}})
    assert p["id"] and p["builtin"] is False
    c.save_doc("presets", {**p, "name": "Yours"})
    assert [x["name"] for x in c.docs("presets")] == ["Yours"]
    c.delete_doc("presets", p["id"])
    assert c.docs("presets") == []
    c.save_settings({"a": 1, "b": {"c": None}})
    c.save_settings({"a": 2})
    assert c.settings() == {"a": 2, "b": {"c": None}}


def test_daily_backup_keeps_fourteen(tmp_path, c):
    add(c, "/1.raf")
    for d in range(1, 21):
        (tmp_path / "backups").mkdir(exist_ok=True)
        (tmp_path / "backups" / f"catalog-2020-01-{d:02}.db").write_bytes(b"")
    made = c.backup()
    assert c.backup() is None
    names = sorted(f.name for f in (tmp_path / "backups").glob("*.db"))
    assert len(names) == 14 and names[-1] == made.name and names[0] == "catalog-2020-01-08.db"
    db = sqlite3.connect(made)
    assert db.execute("SELECT count(*) FROM photos").fetchone()[0] == 1
    db.close()


def test_newer_and_damaged_catalogs_are_refused(tmp_path):
    c = Catalog(tmp_path / "catalog.db")
    c._db.execute("PRAGMA user_version=99")
    c.close()
    with pytest.raises(UserError, match="newer version"):
        Catalog(tmp_path / "catalog.db")
    (tmp_path / "bad.db").write_bytes(b"not a database at all" * 100)
    with pytest.raises(UserError, match="damaged"):
        Catalog(tmp_path / "bad.db")


def test_many_threads_can_write(c):
    ids = [p["id"] for p in add(c, *[f"/{i}.raf" for i in range(40)])]
    errors = []

    def work(n):
        try:
            for i in ids:
                c.put_edits({i: {"v": 1, "n": n}})
                c.patch_photos([i], {"rating": n % 6})
        except Exception as e:
            errors.append(e)
    ts = [threading.Thread(target=work, args=(n,)) for n in range(6)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert not errors and all(p["edited"] for p in c.photos())
