import io
import json
import os
import socket
import struct
import sys
import threading
import time

import numpy as np
import pytest
from _server_fakes import fakes, jpeg, make_photo
from PIL import Image
from starlette.testclient import TestClient

from ephoto import fsbrowse
from ephoto.app import create_app
from ephoto.jobs import UserError


@pytest.fixture
def b():
    return fakes()


@pytest.fixture
def c(tmp_path, b):
    app = create_app(tmp_path / "home", 8720, backends=b)
    with TestClient(app, base_url="http://127.0.0.1:8720", raise_server_exceptions=False) as client:
        client.s = app.services
        yield client


def wait(c, job):
    for _ in range(500):
        j = next(x for x in c.get("/api/jobs").json() if x["id"] == job["id"])
        if j["state"] != "running":
            return j
        time.sleep(0.01)
    raise AssertionError("job never ended")


@pytest.fixture
def ids(c, tmp_path):
    for i in range(3):
        make_photo(tmp_path / f"pics/{i}.RAF", i)
    j = wait(c, c.post("/api/import", json={"paths": [str(tmp_path / "pics")], "recursive": True, "mode": "add"}).json())
    assert j["state"] == "done"
    return [p["id"] for p in sorted(c.get("/api/photos").json(), key=lambda p: p["fileName"])]


def parse(data):
    assert data[:4] == b"EPH1"
    n = struct.unpack_from("<I", data, 4)[0]
    off = (8 + n + 7) & ~7
    return json.loads(data[8:8 + n]), data[off:]


def eph1(head, payload):
    j = json.dumps(head).encode()
    pre = b"EPH1" + struct.pack("<I", len(j)) + j
    return pre + b"\0" * (-len(pre) % 8) + payload


def test_config_and_settings(c, b):
    c.patch("/api/settings", json={"theme": {"thumb": 3}})
    r = c.get("/api/config").json()
    assert set(r) == {"version", "platform", "dataDir", "cacheBytes", "cacheLimitBytes", "ai", "settings"}
    assert r["cacheBytes"] == 123 and r["cacheLimitBytes"] == 456 and r["ai"] == {"subject": True, "face": False, "inpaint": False}
    assert r["settings"] == {"theme": {"thumb": 3}}
    assert c.post("/api/cache/clear").json() == {"ok": True} and b.raw.cleared == 1


def test_errors_are_sentences(c, ids):
    for r, status in [(c.get("/api/photos/nope/info"), 404), (c.patch("/api/photos", json={"ids": ids, "set": {"rating": 9}}), 400),
                      (c.patch("/api/photos", json={"ids": 3}), 422), (c.get(f"/api/photos/{ids[0]}/pixels?level=huge"), 422),
                      (c.get(f"/api/photos/{ids[0]}/mask?kind=sky"), 422), (c.get(f"/api/photos/{ids[0]}/thumb?size=9"), 400)]:
        assert r.status_code == status, r.text
        assert isinstance(r.json()["detail"], str) and r.json()["detail"].endswith((".", ")"))


def test_thumbs(c, ids):
    u = f"/api/photos/{ids[0]}/thumb"
    r = c.get(u + "?size=256&v=1")
    assert r.headers["content-type"] == "image/jpeg" and "immutable" in r.headers["cache-control"]
    assert max(Image.open(io.BytesIO(r.content)).size) == 256
    assert c.get(u + "?size=256&v=1", headers={"if-none-match": r.headers["etag"]}).status_code == 304
    assert "no-cache" in c.get(u + "?v=9").headers["cache-control"]
    # a render that arrives for an unedited photo is ignored
    assert c.put(u + "?aspect=1", content=jpeg()).json()["thumbRev"] == 1
    c.put(f"/api/photos/{ids[0]}/edit", json={"edit": {"v": 1}})
    p = c.put(u + "?aspect=0.8", content=jpeg((200, 10, 10), (800, 1000))).json()
    assert (p["thumbRev"], p["aspect"]) == (2, 0.8)
    im = Image.open(io.BytesIO(c.get(u + "?size=512&v=2").content))
    assert im.size == (410, 512) and im.getpixel((5, 5))[0] > 150
    assert c.put(u + "?aspect=1", content=b"junk").status_code == 400
    # clearing the cache never loses a rendered thumbnail
    c.post("/api/cache/clear")
    assert Image.open(io.BytesIO(c.get(u + "?size=1600&v=2").content)).size == (800, 1000)
    v = c.post(f"/api/photos/{ids[0]}/copy").json()
    assert Image.open(io.BytesIO(c.get(f"/api/photos/{v['id']}/thumb?size=1600").content)).size == (800, 1000)
    p = c.put(f"/api/photos/{ids[0]}/edit", json={"edit": None}).json()
    assert (p["edited"], p["thumbRev"], p["aspect"]) == (False, 3, 1.5)
    assert Image.open(io.BytesIO(c.get(u + "?size=1600&v=3").content)).size == (300, 200)


def test_edits_and_snapshots(c, ids):
    e = {"v": 1, "basic": {"exposure": 0.30000000000000004}, "unknown": [1, None, "é"]}
    assert c.get(f"/api/photos/{ids[0]}/edit").json() == {"edit": None}
    out = c.post("/api/edits/put", json={"edits": {ids[0]: e, ids[1]: e, "nope": e}}).json()
    assert [p["id"] for p in out] == ids[:2] and all(p["edited"] for p in out)
    assert c.post("/api/edits/get", json={"ids": ids}).json() == {ids[0]: e, ids[1]: e, ids[2]: None}
    assert c.get(f"/api/photos/{ids[0]}/edit").json() == {"edit": e}
    s = c.post(f"/api/photos/{ids[0]}/snapshots", json={"name": "A", "edit": e}).json()
    assert c.get(f"/api/photos/{ids[0]}/snapshots").json() == [s]
    c.delete(f"/api/photos/{ids[0]}/snapshots/{s['id']}")
    assert c.get(f"/api/photos/{ids[0]}/snapshots").json() == []


def test_binary_routes(c, ids, b):
    head, data = parse(c.get(f"/api/photos/{ids[0]}/pixels?level=preview").content)
    assert head == {"width": 300, "height": 200} and len(data) == 300 * 200 * 6
    head, data = parse(c.post(f"/api/photos/{ids[0]}/heal", json={"ops": [{"id": "a"}, {"id": "b"}], "level": "full"}).content)
    assert [p["opId"] for p in head["patches"]] == ["a", "b"] and head["sources"] == {"a": None, "b": None}
    v = np.frombuffer(data, np.float16)
    assert len(v) == 96 and v[0] == 200 and v[48] == 201
    assert parse(c.post(f"/api/photos/{ids[0]}/heal", json={"ops": [], "level": "small"}).content)[1] == b""
    head, data = parse(c.get(f"/api/photos/{ids[0]}/mask?kind=object&x=0.5&y=0.5").content)
    assert head["width"] == 4 and head["height"] == 3 and head["kind"] == "object" and data == bytes(range(12))
    assert c.post(f"/api/photos/{ids[0]}/blemishes", json={"scope": "skin", "sensitivity": 50}).json()["spots"][0]["kind"] == "skin"
    assert c.get(f"/api/photos/{ids[0]}/analyze").json()["medianEv"] == -2
    assert c.get(f"/api/photos/{ids[0]}/info").json()["id"] == ids[0]
    c.post("/api/prefetch", json={"ids": [ids[1], "nope"]})
    assert len(b.raw.prefetched) == 1


def test_export(c, ids, b):
    px = np.arange(2 * 3 * 3, dtype="<u2").reshape(2, 3, 3)
    head = {"photoId": ids[0], "settings": {"format": "tiff"}, "seq": 7, "width": 3, "height": 2, "bits": 16}
    r = c.post("/api/export/image", content=eph1(head, px.tobytes()))
    assert r.json() == {"path": "/out/a.jpg", "bytes": 36, "skipped": False}
    assert (b.encode.last[0] == px).all() and b.encode.last[3] == 7
    assert c.post("/api/export/image", content=eph1(head, px.tobytes()[:-2])).status_code == 400
    assert c.post("/api/export/image", content=b"zzz").status_code == 400
    r = c.post("/api/export/image", content=eph1({**head, "settings": {"dest": "/denied"}}, px.tobytes()))
    assert r.status_code == 403 and "/denied" in r.json()["detail"]


def test_missing_original(c, ids, tmp_path):
    os.rename(tmp_path / "pics", tmp_path / "moved")
    r = c.get(f"/api/photos/{ids[0]}/pixels")
    assert r.status_code == 404 and "can’t be found" in r.json()["detail"]
    assert next(p for p in c.get("/api/photos").json() if p["id"] == ids[0])["missing"]
    assert c.get(f"/api/photos/{ids[0]}/thumb?size=256&v=1").status_code == 200  # the grid keeps its picture
    # a different photo is refused, the right one brings its neighbours with it
    r = c.post(f"/api/photos/{ids[0]}/locate", json={"path": str(tmp_path / "moved/1.RAF")})
    assert r.status_code == 409 and "0.RAF" in r.json()["detail"]
    twin = make_photo(tmp_path / "other/0.RAF", 8, taken="2025-01-02T03:04:05")
    r = c.post(f"/api/photos/{ids[0]}/locate", json={"path": twin})
    assert r.status_code == 409 and "same name" in r.json()["detail"]
    p = c.post(f"/api/photos/{ids[0]}/locate", json={"path": str(tmp_path / "moved/0.RAF")}).json()
    assert not p["missing"] and p["folder"] == str(tmp_path / "moved")
    assert {q["folder"] for q in c.get("/api/photos").json()} == {str(tmp_path / "moved")}
    assert not any(q["missing"] for q in c.get("/api/photos").json())


def test_remove_and_trash(c, ids, tmp_path, monkeypatch):
    trashed = []

    def trash(p):
        if p.endswith("1.RAF"):
            raise PermissionError(13, "Permission denied")
        trashed.append(p)
        os.rename(p, p + ".trashed")
    monkeypatch.setattr(fsbrowse, "trash", trash)
    copy = c.post(f"/api/photos/{ids[2]}/copy").json()["id"]
    c.post("/api/photos/remove", json={"ids": [copy], "deleteFiles": True})
    assert trashed == [] and len(c.get("/api/photos").json()) == 3
    c.post(f"/api/photos/{ids[2]}/copy")
    r = c.post("/api/photos/remove", json={"ids": ids[1:], "deleteFiles": True})
    assert r.status_code == 409 and "1.RAF" in r.json()["detail"] and len(trashed) == 1
    assert [p["id"] for p in c.get("/api/photos").json()] == ids[:2]
    c.post("/api/photos/remove", json={"ids": ids})
    assert c.get("/api/photos").json() == [] and (tmp_path / "pics/0.RAF").exists()


def test_deleting_an_old_photo_spares_the_new_one_with_its_name(c, tmp_path, monkeypatch):
    """The card was formatted since, and its numbering started over."""
    trashed = []
    monkeypatch.setattr(fsbrowse, "trash", trashed.append)
    f = make_photo(tmp_path / "card/DSCF1.RAF", 1)
    wait(c, c.post("/api/import", json={"paths": [f]}).json())
    make_photo(f, 2, taken="2025-01-02T03:04:05")
    os.utime(f, (2e9, 2e9))
    c.post("/api/photos/remove", json={"ids": [c.get("/api/photos").json()[0]["id"]], "deleteFiles": True})
    assert trashed == [] and c.get("/api/photos").json() == []


def test_upload(c, tmp_path):
    data = open(make_photo(tmp_path / "x.RAF", 9), "rb").read()
    p = c.post("/api/upload?name=..%2f..%2fDSCF1.RAF&importId=imp1", content=data).json()
    assert p["fileName"] == "DSCF1.RAF" and p["importId"] == "imp1" and p["folder"].endswith("Uploads")
    assert c.post("/api/upload?name=other.RAF&importId=imp1", content=data).json()["id"] == p["id"]
    other = open(make_photo(tmp_path / "y.RAF", 10), "rb").read()
    assert c.post("/api/upload?name=DSCF1.RAF&importId=imp1", content=other).json()["fileName"] == "DSCF1-1.RAF"
    assert c.post("/api/upload?name=a.exe&importId=i", content=b"MZ").status_code == 415
    assert c.post("/api/upload?name=a.RAF&importId=i", content=b"junk").status_code == 415
    assert c.post("/api/upload?name=a.RAF&importId=i", content=b"").status_code == 400
    assert sorted(os.listdir(p["folder"])) == ["DSCF1-1.RAF", "DSCF1.RAF"]
    for i, (asked, made) in enumerate({"Summer in Italy": "Summer in Italy", "../../Rome": "-..-Rome", "a/b": "a-b"}.items()):
        photo = open(make_photo(tmp_path / f"f{i}.RAF", 20 + i), "rb").read()
        q = c.post("/api/upload", params={"name": "DSCF1.RAF", "importId": "imp2", "folder": asked}, content=photo).json()
        assert q["folder"] == os.path.join(p["folder"], made) and os.path.isfile(q["path"]) and q["fileName"] == "DSCF1.RAF"
    assert c.post("/api/upload?name=a.RAF&folder=..", content=data).status_code == 400


def test_fs(c, tmp_path, monkeypatch):
    make_photo(tmp_path / "fs/DCIM/100_FUJI/1.RAF", 1)
    make_photo(tmp_path / "fs/DCIM/100_FUJI/1.JPG", 1)
    make_photo(tmp_path / "fs/DCIM/101_FUJI/2.JPG", 1)
    make_photo(tmp_path / "fs/top.jpg", 1)
    (tmp_path / "fs/.hidden").mkdir()
    r = c.get("/api/fs", params={"path": str(tmp_path / "fs")}).json()
    assert [(e["name"], e["isDir"], e["photoCount"]) for e in r["entries"]] == [("DCIM", True, 2), ("top.jpg", False, 1)]
    assert r["photoCount"] == 1 and r["parent"] == str(tmp_path)
    assert r["places"][0]["kind"] == "home" and c.get("/api/fs").json()["path"] == os.path.expanduser("~")
    monkeypatch.setattr(fsbrowse, "_volumes", lambda: [("X-T3", str(tmp_path / "fs")), ("Disk", str(tmp_path))])
    assert [(p["name"], p["kind"]) for p in c.get("/api/fs").json()["places"] if p["kind"] in ("camera", "volume")] == [("X-T3", "camera"), ("Disk", "volume")]
    assert c.get("/api/fs", params={"path": str(tmp_path / "no")}).status_code == 404
    assert "not a folder" in c.get("/api/fs", params={"path": str(tmp_path / "fs/top.jpg")}).json()["detail"]


def test_fs_never_looks_inside_folders_macos_guards(c, tmp_path, monkeypatch):
    home = tmp_path / "Users/me"
    make_photo(home / "Desktop/1.RAF", 1)
    make_photo(home / "work/2.RAF", 2)
    monkeypatch.setattr(fsbrowse, "MAC", True)
    monkeypatch.setattr(fsbrowse, "_volumes", lambda: [])
    monkeypatch.setenv("HOME", str(home))
    for folder, counts in ((home, {"Desktop": 0, "work": 1}), (home.parent, {"me": 1}), (home / "Desktop", {"1.RAF": 1})):
        assert {e["name"]: e["photoCount"] for e in c.get("/api/fs", params={"path": str(folder)}).json()["entries"]} == counts


@pytest.mark.skipif(sys.platform == "win32" or os.geteuid() == 0, reason="needs an ordinary user")
def test_fs_permission(c, tmp_path):
    (tmp_path / "locked").mkdir(mode=0)
    assert c.get("/api/fs", params={"path": str(tmp_path / "locked")}).status_code == 403


def test_permission_sentence():
    assert "isn’t allowed" in str(fsbrowse.friendly_os_error(PermissionError(13, "x"), "/a/b"))


def test_collections_presets_recipes(c, ids):
    k = c.post("/api/collections", json={"name": "A"}).json()
    assert k["kind"] == "manual"
    assert c.post(f"/api/collections/{k['id']}/photos", json={"add": ids[:2], "remove": []}).json()["photoIds"] == ids[:2]
    assert len(c.get("/api/collections").json()) == 1
    assert c.delete(f"/api/collections/{k['id']}").json() == {"ok": True}
    assert c.post("/api/collections", json={}).status_code == 400
    for kind in ("presets", "recipes"):
        d = c.post(f"/api/{kind}", json={"name": "A", "steps": []}).json()
        assert c.get(f"/api/{kind}").json() == [d]
        c.delete(f"/api/{kind}/{d['id']}")
        assert c.get(f"/api/{kind}").json() == []


def test_luts(c):
    cube = 'TITLE "x"\nLUT_3D_SIZE 2\n' + "0 0.5 1\n" * 8
    r = c.post("/api/luts", json={"name": "Film.cube", "cube": cube}).json()
    assert r["name"] == "Film" and r["size"] == 2 and c.get("/api/luts").json() == [r]
    assert c.get(f"/api/luts/{r['id']}").text == cube
    for bad in ("hello", "LUT_1D_SIZE 4\n", "LUT_3D_SIZE 2\n0 0 0\n"):
        assert c.post("/api/luts", json={"name": "x", "cube": bad}).status_code == 415
    c.delete(f"/api/luts/{r['id']}")
    assert c.get(f"/api/luts/{r['id']}").status_code == 404 and c.get("/api/luts/..%2f..%2fcatalog").status_code == 404


def test_reveal(c, ids, monkeypatch):
    seen = []
    monkeypatch.setattr(fsbrowse, "reveal", seen.append)
    c.post(f"/api/photos/{ids[0]}/reveal")
    c.post("/api/reveal", json={"path": "/tmp"})
    assert seen[0].endswith("0.RAF") and seen[1] == "/tmp"
    assert c.post("/api/reveal", json={"path": "relative"}).status_code == 400


def test_events_and_disconnects_on_a_real_server(tmp_path, b):
    """Live stream, heartbeat-free shutdown, and dropped requests need real sockets."""
    import httpx
    import uvicorn
    make_photo(tmp_path / "pics/a.RAF", 1)
    with socket.create_server(("127.0.0.1", 0)) as free:
        port = free.getsockname()[1]
    app = create_app(tmp_path / "home", port, backends=b)
    server = uvicorn.Server(uvicorn.Config(app, port=port, log_level="error"))
    t = threading.Thread(target=server.run)
    t.start()
    while not server.started:
        assert t.is_alive(), f"port {port} is taken"
        time.sleep(0.01)
    base = f"http://127.0.0.1:{port}/api"
    got = []

    def listen():
        try:
            with httpx.stream("GET", base + "/events", timeout=20, trust_env=False) as r:
                assert r.headers["content-type"].startswith("text/event-stream")
                for line in r.iter_lines():
                    if line.startswith("data: "):
                        got.append(json.loads(line[6:]))
        except httpx.HTTPError:
            pass
    lt = threading.Thread(target=listen)
    lt.start()
    with httpx.Client(trust_env=False, timeout=10) as h:
        while not app.services.bus._subs:
            time.sleep(0.01)
        h.post(base + "/import", json={"paths": [str(tmp_path / "pics")], "recursive": True, "mode": "add"})
        for _ in range(300):
            if any(e["type"] == "job" and e["job"]["state"] == "done" for e in got):
                break
            time.sleep(0.01)
        assert [e["photos"][0]["fileName"] for e in got if e["type"] == "photos"] == ["a.RAF"]
        i = h.get(base + "/photos").json()[0]["id"]
        # five windows give up on a slow decode: what runs finishes, what waits is dropped
        b.raw.delay, b.raw.decodes = 0.5, 0
        ts = [threading.Thread(target=lambda: pytest.raises(httpx.ReadTimeout, httpx.get, f"{base}/photos/{i}/pixels?level=full", timeout=0.15, trust_env=False)) for _ in range(6)]
        [x.start() for x in ts]
        [x.join() for x in ts]
        time.sleep(1.2)
        assert b.raw.decodes == 2  # the two workers of the full-size line
        b.raw.delay = 0
        assert h.get(f"{base}/photos/{i}/pixels?level=full").status_code == 200
    app.services.bus.close()
    server.should_exit = True
    begin = time.time()
    t.join(5)
    lt.join(5)
    assert not t.is_alive() and not lt.is_alive() and time.time() - begin < 3


@pytest.fixture
def drive_home(tmp_path, monkeypatch):
    monkeypatch.setattr(fsbrowse, "MAC", True)
    monkeypatch.setattr(fsbrowse, "WIN", False)
    monkeypatch.setattr(fsbrowse.Path, "home", classmethod(lambda _: tmp_path))
    return tmp_path


def test_google_drive_folder(c, drive_home):
    assert c.get("/api/drive").json() == []
    root = drive_home / "Library/CloudStorage/GoogleDrive-me@example.com"
    root.mkdir(parents=True)
    (root.parent / "Dropbox").mkdir()
    assert c.get("/api/drive").json() == [{"account": "me@example.com", "path": str(root)}]
    assert "signed in" in c.post("/api/drive", json={"path": str(root)}).json()["detail"]  # the app isn't running
    (root / "My Drive").mkdir()
    for _ in range(2):
        assert c.post("/api/drive", json={"path": str(root)}).json() == {"path": str(root / "My Drive/Ephoto")}
    assert (root / "My Drive/Ephoto").is_dir()
    assert c.post("/api/drive", json={"path": str(drive_home)}).status_code == 404


def test_google_drive_kept_in_the_home_folder(c, drive_home):
    (drive_home / "My Drive").mkdir()
    (drive_home / "My Drive old").mkdir()
    path = str(drive_home / "My Drive")
    assert c.get("/api/drive").json() == [{"account": "My Drive", "path": path}]
    assert c.post("/api/drive", json={"path": path}).json() == {"path": str(drive_home / "My Drive/Ephoto")}


def test_no_export_to_a_drive_that_is_signed_out(drive_home):
    from ephoto import drive
    root = drive_home / "Library/CloudStorage/GoogleDrive-me@example.com"
    with pytest.raises(UserError, match="isn’t signed in"):
        drive.check(str(root / "My Drive/Ephoto"))
    root.mkdir(parents=True)
    drive.check(str(root / "My Drive/Ephoto"))
    drive.check("")
    drive.check(str(drive_home / "Pictures"))
