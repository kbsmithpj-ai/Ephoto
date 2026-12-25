"""The library: photo records, thumbnails, virtual copies, removing, locating."""
from __future__ import annotations

import os
from typing import Any

from fastapi import APIRouter, Request
from pydantic import BaseModel
from starlette.responses import Response

from .. import fsbrowse
from ..fsbrowse import friendly_os_error
from ..importer import photo_record, plural, quick_hash, relink_siblings
from ..jobs import UserError
from .common import JSONBytes, read_body, run, svc

router = APIRouter()
OK = {"ok": True}
MAX_THUMB = 20_000_000


@router.get("/photos")
def photos(request: Request) -> JSONBytes:
    return JSONBytes(svc(request).catalog.photos_json())


class Patch(BaseModel):
    ids: list[str]
    set: dict[str, Any]


@router.patch("/photos")
def patch(request: Request, body: Patch) -> JSONBytes:
    c = svc(request).catalog
    return JSONBytes(c.json_of(p["id"] for p in c.patch_photos(body.ids, body.set)))


class Remove(BaseModel):
    ids: list[str]
    deleteFiles: bool = False


@router.post("/photos/remove")
def remove(request: Request, body: Remove) -> dict:
    """With deleteFiles, originals go to the system trash and their virtual copies leave the library with them.
    Removing a virtual copy never touches the original."""
    s = svc(request)
    c = s.catalog
    known = {p["id"]: p for p in c.photos()}
    ids = [i for i in dict.fromkeys(body.ids) if i in known]
    failed: list[str] = []
    if body.deleteFiles:
        keep = set()
        for i in list(ids):
            p = known[i]
            if p["masterId"]:
                continue
            try:
                if os.path.exists(p["path"]):
                    fsbrowse.trash(p["path"])
            except UserError:
                raise
            except Exception as e:
                failed.append(f"{p['fileName']} ({getattr(e, 'strerror', None) or e})")
                keep.add(i)
                continue
            ids += [q["id"] for q in c.copies(i)]
        ids = [i for i in dict.fromkeys(ids) if i not in keep]
    gone, changed = c.remove(ids)
    for i in gone:
        s.thumbs.drop_rendered(i)
    if gone:
        s.bus.publish({"type": "removed", "ids": gone})
    if changed:  # a virtual copy took over from its removed master
        s.bus.publish({"type": "photos", "photos": changed})
    if failed:
        more = f" and {len(failed) - 3} more" if len(failed) > 3 else ""
        raise UserError(f"{plural(len(failed), 'file')} couldn’t be moved to the trash and stayed in the library: {', '.join(failed[:3])}{more}.", 409)
    return OK


@router.post("/photos/{photo_id}/copy")
def virtual_copy(request: Request, photo_id: str) -> JSONBytes:
    s = svc(request)
    p = s.catalog.virtual_copy(photo_id)
    s.thumbs.copy_rendered(photo_id, p["id"])
    return JSONBytes(p)


@router.post("/photos/{photo_id}/reveal")
def reveal(request: Request, photo_id: str) -> dict:
    fsbrowse.reveal(svc(request).source(photo_id)[1])
    return OK


class Locate(BaseModel):
    path: str


@router.post("/photos/{photo_id}/locate")
def locate(request: Request, photo_id: str, body: Locate) -> JSONBytes:
    """Points a photo at its moved file. Others that moved the same way are found too and announced over SSE."""
    s = svc(request)
    c = s.catalog
    p, old = c.photo(photo_id), c.private(photo_id)
    path = os.path.abspath(os.path.expanduser(body.path))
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
    if old["content_hash"] and h != old["content_hash"]:
        if os.path.basename(path).lower() != p["fileName"].lower():
            raise UserError(f"{os.path.basename(path)} is a different photo. Look for {p['fileName']}.", 409)
        rec = s.attempt(p, "read", photo_record, s.backends.raw, path)
        size = {"width": rec["width"], "height": rec["height"]}
    changed = c.relink(photo_id, path, size=st.st_size, mtime_ns=st.st_mtime_ns, content_hash=h, **size)
    others = [q for q in changed if q["id"] != photo_id] + relink_siblings(c, p["path"], path)
    if others:
        s.bus.publish({"type": "photos", "photos": others})
    return JSONBytes(c.photo(photo_id))


# ---- thumbnails
@router.get("/photos/{photo_id}/thumb")
async def thumb(request: Request, photo_id: str, size: int = 512, v: int | None = None) -> Response:
    s = svc(request)
    if size not in (256, 512, 1600):
        raise UserError("Thumbnails come in sizes 256, 512 and 1600.")
    p = s.catalog.photo(photo_id)
    rev = p["thumbRev"]
    etag = f'"{photo_id}-{rev}-{size}"'
    headers = {"etag": etag, "cache-control": "private, max-age=31536000, immutable" if v == rev else "private, no-cache"}
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers=headers)
    return Response(await run(request, s.thumb_pool, _thumb, s, p, size), media_type="image/jpeg", headers=headers)


def _thumb(s: Any, p: dict, size: int) -> bytes:
    if p["edited"] and (data := s.thumbs.rendered(p["id"], p["thumbRev"], size)):
        return data
    key = s.catalog.content_key(p["id"])
    try:
        return s.thumbs.original(p["path"], key, size)
    except Exception:
        s.source(p["id"])  # says so if the file has gone
        return s.attempt(p, "read", s.thumbs.original, p["path"], s.catalog.content_key(p["id"]), size)


@router.put("/photos/{photo_id}/thumb")
async def put_thumb(request: Request, photo_id: str, aspect: float) -> JSONBytes:
    s = svc(request)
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
