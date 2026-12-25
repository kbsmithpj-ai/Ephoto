"""Settings, jobs, live events, folders, and revealing files on the desktop."""
from __future__ import annotations

import asyncio
import logging
import os
import sys
from typing import Any, AsyncIterator

import orjson
from fastapi import APIRouter, Body
from starlette.responses import StreamingResponse

from .. import __version__, fsbrowse
from ..jobs import UserError
from .common import JSONBytes, Svc

router = APIRouter()
HEARTBEAT = 15.0
OK = {"ok": True}
PLATFORM = {"darwin": "macos", "win32": "windows"}.get(sys.platform, "linux")


@router.get("/ping")
def ping(s: Svc) -> JSONBytes:
    """Lets a second start of Ephoto recognise one that is already running."""
    return JSONBytes({"app": "ephoto", "version": __version__, "dataDir": str(s.home)})


@router.get("/config")
def config(s: Svc) -> JSONBytes:
    stats = s.backends.raw.cache_stats()
    try:
        ai = s.backends.retouch.capabilities()
    except Exception:  # the editor still works without the AI helpers
        logging.getLogger("ephoto").exception("retouching is unavailable")
        ai = {}
    return JSONBytes({
        "version": __version__, "platform": PLATFORM, "dataDir": str(s.home),
        "cacheBytes": stats["cacheBytes"] + s.thumbs.cache_bytes(),
        "cacheLimitBytes": stats["cacheLimitBytes"],
        "ai": {k: bool(ai.get(k)) for k in ("subject", "face", "inpaint")},
        "settings": s.catalog.settings(),
    })


@router.patch("/settings")
def save_settings(s: Svc, body: dict[str, Any] = Body()) -> dict:
    s.catalog.save_settings(body)
    if "cacheLimitGb" in body:
        s.apply_cache_limit()
    return OK


@router.post("/cache/clear")
def clear_cache(s: Svc) -> dict:
    s.backends.raw.clear_cache()
    s.thumbs.clear()
    s.backends.retouch.clear()
    return OK


@router.get("/fs")
def fs(s: Svc, path: str = "") -> JSONBytes:
    return JSONBytes(fsbrowse.listing(path, s.backends))


@router.post("/reveal")
def reveal(path: str = Body(embed=True)) -> dict:
    if not os.path.isabs(path):
        raise UserError("That isn’t a full path.")
    fsbrowse.reveal(path)
    return OK


# ---- jobs and events
@router.get("/jobs")
def jobs(s: Svc) -> JSONBytes:
    return JSONBytes(s.jobs.list())


@router.post("/jobs/{job_id}/cancel")
def cancel(s: Svc, job_id: str) -> dict:
    if not s.jobs.cancel(job_id):
        raise UserError("That task has already gone.", 404)
    return OK


@router.get("/events")
async def events(s: Svc) -> StreamingResponse:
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


# ---- optional models: only ever downloaded when the person asks
@router.get("/models")
def models() -> JSONBytes:
    from ..retouch import modelstore
    return JSONBytes(modelstore.model_status())


def _addon(name: str) -> dict:
    from ..retouch import modelstore
    for m in modelstore.model_status():
        if m["name"] == name:
            return m
    raise UserError("Ephoto doesn’t know that add-on.", 404)


@router.post("/models/{name}/download")
def download_model(s: Svc, name: str) -> JSONBytes:
    from ..retouch import modelstore
    m = _addon(name)

    def work(job: Any) -> None:
        def progress(done: int, total: int) -> bool:
            job.update(done=done, total=total)
            return not job.cancelled
        try:
            modelstore.download_model(name, progress)
        except (RuntimeError, ValueError) as e:
            job.check()
            raise UserError(str(e)) from e
        except OSError as e:
            raise UserError(f"“{m['title']}” couldn’t be downloaded. Check the internet connection and try again.") from e
    return JSONBytes(s.jobs.start("model", f"Downloading {m['title']}", m["bytes"], work).to_dict())


@router.delete("/models/{name}")
def remove_model(name: str) -> dict:
    from ..retouch import modelstore
    _addon(name)
    modelstore.remove_model(name)
    return OK
