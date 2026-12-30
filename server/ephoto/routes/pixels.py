"""Decoded pixels, retouching, masks, analysis and export. All of it runs on worker threads."""
from __future__ import annotations

import errno
import functools
import os
from typing import Any, Literal

from fastapi import APIRouter, Body, Request
from pydantic import BaseModel
from starlette.responses import Response

from .. import drive
from ..jobs import UserError
from .common import OK, JSONBytes, Svc, container, parse_container, read_body, run

router = APIRouter()
Level = Literal["small", "preview", "full"]
MAX_EXPORT = 2_000_000_000


@router.get("/photos/{photo_id}/info")
async def info(request: Request, s: Svc, photo_id: str) -> JSONBytes:
    return JSONBytes(await run(request, s.work_pool, _info, s, photo_id))


def _info(s: Svc, photo_id: str) -> dict:
    p = s.source(photo_id)
    return {**s.attempt(p, "open", s.backends.raw.photo_info, p["path"]), "id": photo_id}


def _retouch(s: Svc, photo_id: str, what: str, tool: str, *args: Any) -> Any:
    """Runs one of the functions of the retouch package on a photo."""
    p, raw = s.source(photo_id), s.backends.raw
    get_linear = functools.partial(raw.linear, p["path"])
    get_linear.ready = functools.partial(raw.ready, p["path"])  # type: ignore[attr-defined]  # so that retouching can start on the preview
    return s.attempt(p, what, getattr(s.backends.retouch, tool), s.catalog.content_key(photo_id), get_linear, *args)


@router.get("/photos/{photo_id}/pixels")
async def pixels(request: Request, s: Svc, photo_id: str, level: Level = "preview") -> Response:
    def work() -> Response:
        p = s.source(photo_id)
        a = s.attempt(p, "open", s.backends.raw.linear, p["path"], level)
        return container({"width": a.shape[1], "height": a.shape[0]}, [a])
    return await run(request, s.full_pool if level == "full" else s.work_pool, work)


@router.post("/photos/{photo_id}/heal")
async def heal(request: Request, s: Svc, photo_id: str, ops: list[dict[str, Any]] = Body(), level: Level = Body()) -> Response:
    def work() -> Response:
        patches, sources = _retouch(s, photo_id, "retouch", "heal", ops, level)
        return container({"patches": [m for m, _ in patches], "sources": sources}, [a for _, a in patches])
    return await run(request, s.full_pool if level == "full" else s.work_pool, work)


class Region(BaseModel):
    x: float
    y: float
    w: float
    h: float


@router.post("/photos/{photo_id}/blemishes")
async def blemishes(request: Request, s: Svc, photo_id: str, scope: Literal["skin", "dust", "all"] = Body(),
                    sensitivity: float = Body(ge=0, le=100), region: Region | None = Body(None)) -> JSONBytes:
    spots = await run(request, s.work_pool, _retouch, s, photo_id, "search", "find_blemishes", scope, sensitivity,
                      region and region.model_dump())
    return JSONBytes({"spots": spots})


@router.get("/photos/{photo_id}/mask")
async def mask(request: Request, s: Svc, photo_id: str, kind: Literal["subject", "background", "sky", "skin", "face", "object"],
               x: float | None = None, y: float | None = None) -> Response:
    def work() -> Response:
        point = (x, y) if x is not None and y is not None else None
        a, confidence = _retouch(s, photo_id, "find a mask in", "ai_mask", _info(s, photo_id), kind, point)
        return container({"width": a.shape[1], "height": a.shape[0], "kind": kind, "confidence": float(confidence)}, [a])
    return await run(request, s.work_pool, work)


@router.get("/photos/{photo_id}/analyze")
async def analyze(request: Request, s: Svc, photo_id: str) -> JSONBytes:
    return JSONBytes(await run(request, s.work_pool, lambda: _retouch(s, photo_id, "analyze", "analyze", _info(s, photo_id))))


@router.post("/prefetch")
def prefetch(s: Svc, ids: list[str] = Body(embed=True)) -> dict:
    known = {p["id"]: p["path"] for p in s.catalog.photos() if not p["missing"]}
    paths = [known[i] for i in ids if i in known and os.path.exists(known[i])]
    if paths:
        s.backends.raw.prefetch(paths)
    return OK


@router.post("/export/image")
async def export_image(request: Request, s: Svc) -> JSONBytes:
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
        drive.check(str(settings.get("dest") or ""))
        a = np.frombuffer(payload, np.uint8 if bits == 8 else np.dtype("<u2")).reshape(h, w, 3)
        try:
            return s.backends.encode.export_image(a, p["path"], p, settings, seq)
        except PermissionError as e:
            raise UserError(f"Ephoto isn’t allowed to write to “{settings.get('dest') or p['folder']}”. Choose another export folder.", 403) from e
        except OSError as e:
            if e.errno == errno.ENOSPC:
                raise UserError("The drive you are exporting to is full.", 507) from e
            raise UserError(f"{p['fileName']} couldn’t be exported: {e.strerror or e}.", 500) from e
    return JSONBytes(await run(request, s.work_pool, work))
