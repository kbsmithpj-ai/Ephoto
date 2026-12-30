import os
import shutil
import stat
import threading
import time
from pathlib import Path

import pytest
from _server_fakes import fakes, make_photo

from ephoto.importer import dated_folder, relink_siblings, scan, verified_copy
from ephoto.jobs import Job, UserError
from ephoto.services import Services


@pytest.fixture
def s(tmp_path):
    s = Services(tmp_path / "home", fakes())
    s.events = []
    s.importer.publish = s.events.append
    yield s
    s.stop()


def idle_job():
    return Job(lambda event: None, "import", "t", 0)


def run(s, *paths, mode="add", dest=None, recursive=True, **kw):
    done = threading.Event()

    def go(job):
        try:
            s.importer.run(job, [str(p) for p in paths], recursive, mode, str(dest) if dest else None, kw.get("keywords", []), kw.get("copyright", ""), kw.get("folder", ""))
        finally:
            done.set()
    job = s.jobs.start("import", "t", 0, go)
    done.wait(20)
    for _ in range(100):
        if job.state != "running":
            break
        time.sleep(0.01)
    return job


def names(s):
    return sorted(p["fileName"] for p in s.catalog.photos())


def tree(root):
    return {str(p.relative_to(root)): p.read_bytes() for p in sorted(Path(root).rglob("*")) if p.is_file()}


def test_add_in_place_pairs_and_skips(s, tmp_path):
    card = tmp_path / "card"
    make_photo(card / "DCIM/100/DSCF1.RAF", 1)
    make_photo(card / "DCIM/100/DSCF1.JPG", 2)
    make_photo(card / "DCIM/100/DSCF2.JPG", 3)
    make_photo(card / "DCIM/100/._DSCF1.RAF", 4)
    make_photo(card / "DCIM/100/Exports/DSCF1.jpg", 5)
    make_photo(card / "x.photoslibrary/y.jpg", 6)
    (card / "notes.txt").write_text("hi")
    (card / "DCIM/100/broken.RAF").write_bytes(b"nope")
    before = tree(card)
    job = run(s, card, keywords=["trip", "camera"], copyright="Me")
    assert job.state == "done", job.message
    assert names(s) == ["DSCF1.RAF", "DSCF2.JPG"]
    assert job.message == ("Added 2 photos. 1 camera JPEG goes with its RAW photo. Skipped the Exports folder. "
                           "1 file couldn’t be imported: broken.RAF (not a readable photo).")
    assert (job.done, job.total) == (3, 3)
    p = s.catalog.find_path(str(card / "DCIM/100/DSCF1.RAF"))
    assert p["isRaw"] and p["keywords"] == ["camera", "trip"] and p["copyright"] == "Me" and p["importId"]
    assert s.catalog.private(p["id"])["sibling"].endswith("DSCF1.JPG")
    assert sum(len(e["photos"]) for e in s.events) == 2
    assert tree(card) == before
    again = run(s, card)
    assert "No new photos. 2 were already in the library." in again.message and len(s.catalog.photos()) == 2


def test_not_recursive_and_single_files(s, tmp_path):
    make_photo(tmp_path / "a/1.RAF", 1)
    make_photo(tmp_path / "a/b/2.RAF", 2)
    run(s, tmp_path / "a", recursive=False)
    assert names(s) == ["1.RAF"]
    run(s, tmp_path / "a/b/2.RAF")
    assert names(s) == ["1.RAF", "2.RAF"]
    job = run(s, tmp_path / "nowhere")
    assert job.state == "error" and "can’t be found" in job.message


def test_copy_dates_collisions_and_duplicates(s, tmp_path):
    card, dest = tmp_path / "card", tmp_path / "My Photos"
    make_photo(card / "100/DSCF1.RAF", 1, "2024-05-06T07:08:09")
    make_photo(card / "101/DSCF1.RAF", 2, "2024-05-06T10:00:00")  # same name, other picture
    make_photo(card / "102/DSCF1.RAF", 1, "2024-05-06T07:08:09")  # same picture as the first
    make_photo(card / "102/LATE.RAF", 3, "2023-12-31T23:59:59")
    os.chmod(card / "100/DSCF1.RAF", 0o444)
    before = tree(card)
    job = run(s, card, mode="copy", dest=dest)
    assert job.state == "done", job.message
    got = tree(dest)
    assert len(got) == 3 and set(map(os.path.dirname, got)) == {"2024/2024-05-06", "2023/2023-12-31"}
    assert {"2024/2024-05-06/DSCF1-1.RAF", "2023/2023-12-31/LATE.RAF"} <= set(got)
    assert set(got.values()) == set(before.values()) and tree(card) == before
    assert all(p["path"].startswith(str(dest)) for p in s.catalog.photos())
    for p in Path(dest).rglob("*.RAF"):
        assert p.stat().st_mode & stat.S_IWUSR
    job = run(s, card, mode="copy", dest=dest)
    assert "No new photos" in job.message and tree(dest) == got
    # taken out of the library, then imported again: the file already there is used
    s.catalog.remove([p["id"] for p in s.catalog.photos()])
    run(s, card, mode="copy", dest=dest)
    assert tree(dest) == got and len(s.catalog.photos()) == 3


def test_copy_takes_over_photos_added_from_the_card(s, tmp_path):
    make_photo(tmp_path / "card/1.RAF", 1)
    run(s, tmp_path / "card")
    p = s.catalog.photos()[0]
    s.catalog.put_edits({p["id"]: {"v": 1}})
    job = run(s, tmp_path / "card", mode="copy", dest=tmp_path / "dest")
    assert job.message == "No new photos. 1 photo already in the library now uses the new copy."
    q = s.catalog.photos()
    assert len(q) == 1 and q[0]["id"] == p["id"] and q[0]["edited"] and q[0]["path"].startswith(str(tmp_path / "dest"))


def test_moved_file_added_again_keeps_its_record(s, tmp_path):
    make_photo(tmp_path / "a/1.RAF", 1)
    run(s, tmp_path / "a")
    p = s.catalog.photos()[0]
    shutil.move(tmp_path / "a", tmp_path / "b")
    assert "Found 1 photo again" in run(s, tmp_path / "b").message
    assert [(q["id"], q["folder"]) for q in s.catalog.photos()] == [(p["id"], str(tmp_path / "b"))]


def test_cancel_keeps_what_landed_and_leaves_no_debris(s, tmp_path):
    for i in range(60):
        make_photo(tmp_path / f"card/{i:03}.RAF", i)
    real = s.backends.raw.read_meta

    def slow(path):
        time.sleep(0.03)
        return real(path)
    s.backends.raw.read_meta = slow
    job = s.jobs.start("import", "t", 0, lambda j: s.importer.run(j, [str(tmp_path / "card")], True, "copy", str(tmp_path / "dest"), [], ""))
    while job.done < 5:
        time.sleep(0.01)
    s.jobs.cancel(job.id)
    while job.state == "running":
        time.sleep(0.01)
    assert job.state == "cancelled" and 5 <= len(s.catalog.photos()) < 60
    files = [p for p in (tmp_path / "dest").rglob("*") if p.is_file()]
    assert not [f for f in files if "ephoto-part" in f.name]
    assert {str(f) for f in files} == {p["path"] for p in s.catalog.photos()}


def test_bad_copy_is_caught(tmp_path, monkeypatch):
    src = make_photo(tmp_path / "a.RAF", 1)
    monkeypatch.setattr("ephoto.importer._digest", lambda p: "different")
    with pytest.raises(UserError, match="didn’t copy correctly"):
        verified_copy(src, tmp_path / "out", "a.RAF", idle_job())
    assert list((tmp_path / "out").iterdir()) == []


def test_copy_without_hard_links(tmp_path, monkeypatch):
    def no_link(*a):
        raise PermissionError(1, "not supported")
    monkeypatch.setattr(os, "link", no_link)
    a, b = make_photo(tmp_path / "1/a.RAF", 1), make_photo(tmp_path / "2/a.RAF", 2)
    out = tmp_path / "out"
    assert verified_copy(a, out, "a.RAF", idle_job()) == str(out / "a.RAF") and len(list(out.iterdir())) == 1
    assert verified_copy(b, out, "a.RAF", idle_job()) == str(out / "a-1.RAF") and len(list(out.iterdir())) == 2
    assert verified_copy(a, out, "a.RAF", idle_job()) == str(out / "a.RAF") and len(list(out.iterdir())) == 2


@pytest.mark.skipif(not hasattr(os, "chflags"), reason="macOS only")
def test_copy_of_a_photo_protected_in_the_camera(tmp_path):
    src = make_photo(tmp_path / "card/a.RAF", 1)
    os.utime(src, (1.7e9, 1.7e9))
    os.chflags(src, stat.UF_IMMUTABLE)  # how macOS shows the card's read-only mark
    try:
        out = Path(verified_copy(src, tmp_path / "out", "a.RAF", idle_job()))
    finally:
        os.chflags(src, 0)
    assert os.listdir(tmp_path / "out") == ["a.RAF"] and out.stat().st_mtime == 1.7e9 and not out.stat().st_flags & stat.UF_IMMUTABLE


def test_no_room_copies_nothing(s, tmp_path, monkeypatch):
    make_photo(tmp_path / "card/1.RAF", 1)
    monkeypatch.setattr("ephoto.importer.shutil.disk_usage", lambda p: shutil._ntuple_diskusage(10, 9, 1))
    job = run(s, tmp_path / "card", mode="copy", dest=tmp_path / "dest")
    assert job.state == "error" and "Not enough room" in job.message and not s.catalog.photos()


def test_room_is_only_needed_for_what_is_new(s, tmp_path, monkeypatch):
    """A card that was never emptied: last week's photos are on it too."""
    make_photo(tmp_path / "card/1.RAF", 1)
    run(s, tmp_path / "card", mode="copy", dest=tmp_path / "dest")
    size = os.path.getsize(make_photo(tmp_path / "card/2.RAF", 2))
    monkeypatch.setattr("ephoto.importer.shutil.disk_usage", lambda p: shutil._ntuple_diskusage(10 ** 9, 0, size + 10))
    job = run(s, tmp_path / "card", mode="copy", dest=tmp_path / "dest")
    assert job.message == "Added 1 photo. 1 was already in the library." and len(tree(tmp_path / "dest")) == 2


def test_missing_files_are_noticed_and_come_back(s, tmp_path):
    make_photo(tmp_path / "a/1.RAF", 1)
    run(s, tmp_path / "a")
    os.rename(tmp_path / "a", tmp_path / "hidden")
    s.check_missing()
    assert s.catalog.photos()[0]["missing"]
    os.rename(tmp_path / "hidden", tmp_path / "a")
    s.check_missing()
    assert not s.catalog.photos()[0]["missing"]


def test_dated_folder(tmp_path):
    assert dated_folder(tmp_path, "0000-00-00T00:00:00", 0).name.startswith("19")
    assert dated_folder(tmp_path, None, 1_700_000_000).name.startswith("2023-11")


def test_scan_survives_link_loops(s, tmp_path):
    make_photo(tmp_path / "a/1.RAF", 1)
    os.symlink(tmp_path / "a", tmp_path / "a/loop")
    assert len(scan([str(tmp_path / "a"), str(tmp_path / "a/1.RAF")], True, s.backends, idle_job()).files) == 1


def _reused_card(s, tmp_path):
    """A photo added from a card, edited, then the card is formatted and the next shoot starts at the same number."""
    f = make_photo(tmp_path / "card/DSCF1.RAF", 1)
    run(s, tmp_path / "card")
    old = s.catalog.photos()[0]
    s.catalog.put_edits({old["id"]: {"v": 1}})
    s.catalog.patch_photos([old["id"]], {"rating": 5})
    s.catalog.virtual_copy(old["id"])
    make_photo(f, 7, taken="2025-01-02T03:04:05")
    os.utime(f, (2e9, 2e9))
    return old, f


@pytest.mark.parametrize("mode", ["add", "copy"])
def test_a_new_photo_under_an_old_name_is_a_new_photo(s, tmp_path, mode):
    old, f = _reused_card(s, tmp_path)
    job = run(s, tmp_path / "card", mode=mode, dest=tmp_path / "dest")
    assert "Added 1 photo." in job.message and job.to_dict()["importId"]
    new = next(p for p in s.catalog.photos() if p["takenAt"].startswith("2025"))
    assert not new["edited"] and new["rating"] == 0 and not new["missing"] and new["importId"] == job.to_dict()["importId"]
    kept = [p for p in s.catalog.photos() if p["takenAt"].startswith("2024")]
    s.check_missing()
    assert len(kept) == 2 and all(s.catalog.photo(p["id"])["missing"] for p in kept)
    assert s.catalog.photo(old["id"])["edited"] and s.catalog.photo(old["id"])["rating"] == 5
    assert "No new photos" in run(s, tmp_path / "card", mode=mode, dest=tmp_path / "dest").message


def test_opening_a_photo_whose_file_became_another_one(s, tmp_path):
    old, _ = _reused_card(s, tmp_path)
    with pytest.raises(UserError, match="A different photo is now stored as DSCF1.RAF"):
        s.source(old["id"])
    assert s.catalog.photo(old["id"])["missing"] and s.catalog.photo(old["id"])["edited"]


def test_the_same_photo_saved_again_keeps_its_record(s, tmp_path):
    f = make_photo(tmp_path / "a/1.jpg", 1)
    run(s, tmp_path / "a")
    make_photo(f, 5)  # retouched elsewhere: new pixels, same date and camera
    os.utime(f, (2e9, 2e9))
    assert "1 was already" in run(s, tmp_path / "a").message and len(s.catalog.photos()) == 1
    p = s.catalog.photos()[0]
    make_photo(f, 6)
    os.utime(f, (2.1e9, 2.1e9))
    assert s.source(p["id"])["thumbRev"] == p["thumbRev"] + 1  # opened after another change: the grid gets its new picture too


def test_upload_under_the_name_of_a_deleted_one(s, tmp_path):
    up = s.home / "Uploads"
    first = s.importer.adopt_upload(Path(make_photo(up / ".a.part", 1)), "x.RAF", "i")
    os.unlink(first["path"])
    second = s.importer.adopt_upload(Path(make_photo(up / ".b.part", 2, taken="2025-01-01T00:00:00")), "x.RAF", "i")
    assert second["id"] != first["id"] and second["fileName"] == "x-1.RAF"
    back = s.importer.adopt_upload(Path(make_photo(up / ".c.part", 1)), "x.RAF", "i")
    assert back["id"] == first["id"]


@pytest.mark.parametrize("root,sep", [("/Volumes/Card", "/"), ("D:\\Photos", "\\"), ("\\\\nas\\photos", "\\")])
def test_neighbours_are_found_in_a_catalog_from_another_kind_of_computer(s, tmp_path, root, sep):
    new = tmp_path / "new"
    for i, n in enumerate(("2024/a.RAF", "2024/b.RAF", "2025/c.RAF")):
        make_photo(new / n, i)
    run(s, new)
    c, found = s.catalog, {p["fileName"]: p for p in s.catalog.photos()}
    old = {n: sep.join([root, p["path"][-10:-6], n]) for n, p in found.items()}
    for n, p in found.items():
        c.update(p["id"], path=old[n], path_key=old[n], missing=True)
    c.relink(found["a.RAF"]["id"], str(new / "2024/a.RAF"))
    relink_siblings(c, old["a.RAF"], str(new / "2024/a.RAF"))
    assert {p["path"] for p in c.photos()} == {p["path"] for p in found.values()} and not any(p["missing"] for p in c.photos())


def test_copies_go_into_the_folder_the_person_named(s, tmp_path):
    for i in range(2):
        make_photo(tmp_path / "card" / f"{i}.RAF", 60 + i)
    run(s, tmp_path / "card", mode="copy", dest=tmp_path / "dest", folder="Summer in Italy")
    assert sorted(tree(tmp_path / "dest")) == ["Summer in Italy/0.RAF", "Summer in Italy/1.RAF"]
