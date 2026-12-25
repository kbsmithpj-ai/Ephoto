"""Decoded pixels, retouching, masks, analysis and export. All of it runs on worker threads."""
from __future__ import annotations

import os
from typing import Any, Literal

from fastapi import APIRouter, Request
from pydantic import BaseModel, Field

from ..jobs import UserError
from .common import Container, JSONBytes, parse_container, read_body, run, svc

router = APIRouter()
Level = Literal["small", "preview", "full"]
MAX_EXPORT = 2_000_000_000


@router.get("/photos/{photo_id}/info")
async def info(request: Request, photo_id: str) -> JSONBytes:
    s = svc(request)
    return JSONBytes(await run(request, s.work_pool, _info, s, photo_id))


def _info(s: Any, photo_id: str) -> dict:
    p, path, _ = s.source(photo_id)
    return {**s.attempt(p, "open", s.backends.raw.photo_info, path), "id": photo_id}


@router.get("/photos/{photo_id}/pixels")
async def pixels(request: Request, photo_id: str, level: Level = "preview") -> Container:
    s = svc(request)

    def work() -> Container:
        p, path, _ = s.source(photo_id)
        a = s.attempt(p, "open", s.backends.raw.linear, path, level)
        return Container({"width": a.shape[1], "height": a.shape[0]}, [a])
    return await run(request, s.full_pool if level == "full" else s.work_pool, work)


class Heal(BaseModel):
    ops: list[dict[str, Any]]
    level: Level


@router.post("/photos/{photo_id}/heal")
async def heal(request: Request, photo_id: str, body: Heal) -> Container:
    s = svc(request)

    def work() -> Container:
        p, path, key = s.source(photo_id)
        patches, sources = s.attempt(p, "retouch", s.backends.retouch.heal, key, s.get_linear(path), body.ops, body.level)
        return Container({"patches": [m for m, _ in patches], "sources": sources}, [a for _, a in patches])
    return await run(request, s.full_pool if body.level == "full" else s.work_pool, work)


class Region(BaseModel):
    x: float
    y: float
    w: float
    h: float


class Blemishes(BaseModel):
    scope: Literal["skin", "dust", "all"]
    sensitivity: float = Field(ge=0, le=100)
    region: Region | None = None


@router.post("/photos/{photo_id}/blemishes")
async def blemishes(request: Request, photo_id: str, body: Blemishes) -> JSONBytes:
    s = svc(request)

    def work() -> dict:
        p, path, key = s.source(photo_id)
        region = body.region.model_dump() if body.region else None
        return {"spots": s.attempt(p, "search", s.backends.retouch.find_blemishes, key, s.get_linear(path), body.scope, body.sensitivity, region)}
    return JSONBytes(await run(request, s.work_pool, work))


@router.get("/photos/{photo_id}/mask")
async def mask(request: Request, photo_id: str, kind: Literal["subject", "background", "sky", "skin", "face", "object"],
               x: float | None = None, y: float | None = None) -> Container:
    s = svc(request)

    def work() -> Container:
        p, path, key = s.source(photo_id)
        i = _info(s, photo_id)
        point = (x, y) if x is not None and y is not None else None
        a, confidence = s.attempt(p, "find a mask in", s.backends.retouch.ai_mask, key, s.get_linear(path), i, kind, point)
        return Container({"width": a.shape[1], "height": a.shape[0], "kind": kind, "confidence": float(confidence)}, [a])
    return await run(request, s.work_pool, work)


@router.get("/photos/{photo_id}/analyze")
async def analyze(request: Request, photo_id: str) -> JSONBytes:
    s = svc(request)

    def work() -> dict:
        p, path, key = s.source(photo_id)
        return s.attempt(p, "analyze", s.backends.retouch.analyze, key, s.get_linear(path), _info(s, photo_id))
    return JSONBytes(await run(request, s.work_pool, work))


class Prefetch(BaseModel):
    ids: list[str]


@router.post("/prefetch")
def prefetch(request: Request, body: Prefetch) -> dict:
    s = svc(request)
    known = {p["id"]: p["path"] for p in s.catalog.photos() if not p["missing"]}
    paths = [known[i] for i in body.ids if i in known and os.path.exists(known[i])]
    if paths:
        s.backends.raw.prefetch(paths)
    return {"ok": True}


@router.post("/export/image")
async def export_image(request: Request) -> JSONBytes:
    s = svc(request)
    buf = await read_body(request, MAX_EXPORT, "That picture is too large to export.")
    head, payload = parse_container(buf)

    def work() -> dict:
        import numpy as np
        try:
            w, h, bits = int(head["width"]), int(head["height"]), int(head["bits"])
            settings, seq, p = dict(head["settings"]), int(head.get("seq", 1)), s.catalog.photo(str(head["photoId"]))
        except (KeyError, TypeError, ValueError) as e:
            raise UserError("The export request is incomplete.") from e
        if bits not in (8, 16) or w <= 0 or h <= 0 or len(payload) != w * h * 3 * (bits // 8):
            raise UserError("The exported picture didn’t arrive complete. Try again.")
        a = np.frombuffer(payload, np.uint8 if bits == 8 else np.dtype("<u2")).reshape(h, w, 3)
        try:
            return s.backends.encode.export_image(a, p["path"], p, settings, seq)
        except UserError:
            raise
        except PermissionError as e:
            raise UserError(f"Ephoto isn’t allowed to write to “{settings.get('dest') or p['folder']}”. Choose another export folder.", 403) from e
        except OSError as e:
            import errno
            if e.errno == errno.ENOSPC:
                raise UserError("The drive you are exporting to is full.", 507) from e
            raise UserError(f"{p['fileName']} couldn’t be exported: {e.strerror or e}.", 500) from e
    return JSONBytes(await run(request, s.work_pool, work))
