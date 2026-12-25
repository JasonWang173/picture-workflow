from __future__ import annotations

import hashlib
import io
import os
import re
import tempfile
import time
from contextlib import suppress
from pathlib import Path
from threading import BoundedSemaphore, Lock
from typing import Callable

from PIL import Image, ImageOps

MAX_THUMB_BYTES = int(os.getenv("MAX_THUMB_BYTES", 128 * 1024 * 1024))
MAX_THUMB_FILES = int(os.getenv("MAX_THUMB_FILES", 4000))
THUMB_MAX_WIDTH = int(os.getenv("THUMB_MAX_WIDTH", 480))
THUMB_MAX_HEIGHT = int(os.getenv("THUMB_MAX_HEIGHT", 960))
THUMB_QUALITY = int(os.getenv("THUMB_QUALITY", 80))


def archive_thumb_key(owner: str, entry_id: str, updated_at: str | None) -> str:
    identity = f"{owner}~{entry_id}~{updated_at or ''}"
    return hashlib.sha256(identity.encode("utf-8")).hexdigest()[:32] + ".jpg"


def _thumbnail(content: bytes) -> bytes:
    with Image.open(io.BytesIO(content)) as source:
        if (source.format == "JPEG" and source.mode == "RGB" and source.getexif().get(274, 1) == 1
                and source.width <= THUMB_MAX_WIDTH and source.height <= THUMB_MAX_HEIGHT
                and len(content) <= 45 * 1024):
            return content
        source.draft("RGB", (THUMB_MAX_WIDTH, THUMB_MAX_HEIGHT))
        image = ImageOps.exif_transpose(source).convert("RGB")
        image.thumbnail((THUMB_MAX_WIDTH, THUMB_MAX_HEIGHT), Image.Resampling.LANCZOS)
        output = io.BytesIO()
        image.save(output, "JPEG", quality=THUMB_QUALITY, optimize=True, progressive=True)
        return output.getvalue()


class ArchiveThumbCache:
    """Bounded file cache. A hit never needs a catalog scan or image decode."""

    def __init__(self, directory: Path | None = None, *, max_files: int | None = None, max_bytes: int | None = None):
        self.directory = Path(directory) if directory is not None else Path(__file__).resolve().parents[1] / "runtime" / "archive_thumbs"
        self.max_files = MAX_THUMB_FILES if max_files is None else max_files
        self.max_bytes = MAX_THUMB_BYTES if max_bytes is None else max_bytes
        self._locks = [Lock() for _ in range(64)]
        self._decoders = BoundedSemaphore(2)
        self._writes = Lock()
        self._count = self._bytes = 0
        self._since_scan = 50

    def get_or_create(self, cache_key: str, loader: Callable[[], bytes | None]) -> bytes | None:
        if not re.fullmatch(r"[a-zA-Z0-9_-]+(?:\.jpg)?", cache_key):
            raise ValueError("Invalid thumbnail key")
        path = self.directory / (cache_key if cache_key.endswith(".jpg") else cache_key + ".jpg")
        with self._locks[hash(path) % len(self._locks)]:
            try:
                data = path.read_bytes()
                if data:
                    with suppress(OSError):
                        if time.time() - path.stat().st_mtime >= 60:
                            os.utime(path, None)
                    return data
            except OSError:
                pass
            content = loader()
            if content is None:
                return None
            try:
                with self._decoders:
                    data = _thumbnail(content)
            except (OSError, ValueError, SyntaxError, OverflowError, Image.DecompressionBombError):
                return content
            if self.max_files > 0 and len(data) <= self.max_bytes:
                # A full or read-only cache must not make an otherwise valid image unavailable.
                with self._writes, suppress(OSError):
                    self._store(path, data)
            return data

    def _store(self, path: Path, data: bytes) -> None:
        self.directory.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=self.directory, delete=False) as tmp:
            temp_path = Path(tmp.name)
        try:
            temp_path.write_bytes(data)
            os.replace(temp_path, path)
        finally:
            temp_path.unlink(missing_ok=True)
        self._count += 1
        self._bytes += len(data)
        self._since_scan += 1
        self._prune_if_needed()

    def _prune_if_needed(self) -> None:
        if self._since_scan < 50 and self._count <= self.max_files and self._bytes <= self.max_bytes:
            return
        files = []
        for path in self.directory.glob("*.jpg"):
            with suppress(FileNotFoundError):
                stat = path.stat()
                files.append((stat.st_mtime_ns, path, stat.st_size))
        self._count = len(files)
        self._bytes = sum(size for _, _, size in files)
        self._since_scan = 0
        if self._count <= self.max_files and self._bytes <= self.max_bytes:
            return
        for _, path, size in sorted(files):
            if self._count <= self.max_files * .8 and self._bytes <= self.max_bytes * .8:
                break
            with suppress(OSError):
                path.unlink(missing_ok=True)
                self._count -= 1
                self._bytes -= size
