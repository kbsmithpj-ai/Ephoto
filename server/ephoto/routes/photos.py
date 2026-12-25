"""The library: photo records, thumbnails, virtual copies, removing, locating."""
from __future__ import annotations

import os
from typing import Any

from fastapi import APIRouter, Body, Request
from starlette.responses import Response

from .. import fsbrowse
from ..catalog import file_facts
from ..fsbrowse import friendly_os_error
from ..importer import is_other_photo, photo_record, plural, quick_hash, relink_siblings, some
from ..jobs import UserError
from ..thumbs import SIZES
from .common import JSONBytes, Svc, read_body, run

router = APIRouter()
OK = {"ok": True}
MAX_THUMB = 20_000_000


@router.get("/photos")
def photos(s: Svc) -> JSONBytes:
    return JSONBytes(s.catalog.photos_json())


@router.patch("/photos")
def patch(s: Svc, ids: list[str] = Body(), set: dict[str, Any] = Body()) -> JSONBytes:
    return JSONBytes(s.catalog.patch_photos(ids, set))


@router.post("/photos/remove")
def remove(s: Svc, ids: list[str] = Body(), deleteFiles: bool = Body(False)) -> dict:
    """With deleteFiles, originals go to the system trash and their virtual copies leave the library with them.
    Removing a virtual copy never touches the original."""
    c = s.catalog
    known = {p["id"]: p for p in c.photos()}
    ids = [i for i in dict.fromkeys(ids) if i in known]
    failed: list[str] = []
    if deleteFiles:
        for i in [i for i in ids if not known[i]["masterId"]]:
            try:
                path = s.source(i)["path"]
            except UserError:  # the file has gone, or its name now belongs to another photo, which must stay
                path = None
            try:
                if path:
                    fsbrowse.trash(path)
            except UserError:
                raise
            except Exception as e:
                failed.append(f"{known[i]['fileName']} ({getattr(e, 'strerror', None) or e})")
                ids.remove(i)
            else:
                ids += [q["id"] for q in c.copies(i)]
    gone, changed = c.remove(ids)
    for i in gone:
        s.thumbs.drop_rendered(i)
    if gone:
        s.bus.publish({"type": "removed", "ids": gone})
    s.importer.announce(changed)  # virtual copies that took over from their removed master
    if failed:
        raise UserError(f"{plural(len(failed), 'file')} couldn’t be moved to the trash and stayed in the library: {some(failed, ', ')}.", 409)
    return OK


@router.post("/photos/{photo_id}/copy")
def virtual_copy(s: Svc, photo_id: str) -> JSONBytes:
    p = s.catalog.virtual_copy(photo_id)
    s.thumbs.copy_rendered(photo_id, p["id"])
    return JSONBytes(p)


@router.post("/photos/{photo_id}/reveal")
def reveal(s: Svc, photo_id: str) -> dict:
    fsbrowse.reveal(s.source(photo_id)["path"])
    return OK


@router.post("/photos/{photo_id}/locate")
def locate(s: Svc, photo_id: str, path: str = Body(embed=True)) -> JSONBytes:
    """Points a photo at its moved file. Others that moved the same way are found too and announced over SSE."""
    c = s.catalog
    p = c.photo(photo_id)
    path = os.path.abspath(os.path.expanduser(path))
    if os.path.isdir(path):
        path = os.path.join(path, p["fileName"])
    try:
        st = os.stat(path)
        if not s.backends.raw.is_supported(path):
            raise UserError(f"{os.path.basename(path)} isn’t a photo Ephoto can read.", 415)
        h = quick_hash(path, st.st_size)
    except OSError as e:
        raise friendly_os_error(e, path) from e
    size: dict[str, Any] = {}
    if h != c.private(photo_id)["content_hash"]:
        if os.path.basename(path).lower() != p["fileName"].lower():
            raise UserError(f"{os.path.basename(path)} is a different photo. Look for {p['fileName']}.", 409)
        rec = s.attempt(p, "read", photo_record, s.backends.raw, path)
        if rec["isRaw"] and is_other_photo(p, rec):  # numbering starts over, so the name proves little
            raise UserError(f"That {p['fileName']} is a different photo with the same name.", 409)
        size = {"width": rec["width"], "height": rec["height"]}
    changed = c.relink(photo_id, path, **file_facts(st, h), **size)
    s.importer.announce([q for q in changed if q["id"] != photo_id] + relink_siblings(c, p["path"], path))
    return JSONBytes(c.photo(photo_id))


# ---- thumbnails
@router.get("/photos/{photo_id}/thumb")
async def thumb(request: Request, s: Svc, photo_id: str, size: int = 512, v: int | None = None) -> Response:
    if size not in SIZES:
        raise UserError("Thumbnails come in sizes 256, 512 and 1600.")
    p = s.catalog.photo(photo_id)
    rev = p["thumbRev"]
    etag = f'"{photo_id}-{rev}-{size}"'
    headers = {"etag": etag, "cache-control": "private, max-age=31536000, immutable" if v == rev else "private, no-cache"}
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers=headers)
    return Response(await run(request, s.thumb_pool, _thumb, s, p, size), media_type="image/jpeg", headers=headers)


def _thumb(s: Svc, p: dict, size: int) -> bytes:
    if p["edited"] and (data := s.thumbs.rendered(p["id"], p["thumbRev"], size)):
        return data

    def original() -> bytes:
        return s.thumbs.original(p["path"], s.catalog.content_key(p["id"]), size)
    try:
        return original()
    except Exception:
        s.source(p["id"])  # says so if the file has gone
        return s.attempt(p, "read", original)


@router.put("/photos/{photo_id}/thumb")
async def put_thumb(request: Request, s: Svc, photo_id: str, aspect: float) -> JSONBytes:
    s.catalog.photo(photo_id)
    if not 0.01 < aspect < 100:
        raise UserError("That thumbnail has an impossible shape.")
    data = bytes(await read_body(request, MAX_THUMB, "That thumbnail is too large."))

    def save() -> dict:
        p = s.catalog.photo(photo_id)
        if not p["edited"]:  # a late render of an edit that has since been reset
            return p
        s.thumbs.put_rendered(photo_id, data)
        return s.catalog.update(photo_id, thumbRev=p["thumbRev"] + 1, aspect=aspect)
    return JSONBytes(await run(request, s.thumb_pool, save))
