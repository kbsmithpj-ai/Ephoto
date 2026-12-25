"""Edits and snapshots. Edit JSON is stored and returned as is."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body
from pydantic import BaseModel

from .common import JSONBytes, Svc

router = APIRouter()


class Edit(BaseModel):  # not a Body parameter: older versions of FastAPI take the null that resets a photo for a missing field
    edit: dict[str, Any] | None


@router.get("/photos/{photo_id}/edit")
def get_edit(s: Svc, photo_id: str) -> JSONBytes:
    return JSONBytes(b'{"edit":' + s.catalog.edit_json(photo_id) + b"}")


def _save(s: Svc, edits: dict[str, dict | None]) -> list[dict]:
    photos = s.catalog.put_edits(edits)
    for p in photos:
        if edits[p["id"]] is None:
            s.thumbs.drop_rendered(p["id"])
    return photos


@router.put("/photos/{photo_id}/edit")
def put_edit(s: Svc, photo_id: str, body: Edit) -> JSONBytes:
    s.catalog.photo(photo_id)
    return JSONBytes(_save(s, {photo_id: body.edit})[0])


@router.post("/edits/get")
def get_edits(s: Svc, ids: list[str] = Body(embed=True)) -> JSONBytes:
    return JSONBytes(s.catalog.edits_json(ids))


@router.post("/edits/put")
def put_edits(s: Svc, edits: dict[str, dict[str, Any] | None] = Body(embed=True)) -> JSONBytes:
    return JSONBytes(_save(s, edits))


@router.get("/photos/{photo_id}/snapshots")
def snapshots(s: Svc, photo_id: str) -> JSONBytes:
    return JSONBytes(s.catalog.snapshots(photo_id))


@router.post("/photos/{photo_id}/snapshots")
def add_snapshot(s: Svc, photo_id: str, name: str = Body(), edit: dict[str, Any] = Body()) -> JSONBytes:
    return JSONBytes(s.catalog.add_snapshot(photo_id, name, edit))


@router.delete("/photos/{photo_id}/snapshots/{snapshot_id}")
def delete_snapshot(s: Svc, photo_id: str, snapshot_id: str) -> dict:
    s.catalog.delete_snapshot(photo_id, snapshot_id)
    return {"ok": True}
