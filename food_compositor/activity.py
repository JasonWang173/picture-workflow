"""Let optional background presentation work yield to foreground requests."""
from contextlib import contextmanager
from threading import Lock

_lock = Lock()
_active = 0


@contextmanager
def foreground_work():
    global _active
    with _lock:
        _active += 1
    try:
        yield
    finally:
        with _lock:
            _active -= 1


def foreground_busy():
    with _lock:
        return _active > 0
