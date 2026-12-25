"""Daily SQLite online snapshots for the workbench databases."""
from __future__ import annotations

import gzip
import json
import logging
import os
import re
import shutil
import sqlite3
import tempfile
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from threading import Lock

from .storage_guard import ensure_space

LOGGER = logging.getLogger(__name__)
BEIJING = timezone(timedelta(hours=8))
DEFAULT_PREFIX = "picture-workflow/backups/db/"
STATE_PATH = Path(__file__).resolve().parent.parent / "runtime" / "db-backup-state.json"
_BACKUP_NAME = re.compile(r"([0-9]{8}-[0-9]{6})-([a-zA-Z0-9_-]+)\.sqlite3\.gz")


def _prefix(value: str) -> str:
    directory = value.strip().strip("/")
    return directory + "/" if directory else DEFAULT_PREFIX


def default_backup_prefix() -> str:
    return _prefix(os.environ.get("OSS_DB_BACKUP_PREFIX", DEFAULT_PREFIX))


def default_backup_retention_days() -> int:
    try:
        return max(1, min(365, int(os.environ.get("DB_BACKUP_RETENTION_DAYS", "30"))))
    except ValueError:
        return 30


def _beijing(now: datetime | None) -> datetime:
    if now is None:
        return datetime.now(BEIJING)
    return now.astimezone(BEIJING) if now.tzinfo else now.replace(tzinfo=BEIJING)


def backup_sqlite_to_gzip(source_db: Path, dest_gz: Path) -> int:
    """Return compressed bytes, or zero if the database hasn't been created yet."""
    if not source_db.is_file():
        return 0
    if source_db.resolve() == dest_gz.resolve():
        raise ValueError("备份目标不能覆盖源数据库")
    dest_gz.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest_gz.parent) as directory:
        snapshot = Path(directory) / "snapshot.sqlite3"
        # mode=ro includes committed WAL frames and cannot recreate a missing source.
        uri = source_db.resolve().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, timeout=10.0)) as src, \
                closing(sqlite3.connect(snapshot, timeout=10.0)) as dst:
            src.execute("PRAGMA busy_timeout = 5000")
            # Count WAL-backed pages too and reserve space for both the snapshot and gzip.
            pages = src.execute("PRAGMA page_count").fetchone()[0]
            page_size = src.execute("PRAGMA page_size").fetchone()[0]
            ensure_space(directory, 2 * pages * page_size)
            src.backup(dst, pages=256)
            if dst.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                raise sqlite3.DatabaseError("SQLite 热备完整性检查失败")
        compressed = Path(directory) / "snapshot.gz"
        with snapshot.open("rb") as raw, gzip.open(compressed, "wb", compresslevel=6) as output:
            shutil.copyfileobj(raw, output)
        compressed.replace(dest_gz)
    return dest_gz.stat().st_size


def _expired_backups(bucket, sdk, prefix, names, cutoff, uploaded):
    # Finish the entire listing before deleting anything. A partial listing
    # cannot establish which object is the last copy of each database.
    groups = {name: set() for name in names}
    for obj in sdk.ObjectIteratorV2(bucket, prefix=prefix):
        if not obj.key.startswith(prefix):
            continue
        match = _BACKUP_NAME.fullmatch(obj.key[len(prefix):])
        if not match or match[2] not in groups:
            continue
        try:
            stamp = datetime.strptime(match[1], "%Y%m%d-%H%M%S").replace(tzinfo=BEIJING)
        except ValueError:
            continue
        groups[match[2]].add((stamp, obj.key))
    for backups in groups.values():
        for stamp, key in sorted(backups)[:-1]:
            if stamp < cutoff and key not in uploaded:
                yield key


def run_db_backup(bucket, sdk, db_paths: dict[str, Path], *, prefix: str | None = None,
                  retention_days: int | None = None, now: datetime | None = None) -> dict:
    now = _beijing(now)
    prefix = default_backup_prefix() if prefix is None else _prefix(prefix)
    days = default_backup_retention_days() if retention_days is None else max(1, min(365, retention_days))
    result = {"uploaded": [], "deleted": [], "skipped": []}
    for name, path in db_paths.items():
        if not re.fullmatch(r"[a-zA-Z0-9_-]+", name):
            raise ValueError("数据库备份名称无效")
        key = f"{prefix}{now:%Y%m%d-%H%M%S}-{name}.sqlite3.gz"
        try:
            with tempfile.TemporaryDirectory(prefix="db-backup-") as directory:
                compressed = Path(directory) / "backup.sqlite3.gz"
                if not backup_sqlite_to_gzip(path, compressed):
                    result["skipped"].append(name)
                    continue
                bucket.put_object_from_file(key, str(compressed))
                result["uploaded"].append(key)
        except Exception as exc:
            # A failure on one source must not prevent a snapshot of the other.
            LOGGER.warning("数据库 %s 热备失败 (%s)", name, type(exc).__name__)
            result["skipped"].append(name)
    cutoff = now - timedelta(days=days)
    for key in _expired_backups(bucket, sdk, prefix, db_paths, cutoff, result["uploaded"]):
        bucket.delete_object(key)
        result["deleted"].append(key)
    return result


class DailyBackupScheduler:
    def __init__(self, state_path: Path = STATE_PATH):
        self.state_path = state_path
        self._lock = Lock()
        self._last_success = None

    def _completed_day(self):
        try:
            state = json.loads(self.state_path.read_text(encoding="utf-8"))
            return state.get("date") if isinstance(state, dict) else None
        except FileNotFoundError:
            return None
        except (OSError, ValueError) as exc:
            LOGGER.warning("无法读取数据库备份状态 (%s)", type(exc).__name__)
            return None

    def _save_day(self, day: str) -> None:
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=self.state_path.parent) as directory:
            temporary = Path(directory) / "state.json"
            temporary.write_text(json.dumps({"date": day}), encoding="utf-8")
            temporary.replace(self.state_path)

    def maybe_run(self, bucket, sdk, db_paths: dict[str, Path], *, now: datetime | None = None,
                  force: bool = False) -> dict | None:
        if not self._lock.acquire(blocking=False):
            return None
        try:
            now = _beijing(now)
            day = now.date().isoformat()
            if not force and (self._last_success == day or self._completed_day() == day):
                return None
            result = run_db_backup(bucket, sdk, db_paths, now=now)
            # Retry failed uploads on the next cleanup tick rather than waiting a day.
            if result["uploaded"] and not any(db_paths[name].is_file() for name in result["skipped"]):
                self._last_success = day
                self._save_day(day)
            return result
        except Exception as exc:
            LOGGER.warning("数据库定时备份未完成 (%s)", type(exc).__name__)
            return None
        finally:
            self._lock.release()


def main() -> int:
    # Use the same credentials, transport and DB locations as the running service.
    try:
        from server import _oss_bucket, _oss_sdk, account_store, naming_store, studio_store
        paths = {"studio": studio_store.db_path, "accounts": account_store.path, "naming": naming_store.path}
        result = DailyBackupScheduler().maybe_run(_oss_bucket(), _oss_sdk(), paths, force=True)
        if result is not None:
            print(json.dumps(result, ensure_ascii=False))
            failed = [name for name in result["skipped"] if name != "naming" or paths[name].is_file()]
            return 0 if result["uploaded"] and not failed else 1
    except Exception as exc:
        LOGGER.warning("无法启动数据库备份，请检查 OSS 配置 (%s)", type(exc).__name__)
    print(json.dumps({"uploaded": [], "deleted": [], "skipped": ["studio", "accounts", "naming"]}))
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
