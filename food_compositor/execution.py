"""One bounded, reusable composition pool shared by all HTTP requests."""
from __future__ import annotations

import multiprocessing
import logging
import os
import threading
from concurrent.futures import ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from pathlib import Path

from .lifecycle import ServiceShuttingDown, lifecycle

LOGGER = logging.getLogger('uvicorn.error')
MIB = 1024 * 1024


def cpu_limit():
    count = len(os.sched_getaffinity(0)) if hasattr(os, 'sched_getaffinity') else (os.cpu_count() or 1)
    try:
        quota, period = Path('/sys/fs/cgroup/cpu.max').read_text().split()
        if quota != 'max':
            count = min(count, max(1, int(quota) // int(period)))
    except (OSError, ValueError):
        pass
    return max(1, count)


def memory_budget():
    available = 2048 * MIB
    try:
        values = dict(line.split(':', 1) for line in Path('/proc/meminfo').read_text().splitlines())
        available = int(values['MemAvailable'].split()[0]) * 1024
    except (OSError, ValueError, KeyError):
        pass
    try:
        maximum = int(Path('/sys/fs/cgroup/memory.max').read_text())
        current = int(Path('/sys/fs/cgroup/memory.current').read_text())
        available = min(available, maximum - current)
    except (OSError, ValueError):
        pass
    return max(512 * MIB, available - 512 * MIB)


def effective_memory_budget():
    """Return the active memory cap enforced by ``submit_composition`` (bounded by live free RAM)."""
    live = memory_budget()
    with _condition:
        locked = _budget
    return min(locked, live) if locked is not None else live


def worker_count():
    if _workers is not None:
        return _workers
    # Pool size is a CPU ceiling. Admission checks the live memory cost of each
    # image, so a transient low-memory sample cannot permanently remove a core.
    automatic = max(1, min(cpu_limit(), 4))
    try:
        requested = int(os.environ.get('BATCH_WORKERS', '0'))
    except ValueError:
        requested = 0
    return min(automatic, requested) if requested > 0 else automatic


def estimate_memory(product, template, size, *, pixel_cache=None):
    from PIL import Image
    def pixels(path):
        if path is None:
            return 0
        if pixel_cache is not None and path in pixel_cache:
            return pixel_cache[path]
        try:
            with Image.open(path) as image:
                count = image.width * image.height
            if pixel_cache is not None:
                pixel_cache[path] = count
            return count
        except (OSError, ValueError, Image.DecompressionBombError):
            return 0
    try:
        width, height = size.lower().split('x') if isinstance(size, str) else size
        output_pixels = max(0, int(width) * int(height))
    except (ValueError, TypeError):
        output_pixels = 1080 * 1920
    return 256 * MIB + pixels(template) * 64 + pixels(product) * 16 + output_pixels * 96


def _init_worker():
    try:
        import cv2
        cv2.setNumThreads(1)
    except ImportError:
        pass


_lock = threading.Lock()
_condition = threading.Condition()
_pool = None
_inflight = {}
_active = 0
_reserved = 0
_budget = None
_workers = None
_generation = 0
_stopping = False


def _reset_pool(failed_pool, *, defer_shutdown=False):
    global _pool
    with _lock:
        if _pool is not failed_pool:
            return
        _pool = None
    # CPython may run failure callbacks while holding the executor's non-reentrant
    # shutdown lock. Detach immediately, then close once outside that callback.
    if defer_shutdown:
        threading.Thread(target=failed_pool.shutdown, kwargs={'wait': False},
                         name='broken-pool-cleanup', daemon=True).start()
    else:
        failed_pool.shutdown(wait=False)


def composition_result(future):
    """Detach a broken pool before a caller can replay a failed job."""
    try:
        return future.result()
    except BrokenProcessPool:
        # Future.set_exception wakes result()/wait() before invoking callbacks.
        # The waiter may win that race and otherwise retry on the same dead pool.
        with _condition:
            pool = _inflight.get(future)
        if pool is not None:
            _reset_pool(pool, defer_shutdown=True)
        raise


def submit_composition(function, *args, estimated_bytes=1024 * MIB, cancel_check=None,
                       retry_broken_pool=True, **kwargs):
    """Callers that replay the entire job own the one retry across submit and result."""
    global _pool, _active, _reserved, _workers
    reservation = max(1, estimated_bytes)
    with _condition:
        generation = _generation
        while True:
            if _stopping or generation != _generation:
                raise ServiceShuttingDown()
            lifecycle.check_shutdown()
            if cancel_check is not None:
                cancel_check()
            budget = effective_memory_budget()
            if _workers is None:
                _workers = worker_count()
            if _active < _workers and (_active == 0 or _reserved + reservation <= budget):
                break
            _condition.wait(timeout=.1)
        _active += 1
        _reserved += reservation

    def release(future=None):
        global _active, _reserved
        try:
            if future is not None and not future.cancelled() and isinstance(future.exception(), BrokenProcessPool):
                _reset_pool(pool, defer_shutdown=True)
        finally:
            with _condition:
                _inflight.pop(future, None)
                _active -= 1
                _reserved -= reservation
                _condition.notify_all()

    try:
        for attempt in range(2):
            if attempt and cancel_check is not None:
                cancel_check()
            with _lock:
                if _stopping or generation != _generation:
                    raise ServiceShuttingDown()
                lifecycle.check_shutdown()
                if _pool is None:
                    _pool = ProcessPoolExecutor(max_workers=_workers, mp_context=multiprocessing.get_context('spawn'),
                                                initializer=_init_worker)
                    LOGGER.info('合成进程池启动：workers=%s，内存预算=%s MiB', _workers, budget // MIB)
                pool = _pool
            # Never hold _lock across submit: a completion callback may need it.
            try:
                future = pool.submit(function, *args, **kwargs)
                break
            except BrokenProcessPool:
                LOGGER.warning('合成进程池提交中断，第 %s 次尝试', attempt + 1, exc_info=True)
                _reset_pool(pool)
                if attempt or not retry_broken_pool:
                    raise
    except BaseException:
        release()
        raise
    with _condition:
        _inflight[future] = pool
    future.add_done_callback(release)
    return future


def pool_stats():
    with _condition:
        return dict(active=_active, reserved_bytes=_reserved, locked_budget_bytes=_budget,
                    live_budget_bytes=effective_memory_budget(), workers=worker_count(), pool_alive=_pool is not None)


def shutdown_executor(wait_timeout: float = 15.0):
    global _pool, _budget, _workers, _generation, _stopping
    with _condition:
        _stopping = True
        _generation += 1
        _condition.notify_all()
    with _lock:
        pool, _pool = _pool, None
    try:
        if pool is not None:
            pool.shutdown(wait=False, cancel_futures=True)
        with _condition:
            if not _condition.wait_for(lambda: _active == 0, timeout=wait_timeout):
                LOGGER.warning("仍有 %d 个计算任务尚未退出", _active)
    finally:
        with _condition:
            _budget = _workers = None
            _stopping = False
            _condition.notify_all()
