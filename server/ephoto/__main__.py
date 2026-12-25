"""python -m ephoto: starts the server on this computer and opens the window."""
from __future__ import annotations

import argparse
import json
import logging
import os
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.request
import webbrowser
from pathlib import Path
from typing import IO, Any

from . import __version__

HOST = "127.0.0.1"
MAC, WIN = sys.platform == "darwin", sys.platform == "win32"


def say(text: str = "") -> None:
    try:
        print(text, flush=True)
    except UnicodeEncodeError:  # an old Windows console
        print(text.encode("ascii", "replace").decode(), flush=True)


# ---- one Ephoto per data folder
def lock_home(home: Path) -> IO[bytes] | None:
    """Holds the data folder for this process. None when another Ephoto has it. Released by the system even after a crash."""
    f = open(home / ".lock", "a+b")
    try:
        if WIN:
            import msvcrt
            f.seek(0)
            msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        f.close()
        return None
    return f


def running_port(home: Path) -> int | None:
    """The port of an Ephoto that is up and serving this data folder."""
    try:
        port = int(json.loads((home / "server.json").read_text())["port"])
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))  # never through a proxy
        with opener.open(f"http://{HOST}:{port}/api/ping", timeout=2) as r:
            d = json.load(r)
        return port if d.get("app") == "ephoto" and Path(d["dataDir"]) == home else None
    except (OSError, ValueError, KeyError, TypeError):
        return None


def bind(port: int) -> socket.socket:
    """Our port, or the next free one."""
    for p in [*range(port, min(port + 50, 65536)), 0]:
        # naming TCP matters: asyncio only turns off send delays (40 ms per answer) for sockets that say so
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP)
        if WIN:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)  # type: ignore[attr-defined]
        else:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind((HOST, p))
            return s
        except OSError:
            s.close()
    raise SystemExit("Ephoto couldn’t find a free network port on this computer.")


# ---- the window
def app_browser() -> str | None:
    """A Chromium-family browser that can show a page as a plain app window."""
    if MAC:
        roots = ["/Applications", str(Path.home() / "Applications")]
        names = ["Google Chrome", "Microsoft Edge", "Brave Browser", "Chromium"]
        paths = [f"{r}/{n}.app/Contents/MacOS/{n}" for n in names for r in roots]
    elif WIN:
        roots = [os.environ.get(k, "") for k in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA")]
        tails = [r"Google\Chrome\Application\chrome.exe", r"Microsoft\Edge\Application\msedge.exe",
                 r"BraveSoftware\Brave-Browser\Application\brave.exe", r"Chromium\Application\chrome.exe"]
        paths = [os.path.join(r, t) for t in tails for r in roots if r]
    else:
        names = ["google-chrome", "google-chrome-stable", "microsoft-edge", "brave-browser", "chromium", "chromium-browser"]
        paths = [p for n in names if (p := shutil.which(n))]
    return next((p for p in paths if os.path.isfile(p)), None)


def open_window(url: str) -> None:
    exe = app_browser()
    if exe:
        kw: dict[str, Any] = {"stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
        if WIN:
            kw["creationflags"] = 0x00000208  # detached, own process group: closing the console leaves the browser alone
        else:
            kw["start_new_session"] = True
        try:
            subprocess.Popen([exe, f"--app={url}", "--window-size=1500,950"], **kw)
            return
        except OSError:
            pass
    try:
        if webbrowser.open(url):
            return
    except webbrowser.Error:
        pass
    say(f"  Open this address in your browser: {url}")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="ephoto", description="Ephoto: a private RAW photo editor that runs on this computer.")
    ap.add_argument("--port", type=int, default=8720, help="network port to try first (default 8720)")
    ap.add_argument("--no-browser", action="store_true", help="don’t open a window")
    ap.add_argument("--stop-with-stdin", action="store_true", help="stop when standard input closes: ties Ephoto to the app that started it")
    ap.add_argument("--dev", action="store_true", help="also accept requests from the Vite dev server")
    ap.add_argument("--home", help="data folder (default ~/Ephoto, or EPHOTO_HOME)")
    ap.add_argument("--version", action="version", version=__version__)
    args = ap.parse_args(argv)
    logging.basicConfig(level=logging.INFO if args.dev else logging.WARNING, format="%(levelname)s %(name)s: %(message)s")

    home = Path(args.home or os.environ.get("EPHOTO_HOME") or Path.home() / "Ephoto").expanduser().resolve()
    try:
        home.mkdir(parents=True, exist_ok=True)
        lock = lock_home(home)
    except OSError as e:
        say(f"Ephoto can’t use its data folder {home}: {e.strerror}.")
        return 1
    if lock is None:
        for _ in range(40):  # it may still be starting
            if port := running_port(home):
                url = f"http://{HOST}:{port}/"
                say(f"Ephoto is already running at {url}")
                if not args.no_browser:
                    open_window(url)
                return 0
            time.sleep(0.25)
        say("Ephoto seems to be running already but isn’t answering. Close its other window (or restart the computer) and try again.")
        return 1

    say("Starting Ephoto…")
    import uvicorn

    from .app import create_app
    from .jobs import UserError
    sock = bind(args.port)
    port = sock.getsockname()[1]
    url = f"http://{HOST}:{port}/"
    try:
        app = create_app(home, port, args.dev)
    except UserError as e:
        say(str(e))
        return 1

    class Server(uvicorn.Server):
        def handle_exit(self, sig: int, frame: Any) -> None:
            app.services.bus.close()  # open windows hold a live connection; end it so we can stop at once
            super().handle_exit(sig, frame)

    server = Server(uvicorn.Config(app, log_level="warning", access_log=False, server_header=False, ws="none",
                                   timeout_keep_alive=60, timeout_graceful_shutdown=5))

    def ready() -> None:
        while not server.started:
            if server.should_exit:
                return
            time.sleep(0.05)
        (home / "server.json").write_text(json.dumps({"port": port, "pid": os.getpid()}))
        if port != args.port:
            say(f"  Port {args.port} is in use, so Ephoto took {port}.")
        say(f"  Ephoto {__version__} is ready at {url}")
        say(f"  Library and settings: {home}")
        say("  Keep this window open while you work. To quit, press Ctrl+C here or close it.")
        if not args.no_browser:
            open_window(url)
        # load the imaging libraries now, so the first photo opens without the wait
        try:
            _ = app.services.backends.raw, app.services.backends.retouch
        except Exception:
            logging.getLogger("ephoto").exception("could not load the imaging libraries")

    def follow_stdin() -> None:
        while os.read(0, 4096):
            pass
        server.handle_exit(signal.SIGTERM, None)

    threading.Thread(target=ready, daemon=True).start()
    if args.stop_with_stdin:
        threading.Thread(target=follow_stdin, daemon=True).start()
    if hasattr(signal, "SIGHUP"):  # the terminal window was closed
        signal.signal(signal.SIGHUP, server.handle_exit)
    try:
        server.run(sockets=[sock])
    except KeyboardInterrupt:
        pass
    finally:
        (home / "server.json").unlink(missing_ok=True)
        lock.close()
    say("Ephoto has stopped. Your work is saved.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
