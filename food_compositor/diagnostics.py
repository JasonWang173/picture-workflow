"""Read-only, bounded service diagnostics. Never include paths, keys or account data."""
from __future__ import annotations

import asyncio
import math
import shutil
import threading
import time
from collections import deque
from pathlib import Path

from .execution import pool_stats


def read_process_memory():
    result = dict.fromkeys(("VmRSS", "RssAnon", "VmHWM", "Threads", "MemAvailable"))
    for path in ("/proc/self/status", "/proc/meminfo"):
        try:
            for line in Path(path).read_text(encoding="utf-8").splitlines():
                key, _, raw = line.partition(":")
                if key in result:
                    result[key] = int(raw.split()[0]) * (1 if key == "Threads" else 1024)
        except (OSError, IndexError, ValueError):
            continue
    return result


class LockWaitTracker:
    def __init__(self, capacity=256):
        self._values = deque(maxlen=capacity)
        self._lock = threading.Lock()

    def record(self, seconds):
        with self._lock:
            self._values.append(round(max(0, seconds) * 1000, 3))

    def stats(self):
        with self._lock:
            values = sorted(self._values)
        return {"samples": len(values), "max_ms": values[-1] if values else 0,
                "p95_ms": values[math.ceil(.95 * len(values)) - 1] if values else 0}


class TrackedLock:
    def __init__(self, tracker):
        self._lock = threading.Lock()
        self._tracker = tracker

    def acquire(self, blocking=True, timeout=-1):
        started = time.monotonic()
        acquired = self._lock.acquire(blocking, timeout)
        self._tracker.record(time.monotonic() - started)
        return acquired

    def release(self):
        self._lock.release()

    def locked(self):
        return self._lock.locked()

    def __enter__(self):
        self.acquire()
        return self

    def __exit__(self, *args):
        self.release()


class EventLoopMonitor(LockWaitTracker):
    def __init__(self):
        super().__init__(60)

    async def run(self, interval=30):
        loop = asyncio.get_running_loop()
        while True:
            due = loop.time() + interval
            await asyncio.sleep(interval)
            self.record(loop.time() - due)


def collect_diagnostics(root, catalogs, templates, monitor, lock_wait, jobs):
    try:
        free = shutil.disk_usage(root).free
    except OSError:
        free = None
    return {"memory": read_process_memory(), "pool": pool_stats(), "catalogs": catalogs.stats(),
            "templates": templates.stats(), "event_loop": monitor.stats(), "batch_locks": lock_wait.stats(),
            "jobs": jobs.stats(), "disk_free_bytes": free}


def format_diag_line(snapshot):
    pool, catalogs = snapshot["pool"], snapshot["catalogs"]
    oss_list = sum(entry["last_oss_list"] or 0 for entry in catalogs["entries"])
    oss_get = sum(entry["last_oss_get"] or 0 for entry in catalogs["entries"])
    return (f"[diag] rss={snapshot['memory']['VmRSS']} "
            f"available={snapshot['memory']['MemAvailable']} pool={pool['active']}/{pool['workers']} "
            f"reserved={pool['reserved_bytes']} budget={pool['live_budget_bytes']} "
            f"catalog={catalogs['total_records']} refreshing={catalogs['pending_refreshes']} "
            f"oss_list={oss_list} oss_get={oss_get} "
            f"loop_p95_ms={snapshot['event_loop']['p95_ms']} lock_p95_ms={snapshot['batch_locks']['p95_ms']} "
            f"jobs={snapshot['jobs']['active_jobs']} disk_free={snapshot['disk_free_bytes']}")
