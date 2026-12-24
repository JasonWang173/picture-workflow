"""Local metadata for one OSS archive namespace. Photos stay in OSS."""
from __future__ import annotations

import json
import sqlite3
import threading
import time
from contextlib import closing
from pathlib import Path


class ArchiveSnapshot:
    def __init__(self, path: Path):
        self.path = path
        self._lock = threading.Lock()
        self._ready_key: tuple[int, int, int] | None = None

    def _connect(self, *, write: bool = True) -> sqlite3.Connection:
        db = sqlite3.connect(self.path, timeout=10.0)
        try:
            db.execute("PRAGMA busy_timeout = 5000")
            if write:
                db.execute("PRAGMA journal_mode = WAL")
                db.execute("PRAGMA synchronous = NORMAL")
            return db
        except sqlite3.Error:
            db.close()
            raise

    def _ensure_schema(self, db: sqlite3.Connection) -> None:
        stat = self.path.stat()
        version = db.execute("PRAGMA schema_version").fetchone()[0]
        if self._ready_key == (stat.st_dev, stat.st_ino, version):
            return
        db.execute("CREATE TABLE IF NOT EXISTS catalog (synced_at REAL NOT NULL)")
        db.execute("CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, etag TEXT, payload TEXT NOT NULL)")
        new_version = db.execute("PRAGMA schema_version").fetchone()[0]
        if version and new_version != version:
            # A recreated records table cannot inherit an old completeness marker.
            db.execute("DELETE FROM catalog")
        self._ready_key = (stat.st_dev, stat.st_ino, new_version)

    def load(self):
        if not self.path.is_file():
            return None
        with closing(self._connect(write=False)) as db:
            db.execute("BEGIN")
            row = db.execute("SELECT synced_at FROM catalog").fetchone()
            if row is None:
                return None
            records, versions = [], {}
            for record_id, etag, payload in db.execute("SELECT id, etag, payload FROM records"):
                records.append(json.loads(payload))
                if etag:
                    versions[record_id] = etag
            return row[0], records, versions

    def save(
        self,
        records: dict[str, dict],
        versions: dict[str, str | None],
        *,
        changed: bool,
        previous_records: dict[str, dict] | None = None,
        previous_versions: dict[str, str | None] | None = None,
        full_sync: bool = False,
    ) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self._lock, closing(self._connect()) as db:
            with db:
                db.execute("BEGIN IMMEDIATE")
                self._ensure_schema(db)
                has_catalog = db.execute("SELECT 1 FROM catalog LIMIT 1").fetchone() is not None
                deleted = 0
                if changed or not has_catalog:
                    # A missing catalog or failed write invalidates the in-memory baseline.
                    if not has_catalog or full_sync:
                        previous_records = None
                    deleted = self._write_diff(db, records, versions, previous_records, previous_versions)
                if has_catalog:
                    db.execute("UPDATE catalog SET synced_at = ?", (time.time(),))
                else:
                    db.execute("INSERT INTO catalog(synced_at) VALUES (?)", (time.time(),))
            if deleted > 500:
                db.execute("PRAGMA wal_checkpoint(PASSIVE)")

    @staticmethod
    def _write_diff(db, records, versions, previous_records, previous_versions) -> int:
        upsert_sql = "INSERT OR REPLACE INTO records(id, etag, payload) VALUES (?, ?, ?)"
        if previous_records is not None:
            previous_versions = previous_versions or {}
            removed = [(rid,) for rid in previous_records if rid not in records]
            upserts = [
                (rid, versions.get(rid), json.dumps(record, ensure_ascii=False))
                for rid, record in records.items()
                if rid not in previous_records or previous_records[rid] != record
                or previous_versions.get(rid) != versions.get(rid)
            ]
        else:
            existing = {rid: (etag, payload) for rid, etag, payload in db.execute(
                "SELECT id, etag, payload FROM records"
            )}
            # Stream the initial listing instead of holding a second copy of every payload.
            rows = ((rid, versions.get(rid), json.dumps(record, ensure_ascii=False))
                    for rid, record in records.items())
            if not existing:
                db.executemany(upsert_sql, rows)
                return 0
            removed = [(rid,) for rid in existing if rid not in records]
            upserts = [row for row in rows if existing.get(row[0]) != row[1:]]

        if removed:
            db.executemany("DELETE FROM records WHERE id = ?", removed)
        if upserts:
            db.executemany(upsert_sql, upserts)
        return len(removed)

    def update(self, record_id, record):
        with self._lock:
            if not self.path.is_file():
                return  # A complete initial listing establishes the snapshot.
            with closing(self._connect()) as db, db:
                db.execute("BEGIN IMMEDIATE")
                self._ensure_schema(db)
                if record is None:
                    db.execute("DELETE FROM records WHERE id = ?", (record_id,))
                else:
                    db.execute("INSERT OR REPLACE INTO records VALUES (?, NULL, ?)",
                               (record_id, json.dumps(record, ensure_ascii=False)))
