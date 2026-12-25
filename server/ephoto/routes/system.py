"""Settings, jobs, live events, folders, and revealing files on the desktop."""
from __future__ import annotations

import asyncio
import logging
import os
import sys
from typing import Any, AsyncIterator

import orjson
from fastapi import APIRouter, Body, Request
from pydantic import BaseModel
from starlette.responses import StreamingResponse

from .. import __version__, fsbrowse
from ..jobs import UserError
from .common import JSONBytes, svc

router = APIRouter()
HEARTBEAT = 15.0
OK = {"ok": True}
PLATFORM = {"darwin": "macos", "win32": "windows"}.get(sys.platform, "linux")


@router.get("/ping")
def ping(request: Request) -> JSONBytes:
    """Lets a second start of Ephoto recognise one that is already running."""
    return JSONBytes({"app": "ephoto", "version": __version__, "dataDir": str(svc(request).home)})


@router.get("/config")
def config(request: Request) -> JSONBytes:
    s = svc(request)
    stats = s.backends.raw.cache_stats()
    try:
        ai = s.backends.retouch.capabilities()
    except Exception:  # the editor still works without the AI helpers
        logging.getLogger("ephoto").exception("retouching is unavailable")
        ai = {}
    return JSONBytes({
        "version": __version__, "platform": PLATFORM, "dataDir": str(s.home),
        "cacheBytes": int(stats.get("cacheBytes", 0)) + s.thumbs.cache_bytes(),
        "cacheLimitBytes": int(stats.get("cacheLimitBytes", 0)),
        "ai": {k: bool(ai.get(k)) for k in ("subject", "face", "inpaint")},
        "settings": s.catalog.settings(),
    })


@router.patch("/settings")
def save_settings(request: Request, body: dict[str, Any] = Body()) -> dict:
    s = svc(request)
    s.catalog.save_settings(body)
    if "cacheLimitGb" in body:
        s.apply_cache_limit()
    return OK


@router.post("/cache/clear")
def clear_cache(request: Request) -> dict:
    s = svc(request)
    s.backends.raw.clear_cache()
    s.thumbs.clear()
    if hasattr(s.backends.retouch, "clear"):
        s.backends.retouch.clear()
    return OK


@router.get("/fs")
def fs(request: Request, path: str = "") -> JSONBytes:
    return JSONBytes(fsbrowse.listing(path, svc(request).backends))


class PathBody(BaseModel):
    path: str


@router.post("/reveal")
def reveal(body: PathBody) -> dict:
    if not os.path.isabs(body.path):
        raise UserError("That isn’t a full path.")
    fsbrowse.reveal(body.path)
    return OK


# ---- jobs and events
@router.get("/jobs")
def jobs(request: Request) -> JSONBytes:
    return JSONBytes(svc(request).jobs.list())


@router.post("/jobs/{job_id}/cancel")
def cancel(request: Request, job_id: str) -> dict:
    if not svc(request).jobs.cancel(job_id):
        raise UserError("That task has already gone.", 404)
    return OK


@router.get("/events")
async def events(request: Request) -> StreamingResponse:
    s = svc(request)
    q = s.bus.subscribe()

    async def stream() -> AsyncIterator[bytes]:
        try:
            yield b"retry: 1000\n\n"
            for job in s.jobs.list():  # a reloaded window picks up what is under way
                if job["state"] == "running":
                    yield b"data: " + orjson.dumps({"type": "job", "job": job}) + b"\n\n"
            while True:
                try:
                    data = await asyncio.wait_for(q.get(), HEARTBEAT)
                except asyncio.TimeoutError:
                    yield b": still here\n\n"
                    continue
                if data is None:
                    return
                yield b"data: " + data + b"\n\n"
        finally:
            s.bus.unsubscribe(q)
    return StreamingResponse(stream(), media_type="text/event-stream", headers={"cache-control": "no-cache, no-transform", "x-accel-buffering": "no"})
