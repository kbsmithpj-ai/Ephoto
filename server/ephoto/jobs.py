"""Background jobs and the event bus that feeds every open window over SSE."""
from __future__ import annotations

import asyncio
import logging
import threading
import time
import uuid
from collections import OrderedDict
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
        with self._lock:
            subs = list(self._subs.items())
        if subs:
            self._send(subs, orjson.dumps(event))

    def close(self) -> None:
        """Ends every open stream, so that shutdown never waits on an idle browser window."""
        with self._lock:
            self._closed = True
            subs = list(self._subs.items())
        self._send(subs, None)

    def _send(self, subs: list, data: bytes | None) -> None:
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
    def __init__(self, manager: "JobManager", kind: str, title: str, total: int):
        self.id = uuid.uuid4().hex[:12]
        self.kind, self.title, self.total = kind, title, total
        self.done = 0
        self.state = "running"
        self.message = ""
        self.extra: dict[str, Any] = {}  # more fields for the window, such as importId
        self._cancel = threading.Event()
        self._manager = manager
        self._last_pub = 0.0

    @property
    def cancelled(self) -> bool:
        return self._cancel.is_set()

    def check(self) -> None:
        if self.cancelled:
            raise JobCancelled()

    def update(self, done: int | None = None, total: int | None = None, message: str | None = None, force: bool = False) -> None:
        if done is not None:
            self.done = done
        if total is not None:
            self.total = total
        if message is not None:
            self.message = message
        now = time.monotonic()
        if force or now - self._last_pub >= 0.1:
            self._last_pub = now
            self._manager._publish(self)

    def to_dict(self) -> dict[str, Any]:
        return {"id": self.id, "kind": self.kind, "title": self.title, "done": self.done, "total": self.total,
                "state": self.state, "message": self.message, **self.extra}


class JobManager:
    KEEP = 50

    def __init__(self, bus: EventBus):
        self._bus = bus
        self._jobs: "OrderedDict[str, Job]" = OrderedDict()
        self._threads: dict[str, threading.Thread] = {}
        self._lock = threading.Lock()

    def start(self, kind: str, title: str, total: int, fn: Callable[[Job], Any]) -> Job:
        job = Job(self, kind, title, total)
        t = threading.Thread(target=self._run, args=(job, fn), name=f"job-{kind}", daemon=True)
        with self._lock:
            self._jobs[job.id] = job
            self._threads[job.id] = t
            for old in [j for j in self._jobs.values() if j.state != "running"][: max(0, len(self._jobs) - self.KEEP)]:
                del self._jobs[old.id]
        self._publish(job)
        t.start()
        return job

    def _run(self, job: Job, fn: Callable[[Job], Any]) -> None:
        try:
            fn(job)
            job.state = "cancelled" if job.cancelled else "done"
        except JobCancelled:
            job.state = "cancelled"
        except UserError as e:
            job.state, job.message = "error", str(e)
        except Exception as e:
            log.exception("job %s failed", job.kind)
            job.state, job.message = "error", f"Something went wrong: {e}"
        finally:
            with self._lock:
                self._threads.pop(job.id, None)
            job.update(force=True)

    def _publish(self, job: Job) -> None:
        self._bus.publish({"type": "job", "job": job.to_dict()})

    def get(self, job_id: str) -> Job | None:
        with self._lock:
            return self._jobs.get(job_id)

    def cancel(self, job_id: str) -> bool:
        job = self.get(job_id)
        if job is None:
            return False
        job._cancel.set()
        return True

    def list(self) -> list[dict]:
        with self._lock:
            return [j.to_dict() for j in reversed(self._jobs.values())]

    def shutdown(self, timeout: float = 5.0) -> None:
        with self._lock:
            jobs, threads = list(self._jobs.values()), list(self._threads.values())
        for j in jobs:
            j._cancel.set()
        end = time.monotonic() + timeout
        for t in threads:
            t.join(max(0.0, end - time.monotonic()))
