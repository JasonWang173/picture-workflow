"""Bounded single-flight metadata snapshots; OSS remains the source of truth."""
from __future__ import annotations

import json
import logging
import sqlite3
import threading
import time
from datetime import datetime
from uuid import uuid4
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

LOGGER = logging.getLogger(__name__)
_refresh_slots = threading.BoundedSemaphore(2)


class CatalogPending(RuntimeError):
    """Another request can collect the in-flight initial listing."""


class RecordCache:
    def __init__(self, ttl=60, max_stale=3600, capacity=128):
        self.ttl, self.max_stale, self.capacity = ttl, max_stale, capacity
        self.lock = threading.Lock()
        self.entries = OrderedDict()

    @staticmethod
    def _expiry(record):
        try:
            return datetime.fromisoformat(record['expires_at']).timestamp()
        except (KeyError, TypeError, ValueError):
            return float('inf')

    def _next_expiry(self, records):
        now = time.time()
        return min((expiry for item in records.values() if (expiry := self._expiry(item)) > now), default=float('inf'))

    def version(self, key):
        """Only query SQLite on expiry. Never start an OSS read or copy the directory."""
        with self.lock:
            entry = self.entries.get(key)
            if entry and entry.get("mode") == "snapshot":
                if entry["count"] is None:
                    return None
                if entry["expires"] <= time.time():
                    summary = entry["snapshot"].metadata_summary()
                    entry.update(version=uuid4().hex, expires=summary[2] if summary else float("inf"))
                return entry["version"]
            if entry is None or entry['records'] is None:
                return None
            if entry['expires'] <= time.time():
                entry.update(version=uuid4().hex, expires=self._next_expiry(entry['records']))
            return entry['version']

    def stats(self):
        with self.lock:
            entries = []
            for entry in self.entries.values():
                count = entry["count"] if entry.get("mode") == "snapshot" else len(entry["records"] or ())
                entries.append(dict(mode=entry.get("mode", "memory"), count=count or 0,
                                    pending=entry["pending"] is not None,
                                    refresh_count=entry.get("refresh_count", 0),
                                    last_refresh_ms=entry.get("last_refresh_ms"),
                                    last_oss_list=entry.get("last_oss_list"), last_oss_get=entry.get("last_oss_get")))
            return dict(entry_count=len(entries), total_records=sum(item["count"] for item in entries),
                        pending_refreshes=sum(item["pending"] for item in entries), entries=entries)

    def _make_room(self):
        while len(self.entries) >= self.capacity:
            removable = next((name for name, value in self.entries.items() if value["pending"] is None), None)
            if removable is None:
                raise RuntimeError("目录任务繁忙，请稍后重试")
            del self.entries[removable]

    def ensure_synced(self, key, snapshot, sync_fn, *, force=False, timeout=12):
        """Single-flight coordination only. Archive payloads and ETags stay in SQLite."""
        with self.lock:
            entry = self.entries.get(key)
            if entry is None or entry.get("snapshot") is None or entry["snapshot"].path != snapshot.path:
                self._make_room()
                entry = dict(mode="snapshot", snapshot=snapshot, count=None, at=0, retry=0, pending=None,
                             changes={}, version=uuid4().hex, expires=float("inf"), refresh_count=0,
                             last_refresh_ms=None, last_oss_list=0, last_oss_get=0)
                self.entries[key] = entry
            self.entries.move_to_end(key)
            age = time.monotonic() - entry["at"]
            usable = entry["count"] is not None and age < self.max_stale and entry["snapshot"].path.is_file()
            if usable and not force and age < self.ttl:
                return entry["snapshot"]
            if (entry["pending"] is None and (force or time.monotonic() >= entry["retry"])
                    and _refresh_slots.acquire(blocking=False)):
                event = threading.Event()
                entry.update(pending=event, readable=threading.Event(), changes={})
                threading.Thread(target=self._sync, args=(entry, sync_fn, event, force), daemon=True).start()
            event = entry["pending"] if force else entry.get("readable")
            if usable and not force:
                return entry["snapshot"]
        if event:
            event.wait(timeout)
        with self.lock:
            if (entry["count"] is not None and time.monotonic() - entry["at"] < self.max_stale
                    and entry["snapshot"].path.is_file()):
                return entry["snapshot"]
            if entry["pending"] is not None or (event is None and time.monotonic() >= entry["retry"]):
                raise CatalogPending("目录正在同步")
            raise RuntimeError("云端目录读取超时或暂时不可用，请稍后重试")

    def _sync(self, entry, sync_fn, event, force):
        started = time.monotonic()
        refreshed = False
        try:
            if entry["count"] is None:
                # Migration may take seconds. Neither the request nor the global
                # cache lock should be held while opening an old directory.
                saved = entry["snapshot"].metadata_summary()
                if saved:
                    stamp, count, expires = saved
                    age = max(0, time.time() - stamp)
                    with self.lock:
                        if entry["changes"]:
                            _, count, expires = entry["snapshot"].metadata_summary()
                        entry.update(count=count, at=time.monotonic() - age, expires=expires)
                        if age < self.max_stale and (force or age >= self.ttl):
                            entry["readable"].set()
                    if not force and age < min(self.ttl, self.max_stale):
                        return
            refreshed = True
            result = sync_fn(entry["snapshot"], entry["changes"])
            with self.lock:
                count, expires = result["record_count"], result["next_expiry"]
                if entry["changes"]:
                    _, count, expires = entry["snapshot"].metadata_summary()
                if result["changed"] or entry["expires"] <= time.time():
                    entry["version"] = uuid4().hex
                entry.update(at=time.monotonic(), count=count, expires=expires, retry=0,
                             last_oss_list=result["oss_list_count"], last_oss_get=result["oss_get_count"])
        except Exception:
            LOGGER.warning("云端目录刷新失败，保留上次成功快照", exc_info=True)
            with self.lock:
                entry["retry"] = time.monotonic() + 10
        finally:
            with self.lock:
                entry.pop("readable").set()
                entry.update(pending=None, changes={})
                if refreshed:
                    entry.update(refresh_count=entry["refresh_count"] + 1,
                                 last_refresh_ms=round((time.monotonic() - started) * 1000, 1))
            _refresh_slots.release()
            event.set()

    def get(self, key, loader, *, force=False, disk: Path | None = None, snapshot=None, timeout=12):
        with self.lock:
            entry = self.entries.get(key)
            if entry is None or entry.get("mode") == "snapshot":
                self._make_room()
                entry = {"records": None, "versions": {}, "at": 0, "retry": 0, "pending": None, "changes": {},
                         "version": uuid4().hex, "expires": float('inf')}
                if snapshot is not None:
                    try:
                        saved = snapshot.load()
                        if saved:
                            stamp, records, versions = saved
                            entry.update(records={item["id"]: item for item in records}, versions=versions,
                                         at=time.monotonic() - max(0, time.time() - stamp))
                    except (OSError, sqlite3.Error, ValueError, TypeError, KeyError):
                        LOGGER.warning("空间站本地目录无法读取，将从 OSS 重建", exc_info=True)
                if disk is not None:
                    try:
                        saved = json.loads(disk.read_text(encoding="utf-8"))
                        if saved["key"] == key and time.time() - saved["at"] < self.max_stale:
                            age = max(self.ttl, time.time() - saved["at"])
                            entry.update(records={item["id"]: item for item in saved["records"]}, versions=saved["versions"], at=time.monotonic() - age)
                    except (OSError, ValueError, KeyError, TypeError):
                        pass
                self.entries[key] = entry
                if entry['records'] is not None:
                    entry['expires'] = self._next_expiry(entry['records'])
            self.entries.move_to_end(key)
            age = time.monotonic() - entry["at"]
            usable = entry["records"] is not None and age < self.max_stale
            if not force and usable and age < self.ttl:
                return list(entry["records"].values()), False
            if entry["pending"] is None and (force or time.monotonic() >= entry["retry"]) and _refresh_slots.acquire(blocking=False):
                event = threading.Event()
                entry.update(pending=event, changes={})
                old = list((entry["records"] or {}).values())
                threading.Thread(target=self._refresh, args=(key, entry, loader, event, disk, snapshot, old, entry["versions"].copy()), daemon=True).start()
            event = entry["pending"]
            if usable and not force:
                return list(entry["records"].values()), True
        if event is not None:
            event.wait(timeout)
        with self.lock:
            if entry["records"] is not None and time.monotonic() - entry["at"] < self.max_stale:
                return list(entry["records"].values()), bool(entry["pending"] or entry.get("error"))
            if entry["pending"] is not None or (event is None and time.monotonic() >= entry["retry"]):
                raise CatalogPending("目录正在同步")
            raise RuntimeError("云端目录读取超时或暂时不可用，请稍后重试")

    def _refresh(self, key, entry, loader, event, disk, snapshot, old, old_versions):
        try:
            records, versions = loader(old, old_versions)
            merged = {item["id"]: item for item in records}
            with self.lock:
                for record_id, item in entry["changes"].items():
                    if item is None:
                        merged.pop(record_id, None)
                    else:
                        merged[record_id] = item
                    versions.pop(record_id, None)
                records_changed = merged != entry["records"]
                if snapshot is not None:
                    had_disk_error = entry.get("disk_error", False)
                    try:
                        snapshot.save(
                            merged,
                            versions,
                            changed=records_changed or versions != entry["versions"] or had_disk_error,
                            previous_records=None if had_disk_error else entry["records"],
                            previous_versions=None if had_disk_error else entry["versions"],
                            full_sync=had_disk_error,
                        )
                        entry["disk_error"] = False
                    except (OSError, sqlite3.Error):
                        entry["disk_error"] = True
                        LOGGER.warning("空间站本地目录保存失败", exc_info=True)
                if records_changed:
                    entry.update(version=uuid4().hex, expires=self._next_expiry(merged))
                entry.update(records=merged, versions=versions, at=time.monotonic(), error=False)
                if disk is not None:
                    try:
                        disk.parent.mkdir(parents=True, exist_ok=True)
                        temporary = disk.with_suffix(".tmp")
                        temporary.write_text(json.dumps({"key": key, "at": time.time(), "records": list(merged.values()), "versions": versions}), encoding="utf-8")
                        temporary.replace(disk)
                    except OSError:
                        LOGGER.warning("目录缓存未能写入磁盘")
        except Exception:
            LOGGER.warning("云端目录刷新失败，保留上次成功快照", exc_info=True)
            with self.lock:
                entry.update(error=True, retry=time.monotonic() + 10)
        finally:
            with self.lock:
                entry["pending"] = None
                while len(self.entries) > self.capacity:
                    removable = next((name for name, value in self.entries.items() if value["pending"] is None and name != key), None)
                    if removable is None:
                        break
                    del self.entries[removable]
            event.set()
            _refresh_slots.release()

    def update(self, key, record_id, item, *, snapshot=None):
        with self.lock:
            entry = self.entries.get(key)
            if entry and entry.get("mode") == "snapshot":
                try:
                    changed, delta = entry["snapshot"].update(
                        record_id, item, pending_changes=entry["changes"] if entry["pending"] else None)
                    if changed:
                        entry["version"] = uuid4().hex
                        if entry["count"] is not None:
                            entry["count"] += delta
                        if item is not None:
                            entry["expires"] = min(entry["expires"], self._expiry(item))
                except (OSError, sqlite3.Error):
                    entry["at"] = float("-inf")
                    LOGGER.warning("空间站本地目录更新失败", exc_info=True)
                return
            if snapshot is not None:
                try:
                    snapshot.update(record_id, item)
                except (OSError, sqlite3.Error):
                    if entry is not None:
                        entry["disk_error"] = True
                    LOGGER.warning("空间站本地目录更新失败", exc_info=True)
            if entry is None:
                return
            if entry["pending"] is not None:
                entry["changes"][record_id] = item
            if entry["records"] is not None:
                records = entry["records"]
                if records.get(record_id) != item:
                    entry['version'] = uuid4().hex
                    if item is not None:
                        entry['expires'] = min(entry['expires'], self._expiry(item))
                if item is None:
                    records.pop(record_id, None)
                else:
                    records[record_id] = item
                entry["versions"].pop(record_id, None)

    def peek(self, key, record_id, *, etag=None):
        with self.lock:
            entry = self.entries.get(key)
            if entry and entry.get("mode") == "snapshot":
                if entry["count"] is not None and time.monotonic() - entry["at"] < self.max_stale:
                    return entry["snapshot"].peek(record_id, etag=etag)
                return None
            if entry and entry["records"] is not None and time.monotonic() - entry["at"] < self.max_stale:
                if etag is not None and entry["versions"].get(record_id) != etag:
                    return None
                record = entry["records"].get(record_id)
                return dict(record) if record else None
        return None


def read_records(bucket, sdk, prefix, previous, versions, valid_id, *, valid_parent=None):
    """Only download changed JSON objects when OSS supplies their ETags."""
    old = {record["id"]: record for record in previous}
    objects = []
    for obj in sdk.ObjectIteratorV2(bucket, prefix=prefix):
        if not obj.key.endswith(".json"):
            continue
        relative = obj.key[len(prefix):-5]
        parent, _, leaf = relative.rpartition("/")
        if valid_parent is not None and not valid_parent.fullmatch(parent):
            continue
        if valid_id.fullmatch(leaf if valid_parent is not None else relative):
            objects.append((obj.key, relative, getattr(obj, "etag", None)))

    def read(obj):
        key, record_id, etag = obj
        if etag and versions.get(record_id) == etag and record_id in old:
            return old[record_id]
        try:
            response = bucket.get_object(key)
        except sdk.exceptions.NoSuchKey:
            return None  # a concurrent delete is normal
        try:
            record = json.loads(response.read())
        finally:
            response.close()
        if not isinstance(record, dict) or record.get("id") != record_id.rsplit("/", 1)[-1]:
            raise ValueError("云端记录格式不正确")
        return {**record, "id": record_id}

    with ThreadPoolExecutor(max_workers=4) as pool:
        records = [record for record in pool.map(read, objects) if record is not None]
    return records, {record_id: etag for _, record_id, etag in objects if etag}
