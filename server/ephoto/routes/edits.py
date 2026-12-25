"""Edits and snapshots. Edit JSON is stored and returned as is."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Request
from pydantic import BaseModel

from .common import JSONBytes, svc

router = APIRouter()


class Edit(BaseModel):
    edit: dict[str, Any] | None


class Ids(BaseModel):
    ids: list[str]


class Edits(BaseModel):
    edits: dict[str, dict[str, Any] | None]


class NewSnapshot(BaseModel):
    name: str
    edit: dict[str, Any]


@router.get("/photos/{photo_id}/edit")
def get_edit(request: Request, photo_id: str) -> JSONBytes:
    return JSONBytes(b'{"edit":' + svc(request).catalog.edit_json(photo_id) + b"}")


@router.put("/photos/{photo_id}/edit")
def put_edit(request: Request, photo_id: str, body: Edit) -> JSONBytes:
    c = svc(request).catalog
    c.photo(photo_id)
    c.put_edits({photo_id: body.edit})
    if body.edit is None:
        svc(request).thumbs.drop_rendered(photo_id)
    return JSONBytes(c.photo(photo_id))


@router.post("/edits/get")
def get_edits(request: Request, body: Ids) -> JSONBytes:
    return JSONBytes(svc(request).catalog.edits_json(body.ids))


@router.post("/edits/put")
def put_edits(request: Request, body: Edits) -> JSONBytes:
    s = svc(request)
    ids = [p["id"] for p in s.catalog.put_edits(body.edits)]
    for i in ids:
        if body.edits[i] is None:
            s.thumbs.drop_rendered(i)
    return JSONBytes(s.catalog.json_of(ids))


@router.get("/photos/{photo_id}/snapshots")
def snapshots(request: Request, photo_id: str) -> JSONBytes:
    return JSONBytes(svc(request).catalog.snapshots(photo_id))


@router.post("/photos/{photo_id}/snapshots")
def add_snapshot(request: Request, photo_id: str, body: NewSnapshot) -> JSONBytes:
    return JSONBytes(svc(request).catalog.add_snapshot(photo_id, body.name, body.edit))


@router.delete("/photos/{photo_id}/snapshots/{snapshot_id}")
def delete_snapshot(request: Request, photo_id: str, snapshot_id: str) -> dict:
    svc(request).catalog.delete_snapshot(photo_id, snapshot_id)
    return {"ok": True}
