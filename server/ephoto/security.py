"""Keeps the server private to this computer's own Ephoto window.

It listens on 127.0.0.1 only. On top of that every request must name localhost as its Host (stops DNS rebinding), and requests
from other web pages are refused by Origin and Sec-Fetch-Site (stops a site in another tab from driving Ephoto).
"""
from __future__ import annotations

import logging
from typing import Any, Awaitable, Callable

import orjson
from starlette.datastructures import Headers

log = logging.getLogger("ephoto")
NAMES = ("127.0.0.1", "localhost")
DEV_PORTS = range(5173, 5180)
_SAFE = {"GET", "HEAD", "OPTIONS"}
_FOREIGN = "Another website tried to use Ephoto. The request was refused."
_HEADERS = [
    (b"x-content-type-options", b"nosniff"),
    (b"referrer-policy", b"no-referrer"),
    (b"cross-origin-resource-policy", b"same-origin"),
    (b"x-frame-options", b"DENY"),
]
CSP = (b"content-security-policy",
       b"default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; "
       b"font-src 'self' data:; connect-src 'self' blob: data:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; "
       b"form-action 'none'; frame-ancestors 'none'")


class LocalOnly:
    def __init__(self, app: Callable[..., Awaitable[Any]], port: int, dev: bool = False):
        self.app = app
        ports = [port, *(DEV_PORTS if dev else [])]
        self.hosts = {f"{n}:{p}" for n in NAMES for p in ports}
        self.origins = {f"http://{h}" for h in self.hosts}
        if port == 80:
            self.hosts |= set(NAMES)
        self.dev = dev

    def refusal(self, scope: dict) -> str | None:
        h = Headers(scope=scope)
        host = h.getlist("host")
        if len(host) != 1 or host[0].lower() not in self.hosts:
            return "Ephoto only answers its own window on this computer."
        if any(o.lower() not in self.origins for o in h.getlist("origin")):
            return _FOREIGN
        site = h.getlist("sec-fetch-site")[-1:]
        if site == ["cross-site"] or site == ["same-site"] and not self.dev:
            # following a link to the app itself is fine; anything else from another site is not
            if scope["method"] not in _SAFE or scope["path"].startswith("/api") or h.getlist("sec-fetch-mode")[-1:] != ["navigate"]:
                return _FOREIGN
        return None

    async def __call__(self, scope: dict, receive: Callable, send: Callable) -> None:
        if scope["type"] == "lifespan":
            return await self.app(scope, receive, send)
        if scope["type"] != "http":  # no web sockets here
            return await send({"type": "websocket.close", "code": 1008})
        if why := self.refusal(scope):
            body = orjson.dumps({"detail": why})
            await send({"type": "http.response.start", "status": 403,
                        "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode()), *_HEADERS]})
            return await send({"type": "http.response.body", "body": body})

        async def tagged(msg: dict) -> None:
            if msg["type"] == "http.response.start":
                headers = list(msg.get("headers", []))
                html = Headers(raw=headers).get("content-type", "").startswith("text/html")
                msg = {**msg, "headers": headers + _HEADERS + ([CSP] if html else [])}
            await send(msg)
        try:
            await self.app(scope, receive, tagged)
        except Exception:
            # the app has already answered with a 500; letting this out would also cut the connection under other requests
            log.exception("%s %s failed", scope["method"], scope["path"])
