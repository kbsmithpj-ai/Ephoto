"""Collections, presets, recipes and .cube looks."""
from __future__ import annotations

import re
from typing import Any

from fastapi import APIRouter, Body
from starlette.responses import Response

from ..catalog import new_id
from ..jobs import UserError
from .common import JSONBytes, Svc

router = APIRouter()
OK = {"ok": True}
LUT_GONE = "That look file is no longer here."


@router.get("/collections")
def collections(s: Svc) -> JSONBytes:
    return JSONBytes(s.catalog.collections())


@router.post("/collections")
def save_collection(s: Svc, body: dict[str, Any] = Body()) -> JSONBytes:
    return JSONBytes(s.catalog.save_collection(body))


@router.delete("/collections/{cid}")
def delete_collection(s: Svc, cid: str) -> dict:
    s.catalog.delete_collection(cid)
    return OK


@router.post("/collections/{cid}/photos")
def collection_photos(s: Svc, cid: str, add: list[str] = Body([]), remove: list[str] = Body([])) -> JSONBytes:
    return JSONBytes(s.catalog.collection_photos(cid, add, remove))


def _documents(kind: str) -> None:
    """The three routes of a list of named JSON documents."""
    @router.get(f"/{kind}")
    def every(s: Svc) -> JSONBytes:
        return JSONBytes(s.catalog.docs(kind))

    @router.post(f"/{kind}")
    def save(s: Svc, body: dict[str, Any] = Body()) -> JSONBytes:
        return JSONBytes(s.catalog.save_doc(kind, body))

    @router.delete(f"/{kind}/{{i}}")
    def delete(s: Svc, i: str) -> dict:
        s.catalog.delete_doc(kind, i)
        return OK


_documents("presets")
_documents("recipes")


# ---- LUTs
def cube_size(text: str) -> int:
    """Checks a .cube file and returns its grid size."""
    m = re.search(r"^\s*LUT_3D_SIZE\s+(\d+)", text, re.M)
    if not m:
        if re.search(r"^\s*LUT_1D_SIZE", text, re.M):
            raise UserError("That .cube file only holds a curve (1D). Ephoto needs a 3D look file.", 415)
        raise UserError("That isn’t a .cube look file.", 415)
    n = int(m[1])
    if not 2 <= n <= 129:
        raise UserError(f"That look file has a grid of {n}. Ephoto can use 2 to 129.", 415)
    rows = sum(1 for line in text.splitlines() if re.match(r"\s*[-+.\d]", line))
    if rows != n ** 3:
        raise UserError(f"That look file is incomplete: it has {rows:,} of {n ** 3:,} colors.", 415)
    return n


def _lut_file(s: Svc, i: str) -> Any:
    i = i.removeprefix("lut:")
    if not re.fullmatch(r"[0-9a-f]{16}", i):
        raise UserError(LUT_GONE, 404)
    return s.home / "luts" / f"{i}.cube"


@router.get("/luts")
def luts(s: Svc) -> JSONBytes:
    return JSONBytes(s.catalog.luts())


@router.get("/luts/{i}")
def lut(s: Svc, i: str) -> Response:
    f = _lut_file(s, i)
    if not f.is_file():
        raise UserError(LUT_GONE, 404)
    return Response(f.read_bytes(), media_type="text/plain; charset=utf-8", headers={"cache-control": "private, max-age=31536000, immutable"})


@router.post("/luts")
def add_lut(s: Svc, name: str = Body(), cube: str = Body()) -> JSONBytes:
    size, i = cube_size(cube), new_id()
    _lut_file(s, i).write_text(cube, encoding="utf-8", newline="\n")
    name = re.sub(r"\.cube$", "", name.strip(), flags=re.I) or "Imported look"
    return JSONBytes(s.catalog.add_lut(i, name, size))


@router.delete("/luts/{i}")
def delete_lut(s: Svc, i: str) -> dict:
    f = _lut_file(s, i)
    s.catalog.delete_lut(i.removeprefix("lut:"))
    f.unlink(missing_ok=True)
    return OK
