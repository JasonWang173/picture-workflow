"""Local metadata for one OSS archive namespace. Photos stay in OSS."""
from __future__ import annotations

import json
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
from itertools import islice
from pathlib import Path

from .download_folders import NUMBERED_FOLDER
from .idle_gallery import record_day
from .lifecycle import lifecycle


def normalize_record(record):
    record = dict(record)
    record.setdefault("downloaded_at", record["saved_at"])
    record.setdefault("updated_at", record["saved_at"])
    record.setdefault("trashed_at", record["saved_at"] if record["section"] == "trash" else None)
    return record


def history_time(record):
    return record.get("downloaded_at") or record["saved_at"]


def history_timestamp(record):
    """Comparable UTC timestamp for directory ordering and pagination cursors."""
    return datetime.fromisoformat(history_time(record)).astimezone(timezone.utc).isoformat(timespec="microseconds")


def history_day(record):
    return datetime.fromisoformat(history_time(record)).astimezone(timezone(timedelta(hours=8))).date().isoformat()


def folder_name(record):
    name = record.get("download_folder")
    return name if isinstance(name, str) and NUMBERED_FOLDER.fullmatch(name) else history_day(record)


def owner_username(record):
    username = record.get("username")
    if isinstance(username, str) and username.strip():
        return username.strip().lower()
    name = record.get("download_folder")
    match = NUMBERED_FOLDER.fullmatch(name) if isinstance(name, str) else None
    return match["username"] if match else None


def recent_timestamp(record):
    if record["section"] == "history":
        return history_timestamp(record)
    trashed = datetime.fromisoformat(record.get("trashed_at") or record["saved_at"])
    return trashed.astimezone(timezone.utc).isoformat(timespec="microseconds")


_COLUMNS = {
    "owner": "TEXT", "entry_id": "TEXT", "section": "TEXT", "exported": "INTEGER",
    "folder_name": "TEXT", "batch_id": "TEXT", "day": "TEXT", "template_name": "TEXT",
    "username": "TEXT", "saved_at": "TEXT", "history_ts": "TEXT", "recent_ts": "TEXT",
    "expires_at_ts": "REAL", "search_text": "TEXT", "history_raw": "TEXT", "gallery_day": "TEXT",
    "name_len": "INTEGER", "product_len": "INTEGER",
}
_INDEXES = {
    "section_exp_folder": "section, expires_at_ts, folder_name, batch_id",
    "section_exp_day_recent": "section, expires_at_ts, day, recent_ts",
    "owner_section_exp": "owner, section, expires_at_ts",
    "entry_id": "entry_id", "exp": "expires_at_ts",
    "folder_batch": "folder_name, batch_id, section",
    "gallery": "section, exported, gallery_day, expires_at_ts",
}
_FIELDS = "id,etag,payload," + ",".join(_COLUMNS)
_UPSERT = f"INSERT OR REPLACE INTO records({_FIELDS}) VALUES ({','.join('?' for _ in _FIELDS.split(','))})"
_FILL = "UPDATE records SET " + ",".join(f"{name}=?" for name in _COLUMNS) + " WHERE id=?"


def _metadata(rid, record):
    owner, _, entry = rid.rpartition("/")
    if not owner:  # Legacy RecordCache callers can also store opaque, unscoped keys.
        return ("", entry) + (None,) * (len(_COLUMNS) - 2)
    fields = [(record.get(field) or "").casefold() for field in ("name", "product_name", "template_name")]
    return (owner, entry, record["section"], int(record.get("exported") is not False),
            folder_name(record), entry[:12], history_day(record), record.get("template_name"),
            owner_username(record), record["saved_at"], history_timestamp(record), recent_timestamp(record),
            datetime.fromisoformat(record["expires_at"]).timestamp(),
            "\n".join(fields), history_time(record), record_day(record), len(fields[0]), len(fields[1]))


def _row(rid, etag, record):
    return (rid, etag, json.dumps(record, ensure_ascii=False), *_metadata(rid, record))


def _visible(payload, shared, now_ts):
    record = normalize_record(json.loads(payload))
    if datetime.fromisoformat(record["expires_at"]).timestamp() <= now_ts:
        return None
    source, record["id"] = record["id"].split("/", 1)
    if shared:
        record["archive_key"] = f"{source}~{record['id']}"
    return record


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
        db.execute("PRAGMA journal_mode=WAL")
        with db:
            db.execute("BEGIN IMMEDIATE")
            had_records = db.execute("PRAGMA table_info(records)").fetchall()
            db.execute("CREATE TABLE IF NOT EXISTS catalog (synced_at REAL NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, etag TEXT, payload TEXT NOT NULL)")
            if not had_records:
                db.execute("DELETE FROM catalog")
            existing = {col[1] for col in had_records}
            for field, kind in _COLUMNS.items():
                if field not in existing:
                    db.execute(f"ALTER TABLE records ADD COLUMN {field} {kind}")
            # A dirty marker also works on SQLite builds without JSON1.
            db.execute("""CREATE TRIGGER IF NOT EXISTS records_payload_dirty AFTER UPDATE OF payload ON records
                          BEGIN UPDATE records SET owner=NULL WHERE id=NEW.id; END""")
            db.execute("CREATE INDEX IF NOT EXISTS idx_records_dirty ON records(id) WHERE owner IS NULL")
        self._backfill(db)
        with db:
            for name, columns in _INDEXES.items():
                db.execute(f"CREATE INDEX IF NOT EXISTS idx_records_{name} ON records({columns})")
        self._ready_key = (stat.st_dev, stat.st_ino, db.execute("PRAGMA schema_version").fetchone()[0])

    @staticmethod
    def _backfill(db):
        while db.execute("SELECT 1 FROM records WHERE owner IS NULL LIMIT 1").fetchone():
            with db:
                db.execute("BEGIN IMMEDIATE")
                rows = db.execute("SELECT id,payload FROM records WHERE owner IS NULL LIMIT 2000")
                db.executemany(_FILL, ((*_metadata(rid, json.loads(payload)), rid) for rid, payload in rows))

    @contextmanager
    def reader(self):
        with closing(self._connect(write=False)) as db:
            with self._lock:
                self._ensure_schema(db)
                self._backfill(db)
                db.execute("BEGIN")
            yield db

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
                self._ensure_schema(db)
                db.execute("BEGIN IMMEDIATE")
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
        if previous_records is not None:
            previous_versions = previous_versions or {}
            removed = [(rid,) for rid in previous_records if rid not in records]
            upserts = (_row(rid, versions.get(rid), record) for rid, record in records.items()
                       if previous_records.get(rid) != record or previous_versions.get(rid) != versions.get(rid))
        else:
            removed = [(rid,) for rid, in db.execute("SELECT id FROM records") if rid not in records]
            rows = (_row(rid, versions.get(rid), record) for rid, record in records.items())
            upserts = (row for row in rows if db.execute(
                "SELECT etag,payload FROM records WHERE id=?", (row[0],)).fetchone() != row[1:3])

        db.executemany("DELETE FROM records WHERE id = ?", removed)
        db.executemany(_UPSERT, upserts)
        return len(removed)

    def update(self, record_id, record, *, pending_changes=None):
        with self._lock:
            if pending_changes is not None:
                pending_changes[record_id] = True
            if not self.path.is_file():
                if pending_changes is None:
                    return False, 0
                # The initial LIST thread may not have opened the file yet.
                self.path.parent.mkdir(parents=True, exist_ok=True)
            with closing(self._connect()) as db, db:
                self._ensure_schema(db)
                db.execute("BEGIN IMMEDIATE")
                old = db.execute("SELECT payload FROM records WHERE id=?", (record_id,)).fetchone()
                if record is None:
                    db.execute("DELETE FROM records WHERE id=?", (record_id,))
                    return bool(old), -int(bool(old))
                db.execute(_UPSERT, _row(record_id, None, record))
                return not old or json.loads(old[0]) != record, int(not old)

    @staticmethod
    def _summary(db):
        row = db.execute("SELECT synced_at FROM catalog").fetchone()
        if not row:
            return None
        count = db.execute("SELECT COUNT(*) FROM records").fetchone()[0]
        expires = db.execute("SELECT MIN(expires_at_ts) FROM records WHERE expires_at_ts>?", (time.time(),)).fetchone()[0]
        return row[0], count, expires if expires is not None else float("inf")

    def metadata_summary(self):
        if self.path.is_file():
            with self.reader() as db:
                return self._summary(db)
        return None

    def peek(self, record_id, *, etag=None):
        if self.path.is_file():
            with self.reader() as db:
                row = db.execute("SELECT etag,payload FROM records WHERE id=?", (record_id,)).fetchone()
                if row and (etag is None or row[0] == etag):
                    return json.loads(row[1])
        return None

    def sync_from_oss(self, bucket, sdk, prefix, valid_id, valid_parent, pending_changes):
        """Bound Python memory and publish one consistent generation, even if a GET fails."""
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(self._connect()) as db:
            with self._lock:
                self._ensure_schema(db)
            db.execute("PRAGMA temp_store=FILE")
            db.execute("CREATE TEMP TABLE remote(id TEXT PRIMARY KEY, etag TEXT)")
            db.execute(f"CREATE TEMP TABLE incoming AS SELECT {_FIELDS} FROM records WHERE 0")
            listed = fetched = 0
            with db:
                for obj in sdk.ObjectIteratorV2(bucket, prefix=prefix):
                    lifecycle.check_shutdown()
                    if not obj.key.endswith(".json"):
                        continue
                    rid = obj.key[len(prefix):-5]
                    parent, _, leaf = rid.rpartition("/")
                    if valid_parent.fullmatch(parent) and valid_id.fullmatch(leaf):
                        db.execute("INSERT OR REPLACE INTO remote VALUES (?,?)", (rid, getattr(obj, "etag", None)))
                        listed += 1

            def download(item):
                lifecycle.check_shutdown()
                rid, etag = item
                try:
                    response = bucket.get_object(prefix + rid + ".json")
                except sdk.exceptions.NoSuchKey:
                    return rid, None
                with closing(response):
                    record = json.loads(response.read())
                if not isinstance(record, dict) or record.get("id") != rid.split("/", 1)[1]:
                    raise ValueError("云端记录格式不正确")
                record["id"] = rid
                return rid, _row(rid, etag, record)

            db.execute("""CREATE TEMP TABLE fetch AS SELECT m.id, m.etag FROM remote m
                          LEFT JOIN records r ON r.id=m.id
                          WHERE r.id IS NULL OR NOT length(m.etag) OR r.etag IS NOT m.etag OR m.etag IS NULL""")
            todo = db.execute("SELECT id,etag FROM fetch")
            insert = _UPSERT.replace("INTO records", "INTO incoming")
            with ThreadPoolExecutor(max_workers=4) as pool:
                while True:
                    chunk = list(islice(todo, 500))
                    if not chunk:
                        break
                    fetched += len(chunk)
                    with db:
                        for rid, row in pool.map(download, chunk):
                            if row is None:
                                db.execute("DELETE FROM remote WHERE id=?", (rid,))
                            else:
                                db.execute(insert, row)
            with self._lock, db:
                lifecycle.check_shutdown()
                # A local PUT/move/delete during the listing always wins.
                db.execute("BEGIN IMMEDIATE")
                db.execute("CREATE TEMP TABLE local_changes(id TEXT PRIMARY KEY)")
                db.executemany("INSERT INTO local_changes VALUES (?)", ((rid,) for rid in pending_changes))
                removed = db.execute("""DELETE FROM records WHERE id NOT IN (SELECT id FROM remote)
                                        AND id NOT IN (SELECT id FROM local_changes)""").rowcount
                changed = bool(removed)
                if fetched:
                    db.execute("DELETE FROM incoming WHERE id IN (SELECT id FROM local_changes)")
                    changed = changed or bool(db.execute("""SELECT 1 FROM incoming i LEFT JOIN records r ON i.id=r.id
                                                             WHERE r.payload IS NOT i.payload LIMIT 1""").fetchone())
                    db.execute(f"""INSERT OR REPLACE INTO records({_FIELDS})
                                   SELECT {_FIELDS} FROM incoming i WHERE NOT EXISTS (
                                     SELECT 1 FROM records r WHERE r.id=i.id
                                     AND r.payload=i.payload AND r.etag IS i.etag)""")
                stamp = time.time()
                if not db.execute("UPDATE catalog SET synced_at=?", (stamp,)).rowcount:
                    db.execute("INSERT INTO catalog VALUES (?)", (stamp,))
                _, count, expires = self._summary(db)
            return dict(changed=changed, record_count=count, next_expiry=expires,
                        oss_list_count=listed, oss_get_count=fetched)

    @staticmethod
    def _where(owner, section, now_ts, folder=None, batch=None, day=None, q=None):
        conditions, params = ["expires_at_ts > ?"], [now_ts]
        for column, value in (("owner", owner), ("section", section), ("folder_name", folder),
                              ("batch_id", batch), ("day", day)):
            if value is not None:
                conditions.append(column + " = ?")
                params.append(value)
        if q:
            conditions.append("instr(search_text, ?) > 0")
            params.append(q.casefold())
            if "\n" in q:
                # A newline inside one field may match, the separators between
                # fields must not. Never decode payloads to make that distinction.
                conditions.append("""(instr(substr(search_text, 1, name_len), ?) > 0
                                      OR instr(substr(search_text, name_len+2, product_len), ?) > 0
                                      OR instr(substr(search_text, name_len+product_len+3), ?) > 0)""")
                params.extend([q.casefold()] * 3)
        return " AND ".join(conditions), params

    @staticmethod
    def _trash_count(db, owner, now_ts):
        where, params = ArchiveSnapshot._where(owner, "trash", now_ts)
        return db.execute(f"SELECT COUNT(*) FROM records WHERE {where}", params).fetchone()[0]

    def find_owner_by_entry_id(self, entry_id, now_ts):
        with self.reader() as db:
            return [row[0] for row in db.execute(
                "SELECT owner FROM records WHERE entry_id=? AND expires_at_ts>?", (entry_id, now_ts))]

    def query_folders(self, owner, now_ts):
        where, params = self._where(owner, "history", now_ts)
        with self.reader() as db:
            rows = db.execute(f"SELECT day,COUNT(*) FROM records WHERE {where} GROUP BY day ORDER BY day DESC", params)
            return {"folders": [{"day": day, "count": count} for day, count in rows],
                    "trash_count": self._trash_count(db, owner, now_ts)}

    def query_batch_folders(self, owner, section, now_ts, *, shared, previews):
        where, params = self._where(owner, section, now_ts)
        batch = "''"
        if shared:
            batch = "batch_id" if previews else "CASE WHEN instr(folder_name,'（')>0 THEN batch_id ELSE '' END"
        keys = f"folder_name, {batch}"
        groups = {}
        with self.reader() as db:
            rows = db.execute(f"""SELECT {keys}, COUNT(*), MAX(recent_ts) FROM records
                                  WHERE {where} GROUP BY 1,2""", params)
            for name, bid, count, latest in rows:
                groups[name, bid] = dict(folder=name, day=name[:10], count=count, latest_at=latest,
                                         templates=[], expiry_offsets_ms=[], _records=[])
                if bid:
                    groups[name, bid]["batch"] = bid
            rows = db.execute(f"""SELECT {keys}, template_name, COUNT(*) FROM records
                                  WHERE {where} AND template_name <> '' GROUP BY 1,2,3 ORDER BY 4 DESC,3""", params)
            for name, bid, template, count in rows:
                groups[name, bid]["templates"].append(dict(name=template, count=count))
            rows = db.execute(f"""SELECT {keys}, expires_at_ts, username FROM records
                                  WHERE {where} ORDER BY saved_at DESC, rowid""", params)
            for name, bid, expiry, username in rows:
                group = groups[name, bid]
                group["expiry_offsets_ms"].append(int(expiry * 1000))
                if username:
                    group.setdefault("username", username)
            if previews:
                ref = "id" if shared else "entry_id"
                rows = db.execute(f"""WITH ranked AS (
                    SELECT rowid AS rid, {batch} AS bid, row_number() OVER (
                        PARTITION BY {keys} ORDER BY recent_ts DESC, {ref} DESC) AS rank
                    FROM records WHERE {where})
                    SELECT r.folder_name, ranked.bid, r.payload FROM ranked JOIN records r ON r.rowid=ranked.rid
                    WHERE ranked.rank <= ? ORDER BY ranked.rank""", [*params, previews + 1])
                for name, bid, payload in rows:
                    item = _visible(payload, shared, now_ts)
                    if item:
                        groups[name, bid]["_records"].append(item)
            return groups, self._trash_count(db, owner, now_ts)

    def query_page(self, owner, section, now_ts, *, shared, folder=None, batch=None, day=None,
                   template_name=None, q=None, order=None, cursor_spec=None, limit=20):
        where, params = self._where(owner, section, now_ts, folder, batch, day, q)
        ref = "owner || '~' || entry_id" if shared else "entry_id"
        if order == "recent" or section == "trash" or batch or template_name or q:
            stamp = "recent_ts"
        elif folder and folder[10:11] == "-":
            stamp = "-CAST(substr(entry_id,14) AS INTEGER)"
        else:
            stamp = "history_raw"
        with self.reader() as db:
            rows = db.execute(f"""SELECT template_name, COUNT(*) FROM records WHERE {where}
                                  AND template_name <> '' GROUP BY 1 ORDER BY 2 DESC,1""", params)
            templates = [dict(name=name, count=count) for name, count in rows]
            if template_name:
                where += " AND template_name=?"
                params.append(template_name)
            total = db.execute(f"SELECT COUNT(*) FROM records WHERE {where}", params).fetchone()[0]
            if cursor_spec:
                where += f" AND ({stamp}, {ref}) < (?,?)"
                params.extend(cursor_spec)
            rows = db.execute(f"""SELECT rowid FROM records WHERE {where}
                                  ORDER BY {stamp} DESC, {ref} DESC LIMIT ?""", [*params, limit + 1]).fetchall()
            items = []
            for rid in rows[:limit]:
                payload = db.execute("SELECT payload FROM records WHERE rowid=?", rid).fetchone()[0]
                item = _visible(payload, shared, now_ts)
                if item:
                    items.append(item)
            return items, total, templates, len(rows) > limit

    def query_for_zip(self, now_ts, *, folder, batch=None, template_name=None, q=None, limit=201):
        where, params = self._where(None, "history", now_ts, folder, batch, q=q)
        if template_name:
            where += " AND template_name=?"
            params.append(template_name)
        with self.reader() as db:
            return db.execute(f"""SELECT owner,entry_id,recent_ts FROM records WHERE {where}
                                  ORDER BY recent_ts DESC,id DESC LIMIT ?""", [*params, limit]).fetchall()

    def query_idle_gallery_days(self, now_ts, today_iso, yesterday_iso):
        with self.reader() as db:
            where = "section='history' AND exported=1 AND expires_at_ts>?"
            days = [r[0] for r in db.execute(f"SELECT DISTINCT gallery_day FROM records WHERE {where} AND gallery_day<=?",
                                             (now_ts, today_iso))]
            display = max((d for d in days if d <= yesterday_iso), default=today_iso)
            rows = db.execute(f"""SELECT payload FROM records WHERE {where} AND gallery_day IN (?,?)
                                  ORDER BY saved_at DESC""", (now_ts, display, today_iso))
            return [item for payload, in rows if (item := _visible(payload, True, now_ts))]

    def iter_records(self, owner, now_ts):
        where, params = self._where(owner, None, now_ts)
        with self.reader() as db:
            for payload, in db.execute(f"SELECT payload FROM records WHERE {where} ORDER BY saved_at DESC", params):
                item = _visible(payload, owner is None, now_ts)
                if item:
                    yield item

    def list_records(self, owner, now_ts):
        return list(self.iter_records(owner, now_ts))
