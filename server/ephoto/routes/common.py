"""Shared pieces of the HTTP layer: services access, worker threads, EPH1 containers."""
from __future__ import annotations

import asyncio
import functools
import struct
from concurrent.futures import Executor
from typing import Annotated, Any, AsyncIterator, Callable, Iterable, TypeVar

import orjson
from fastapi import Depends, Request
from starlette.responses import Response, StreamingResponse

from ..jobs import UserError
from ..services import Services

T = TypeVar("T")
CHUNK = 1 << 20
MAGIC = b"EPH1"


async def _services(request: Request) -> Services:
    return request.app.state.services


Svc = Annotated[Services, Depends(_services)]  # what a route asks for to get at the catalog, jobs and caches


def encode(x: Any) -> bytes:
    return orjson.dumps(x, option=orjson.OPT_SERIALIZE_NUMPY)


class ClientGone(Exception):
    pass


async def run(request: Request, pool: Executor, fn: Callable[..., T], *args: Any, **kw: Any) -> T:
    """Runs fn on a worker thread. If the browser gives up first, work still waiting in line is dropped,
    while work already running finishes, so its result reaches the cache and anyone else waiting for it."""
    fut = pool.submit(functools.partial(fn, *args, **kw))
    result = asyncio.ensure_future(asyncio.wrap_future(fut))

    async def gone() -> None:
        while (await request.receive())["type"] != "http.disconnect":
            pass
    watch = asyncio.ensure_future(gone())
    try:
        await asyncio.wait({result, watch}, return_when=asyncio.FIRST_COMPLETED)
        if not result.done():
            if fut.cancel():
                raise ClientGone()
            await asyncio.wait({result})
        return result.result()
    finally:
        watch.cancel()


class JSONBytes(Response):
    """JSON that is already encoded, or anything orjson can encode."""
    media_type = "application/json"

    def __init__(self, content: Any, status: int = 200):
        super().__init__(content if isinstance(content, bytes) else encode(content), status, {"cache-control": "no-store"})


def container(head: dict, arrays: Iterable[Any]) -> Response:
    """An EPH1 response. Pixel arrays go to the socket straight from their own memory, a chunk at a time."""
    import numpy as np
    j = encode(head)
    top = MAGIC + struct.pack("<I", len(j)) + j
    parts = [top + b"\0" * (-len(top) % 8), *(memoryview(np.ascontiguousarray(a)).cast("B") for a in arrays if a.size)]

    async def chunks() -> AsyncIterator[Any]:
        for p in parts:
            for i in range(0, len(p), CHUNK):
                yield p[i: i + CHUNK]
    return StreamingResponse(chunks(), media_type="application/octet-stream",
                             headers={"content-length": str(sum(map(len, parts))), "cache-control": "no-store"})


async def read_body(request: Request, limit: int, too_big: str) -> bytearray:
    """The whole request body in one buffer, sized up front so large pictures are copied once."""
    n = int(request.headers.get("content-length") or 0)
    if n > limit:
        raise UserError(too_big, 413)
    buf, at = bytearray(n), 0
    async for chunk in request.stream():
        end = at + len(chunk)
        if end > limit:
            raise UserError(too_big, 413)
        if end > len(buf):
            buf.extend(bytes(end - len(buf)))
        buf[at:end] = chunk
        at = end
    del buf[at:]
    return buf


def parse_container(buf: bytearray) -> tuple[dict, memoryview]:
    """An EPH1 request body as (head, payload without copying)."""
    view = memoryview(buf)
    try:
        magic, n = struct.unpack_from("<4sI", buf)
        if magic != MAGIC:
            raise ValueError
        head = orjson.loads(view[8:8 + n])
    except (struct.error, ValueError) as e:  # orjson's error is a ValueError
        raise UserError("That request isn’t in a form Ephoto understands.") from e
    return head, view[(8 + n + 7) & ~7:]
