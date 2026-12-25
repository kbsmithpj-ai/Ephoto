"""Shared pieces of the HTTP layer: services access, worker threads, EPH1 containers."""
from __future__ import annotations

import asyncio
import functools
import struct
from concurrent.futures import Executor
from typing import Any, Callable, Iterable, TypeVar

import orjson
from fastapi import Request
from starlette.responses import Response

from ..jobs import UserError

T = TypeVar("T")
CHUNK = 1 << 20
MAGIC = b"EPH1"


def svc(request: Request) -> Any:
    return request.app.state.services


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


def container_head(head: dict) -> bytes:
    j = encode(head)
    b = MAGIC + struct.pack("<I", len(j)) + j
    return b + b"\0" * (-len(b) % 8)


class Container(Response):
    """An EPH1 response. Pixel arrays go to the socket straight from their own memory, a chunk at a time."""

    def __init__(self, head: dict, arrays: Iterable[Any]):
        import numpy as np
        self.status_code = 200
        self.background = None
        self._parts = [container_head(head)]
        for a in arrays:
            a = np.ascontiguousarray(a)
            if a.size:
                self._parts.append(memoryview(a).cast("B"))
        n = sum(len(p) for p in self._parts)
        self.raw_headers = [(b"content-type", b"application/octet-stream"), (b"content-length", str(n).encode()), (b"cache-control", b"no-store")]

    async def __call__(self, scope: dict, receive: Callable, send: Callable) -> None:
        await send({"type": "http.response.start", "status": 200, "headers": self.raw_headers})
        for p in self._parts:
            for i in range(0, len(p), CHUNK):
                await send({"type": "http.response.body", "body": p[i: i + CHUNK], "more_body": True})
        await send({"type": "http.response.body", "body": b""})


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
    if at != len(buf):
        del buf[at:]
    return buf


def parse_container(buf: bytearray) -> tuple[dict, memoryview]:
    """An EPH1 request body as (head, payload without copying)."""
    if len(buf) < 8 or bytes(buf[:4]) != MAGIC:
        raise UserError("That request isn’t in a form Ephoto understands.")
    n = struct.unpack_from("<I", buf, 4)[0]
    view = memoryview(buf)
    try:
        head = orjson.loads(view[8:8 + n])
    except orjson.JSONDecodeError as e:
        raise UserError("That request isn’t in a form Ephoto understands.") from e
    return head, view[(8 + n + 7) & ~7:]
