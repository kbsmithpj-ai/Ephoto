"""Background jobs and the event bus that feeds every open window over SSE."""
from __future__ import annotations

import asyncio
import logging
import threading
import time
import uuid
from typing import Any, Callable

import orjson

log = logging.getLogger("ephoto")


class UserError(Exception):
    """An error whose text is a plain sentence meant for the person using Ephoto."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


class JobCancelled(Exception):
    pass


class EventBus:
    """publish() from any thread; each SSE client owns one asyncio queue."""

    MAX_BACKLOG = 5000

    def __init__(self) -> None:
        self._subs: dict[asyncio.Queue, asyncio.AbstractEventLoop] = {}
        self._lock = threading.Lock()
        self._closed = False

    def subscribe(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue()
        with self._lock:
            if self._closed:
                q.put_nowait(None)
            self._subs[q] = asyncio.get_running_loop()
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        with self._lock:
            self._subs.pop(q, None)

    def publish(self, event: dict) -> None:
        if self._subs:
            self._send(orjson.dumps(event))

    def close(self) -> None:
        """Ends every open stream, so that shutdown never waits on an idle browser window."""
        self._closed = True
        self._send(None)

    def _send(self, data: bytes | None) -> None:
        with self._lock:
            subs = list(self._subs.items())
        for q, loop in subs:
            try:
                loop.call_soon_threadsafe(self._put, q, data)
            except RuntimeError:  # that loop has gone
                self.unsubscribe(q)

    def _put(self, q: asyncio.Queue, data: bytes | None) -> None:
        if data is not None and q.qsize() > self.MAX_BACKLOG:
            # a stalled window: end its stream; EventSource reconnects by itself
            while not q.empty():
                q.get_nowait()
            data = None
        q.put_nowait(data)


class Job:
    def __init__(self, publish: Callable[[dict], None], kind: str, title: str, total: int):
        self.id = uuid.uuid4().hex[:12]
        self.kind, self.title, self.total = kind, title, total
        self.done = 0
        self.state = "running"
        self.message = ""
        self.extra: dict[str, Any] = {}  # more fields for the window, such as importId
        self.cancelled = False
        self._publish = publish
        self._last_pub = 0.0

    def check(self) -> None:
        if self.cancelled:
            raise JobCancelled()

    def update(self, force: bool = False, **changes: Any) -> None:
        """Sets done, total or message. The windows hear of it at most ten times a second, or at once with force."""
        vars(self).update(changes)
        now = time.monotonic()
        if force or now - self._last_pub >= 0.1:
            self._last_pub = now
            self._publish({"type": "job", "job": self.to_dict()})

    def to_dict(self) -> dict[str, Any]:
        return {k: getattr(self, k) for k in ("id", "kind", "title", "done", "total", "state", "message")} | self.extra

    def run(self, fn: Callable[["Job"], Any]) -> None:
        try:
            fn(self)
            self.state = "cancelled" if self.cancelled else "done"
        except JobCancelled:
            self.state = "cancelled"
        except UserError as e:
            self.state, self.message = "error", str(e)
        except Exception as e:
            log.exception("job %s failed", self.kind)
            self.state, self.message = "error", f"Something went wrong: {e}"
        finally:
            self.update(force=True)


class JobManager:
    KEEP = 50

    def __init__(self, bus: EventBus):
        self._bus = bus
        self._jobs: dict[str, Job] = {}
        self._lock = threading.Lock()

    def start(self, kind: str, title: str, total: int, fn: Callable[[Job], Any]) -> Job:
        job = Job(self._bus.publish, kind, title, total)
        job.thread = threading.Thread(target=job.run, args=(fn,), name=f"job-{kind}", daemon=True)
        with self._lock:
            self._jobs[job.id] = job
            for old in [i for i, j in self._jobs.items() if j.state != "running"][: max(0, len(self._jobs) - self.KEEP)]:
                del self._jobs[old]
        job.update(force=True)
        job.thread.start()
        return job

    def cancel(self, job_id: str) -> bool:
        with self._lock:
            job = self._jobs.get(job_id)
        if job:
            job.cancelled = True
        return job is not None

    def list(self) -> list[dict]:
        with self._lock:
            return [j.to_dict() for j in reversed(self._jobs.values())]

    def shutdown(self) -> None:
        """Stops every job. Waits at most five seconds in all."""
        with self._lock:
            running = list(self._jobs.values())
        for job in running:
            job.cancelled = True
        end = time.monotonic() + 5
        for job in running:
            job.thread.join(max(0.0, end - time.monotonic()))
