"""Cooperative shutdown for long-lived jobs independent of ASGI response tasks."""
from __future__ import annotations

import logging
import signal
import threading
from concurrent.futures import ThreadPoolExecutor, wait

from .activity import foreground_work

LOGGER = logging.getLogger("uvicorn.error")
RESTART = "服务正在重启，请几秒后重试"


class ServiceShuttingDown(RuntimeError):
    """A server restart is distinct from a user cancellation."""


class BackgroundJobManager:
    def __init__(self, shutdown_event=None):
        self.shutdown_event = shutdown_event or threading.Event()
        self._lock = threading.Lock()
        self._pool = None
        self._active_jobs = set()

    def is_shutting_down(self):
        return self.shutdown_event.is_set()

    def require_running(self):
        if self.is_shutting_down():
            from fastapi import HTTPException
            raise HTTPException(503, RESTART)

    def check_shutdown(self):
        if self.is_shutting_down():
            raise ServiceShuttingDown(RESTART)

    def startup(self):
        self.shutdown_event.clear()

    def begin_shutdown(self):
        self.shutdown_event.set()

    def submit(self, name, fn, *args, **kwargs):
        with self._lock:
            self.require_running()
            if self._pool is None:
                self._pool = ThreadPoolExecutor(max_workers=8, thread_name_prefix="bg-job")
            job = self._pool.submit(self._run, fn, args, kwargs)
            self._active_jobs.add(job)

        def finished(future):
            with self._lock:
                self._active_jobs.discard(future)
            if not future.cancelled() and future.exception():
                LOGGER.error("后台任务失败 %s", name, exc_info=future.exception())

        job.add_done_callback(finished)
        return job

    @staticmethod
    def _run(fn, args, kwargs):
        with foreground_work():
            return fn(*args, **kwargs)

    def wait_and_shutdown(self, timeout=12.0):
        self.begin_shutdown()
        with self._lock:
            pool, self._pool = self._pool, None
            active = list(self._active_jobs)
        if pool:
            # Queued jobs must also run their interrupted-state finalizers.
            pool.shutdown(wait=False)
        if active:
            pending = wait(active, timeout=timeout).not_done
            if pending:
                LOGGER.warning("仍有 %d 个后台任务尚未退出", len(pending))

    def stats(self):
        with self._lock:
            return {"shutting_down": self.is_shutting_down(), "active_jobs": len(self._active_jobs)}


class ShutdownCoordinator(BackgroundJobManager):
    def __init__(self):
        super().__init__()
        self._signals = {}

    def startup(self):
        super().startup()
        if threading.current_thread() is not threading.main_thread():
            return
        for sig in (signal.SIGTERM, signal.SIGINT):
            if sig in self._signals:
                continue
            previous = signal.getsignal(sig)

            def handle(signum, frame, original=previous):
                self.begin_shutdown()
                if callable(original):
                    original(signum, frame)
                elif original == signal.SIG_DFL:
                    signal.signal(signum, signal.SIG_DFL)
                    signal.raise_signal(signum)

            signal.signal(sig, handle)
            self._signals[sig] = (previous, handle)

    def restore_signals(self):
        if threading.current_thread() is threading.main_thread():
            for sig, (original, installed) in self._signals.items():
                if signal.getsignal(sig) is installed:
                    signal.signal(sig, original)
            self._signals.clear()


lifecycle = ShutdownCoordinator()
