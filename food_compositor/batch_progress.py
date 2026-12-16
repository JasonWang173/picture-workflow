"""Append-only result checkpoints during composition. Terminal status is self-contained."""
from __future__ import annotations

import json
from pathlib import Path


class BatchJournal:
    def __init__(self, directory: Path):
        self.path = directory / 'results.jsonl'
        self.images = self.skipped = self.length = 0

    def checkpoint(self, status: dict) -> dict:
        # The producer only appends to both lists until the terminal write.
        # Commit the byte boundary with the atomic status update, so readers
        # never consume a partially written line or unpublished results.
        images, skipped = status['images'], status['skipped']
        if len(images) > self.images or len(skipped) > self.skipped:
            delta = [images[self.images:], skipped[self.skipped:]]
            line = json.dumps(delta, ensure_ascii=False, separators=(',', ':')).encode('utf-8') + b'\n'
            with self.path.open('ab' if self.length else 'wb') as stream:
                stream.write(line)
                self.length = stream.tell()
            self.images, self.skipped = len(images), len(skipped)
        return dict(status, images=[], skipped=[], _result_bytes=self.length)

    def restore(self, status: dict, *, summary: bool) -> None:
        length = status.pop('_result_bytes', 0)
        if summary or not length:
            return
        if not isinstance(length, int) or not 0 < length <= self.path.stat().st_size:
            raise OSError('Invalid result checkpoint length')
        with self.path.open('rb') as source:
            raw = source.read(length)
        if len(raw) != length or not raw.endswith(b'\n'):
            raise OSError('Incomplete result checkpoint')
        try:
            for line in raw.splitlines():
                images, skipped = json.loads(line)
                status['images'].extend(images)
                status['skipped'].extend(skipped)
            status['images'].sort(key=lambda row: int(row['id']))
            status['skipped'].sort(key=lambda row: row['index'])
        except (ValueError, TypeError, KeyError, AttributeError) as exc:
            raise OSError('Invalid result checkpoint') from exc
