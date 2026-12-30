"""Adding photos: from folders and cards, or dropped onto the window."""
from __future__ import annotations

import asyncio
import os
import re
from typing import Literal

from fastapi import APIRouter, Request
from pydantic import BaseModel

from ..catalog import new_id
from ..jobs import UserError
from .common import JSONBytes, Svc, body_chunks, run

router = APIRouter()
MAX_UPLOAD = 2_000_000_000


class Import(BaseModel):
    paths: list[str]
    recursive: bool = True
    mode: Literal["add", "copy"] = "add"
    dest: str | None = None
    folder: str = ""
    keywords: list[str] = []
    copyright: str = ""


@router.post("/import")
def start(s: Svc, body: Import) -> JSONBytes:
    if not body.paths:
        raise UserError("Choose a folder or some photos first.")
    if body.mode == "copy" and not (body.dest or "").strip():
        raise UserError("Choose a folder to copy the photos into.")
    folder = folder_name(body.folder)
    first = os.path.basename(body.paths[0].rstrip("/\\")) or body.paths[0]
    title = f"Importing {first}" if len(body.paths) == 1 else f"Importing {len(body.paths):,} items"
    keywords = [k.strip() for k in body.keywords if k.strip()]
    job = s.jobs.start("import", title, 0, lambda j: s.importer.run(j, body.paths, body.recursive, body.mode, body.dest, keywords, body.copyright.strip(), folder))
    return JSONBytes(job.to_dict())


def safe_name(name: str) -> str:
    name = re.sub(r'[\x00-\x1f<>:"|?*]', "_", re.split(r"[\\/]", name)[-1]).strip(" .")
    if re.fullmatch(r"(?i)(con|prn|aux|nul|com\d|lpt\d)", os.path.splitext(name)[0]):
        name = "_" + name
    stem, ext = os.path.splitext(name)
    return stem[:150] + ext


def folder_name(name: str) -> str:
    """One folder, named by the person. '' when they gave no name."""
    safe = safe_name(re.sub(r"[\\/]", "-", name.strip()))
    if name.strip() and not safe:
        raise UserError("That can’t be the name of a folder. Use letters or numbers.")
    return safe


@router.post("/upload")
async def upload(request: Request, s: Svc, name: str, importId: str = "", folder: str = "") -> JSONBytes:
    name, folder = safe_name(name), folder_name(folder)
    if not s.backends.raw.is_supported(name):
        raise UserError(f"{name or 'That file'} isn’t a kind of photo Ephoto can read.", 415)
    tmp = s.home / "Uploads" / f".{new_id()}.ephoto-part"
    try:
        with open(tmp, "wb") as f:
            buf = bytearray()
            async for chunk in body_chunks(request, MAX_UPLOAD, f"{name} is too large."):
                buf += chunk
                if len(buf) >= 1 << 22:
                    await asyncio.to_thread(f.write, buf)
                    buf = bytearray()
            await asyncio.to_thread(f.write, buf)
        if not tmp.stat().st_size:
            raise UserError(f"{name} is empty.")
        return JSONBytes(await run(request, s.work_pool, s.importer.adopt_upload, tmp, name, re.sub(r"[^\w-]", "", importId)[:64], folder))
    finally:
        tmp.unlink(missing_ok=True)
