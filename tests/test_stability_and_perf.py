"""Regression coverage for snapshot parity, admission, restart and cache boundaries."""
from __future__ import annotations

import asyncio
import hashlib
import io
import zipfile
import json
import signal
import sqlite3
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from threading import Event
from unittest.mock import Mock, patch

from fastapi import BackgroundTasks, FastAPI, HTTPException
from fastapi.testclient import TestClient

import server
from auth_helpers import SITE, authenticated_client
from food_compositor import composition_archive, execution
from food_compositor.archive_snapshot import ArchiveSnapshot
from food_compositor.composition_archive import CompositionArchive
from food_compositor.diagnostics import EventLoopMonitor, LockWaitTracker, format_diag_line
from food_compositor.lifecycle import ServiceShuttingDown, ShutdownCoordinator
from food_compositor.record_cache import CatalogPending, RecordCache
from test_catalogs import FakeStorage

API = "/api/composition-archive"
OWNER = hashlib.sha256(b"account:zs").hexdigest()
FOLDER = "2026-12-20-zs（3）"
BATCH = "fedcba987654"


class SnapshotQueries(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.storage = FakeStorage()
        self.cache = RecordCache(max_stale=86400)
        self.archive = CompositionArchive(self.storage.bucket, self.storage.sdk, server.ARCHIVE_PREFIX, cache_dir=self.root)
        self.now = datetime.now(timezone.utc)
        self.patch = patch.object(composition_archive, "_catalogs", self.cache)
        self.patch.start()
        self.addCleanup(self.patch.stop)

    def record(self, i, **fields):
        stamp = (self.now - timedelta(minutes=i % 5)).isoformat()
        return dict({"id": f"{BATCH}-{i:09d}", "saved_at": stamp, "section": "history",
                     "download_folder": FOLDER, "name": f"菜品{i}.jpg", "product_name": "Straße" if i % 2 else "tea",
                     "expires_at": (self.now + timedelta(days=4, seconds=i)).isoformat(),
                     "template_name": "B" if i % 3 else "A"}, **fields)

    def put(self, i, owner=OWNER, **fields):
        record = self.record(i, **fields)
        key = f"{server.ARCHIVE_PREFIX}{owner}/{record['id']}.json"
        self.storage.put(key, json.dumps(record))
        return key

    def test_legacy_migration_backfills_multiple_transactions_and_repairs_payload_changes(self):
        snapshot = self.archive.snapshot
        with closing(sqlite3.connect(snapshot.path)) as db, db:
            db.execute("CREATE TABLE records (id TEXT PRIMARY KEY, etag TEXT, payload TEXT NOT NULL)")
            db.execute("CREATE TABLE catalog (synced_at REAL NOT NULL)")
            db.execute("INSERT INTO catalog VALUES (123)")
            for i in range(2010):
                record = self.record(i)
                rid = OWNER + "/" + record["id"]
                record["id"] = rid
                db.execute("INSERT INTO records VALUES (?, ?, ?)", (rid, "v1", json.dumps(record)))
        self.assertEqual(snapshot.metadata_summary()[:2], (123, 2010))
        self.assertEqual(ArchiveSnapshot(snapshot.path).metadata_summary()[:2], (123, 2010))
        self.assertIsNone(snapshot.peek(rid, etag="v2"))
        self.assertEqual(snapshot.peek(rid, etag="v1"), record)
        with closing(sqlite3.connect(snapshot.path)) as db, db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM records WHERE owner IS NULL").fetchone()[0], 0)
            self.assertIn("idx_records_entry_id", str(db.execute(
                "EXPLAIN QUERY PLAN SELECT owner FROM records WHERE entry_id=?", ("x",)).fetchall()))
            record["expires_at"] = "2020-01-01T00:00:00+00:00"
            db.execute("UPDATE records SET payload=? WHERE id=?", (json.dumps(record), rid))
        self.assertEqual(snapshot.find_owner_by_entry_id(rid.split("/")[1], time.time()), [])
        self.assertEqual(sum(r["count"] for r in snapshot.query_folders(None, time.time())["folders"]), 2009)
        self.assertEqual(snapshot.metadata_summary()[1], 2010)

    def test_streamed_etag_refresh_skips_unchanged_rows_and_preserves_local_writes(self):
        keys = [self.put(i) for i in range(510)]
        snap = self.archive.synced_snapshot(timeout=10)
        entry = self.cache.entries[self.archive._cache_key(None)]
        self.assertNotIn("records", entry)
        self.assertNotIn("versions", entry)
        version = self.archive.version()
        self.archive.synced_snapshot(refresh=True)
        self.assertEqual(self.archive.version(), version)
        self.assertEqual(entry["last_oss_get"], 0)
        self.assertEqual(entry["last_oss_list"], 510)
        entry["expires"] = time.time() - 1
        self.archive.synced_snapshot(refresh=True)
        self.assertNotEqual(self.archive.version(), version)
        version = self.archive.version()
        self.storage.objects.pop(keys[0])
        self.put(1, name="变更.jpg")
        self.put(510)
        self.archive.synced_snapshot(refresh=True)
        self.assertNotEqual(self.archive.version(), version)
        self.assertEqual(entry["last_oss_get"], 2)
        self.assertEqual(self.cache.stats()["total_records"], 510)
        self.assertEqual(snap.find_owner_by_entry_id(self.record(0)["id"], time.time()), [])
        self.assertEqual(snap.find_owner_by_entry_id(self.record(1)["id"], time.time()), [OWNER])
        started, release = Event(), Event()

        def slow(bucket, prefix):
            objects = self.storage.list(bucket, prefix)
            started.set()
            release.wait(5)
            return objects

        self.put(1, name="远端.jpg")
        with patch.object(self.storage.sdk, "ObjectIteratorV2", slow), ThreadPoolExecutor(1) as pool:
            job = pool.submit(self.archive.synced_snapshot, refresh=True, timeout=10)
            try:
                self.assertTrue(started.wait(2))
                self.archive._update_catalogs(OWNER, self.record(1)["id"], self.record(1, name="本地.jpg"))
                self.archive._update_catalogs(OWNER, self.record(2)["id"], None)
                self.archive._update_catalogs(OWNER, self.record(999)["id"], self.record(999))
            finally:
                release.set()
            job.result(timeout=10)
        self.assertEqual(snap.peek(OWNER + "/" + self.record(1)["id"])["name"], "本地.jpg")
        self.assertEqual(snap.find_owner_by_entry_id(self.record(2)["id"], time.time()), [])
        self.assertEqual(snap.find_owner_by_entry_id(self.record(999)["id"], time.time()), [OWNER])
        self.assertFalse(entry["changes"])
        with patch("food_compositor.archive_snapshot.json.loads", wraps=json.loads) as loads:
            items, total, _, more = snap.query_page(None, "history", time.time(), shared=True, limit=7)
            self.assertEqual((len(items), total, more, loads.call_count), (7, 510, True, 7))
            loads.reset_mock()
            items, total, _, _ = snap.query_page(None, "history", time.time(), shared=True, q="jpg\ntea")
            self.assertEqual((items, total, loads.call_count), ([], 0, 0))

    def test_same_bucket_switch_between_snapshot_and_in_memory(self):
        self.put(1)
        expected = self.archive.list(None)
        fallback = CompositionArchive(self.storage.bucket, self.storage.sdk, server.ARCHIVE_PREFIX)
        self.assertEqual(fallback.list(None), expected)
        self.assertEqual(self.archive.list(None), expected)

    def test_failed_refresh_never_publishes_half_a_listing(self):
        self.put(0)
        snap = self.archive.synced_snapshot()
        version = self.archive.version()
        for i in range(1, 503):
            self.put(i)
        self.storage.put(self.put(504), "broken")
        with self.assertLogs("food_compositor.record_cache", level="WARNING"):
            self.archive.synced_snapshot(refresh=True, timeout=10)
        self.assertEqual(snap.metadata_summary()[1], 1)
        self.assertEqual(self.archive.version(), version)

    def test_cold_start_is_single_flight(self):
        entered, release = Event(), Event()

        def slow(*args, **kwargs):
            entered.set()
            release.wait(5)
            return []

        with patch.object(self.storage.sdk, "ObjectIteratorV2", side_effect=slow) as listing:
            try:
                with self.assertRaises(CatalogPending):
                    self.archive.synced_snapshot(timeout=0)
                self.assertTrue(entered.wait(2))
                with self.assertRaises(CatalogPending):
                    self.archive.synced_snapshot(timeout=0)
            finally:
                release.set()
            self.assertEqual(self.archive.list(None), [])
            self.assertEqual(listing.call_count, 1)

    def test_sql_routes_match_memory_for_filters_previews_and_cursors(self):
        for i in range(25):
            self.put(i, owner=OWNER if i % 4 else "b" * 64, section="trash" if i >= 20 else "history",
                     download_folder=None if i in (1, 2, 3) else FOLDER, exported=i % 3 != 0)
        client = authenticated_client(self)
        queries = [
            dict(view="folders"), dict(view="batch_folders"), dict(view="batch_folders", previews=2),
            dict(view="batch_folders", section="trash", previews=1), dict(view="page", folder=FOLDER),
            dict(view="page", folder=FOLDER, batch=BATCH, template_name="B", q="STRASSE"),
            dict(view="page", order="recent"), dict(view="page", section="trash"), dict(view="page"),
            dict(view="page", day=composition_archive.history_day(self.record(1))),
        ]

        def results():
            for scope in ("team", "browser"):
                for query in queries:
                    params = dict(query, scope=scope, limit=4)
                    while True:
                        response = client.get(API, params=params)
                        self.assertEqual(response.status_code, 200, response.text)
                        body = response.json()
                        yield body
                        if not body.get("next_cursor"):
                            break
                        params.update(cursor=body["next_cursor"])
            for query in (dict(cursor="bad"), dict(q="x" * 121)):
                self.assertEqual(client.get(API, params=dict(view="page", **query)).status_code, 400)

        with patch.object(server, "_oss_bucket", return_value=self.storage.bucket), \
                patch.object(server, "_oss_sdk", return_value=self.storage.sdk), \
                patch.object(server, "BATCH_ROOT", self.root / "batches"):
            with patch.object(composition_archive, "_catalogs", RecordCache()):
                expected = list(results())
            with patch.object(server, "_OSS_BUCKET", self.storage.bucket), \
                    patch.object(CompositionArchive, "list", side_effect=AssertionError("unexpected full list")):
                actual = list(results())
                self.assertEqual(actual, expected)
                self.assertEqual(client.get(API + "/version").json()["version"], self.archive.version())
                entry_id = self.record(3)["id"]
                self.storage.put(f"{server.ARCHIVE_PREFIX}{OWNER}/{entry_id}.jpg", b"original")
                self.assertEqual(client.get(f"{API}/{entry_id}/image").content, b"original")
                entry_id = self.record(5)["id"]
                self.storage.put(f"{server.ARCHIVE_PREFIX}{OWNER}/{entry_id}.jpg", b"export-me")
                result = client.post(API + "/export-zip", headers={"Origin": SITE},
                                     json=dict(mode="batch", folder=FOLDER, batch=BATCH, template_name="B", q="STRASSE"))
                self.assertEqual(result.status_code, 200)
                with zipfile.ZipFile(io.BytesIO(result.content)) as zipped:
                    self.assertEqual(zipped.namelist(), ["菜品5.jpg"])
                    self.assertEqual(zipped.read("菜品5.jpg"), b"export-me")

    def test_gallery_only_reads_display_and_standby_by_composition_day(self):
        today = self.now.astimezone(server.BEIJING_TIME).date()
        for i in (0, 1, 3, 4, 5):
            self.put(i, name=f"{today - timedelta(days=i):%Y%m%d}-out.jpg", exported=i != 1)
        snap = self.archive.synced_snapshot()
        items = snap.query_idle_gallery_days(time.time(), today.isoformat(), (today-timedelta(days=1)).isoformat())
        self.assertEqual({item["id"] for item in items}, {self.record(i)["id"] for i in (0, 3)})


class DiagnosticsAndShutdown(unittest.TestCase):
    def test_large_thumbnail_backfill_runs_once_in_shared_pool(self):
        storage = FakeStorage()
        template = "a" * 16
        thumb = server.OSS_PREFIX + template + "_thumb.jpg"
        storage.bucket.get_object_to_file = Mock(side_effect=lambda key, path: Path(path).write_bytes(b"x" * 2100000))
        cleanup = BackgroundTasks()

        def submit(fn, src, dest, **kwargs):
            self.assertIs(fn, server._generate_thumbnail)
            self.assertGreater(kwargs["estimated_bytes"], 0)
            Path(dest).write_bytes(b"preview")
            return Mock(result=lambda: True)

        with patch.object(server, "_template_record", return_value={}), \
                patch.object(server, "_oss_bucket", return_value=storage.bucket), \
                patch.object(server, "_oss_sdk", return_value=storage.sdk), \
                patch.object(server, "submit_composition", side_effect=submit) as pool, ThreadPoolExecutor(4) as workers:
            responses = list(workers.map(lambda _: server.get_template_thumbnail(cleanup, template), range(4)))
            self.assertTrue(all(response.status_code == 200 for response in responses))
            self.assertEqual(storage.objects[thumb], b"preview")
            self.assertEqual(pool.call_count, 1)
            self.assertEqual(storage.bucket.get_object_to_file.call_count, 1)
        asyncio.run(cleanup())

    def test_private_local_diagnostics_and_proxy_headers(self):
        path = "/api/internal/diagnostics"
        for host in ("127.0.0.1", "::1", "203.0.113.8", "localhost"):
            client = TestClient(server.app, client=(host, 1234))
            self.addCleanup(client.close)
            if host in ("127.0.0.1", "::1"):
                with patch.object(execution, "ProcessPoolExecutor", side_effect=AssertionError("created a pool")):
                    response = client.get(path)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.headers["cache-control"], "private, no-store")
                self.assertTrue(format_diag_line(response.json()).startswith("[diag]"))
                for header in ("X-Forwarded-For", "X-Real-IP", "Forwarded"):
                    self.assertEqual(client.get(path, headers={header: ""}).status_code, 404)
                self.assertEqual(client.get("/api/templates").status_code, 401)
            else:
                self.assertEqual(client.get(path).status_code, 404)

    def test_static_head_and_cache_rules(self):
        with tempfile.TemporaryDirectory() as temp:
            dist = Path(temp)
            (dist / "assets").mkdir()
            for path in ("login-hero-burger.jpg", "assets/app-abc.js", "index.html"):
                (dist / path).write_bytes(b"body")
            app = FastAPI()
            app.mount("/assets", server._ImmutableAssets(directory=dist / "assets"))
            app.add_api_route("/{path:path}", server.serve_frontend, methods=["GET", "HEAD"])
            with patch.object(server, "WEB_DIST", dist), TestClient(app) as client:
                for path, cache in (("/login-hero-burger.jpg", "public, max-age=86400"),
                                    ("/assets/app-abc.js", "public, max-age=31536000, immutable"),
                                    ("/", "private, no-cache"), ("/index.html", "private, no-cache"),
                                    ("/workbench", "private, no-cache")):
                    for method in ("GET", "HEAD"):
                        response = client.request(method, path)
                        self.assertEqual(response.status_code, 200)
                        self.assertEqual(response.headers["cache-control"], cache)
                        self.assertEqual(response.content, b"body" if method == "GET" else b"")

    def test_monitor_is_bounded_and_cancellable(self):
        tracker = LockWaitTracker()
        for i in range(500):
            tracker.record(i / 1000)
        self.assertEqual(tracker.stats(), {"samples": 256, "max_ms": 499, "p95_ms": 487})

        async def exercise():
            monitor = EventLoopMonitor()
            task = asyncio.create_task(monitor.run())
            await asyncio.sleep(0)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await asyncio.wait_for(task, .1)

        asyncio.run(exercise())

    def test_signal_chaining_shutdown_rejection_and_restart(self):
        manager = ShutdownCoordinator()
        original, handlers = Mock(), {}
        with patch.object(signal, "getsignal", side_effect=lambda sig: handlers.get(sig, original)), \
                patch.object(signal, "signal", side_effect=lambda sig, fn: handlers.update({sig: fn})):
            manager.startup()
            job = manager.submit("test", manager.shutdown_event.wait, 2)
            handlers[signal.SIGTERM](signal.SIGTERM, None)
            original.assert_called_once_with(signal.SIGTERM, None)
            self.assertTrue(job.result(timeout=1))
            with self.assertRaises(HTTPException) as caught:
                manager.submit("test", lambda: None)
            self.assertEqual(caught.exception.status_code, 503)
            manager.wait_and_shutdown()
            manager.restore_signals()
            self.assertIs(handlers[signal.SIGTERM], original)
            manager.startup()
            self.assertEqual(manager.submit("test", lambda: 42).result(timeout=1), 42)
            manager.wait_and_shutdown()
            manager.restore_signals()

    def test_memory_admission_uses_live_budget_and_stops_waiters(self):
        execution.shutdown_executor()
        release, waiting = Event(), Event()
        with patch.object(execution, "worker_count", return_value=2), \
                patch.object(execution, "memory_budget", return_value=100) as budget, \
                patch.object(execution, "ProcessPoolExecutor", side_effect=lambda **kw: ThreadPoolExecutor(2)), \
                ThreadPoolExecutor(1) as callers:
            try:
                first = execution.submit_composition(release.wait, 4, estimated_bytes=150)
                self.assertEqual(execution.pool_stats()["reserved_bytes"], 150)
                second = callers.submit(execution.submit_composition, str, 1, estimated_bytes=20, cancel_check=waiting.set)
                self.assertTrue(waiting.wait(1))
                self.assertFalse(second.done())
                budget.return_value = 180
                self.assertEqual(second.result(timeout=1).result(timeout=1), "1")
                waiting.clear()
                blocked = callers.submit(execution.submit_composition, str, 2, estimated_bytes=40, cancel_check=waiting.set)
                self.assertTrue(waiting.wait(1))
                server.lifecycle.begin_shutdown()
                with self.assertRaises(ServiceShuttingDown):
                    blocked.result(timeout=1)
                execution.shutdown_executor(wait_timeout=.01)
                self.assertFalse(execution.pool_stats()["pool_alive"])
            finally:
                server.lifecycle.shutdown_event.clear()
                release.set()
                first.result(timeout=3)
                execution.shutdown_executor()

    def test_idle_lifespan_stops_quickly_and_restarts(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(server, "BATCH_ROOT", Path(tmp)), \
                patch.object(server, "_purge_composition_storage"), patch.object(server.studio_jobs, "purge"), \
                patch.object(server.conversion_jobs, "purge"), patch.object(server, "_OSS_BUCKET", None), \
                patch.dict("os.environ", {"OSS_BUCKET": ""}):
            try:
                for _ in range(2):
                    with TestClient(server.app) as client:
                        self.assertEqual(client.get("/api/health").status_code, 200)
                        start = time.monotonic()
                    self.assertLess(time.monotonic() - start, 2)
                    self.assertTrue(server.lifecycle.is_shutting_down())
            finally:
                server.lifecycle.shutdown_event.clear()
                server.studio_jobs.startup()
                server.export_jobs.startup()
