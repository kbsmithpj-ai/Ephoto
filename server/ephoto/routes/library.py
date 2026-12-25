"""Collections, presets, recipes and .cube looks."""
from __future__ import annotations

import re
from typing import Any

from fastapi import APIRouter, Body, Request
from pydantic import BaseModel
from starlette.responses import Response

from ..catalog import new_id
from ..jobs import UserError
from .common import JSONBytes, svc

router = APIRouter()
OK = {"ok": True}


@router.get("/collections")
def collections(request: Request) -> JSONBytes:
    return JSONBytes(svc(request).catalog.collections())


@router.post("/collections")
def save_collection(request: Request, body: dict[str, Any] = Body()) -> JSONBytes:
    return JSONBytes(svc(request).catalog.save_collection(body))


@router.delete("/collections/{cid}")
def delete_collection(request: Request, cid: str) -> dict:
    svc(request).catalog.delete_collection(cid)
    return OK


class Members(BaseModel):
    add: list[str] = []
    remove: list[str] = []


@router.post("/collections/{cid}/photos")
def collection_photos(request: Request, cid: str, body: Members) -> JSONBytes:
    return JSONBytes(svc(request).catalog.collection_photos(cid, body.add, body.remove))


@router.get("/presets")
def presets(request: Request) -> JSONBytes:
    return JSONBytes(svc(request).catalog.docs("presets"))


@router.post("/presets")
def save_preset(request: Request, body: dict[str, Any] = Body()) -> JSONBytes:
    return JSONBytes(svc(request).catalog.save_doc("presets", body))


@router.delete("/presets/{i}")
def delete_preset(request: Request, i: str) -> dict:
    svc(request).catalog.delete_doc("presets", i)
    return OK


@router.get("/recipes")
def recipes(request: Request) -> JSONBytes:
    return JSONBytes(svc(request).catalog.docs("recipes"))


@router.post("/recipes")
def save_recipe(request: Request, body: dict[str, Any] = Body()) -> JSONBytes:
    return JSONBytes(svc(request).catalog.save_doc("recipes", body))


@router.delete("/recipes/{i}")
def delete_recipe(request: Request, i: str) -> dict:
    svc(request).catalog.delete_doc("recipes", i)
    return OK


# ---- LUTs
_NUMBERS = re.compile(r"^\s*[-+.\d]")


def cube_size(text: str) -> int:
    """Checks a .cube file and returns its grid size."""
    if re.search(r"^\s*LUT_1D_SIZE", text, re.M) and not re.search(r"^\s*LUT_3D_SIZE", text, re.M):
        raise UserError("That .cube file only holds a curve (1D). Ephoto needs a 3D look file.", 415)
    m = re.search(r"^\s*LUT_3D_SIZE\s+(\d+)", text, re.M)
    if not m:
        raise UserError("That isn’t a .cube look file.", 415)
    n = int(m[1])
    if not 2 <= n <= 129:
        raise UserError(f"That look file has a grid of {n}. Ephoto can use 2 to 129.", 415)
    rows = sum(1 for line in text.splitlines() if _NUMBERS.match(line))
    if rows != n ** 3:
        raise UserError(f"That look file is incomplete: it has {rows:,} of {n ** 3:,} colors.", 415)
    return n


def _lut_file(request: Request, i: str) -> Any:
    i = i.removeprefix("lut:")
    if not re.fullmatch(r"[0-9a-f]{16}", i):
        raise UserError("That look file is no longer here.", 404)
    return svc(request).home / "luts" / f"{i}.cube"


@router.get("/luts")
def luts(request: Request) -> JSONBytes:
    return JSONBytes(svc(request).catalog.luts())


@router.get("/luts/{i}")
def lut(request: Request, i: str) -> Response:
    f = _lut_file(request, i)
    if not f.is_file():
        raise UserError("That look file is no longer here.", 404)
    return Response(f.read_bytes(), media_type="text/plain; charset=utf-8", headers={"cache-control": "private, max-age=31536000, immutable"})


class NewLut(BaseModel):
    name: str
    cube: str


@router.post("/luts")
def add_lut(request: Request, body: NewLut) -> JSONBytes:
    size, i = cube_size(body.cube), new_id()
    _lut_file(request, i).write_text(body.cube, encoding="utf-8", newline="\n")
    name = re.sub(r"\.cube$", "", body.name.strip(), flags=re.I) or "Imported look"
    return JSONBytes(svc(request).catalog.add_lut(i, name, size))


@router.delete("/luts/{i}")
def delete_lut(request: Request, i: str) -> dict:
    f = _lut_file(request, i)
    svc(request).catalog.delete_lut(i.removeprefix("lut:"))
    f.unlink(missing_ok=True)
    return OK
