"""Cooperative cancellation scoped to one composition, never the shared pool."""
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path


class CompositionCancelled(Exception):
    pass


_markers = ContextVar('composition_cancel_markers', default=())


def check_cancelled():
    for marker in _markers.get():
        if marker.exists():
            raise CompositionCancelled('任务已取消')


@contextmanager
def cancellation_scope(marker, *additional):
    token = _markers.set(tuple(Path(path) for path in (marker, *additional)))
    try:
        check_cancelled()
        yield
        check_cancelled()
    finally:
        _markers.reset(token)
