"""Atomic progress snapshots for large active Studio batches.

The owner lock serializes readers with the manifest swap. A page is immutable
and receives a new name before state.json references it. Terminal snapshots and
small batches keep the original, standalone JSON layout.
"""
from __future__ import annotations

import json
import re
import uuid
from contextlib import contextmanager
from functools import lru_cache
from pathlib import Path

from .storage_guard import ensure_space

_PAGE_SIZE = 16
_PAGE_NAME = re.compile(r"rows-[0-9a-f]{32}\.json")


def _page(key: str) -> str:
    if not isinstance(key, str) or not key.isascii() or not key.isdecimal() or key.startswith("0"):
        raise ValueError("无效的批次图片序号")
    return str((int(key) - 1) // _PAGE_SIZE)


def _path(root: Path, name: str) -> Path:
    if not isinstance(name, str) or not _PAGE_NAME.fullmatch(name):
        raise ValueError("无效的批次进度文件")
    return root / name


@lru_cache(maxsize=48)
def _read_small(path: Path) -> bytes | None:
    # Only immutable files under 128 KiB enter this cache. Never cache mutable rows.
    if path.is_symlink():
        raise ValueError("无效的批次进度路径")
    return path.read_bytes() if path.stat().st_size <= 131072 else None


def load_items(root: Path, state: dict) -> dict:
    pages = state.get("_item_pages")
    if pages is None:
        return state
    if not isinstance(pages, dict) or not pages:
        raise ValueError("批次进度不完整")
    items = {}
    for number, name in pages.items():
        path = _path(root, name)
        raw = _read_small(path)
        if raw is None:
            if path.is_symlink():
                raise ValueError("无效的批次进度路径")
            raw = path.read_bytes()
        rows = json.loads(raw)
        if not isinstance(rows, dict) or not rows or any(
            _page(k) != number or not isinstance(row, dict) or row.get("index") != int(k)
            for k, row in rows.items()
        ):
            raise ValueError("批次进度不完整")
        items.update(rows)
    if len(items) != state.get("_item_count"):
        raise ValueError("批次进度不完整")
    state["items"] = items
    return state


def _discard(files: list[Path]) -> None:
    for path in files:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass  # Regular batch expiry also removes orphaned files.


@contextmanager
def stage_items(root: Path, state: dict, terminal: bool):
    items = state.get("items", {})
    previous = state.get("_item_pages", {})
    pages = {}
    created = []
    snapshot = dict(state)
    snapshot.pop("_item_pages", None)
    snapshot.pop("_item_count", None)
    try:
        if len(items) >= 32 and not terminal:
            groups: dict[str, dict] = {}
            for key, row in items.items():
                groups.setdefault(_page(key), {})[key] = row
            for number, rows in groups.items():
                if number in previous and all(row.get("_revision") != state["revision"] for row in rows.values()):
                    pages[number] = previous[number]
                    continue
                path = root / f"rows-{uuid.uuid4().hex}.json"
                data = json.dumps(rows, ensure_ascii=False, separators=(",", ":")).encode()
                ensure_space(root, len(data) + 65536)
                with path.open("xb") as stream:
                    created.append(path)
                    stream.write(data)
                pages[number] = path.name
            snapshot.update(items={}, _item_pages=pages, _item_count=len(items))
        obsolete = [_path(root, name) for number, name in previous.items() if pages.get(number) != name]
        yield snapshot
    except BaseException:
        _discard(created)
        raise
    if pages:
        state.update(_item_pages=pages, _item_count=len(items))
    else:
        state.pop("_item_pages", None)
        state.pop("_item_count", None)
    _discard(obsolete)
