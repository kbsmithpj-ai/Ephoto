"""Adding photos: from folders and cards, or dropped onto the window."""
from __future__ import annotations

import asyncio
import os
import re
from typing import Literal

from fastapi import APIRouter, Request
from pydantic import BaseModel

from ..catalog import new_id
from ..fsbrowse import ext_of
from ..jobs import UserError
from .common import JSONBytes, run, svc

router = APIRouter()
MAX_UPLOAD = 2_000_000_000


class Import(BaseModel):
    paths: list[str]
    recursive: bool = True
    mode: Literal["add", "copy"] = "add"
    dest: str | None = None
    keywords: list[str] = []
    copyright: str = ""


@router.post("/import")
def start(request: Request, body: Import) -> JSONBytes:
    s = svc(request)
    if not body.paths:
        raise UserError("Choose a folder or some photos first.")
    if body.mode == "copy" and not (body.dest or "").strip():
        raise UserError("Choose a folder to copy the photos into.")
    first = os.path.basename(body.paths[0].rstrip("/\\")) or body.paths[0]
    title = f"Importing {first}" if len(body.paths) == 1 else f"Importing {len(body.paths):,} items"
    keywords = [k.strip() for k in body.keywords if k.strip()]
    job = s.jobs.start("import", title, 0, lambda j: s.importer.run(j, body.paths, body.recursive, body.mode, body.dest, keywords, body.copyright.strip()))
    return JSONBytes(job.to_dict())


def safe_name(name: str) -> str:
    name = re.sub(r'[\x00-\x1f<>:"|?*]', "_", re.split(r"[\\/]", name)[-1]).strip(" .")
    if re.fullmatch(r"(?i)(con|prn|aux|nul|com\d|lpt\d)", os.path.splitext(name)[0]):
        name = "_" + name
    stem, ext = os.path.splitext(name)
    return stem[:150] + ext


@router.post("/upload")
async def upload(request: Request, name: str, importId: str = "") -> JSONBytes:
    s = svc(request)
    name = safe_name(name)
    raws, others = s.backends.exts()
    if ext_of(name) not in raws | others:
        raise UserError(f"{name or 'That file'} isn’t a kind of photo Ephoto can read.", 415)
    if int(request.headers.get("content-length") or 0) > MAX_UPLOAD:
        raise UserError(f"{name} is too large.", 413)
    tmp = s.home / "Uploads" / f".{new_id()}.ephoto-part"
    try:
        with open(tmp, "wb") as f:
            buf, total = bytearray(), 0
            async for chunk in request.stream():
                buf += chunk
                total += len(chunk)
                if total > MAX_UPLOAD:
                    raise UserError(f"{name} is too large.", 413)
                if len(buf) >= 1 << 22:
                    await asyncio.to_thread(f.write, buf)
                    buf = bytearray()
            await asyncio.to_thread(f.write, buf)
        if not total:
            raise UserError(f"{name} is empty.")
        return JSONBytes(await run(request, s.work_pool, s.importer.adopt_upload, tmp, name, re.sub(r"[^\w-]", "", importId)[:64]))
    finally:
        tmp.unlink(missing_ok=True)
