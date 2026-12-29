"""Small, durable progress files for bounded background exports (no image copies)."""
from __future__ import annotations

import json
import logging
import time
import uuid
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor, wait
from contextlib import contextmanager
from threading import BoundedSemaphore, Event, Lock

from fastapi import HTTPException

from .activity import foreground_work
from .lifecycle import RESTART, ServiceShuttingDown

INTERRUPTED = '服务重启中断了导出，请重试；无需重新合成'


class ExportJobs:
    def __init__(self, shutdown_event=None):
        self._owns_event = shutdown_event is None
        self.shutdown_event = shutdown_event or Event()
        self._active = set()
        # ZIP/OSS work must not multiply with every open browser tab.
        self.pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix='composition-export')
        self.slots = BoundedSemaphore(4)
        self.lock = Lock()
        self.failure_lock = Lock()
        self.failures = OrderedDict()

    def startup(self):
        with self.lock:
            if self._owns_event:
                self.shutdown_event.clear()
            if self.pool is None:
                self.pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix='composition-export')

    def active_count(self):
        with self.lock:
            return len(self._active)

    def check_shutdown(self):
        if self.shutdown_event.is_set():
            raise ServiceShuttingDown(INTERRUPTED)

    def _acquire(self):
        if self.shutdown_event.is_set():
            raise HTTPException(503, RESTART)
        if not self.slots.acquire(blocking=False):
            raise HTTPException(429, '导出任务较多，请稍后重试', headers={'Retry-After': '3'})

    @contextmanager
    def slot(self):
        self._acquire()
        try:
            yield
        except ServiceShuttingDown:
            raise HTTPException(503, RESTART) from None
        finally:
            self.slots.release()

    @staticmethod
    def path(directory, ticket):
        return directory / 'exports' / f'{ticket}.json'

    def read(self, path):
        with self.failure_lock:
            fallback = self.failures.get(path)
            if fallback:
                return dict(fallback)
        for attempt in range(6):
            try:
                state = json.loads(path.read_text(encoding='utf-8'))
                if (not isinstance(state, dict) or state.get('ticket') != path.stem
                        or state.get('stage') not in {'queued', 'preparing', 'packing', 'archiving', 'ready', 'failed'}
                        or (state['stage'] == 'ready' and not isinstance(state.get('filename'), str))):
                    raise ValueError('Invalid export progress')
                return state
            except FileNotFoundError:
                return None
            except (ValueError, UnicodeError):
                if attempt == 5:
                    return {'ticket': path.stem, 'stage': 'failed', 'corrupt': True, 'selection': None,
                            'done': 0, 'total': 0, 'bytes_done': 0, 'bytes_total': 0,
                            'error': '导出进度文件损坏，请重试导出；原合成图片仍然保留'}
                time.sleep(.05)
            except OSError:
                if attempt == 5:
                    raise HTTPException(503, '导出进度暂时无法读取，请稍后重试') from None
                time.sleep(.05)

    def _save_failure(self, path, state):
        try:
            self.write(path, state)
        except OSError:
            logging.getLogger(__name__).warning('导出失败状态无法写盘：%s', path.name, exc_info=True)
            # A disk/permission failure must not leave the UI polling "packing"
            # forever. Keep only bounded, small terminal states in memory.
            with self.failure_lock:
                self.failures[path] = {key: value for key, value in state.items() if key != 'items'}
                self.failures.move_to_end(path)
                while len(self.failures) > 64:
                    self.failures.popitem(last=False)

    @staticmethod
    def write(path, state):
        path.parent.mkdir(exist_ok=True)
        temporary = path.with_suffix(f'.{uuid.uuid4().hex}.tmp')
        try:
            temporary.write_text(json.dumps(state, ensure_ascii=False), encoding='utf-8')
            for attempt in range(10):
                try:
                    temporary.replace(path)
                    break
                except OSError:
                    if attempt == 9:
                        raise
                    time.sleep(.05)
        finally:
            temporary.unlink(missing_ok=True)

    def submit(self, directory, ticket, selection, prepare, *, retry=False, attempt=None, retry_of=None):
        path = self.path(directory, ticket)
        attempt = attempt or ticket
        with self.lock:
            previous = self.read(path)
            if previous:
                if not previous.get('corrupt') and previous.get('selection') != selection:
                    raise HTTPException(409, '导出任务与所选图片不一致，请重新下载')
                if previous['stage'] != 'failed' or not retry:
                    return previous
                previous_attempt = previous.get('attempt', ticket)
                if (attempt == previous_attempt or
                        (not previous.get('corrupt') and retry_of != previous_attempt)):
                    # A lost retry response, or an old tab, must not launch the
                    # same failed attempt again (or supersede a newer retry).
                    return previous
            self._acquire()
            state = {'ticket': ticket, 'attempt': attempt, 'selection': selection, 'stage': 'queued', 'done': 0, 'total': 0,
                     'bytes_done': 0, 'bytes_total': 0, 'error': None}
            try:
                self.write(path, state)
                with self.failure_lock:
                    self.failures.pop(path, None)
                job = self.pool.submit(self._run, path, state, prepare)
                self._active.add(job)
            except Exception:
                self.slots.release()
                path.unlink(missing_ok=True)
                raise
        job.add_done_callback(self._finished)
        return state

    def _finished(self, job):
        with self.lock:
            self._active.discard(job)

    def _run(self, path, initial, prepare):
        state = dict(initial)
        last_write = 0.

        def progress(stage, **counts):
            nonlocal last_write
            self.check_shutdown()
            changed = state['stage'] != stage
            state.update(stage=stage, **counts)
            now = time.monotonic()
            if changed or now - last_write >= .3 or counts.get('done') == state.get('total'):
                self.write(path, state)
                last_write = now

        try:
            with foreground_work():
                progress('preparing')
                filename, items, url = prepare(progress)
                state.update(stage='ready', filename=filename, items=items, url=url, done=state['total'])
                self.write(path, state)
        except ServiceShuttingDown:
            state.update(failed_stage=state['stage'], stage='failed', error=INTERRUPTED)
            self._save_failure(path, state)
        except Exception as exc:
            logging.getLogger(__name__).warning('导出任务失败：%s', path.name, exc_info=True)
            # The composition outputs remain available for another export attempt.
            state.update(failed_stage=state['stage'], stage='failed', error=str(exc.detail) if isinstance(exc, HTTPException)
                         else '导出未完成，请重试；已合成的图片仍然保留')
            self._save_failure(path, state)
        finally:
            self.slots.release()

    def interrupted(self, root):
        for path in root.glob('*/exports/*.json'):
            try:
                state = self.read(path)
                if state and state.get('stage') not in {'ready', 'failed'}:
                    state.update(failed_stage=state['stage'], stage='failed', error=INTERRUPTED)
                    self._save_failure(path, state)
            except (OSError, HTTPException):
                logging.getLogger(__name__).warning('导出任务暂时无法恢复，跳过：%s', path.name, exc_info=True)

    def shutdown(self, timeout=8.0):
        self.shutdown_event.set()
        with self.lock:
            pool, self.pool = self.pool, None
            jobs = list(self._active)
        if pool is not None:
            pool.shutdown(wait=False)
        if jobs and wait(jobs, timeout=timeout).not_done:
            logging.getLogger(__name__).warning('仍有导出任务尚未退出')
