"""OSS-backed storage for the composition history and recycle bin."""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import time
from contextlib import nullcontext
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from threading import Lock

from PIL import Image, ImageFile

from .archive_snapshot import ArchiveSnapshot, history_day, history_time, history_timestamp, normalize_record
from .lifecycle import lifecycle
from .record_cache import CatalogPending, RecordCache, read_records


RECORD_ID = re.compile(r"[0-9a-f]{12}-[0-9]{9,}")
OWNER_ID = re.compile(r"[0-9a-f]{64}")
RETENTION = timedelta(days=7)
LOGGER = logging.getLogger(__name__)
_locks = [Lock() for _ in range(64)]
try:
    _catalog_ttl = int(os.getenv("ARCHIVE_CATALOG_TTL_SECONDS", "300"))
except ValueError:
    _catalog_ttl = 300
_catalogs = RecordCache(ttl=_catalog_ttl, max_stale=RETENTION.total_seconds())


@lru_cache(maxsize=128)
def _snapshot(path):
    return ArchiveSnapshot(path)


def archive_image_metadata(image, path):
    """Keep source identities and displayed dimensions without decoding pixels."""
    metadata = {}
    for key in ('template_fingerprint', 'product_fingerprint'):
        value = image.get(key)
        if isinstance(value, str) and re.fullmatch(r'[a-f0-9]{64}', value):
            metadata[key] = value
    for key in ('template_index', 'product_index'):
        value = image.get(key)
        if type(value) is int and value > 0:
            metadata[key] = value
    try:
        with Image.open(path) as source:
            width, height = source.size
            if source.getexif().get(274) in {5, 6, 7, 8}:
                width, height = height, width
            metadata.update(width=width, height=height)
    except (OSError, ValueError):
        # Optional metadata must not block an otherwise compatible archive.
        # Legacy/malformed outputs can still be diagnosed by existing readers.
        pass
    return metadata


class CompositionArchive:
    def __init__(self, bucket, sdk, prefix: str, *, cache_dir=None):
        self.bucket = bucket
        self.sdk = sdk
        self.prefix = prefix
        self.snapshot = None
        if cache_dir is not None:
            namespace = hashlib.sha256(self._cache_key(None).encode()).hexdigest()
            self.snapshot = _snapshot(cache_dir / f"{namespace}.sqlite3")

    def _cache_key(self, owner):
        endpoint = getattr(self.bucket, "base_url", None) or getattr(self.bucket, "endpoint", "")
        return f"{getattr(self.bucket, 'bucket_name', getattr(self.bucket, 'bucket', id(self.bucket)))}:{endpoint}:{self.prefix}:{owner}"

    def _key(self, owner: str, entry_id: str) -> str:
        return f"{self.prefix}{owner}/{entry_id}"

    def version(self):
        return _catalogs.version(self._cache_key(None))

    def _read(self, key: str) -> dict | None:
        try:
            result = self.bucket.get_object(key + ".json")
        except self.sdk.exceptions.NoSuchKey:
            return None
        try:
            return normalize_record(json.loads(result.read()))
        finally:
            close = getattr(result, "close", None)
            if close:
                close()

    def _write(self, key: str, record: dict) -> None:
        self.bucket.put_object(key + ".json", json.dumps(record, ensure_ascii=False))
        owner = key[len(self.prefix):].split("/", 1)[0]
        self._update_catalogs(owner, record["id"], record)

    def _update_catalogs(self, owner, entry_id, record):
        _catalogs.update(self._cache_key(owner), entry_id, record)
        relative = f"{owner}/{entry_id}"
        _catalogs.update(self._cache_key(None), relative, {**record, "id": relative} if record else None,
                         snapshot=self.snapshot)
        # The public showcase has its own bounded local cache. It must stop
        # exposing an image immediately when that record leaves history.
        from .idle_gallery import archive_changed
        try:
            archive_changed(self._cache_key(None), f'{owner}~{entry_id}', record)
        except OSError:
            LOGGER.warning('历史图片墙缓存更新暂未写入', exc_info=True)

    def save(self, owner: str, entry_id: str, image: dict, path, section: str, *,
             download_folder: str | None = None, username: str | None = None) -> dict:
        key = self._key(owner, entry_id)
        with _locks[hash(key) % len(_locks)]:
            now = datetime.now(timezone.utc)
            previous = self._read(key)
            lifecycle.check_shutdown()
            metadata = archive_image_metadata(image, path)
            if previous and datetime.fromisoformat(previous["expires_at"]) > now:
                additions = {key: value for key, value in metadata.items() if key not in previous}
                if username and not previous.get("username"):
                    additions["username"] = username
                previous.update(additions)
                folder_added = bool(download_folder and not previous.get("download_folder"))
                export_added = section == 'history' and previous.get('exported') is not True
                if export_added:
                    previous['exported'] = True
                if folder_added:
                    previous["download_folder"] = download_folder
                if previous["section"] == section:
                    # Retrying a download neither duplicates it nor extends retention.
                    if folder_added or export_added or additions:
                        self._write(key, previous)
                    return previous
                if section == "trash":
                    return self._move_to_trash(key, previous, now)
                record = {**previous, "section": "history", "updated_at": now.isoformat(),
                          "downloaded_at": previous.get("downloaded_at") or now.isoformat()}
                self._write(key, record)
                return record
            lifecycle.check_shutdown()
            self.bucket.put_object_from_file(key + ".jpg", str(path))
            record = {
                "id": entry_id,
                "name": path.name,
                "product_name": image["product_name"],
                "template_name": image["template_name"],
                "section": section,
                "exported": section == 'history',
                "saved_at": now.isoformat(),
                "downloaded_at": now.isoformat() if section == "history" else None,
                "trashed_at": now.isoformat() if section == "trash" else None,
                "updated_at": now.isoformat(),
                "expires_at": (now + RETENTION).isoformat(),
                **metadata,
            }
            if download_folder:
                record["download_folder"] = download_folder
            if username:
                record["username"] = username
            self._write(key, record)
            return record

    def _move_to_trash(self, key: str, record: dict, now: datetime) -> dict:
        if record["section"] != "trash":
            record = {**record, "section": "trash", "trashed_at": now.isoformat(), "updated_at": now.isoformat(),
                      "expires_at": (now + RETENTION).isoformat()}
            self._write(key, record)
        return record

    def trash(self, owner: str, entry_id: str) -> dict | None:
        key = self._key(owner, entry_id)
        with _locks[hash(key) % len(_locks)]:
            record = self.get(owner, entry_id)
            if record is None:
                return None
            return self._move_to_trash(key, record, datetime.now(timezone.utc))

    def get(self, owner: str, entry_id: str) -> dict | None:
        record = self._read(self._key(owner, entry_id))
        if record and datetime.fromisoformat(record["expires_at"]) > datetime.now(timezone.utc):
            return record
        return None

    def synced_snapshot(self, *, refresh=False, timeout=2):
        return _catalogs.ensure_synced(
            self._cache_key(None), self.snapshot,
            lambda snapshot, changes: snapshot.sync_from_oss(
                self.bucket, self.sdk, self.prefix, RECORD_ID, OWNER_ID, changes),
            force=refresh, timeout=timeout)

    def _catalog(self, owner, *, refresh=False, timeout=2):
        prefix = self.prefix if owner is None else f"{self.prefix}{owner}/"
        return _catalogs.get(self._cache_key(owner),
                             lambda old, versions: read_records(self.bucket, self.sdk, prefix, old, versions, RECORD_ID,
                                                                valid_parent=OWNER_ID if owner is None else None),
                             force=refresh, timeout=timeout)

    def warm(self):
        if self.snapshot is not None:
            try:
                self.synced_snapshot(timeout=0)
            except CatalogPending:
                pass  # The single background reader continues without blocking startup.
            except RuntimeError:
                LOGGER.warning("空间站目录暂时无法预热")

    def list(self, owner: str | None, *, refresh=False) -> list[dict]:
        if self.snapshot is not None:
            return self.synced_snapshot(refresh=refresh).list_records(owner, time.time())
        shared_catalog = owner is None
        records, _ = self._catalog(None if shared_catalog else owner, refresh=refresh)
        now = datetime.now(timezone.utc)
        visible = []
        for raw in records:
            if datetime.fromisoformat(raw["expires_at"]) <= now:
                continue
            if shared_catalog:
                source, entry_id = raw["id"].split("/")
                if owner is not None and source != owner:
                    continue
            record = normalize_record(raw)
            if shared_catalog:
                record["id"] = entry_id
                if owner is None:
                    record["archive_key"] = f"{source}~{entry_id}"
            visible.append(record)
        return sorted(visible, key=lambda record: record["saved_at"], reverse=True)

    def restore(self, owner: str, entry_id: str) -> dict | None:
        key = self._key(owner, entry_id)
        with _locks[hash(key) % len(_locks)]:
            record = self.get(owner, entry_id)
            if record is None:
                return None
            if record["section"] == "trash":
                record["section"] = "history"
                record["updated_at"] = datetime.now(timezone.utc).isoformat()
                record["downloaded_at"] = record.get("downloaded_at") or record["updated_at"]
                self._write(key, record)
            return record

    def read_image(self, owner: str, entry_id: str, *, download: bool, mark_exported: bool = False):
        key = self._key(owner, entry_id)
        with _locks[hash(key) % len(_locks)]:
            record = self.get(owner, entry_id)
            if record is None or (download and record["section"] != "history"):
                return None
            try:
                result = self.bucket.get_object(key + ".jpg")
            except self.sdk.exceptions.NoSuchKey:
                return None
            try:
                content = result.read()
            finally:
                close = getattr(result, "close", None)
                if close:
                    close()
            # Only an authorized user download opts in. The public wall's
            # background reader also uses download=True and must remain read-only.
            # Preserve the original retention deadline and established names.
            if download and mark_exported and record.get("exported") is False:
                now = datetime.now(timezone.utc).isoformat()
                record = {**record, "exported": True, "downloaded_at": now, "updated_at": now}
                self._write(key, record)
            return record["name"], content

    def read_dimensions(self, owner: str, entry_id: str):
        """Read a bounded image header for an already validated archive record.

        Background gallery migration only: never fetch metadata again, decode
        pixels, save a full copy, or mark this read as a user export.
        """
        try:
            response = self.bucket.get_object(self._key(owner, entry_id) + '.jpg')
        except self.sdk.exceptions.NoSuchKey:
            return None
        try:
            parser = ImageFile.Parser()
            for _ in range(16):
                data = response.read(16 * 1024)
                if not data:
                    break
                parser.feed(data)
                if parser.image is not None:
                    width, height = parser.image.size
                    if parser.image.getexif().get(274) in {5, 6, 7, 8}:
                        width, height = height, width
                    return width, height
            return None
        finally:
            close = getattr(response, 'close', None)
            if close:
                close()

    def purge_expired(self) -> None:
        now = datetime.now(timezone.utc)
        # Do not race a cold initial LIST with a second pass that GETs every JSON.
        if self.snapshot is not None:
            try:
                reader = self.synced_snapshot(timeout=0).reader()
            except CatalogPending:
                return
        else:
            reader = nullcontext()
        with reader as db:
            self._purge_objects(now, db)

    def _purge_objects(self, now, db):
        for obj in self.sdk.ObjectIteratorV2(self.bucket, prefix=self.prefix):
            if lifecycle.is_shutting_down():
                break
            relative = obj.key[len(self.prefix):]
            owner, _, filename = relative.partition("/")
            if not OWNER_ID.fullmatch(owner) or not RECORD_ID.fullmatch(filename.rsplit(".", 1)[0]):
                continue
            key = obj.key.rsplit(".", 1)[0]
            modified = getattr(obj, "last_modified", None)
            try:
                if filename.endswith(".json"):
                    etag = getattr(obj, "etag", None)
                    if db is not None and etag:
                        if db.execute("SELECT 1 FROM records WHERE id=? AND etag=? AND expires_at_ts>?",
                                      (relative[:-5], etag, now.timestamp())).fetchone():
                            continue
                    elif etag:
                        cached = _catalogs.peek(self._cache_key(None), relative[:-5], etag=etag)
                        if cached and datetime.fromisoformat(cached["expires_at"]) > now:
                            continue
                    with _locks[hash(key) % len(_locks)]:
                        record = self._read(key)
                        if record and datetime.fromisoformat(record["expires_at"]) <= now:
                            self._delete(key + ".jpg")
                            self._delete(key + ".json")
                            self._update_catalogs(owner, record["id"], None)
                elif filename.endswith(".jpg") and modified is not None and now.timestamp() - modified >= RETENTION.total_seconds():
                    # Recover an upload interrupted before its metadata was written.
                    with _locks[hash(key) % len(_locks)]:
                        if self._read(key) is None:
                            self._delete(obj.key)
            except (self.sdk.exceptions.OssError, ValueError, KeyError):
                LOGGER.warning("合成记录清理失败：%s", filename, exc_info=True)

    def _delete(self, key: str) -> None:
        try:
            self.bucket.delete_object(key)
        except self.sdk.exceptions.NoSuchKey:
            pass
