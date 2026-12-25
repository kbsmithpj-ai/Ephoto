"""Builds the web application: API routes, error sentences, and the static files of the interface."""
from __future__ import annotations

import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, AsyncIterator

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from starlette.exceptions import HTTPException
from starlette.responses import FileResponse, HTMLResponse, Response

from . import __version__
from .backends import Backends
from .fsbrowse import friendly_os_error
from .jobs import UserError
from .routes import edits, importing, library, photos, pixels, system
from .routes.common import ClientGone, JSONBytes
from .security import LocalOnly
from .services import Services

log = logging.getLogger("ephoto")
STATIC = Path(__file__).parent / "static"
# spelled out because on Windows the registry can call .js text/plain, which browsers refuse to run
TYPES = {".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".html": "text/html", ".svg": "image/svg+xml",
         ".json": "application/json", ".wasm": "application/wasm", ".woff2": "font/woff2", ".png": "image/png", ".jpg": "image/jpeg",
         ".webp": "image/webp", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json", ".txt": "text/plain"}


def create_app(home: str | os.PathLike, port: int = 8720, dev: bool = False, backends: Backends | None = None, static: Path = STATIC) -> Any:
    """The ASGI application. `app.services` holds the catalog, jobs and caches."""
    os.environ["EPHOTO_HOME"] = str(Path(home).expanduser().resolve())
    services = Services(home, backends)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        services.start()
        yield
        services.stop()

    # Ephoto reports to nobody: FastAPI's own tracing hooks stay off even if this computer has exporters configured
    quiet = {"tracing": False, "metrics": False, "logs": False, "operation_spans": False, "auto_configure": False}
    app = FastAPI(title="Ephoto", version=__version__, lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None, telemetry=quiet)
    app.state.services = services
    for mod in (system, photos, edits, pixels, importing, library):
        app.include_router(mod.router, prefix="/api")

    @app.exception_handler(UserError)
    async def _user(_: Request, e: UserError) -> Response:
        return JSONBytes({"detail": str(e)}, e.status)

    @app.exception_handler(ClientGone)
    async def _gone(_: Request, e: ClientGone) -> Response:
        return Response(status_code=499)

    @app.exception_handler(HTTPException)
    async def _http(_: Request, e: HTTPException) -> Response:
        return JSONBytes({"detail": "Ephoto doesn’t have that." if e.status_code == 404 else str(e.detail)}, e.status_code)

    @app.exception_handler(RequestValidationError)
    async def _invalid(_: Request, e: RequestValidationError) -> Response:
        err = e.errors()[0]
        where = ".".join(str(x) for x in err["loc"] if x not in ("body", "query", "path"))
        return JSONBytes({"detail": f"That request wasn’t understood{f' ({where})' if where else ''}: {err['msg']}."}, 422)

    @app.exception_handler(OSError)
    async def _os(_: Request, e: OSError) -> Response:
        err = friendly_os_error(e, str(e.filename or "That file"))
        return JSONBytes({"detail": str(err)}, err.status)

    @app.exception_handler(Exception)
    async def _any(_: Request, e: Exception) -> Response:
        return JSONBytes({"detail": f"Something went wrong inside Ephoto ({type(e).__name__}). The window you started it from has the details."}, 500)

    root = static.resolve()

    @app.get("/{path:path}", include_in_schema=False)
    @app.head("/{path:path}", include_in_schema=False)
    def files(path: str) -> Response:
        if path == "api" or path.startswith("api/"):
            raise HTTPException(404)
        try:
            f = (root / path).resolve()
        except (ValueError, OSError):
            raise HTTPException(404) from None
        if path and f.is_relative_to(root) and f.is_file() and f.name != "index.html":
            hashed = path.startswith("assets/")
            return FileResponse(f, media_type=TYPES.get(f.suffix.lower(), "application/octet-stream"),
                                headers={"cache-control": "public, max-age=31536000, immutable" if hashed else "no-cache"})
        if "." in path.rsplit("/", 1)[-1] and f.name != "index.html":  # a file we don't have: don't answer with the page
            raise HTTPException(404)
        index = root / "index.html"
        if index.is_file():
            return HTMLResponse(index.read_bytes(), headers={"cache-control": "no-cache"})
        return HTMLResponse("<!doctype html><title>Ephoto</title><body style='font:16px system-ui;background:#1b1b1b;color:#ddd;padding:3rem'>"
                            "<h1>The interface is missing</h1><p>The server is running, but server/ephoto/static is empty. "
                            "Download Ephoto again, or run <code>npm run build</code> in the web folder.</p>", 503)

    guarded = LocalOnly(app, port, dev)
    guarded.services = services  # type: ignore[attr-defined]
    return guarded
