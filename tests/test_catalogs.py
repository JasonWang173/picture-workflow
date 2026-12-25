from __future__ import annotations

import hashlib
import io
import json
import sqlite3
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from auth_helpers import authenticated_client

import server
from food_compositor import composition_archive, oss_rest
from food_compositor.archive_snapshot import ArchiveSnapshot
from food_compositor.composition_archive import CompositionArchive, history_day
from food_compositor.record_cache import CatalogPending, RecordCache, read_records


class FakeStorage:
    def __init__(self):
        self.objects = {}
        self.reads = []
        self.bucket = SimpleNamespace(get_object=self.get, put_object=self.put,
                                      put_object_from_file=lambda key, path: self.put(key, Path(path).read_bytes()),
                                      delete_object=lambda key: self.objects.pop(key, None))
        self.sdk = SimpleNamespace(exceptions=oss_rest.exceptions, ObjectIteratorV2=self.list)

    def get(self, key):
        self.reads.append(key)
        if key not in self.objects:
            raise oss_rest.NoSuchKey(key)
        return io.BytesIO(self.objects[key])

    def put(self, key, data):
        self.objects[key] = data.encode() if isinstance(data, str) else data

    def list(self, bucket, prefix):
        return [SimpleNamespace(key=key, etag=str(hash(data))) for key, data in self.objects.items() if key.startswith(prefix)]


@contextmanager
def trace_snapshot_writes():
    changes, statements = [], []

    class TracedConnection(sqlite3.Connection):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            self.set_trace_callback(statements.append)

        def close(self):
            changes.append(self.total_changes)
            super().close()

    with patch('sqlite3.connect', TracedConnection):
        yield changes, statements


class ArchiveSnapshotTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.snapshot = ArchiveSnapshot(Path(directory.name) / 'archive.sqlite3')
        self.cache = RecordCache()

    def refresh(self, records, versions):
        result, stale = self.cache.get('key', lambda *_: (list(records.values()), versions.copy()),
                                       snapshot=self.snapshot, force=True)
        self.assertFalse(stale)
        self.assertEqual({row['id']: row for row in result}, records)

    def assert_snapshot(self, records, versions):
        _, rows, etags = self.snapshot.load()
        self.assertEqual({row['id']: row for row in rows}, records)
        self.assertEqual(etags, versions)

    def test_refresh_writes_only_the_delta_and_skips_unchanged_records(self):
        records = {str(i): {'id': str(i)} for i in range(2000)}
        versions = dict.fromkeys(records, 'v1')
        self.refresh(records, versions)
        with closing(sqlite3.connect(self.snapshot.path)) as db:
            self.assertEqual(db.execute('PRAGMA journal_mode').fetchone()[0], 'wal')
        with closing(self.snapshot._connect()) as db:
            self.assertEqual(db.execute('PRAGMA busy_timeout').fetchone()[0], 5000)
            self.assertEqual(db.execute('PRAGMA synchronous').fetchone()[0], 1)

        del records['0'], versions['0']
        records['1'] = {'id': '1', 'name': '变化'}
        versions['2'] = 'etag-only'
        for i in ('new1', 'new2', 'new3'):
            records[i] = {'id': i}
            versions[i] = 'v2'
        with trace_snapshot_writes() as (changes, sql), patch('json.dumps', wraps=json.dumps) as dumps:
            self.refresh(records, versions)
        self.assertEqual(dumps.call_count, 5)
        self.assertEqual(changes, [7])  # Five upserts, one deletion and the timestamp.
        self.assertFalse(any('FROM records' in s and s.startswith('SELECT') for s in sql))
        self.assert_snapshot(records, versions)

        with trace_snapshot_writes() as (changes, sql):
            self.refresh(records, versions)
        self.assertEqual(changes, [1])
        self.assertFalse(any('records' in s or 'CREATE' in s for s in sql))

    def test_failed_update_and_save_force_reconciliation_without_rewriting_unchanged_rows(self):
        records = {str(i): {'id': str(i)} for i in range(20)}
        versions = dict.fromkeys(records, 'v1')
        self.refresh(records, versions)
        with self.assertLogs('food_compositor.record_cache', level='WARNING'), \
                patch.object(self.snapshot, 'update', side_effect=sqlite3.OperationalError('disk full')):
            self.cache.update('key', '0', None, snapshot=self.snapshot)
        del records['0'], versions['0']
        for failure in ('update', 'save'):
            with self.subTest(failure=failure):
                if failure == 'save':
                    records['1'] = {'id': '1', 'name': 'changed'}
                    with self.assertLogs('food_compositor.record_cache', level='WARNING'), \
                            patch.object(self.snapshot, 'save', side_effect=OSError('unavailable')):
                        self.refresh(records, versions)
                with patch.object(self.snapshot, 'save', wraps=self.snapshot.save) as save, \
                        trace_snapshot_writes() as (changes, _):
                    self.refresh(records, versions)
                self.assertTrue(save.call_args.kwargs['full_sync'])
                self.assertIsNone(save.call_args.kwargs['previous_records'])
                self.assertIsNone(save.call_args.kwargs['previous_versions'])
                self.assertEqual(changes, [2])
                self.assert_snapshot(records, versions)
                self.assertFalse(self.cache.entries['key']['disk_error'])

    def test_rebuild_after_external_truncation_even_if_memory_is_unchanged(self):
        self.snapshot.update('a', {'id': 'a'})
        self.assertFalse(self.snapshot.path.exists())
        records, versions = {'a': {'id': 'a'}}, {'a': 'v1'}
        self.refresh(records, versions)
        self.snapshot.path.write_bytes(b'')
        self.refresh(records, versions)
        self.assert_snapshot(records, versions)
        with closing(sqlite3.connect(self.snapshot.path)) as db:
            db.execute('DROP TABLE records')
        self.refresh(records, versions)
        self.assert_snapshot(records, versions)

    def test_refresh_preserves_concurrent_updates_in_memory_and_on_disk(self):
        self.refresh({'old': {'id': 'old'}, 'edit': {'id': 'edit'}}, {'old': 'v1', 'edit': 'v1'})
        started, finish = threading.Event(), threading.Event()

        def slow(old, versions):
            started.set()
            finish.wait(5)
            return old + [{'id': 'remote'}], {**versions, 'remote': 'v2'}

        edited = {'id': 'edit', 'name': 'local'}
        with ThreadPoolExecutor(max_workers=1) as pool:
            result = pool.submit(self.cache.get, 'key', slow, snapshot=self.snapshot, force=True)
            try:
                self.assertTrue(started.wait(5))
                self.cache.update('key', 'old', None, snapshot=self.snapshot)
                self.cache.update('key', 'edit', edited, snapshot=self.snapshot)
                self.cache.update('key', 'new', {'id': 'new'}, snapshot=self.snapshot)
            finally:
                finish.set()
            rows, stale = result.result(timeout=5)
        expected = {'edit': edited, 'new': {'id': 'new'}, 'remote': {'id': 'remote'}}
        self.assertFalse(stale)
        self.assertEqual({row['id']: row for row in rows}, expected)
        self.assert_snapshot(expected, {'remote': 'v2'})

    def test_direct_save_reconciles_legacy_database_and_checkpoints_after_large_deletion(self):
        records = {str(i): {'id': str(i)} for i in range(503)}
        self.snapshot.save(records, {}, changed=True)
        with closing(sqlite3.connect(self.snapshot.path)) as db:
            db.execute('PRAGMA journal_mode = DELETE')
        self.assert_snapshot(records, {})
        with closing(sqlite3.connect(self.snapshot.path)) as db:
            self.assertEqual(db.execute('PRAGMA journal_mode').fetchone()[0], 'delete')
        kept = {'0': records['0'], '1': records['1']}
        with trace_snapshot_writes() as (changes, sql):
            self.snapshot.save(kept, {'1': 'changed'}, changed=True)
        self.assertEqual(changes, [503])  # 501 deletions, one etag change and the timestamp.
        self.assertLess(sql.index('COMMIT'), sql.index('PRAGMA wal_checkpoint(PASSIVE)'))
        self.assert_snapshot(kept, {'1': 'changed'})
        with closing(sqlite3.connect(self.snapshot.path)) as db:
            self.assertEqual(db.execute('PRAGMA journal_mode').fetchone()[0], 'wal')

    def test_concurrent_load_update_and_save_publish_consistent_snapshots(self):
        self.snapshot.save({'a': {'id': 'a', 'value': '0'}}, {'a': '0'}, changed=True)
        start = threading.Barrier(6)

        def worker(index):
            start.wait(timeout=5)
            for i in range(12):
                value = str(i)
                if index < 2:
                    self.snapshot.save({'a': {'id': 'a', 'value': value}}, {'a': value}, changed=True)
                elif index < 4:
                    self.snapshot.update('b', {'id': 'b'} if i % 2 else None)
                else:
                    _, rows, versions = self.snapshot.load()
                    self.assertEqual({r['id']: r['value'] for r in rows if r['id'] == 'a'}, {'a': versions['a']})

        with ThreadPoolExecutor(max_workers=6) as pool:
            list(pool.map(worker, range(6)))


class CatalogCacheTest(unittest.TestCase):
    def test_lightweight_version_changes_only_for_content_or_expiry(self):
        cache = RecordCache()
        with patch('food_compositor.record_cache.time.time', return_value=1000) as clock:
            item = {'id': 'a', 'expires_at': datetime.fromtimestamp(1010, timezone.utc).isoformat(), 'name': 'first'}
            self.assertIsNone(cache.version('shared'))
            cache.get('shared', lambda *_: ([item], {'a': 'etag'}))
            first = cache.version('shared')
            for _ in range(100):
                self.assertEqual(cache.version('shared'), first)
            cache.get('shared', lambda *_: ([item], {'a': 'different-etag'}), force=True)
            self.assertEqual(cache.version('shared'), first)
            cache.update('shared', 'a', item.copy())
            self.assertEqual(cache.version('shared'), first)
            cache.update('shared', 'a', {**item, 'name': 'changed'})
            second = cache.version('shared')
            self.assertNotEqual(second, first)
            clock.return_value = 1011
            expired = cache.version('shared')
            self.assertNotEqual(expired, second)
            self.assertEqual(cache.version('shared'), expired)
            cache.update('shared', 'a', None)
            self.assertNotEqual(cache.version('shared'), expired)

    def test_public_version_endpoint_does_not_fetch_oss_or_build_a_directory(self):
        storage = FakeStorage()
        cache = RecordCache()
        archive = CompositionArchive(storage.bucket, storage.sdk, server.ARCHIVE_PREFIX)
        cache.get(archive._cache_key(None), lambda *_: ([], {}))
        client = authenticated_client(self)
        with patch('food_compositor.composition_archive._catalogs', cache), \
                patch.object(server, '_oss_bucket', return_value=storage.bucket), \
                patch.object(server, '_oss_sdk', return_value=storage.sdk), \
                patch.object(CompositionArchive, 'list', side_effect=AssertionError('version must not list')), \
                patch.object(storage.bucket, 'get_object', side_effect=AssertionError('no OSS')):
            response = client.get('/api/composition-archive/version')
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.headers['Cache-Control'], 'private, no-store')
            self.assertIn('Cookie', response.headers['Vary'])
            self.assertEqual(response.json(), {'version': archive.version()})
            self.assertLess(len(response.content), 100)

    def test_refresh_downloads_only_changed_metadata(self):
        storage = FakeStorage()
        prefix = 'records/'
        storage.put(prefix + '0000000000000001.json', json.dumps({'id': '0000000000000001', 'name': 'first'}))
        load = lambda old, versions: read_records(storage.bucket, storage.sdk, prefix, old, versions, server._TEMPLATE_ID_RE)
        cache = RecordCache()
        cache.get('key', load)
        cache.get('key', load, force=True)
        self.assertEqual(len(storage.reads), 1)
        storage.put(prefix + '0000000000000001.json', json.dumps({'id': '0000000000000001', 'name': 'changed'}))
        self.assertEqual(cache.get('key', load, force=True)[0][0]['name'], 'changed')
        self.assertEqual(len(storage.reads), 2)

    def test_slow_refresh_never_overwrites_concurrent_additions_and_deletions(self):
        started, finish = threading.Event(), threading.Event()
        cache = RecordCache(ttl=0)
        cache.get('key', lambda *_: ([{'id': 'old'}], {}))
        def slow(*_):
            started.set()
            finish.wait(2)
            return [{'id': 'old'}], {}
        old, stale = cache.get('key', slow)
        self.assertTrue(stale)
        self.assertTrue(started.wait(1))
        cache.update('key', 'old', None)
        cache.update('key', 'new', {'id': 'new'})
        with cache.lock:
            pending = cache.entries['key']['pending']
        finish.set()
        self.assertTrue(pending.wait(2))
        self.assertEqual(cache.peek('key', 'new'), {'id': 'new'})
        self.assertIsNone(cache.peek('key', 'old'))

    def test_disk_snapshot_survives_restart_and_failure_but_not_wrong_bucket(self):
        with tempfile.TemporaryDirectory() as directory:
            disk = Path(directory) / 'catalog.json'
            RecordCache().get('bucket-A', lambda *_: ([{'id': 'a'}], {}), disk=disk)
            def failure(*_):
                raise OSError('offline')
            restarted = RecordCache()
            records, stale = restarted.get('bucket-A', failure, disk=disk, force=True)
            self.assertTrue(stale)
            self.assertEqual(records, [{'id': 'a'}])
            with self.assertRaises(RuntimeError):
                RecordCache().get('bucket-B', failure, disk=disk)


class ArchiveDatesAndPagesTest(unittest.TestCase):
    def test_restart_uses_durable_archive_for_shared_and_private_views(self):
        storage = FakeStorage()
        storage.bucket.bucket_name = 'example'
        storage.bucket.endpoint = 'https://oss.example'
        owner, other = 'a' * 64, 'b' * 64
        entry_id = '123456789abc-000000001'
        image = {'product_name': 'food', 'template_name': 'poster'}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            archive = CompositionArchive(storage.bucket, storage.sdk, 'archive/', cache_dir=root)
            photo = root / 'one.jpg'
            photo.write_bytes(b'photo')
            with patch('food_compositor.composition_archive._catalogs', RecordCache()):
                archive.list(None)
                archive.save(owner, entry_id, image, photo, 'history')
                archive.save(other, entry_id, image, photo, 'history')
                archive.trash(owner, entry_id)
            # A new process opens the same complete directory, including subsequent writes.
            with patch('food_compositor.composition_archive._catalogs', RecordCache()), \
                    patch.object(storage.sdk, 'ObjectIteratorV2', side_effect=AssertionError('unexpected OSS listing')) as listing:
                private = archive.list(owner)
                self.assertEqual([(item['id'], item['section']) for item in private], [(entry_id, 'trash')])
                self.assertNotIn('archive_key', private[0])
                self.assertEqual([item['section'] for item in archive.list(other)], ['history'])
                self.assertEqual({r['archive_key'] for r in archive.list(None)}, {f'{owner}~{entry_id}', f'{other}~{entry_id}'})
                archive.restore(owner, entry_id)
                listing.assert_not_called()
            # An old directory stays readable during a slow refresh; expiry is checked at read time.
            with closing(sqlite3.connect(archive.snapshot.path)) as db, db:
                db.execute("UPDATE catalog SET synced_at = synced_at - 3600")
                key = f'{other}/{entry_id}'
                payload = json.loads(db.execute("SELECT payload FROM records WHERE id=?", (key,)).fetchone()[0])
                payload['expires_at'] = '2020-01-01T00:00:00+00:00'
                db.execute("UPDATE records SET payload=? WHERE id=?", (json.dumps(payload), key))
            started, finish = threading.Event(), threading.Event()
            def slow_list(*args, **kwargs):
                started.set()
                finish.wait(4)
                return storage.list(*args, **kwargs)
            cache = RecordCache(ttl=composition_archive._catalogs.ttl, max_stale=composition_archive._catalogs.max_stale)
            with patch('food_compositor.composition_archive._catalogs', cache), patch.object(storage.sdk, 'ObjectIteratorV2', slow_list):
                try:
                    visible = archive.list(None)
                    self.assertTrue(started.wait(1))
                    self.assertEqual([(r['archive_key'], r['section']) for r in visible], [(f'{owner}~{entry_id}', 'history')])
                    self.assertEqual(archive.list(other), [])
                finally:
                    finish.set()
                    archive.list(None, refresh=True)
            alternate = CompositionArchive(storage.bucket, storage.sdk, 'different/', cache_dir=root)
            self.assertNotEqual(alternate.snapshot.path, archive.snapshot.path)

    def test_cold_requests_join_background_sync_and_never_publish_an_empty_directory(self):
        cache = RecordCache()
        started, finish = threading.Event(), threading.Event()
        def slow(*args):
            started.set()
            finish.wait(3)
            return [{'id': 'one'}], {}
        try:
            with self.assertRaises(CatalogPending):
                cache.get('cold', slow, timeout=0)
            self.assertTrue(started.wait(1))
            with self.assertRaises(CatalogPending):
                cache.get('cold', lambda *_: self.fail('duplicate listing'), timeout=0)
        finally:
            finish.set()
        self.assertEqual(cache.get('cold', slow)[0], [{'id': 'one'}])

    def test_catalog_build_tells_public_and_legacy_browser_clients_to_retry(self):
        storage = FakeStorage()
        client = authenticated_client(self)
        with patch.object(server, '_oss_bucket', return_value=storage.bucket), patch.object(server, '_oss_sdk', return_value=storage.sdk), \
                patch.object(CompositionArchive, 'list', side_effect=CatalogPending()) as listing:
            pending = client.get('/api/composition-archive?view=batch_folders&scope=browser')
            self.assertEqual(pending.status_code, 503)
            self.assertEqual(pending.headers['retry-after'], '5')
            shared = client.get('/api/composition-archive?view=batch_folders&scope=team')
            self.assertEqual(shared.status_code, 503)
            self.assertEqual(shared.headers['retry-after'], '5')
            self.assertEqual(listing.call_count, 2)

    def test_history_orders_existing_batches_and_pages_by_beijing_day_and_entry_time(self):
        storage = FakeStorage()
        client = authenticated_client(self)
        owner = hashlib.sha256(b'account:zs').hexdigest()
        endpoint = '/api/composition-archive'
        expires = (datetime.now(timezone.utc) + timedelta(days=7)).isoformat()
        folder = '2026-11-24-zs（10）'
        other = '2026-11-24-zs（2）'
        morning = '2026-11-24-aa（1）'
        yesterday = '2026-11-23-zs（1）'

        def put(index, group, saved, downloaded=None, section='history', expires_at=expires):
            entry_id = f'aaaaaaaaaaaa-{index:09d}'
            record = {'id': entry_id, 'section': section, 'saved_at': saved, 'expires_at': expires_at}
            if group:
                record['download_folder'] = group
            if downloaded:
                record['downloaded_at'] = downloaded
            storage.put(f'{server.ARCHIVE_PREFIX}{owner}/{entry_id}.json', json.dumps(record))

        preceding = datetime.fromisoformat(expires) - timedelta(hours=1)
        put(1, folder, '2026-11-24T09:30:00+08:00', expires_at=preceding.isoformat())
        put(2, folder, '2026-11-24T00:00:01+00:00', '2026-11-24T11:00:00+08:00')
        put(3, folder, '2026-11-24T03:00:00+00:00')  # Same instant as image 2.
        put(4, folder, '2026-11-24T02:00:00+00:00')
        put(5, other, '2026-11-24T11:00:00+08:00')
        put(6, morning, '2026-11-24T01:00:00+00:00')
        put(7, None, '2026-11-23T16:00:00+00:00')  # Midnight in a legacy Beijing day folder.
        put(8, yesterday, '2026-11-24T05:00:00+00:00')  # Later addition to an older batch.
        put(9, morning, '2026-11-24T15:00:00+08:00', section='trash',
            expires_at=(preceding - timedelta(days=1)).isoformat())
        with patch.object(server, '_oss_bucket', return_value=storage.bucket), patch.object(server, '_oss_sdk', return_value=storage.sdk):
            directory = client.get(endpoint, params={'view': 'batch_folders'}).json()
            groups = directory['folders']
            first_ms = int(preceding.timestamp() * 1000)
            self.assertEqual(groups[0]['expiry_offsets_ms'], [first_ms, 3600000, 0, 0])
            # Python 3.9 needs an explicit UTC offset for ISO strings ending in Z.
            self.assertEqual(datetime.fromisoformat(directory['expires_at'].replace('Z', '+00:00')).timestamp(), first_ms / 1000)
            self.assertEqual([g['folder'] for g in groups], [folder, other, morning, '2026-11-24', yesterday])
            self.assertEqual([g.get('username') for g in groups], ['zs', 'zs', 'aa', None, 'zs'])
            self.assertEqual(groups[0]['latest_at'], '2026-11-24T03:00:00.000000+00:00')
            self.assertEqual(groups[0]['count'], 4)
            params = {'view': 'page', 'folder': folder, 'order': 'recent', 'limit': 1}
            first = client.get(endpoint, params=params).json()
            self.assertEqual(first['total'], 4)
            self.assertEqual(first['items'][0]['id'][-1], '3')
            cursor = first['next_cursor']
            self.assertEqual(client.delete(endpoint + '/' + first['items'][0]['id']).status_code, 200)
            self.assertEqual(client.get(endpoint, params={'view': 'page', 'folder': folder, 'cursor': cursor}).status_code, 400)
            remaining = client.get(endpoint, params={**params, 'cursor': cursor, 'limit': 3}).json()
            self.assertEqual([entry['id'][-1] for entry in remaining['items']], ['2', '4', '1'])
            self.assertIsNone(remaining['next_cursor'])

    def test_delete_and_restore_preserve_original_day_and_expiry(self):
        storage = FakeStorage()
        archive = CompositionArchive(storage.bucket, storage.sdk, 'archive/')
        owner, entry_id = 'a' * 64, 'b' * 12 + '-000000001'
        clock = datetime.now(timezone.utc)
        class Clock(datetime):
            @classmethod
            def now(cls, tz=None):
                return clock
        with tempfile.TemporaryDirectory() as directory, patch('food_compositor.composition_archive.datetime', Clock):
            path = Path(directory) / 'photo.jpg'
            path.write_bytes(b'photo')
            original = archive.save(owner, entry_id, {'product_name': 'food', 'template_name': 'poster'}, path, 'history')
            clock += timedelta(days=1)
            trashed = archive.trash(owner, entry_id)
            restored = archive.restore(owner, entry_id)
            self.assertEqual(original['downloaded_at'], restored['downloaded_at'])
            self.assertEqual(history_day(original), history_day(restored))
            self.assertEqual(original['saved_at'], restored['saved_at'])
            self.assertEqual(trashed['expires_at'], restored['expires_at'])
            self.assertNotEqual(original['updated_at'], restored['updated_at'])

    def test_folders_pages_and_concurrent_delete_do_not_skip_records(self):
        storage = FakeStorage()
        client = authenticated_client(self)
        owner = hashlib.sha256(b'account:zs').hexdigest()
        today = datetime.now(timezone.utc)
        day = today.astimezone(timezone(timedelta(hours=8))).date().isoformat()
        for index in range(1, 6):
            entry_id = f"{'f' * 12}-{index:09d}"
            record = {'id': entry_id, 'saved_at': today.isoformat(), 'section': 'history',
                      'expires_at': (today + timedelta(days=7)).isoformat(), 'name': f'{index}.jpg',
                      'product_name': 'product', 'template_name': 'template'}
            storage.put(f'{server.ARCHIVE_PREFIX}{owner}/{entry_id}.json', json.dumps(record))
        with patch.object(server, '_oss_bucket', return_value=storage.bucket), patch.object(server, '_oss_sdk', return_value=storage.sdk):
            folders = client.get('/api/composition-archive?view=folders').json()
            self.assertEqual(folders['folders'], [{'day': day, 'count': 5}])
            first = client.get('/api/composition-archive', params={'view': 'page', 'day': day, 'limit': 2}).json()
            self.assertEqual(len(first['items']), 2)
            self.assertEqual(client.delete('/api/composition-archive/' + first['items'][0]['id']).status_code, 200)
            second = client.get('/api/composition-archive', params={'view': 'page', 'day': day, 'limit': 2, 'cursor': first['next_cursor']}).json()
            self.assertEqual([entry['id'][-1] for entry in second['items']], ['3', '2'])
            self.assertEqual(client.get('/api/composition-archive', params={'view': 'page', 'section': 'trash', 'cursor': first['next_cursor']}).status_code, 400)
            self.assertEqual(client.get('/api/composition-archive', params={'view': 'page', 'cursor': '!'}).status_code, 400)
            self.assertEqual(client.get('/api/composition-archive?view=folders').json()['folders'][0]['count'], 4)
            # Entering TestClient would start the real background cleanup and backup loops.
            with closing(authenticated_client(self, 'other')) as other:
                self.assertEqual(other.get('/api/composition-archive?view=folders').json()['folders'], [{'day': day, 'count': 4}])
                self.assertEqual(other.get('/api/composition-archive?view=folders&scope=browser').json()['folders'], [])

    def test_repeat_save_backfills_missing_owner_without_reassigning_or_extending_retention(self):
        storage = FakeStorage()
        archive = CompositionArchive(storage.bucket, storage.sdk, 'archive/')
        owner, entry_id = 'a' * 64, '123456789abc-000000001'
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'one.jpg'
            path.write_bytes(b'image')
            args = (owner, entry_id, {'product_name': 'food', 'template_name': 'poster'}, path, 'history')
            old = archive.save(*args)
            self.assertNotIn('username', old)
            updated = archive.save(*args, username='alice')
            self.assertEqual(updated, {**old, 'username': 'alice'})
            self.assertEqual(archive.get(owner, entry_id), updated)
            self.assertEqual(archive.save(*args, username='bob'), updated)

    def test_team_can_download_all_but_only_manage_their_own_records(self):
        storage = FakeStorage()
        archive = CompositionArchive(storage.bucket, storage.sdk, server.ARCHIVE_PREFIX)
        endpoint = '/api/composition-archive'
        alice, bob = authenticated_client(self, 'alice'), authenticated_client(self, 'bob')
        with tempfile.TemporaryDirectory() as directory, patch.object(server, '_oss_bucket', return_value=storage.bucket), \
                patch.object(server, '_oss_sdk', return_value=storage.sdk), patch.object(composition_archive, '_catalogs', RecordCache()):
            path = Path(directory) / 'one.jpg'
            path.write_bytes(b'JPG')
            def save(index, owner, **extra):
                entry = f'123456789abc-{index:09d}'
                record = archive.save(owner, entry, {'product_name': 'food', 'template_name': 'poster'}, path, 'history', **extra)
                self.assertEqual(record.get('username'), extra.get('username'))
                return f'{owner}~{entry}'

            own = save(1, hashlib.sha256(b'account:alice').hexdigest(), username='alice')
            other = save(2, 'b' * 64, username='Bob', download_folder='2026-12-24-alice（2）')
            legacy = save(3, 'c' * 64, download_folder='2026-12-24-alice（1）')
            guest = save(4, 'd' * 64, download_folder='2026-12-24（1）')
            for client, allowed in ((alice, {own, legacy}), (bob, {other}), (alice, {own, legacy})):
                page = client.get(endpoint, params={'view': 'page', 'scope': 'team'}).json()['items']
                self.assertEqual({item['archive_key']: item['can_manage'] for item in page},
                                 {ref: ref in allowed for ref in (own, other, legacy, guest)})
                for ref in (own, other, legacy, guest):
                    url = endpoint + '/' + ref
                    for suffix in ('/image', '/image?download=true'):
                        response = client.get(url + suffix)
                        self.assertEqual((response.status_code, response.content), (200, b'JPG'))
                    if ref not in allowed:
                        for response in (client.delete(url), client.post(url + '/restore')):
                            self.assertEqual(response.status_code, 403)
                            self.assertEqual(response.json()['detail'], '只能管理自己账号的合成记录')
            private = alice.get(endpoint, params={'view': 'page', 'scope': 'browser'}).json()['items']
            self.assertEqual([item['can_manage'] for item in private], [True])
            for ref in (own, legacy):
                url = endpoint + '/' + ref
                moved = alice.delete(url)
                self.assertEqual(moved.status_code, 200)
                self.assertIs(moved.json()['item']['can_manage'], True)
                self.assertEqual(bob.post(url + '/restore').status_code, 403)
                trash = bob.get(endpoint, params={'view': 'page', 'section': 'trash'}).json()['items']
                self.assertEqual([item['can_manage'] for item in trash], [False])
                restored = alice.post(url + '/restore')
                self.assertEqual(restored.status_code, 200)
                self.assertIs(restored.json()['item']['can_manage'], True)
            self.assertEqual(alice.delete(endpoint + '/' + other.split('~')[1]).status_code, 403)
            missing = endpoint + '/' + 'b' * 64 + '~123456789abc-000000009'
            self.assertEqual(alice.delete(missing).status_code, 404)
            self.assertEqual(alice.post(missing + '/restore').status_code, 404)
            self.assertTrue(all('can_manage' not in item for item in archive.list(None)))
            self.assertTrue(all('can_manage' not in json.loads(data) for key, data in storage.objects.items() if key.endswith('.json')))

    def test_team_devices_share_history_pages_and_images_without_merging_equal_ids(self):
        storage = FakeStorage()
        now = datetime.now(timezone.utc)
        entry_id = 'a' * 12 + '-000000001'
        owners = ['b' * 64, 'c' * 64]
        for i, owner in enumerate(owners):
            record = {'id': entry_id, 'saved_at': now.isoformat(), 'section': 'history',
                      'expires_at': (now + timedelta(days=7)).isoformat(), 'name': f'{i}.jpg',
                      'product_name': 'product', 'template_name': 'template', 'exported': True,
                      'username': ('zs', 'other')[i]}
            storage.put(f'{server.ARCHIVE_PREFIX}{owner}/{entry_id}.json', json.dumps(record))
            storage.put(f'{server.ARCHIVE_PREFIX}{owner}/{entry_id}.jpg', f'image-{i}')
        storage.put(f'{server.ARCHIVE_PREFIX}{owners[0]}/aaaaaaaaaaaa-000000002.json', json.dumps({
            **record, 'id': 'aaaaaaaaaaaa-000000002', 'expires_at': (now-timedelta(seconds=1)).isoformat()}))
        desktop = authenticated_client(self)
        mobile = authenticated_client(self, 'other')
        endpoint = '/api/composition-archive'
        with patch.object(server, '_oss_bucket', return_value=storage.bucket), patch.object(server, '_oss_sdk', return_value=storage.sdk):
            first = desktop.get(endpoint, params={'view': 'page', 'scope': 'team', 'limit': 1}).json()
            second = mobile.get(endpoint, params={'view': 'page', 'scope': 'team', 'limit': 1, 'cursor': first['next_cursor']}).json()
            self.assertEqual(first['total'], 2)
            refs = {r['archive_key'] for r in first['items'] + second['items']}
            self.assertEqual(refs, {f'{owner}~{entry_id}' for owner in owners})
            self.assertIsNone(second['next_cursor'])
            self.assertEqual(mobile.get(endpoint).json(), desktop.get(endpoint).json())
            self.assertEqual(mobile.get(endpoint + '/' + entry_id + '/image').status_code, 404)  # Ambiguous legacy ID.
            ref = f'{owners[0]}~{entry_id}'
            image = endpoint + '/' + ref + '/image'
            self.assertEqual(mobile.get(image).content, b'image-0')
            self.assertEqual(mobile.get(image, params={'download': True}).content, b'image-0')
            self.assertEqual(mobile.delete(endpoint + '/' + ref, headers={'origin': 'https://elsewhere.test'}).status_code, 403)
            self.assertEqual(mobile.delete(endpoint + '/' + ref).status_code, 403)
            moved = desktop.delete(endpoint + '/' + ref)
            self.assertEqual(moved.status_code, 200)
            self.assertEqual(moved.json()['item']['archive_key'], ref)
            trash = desktop.get(endpoint, params={'view': 'page', 'section': 'trash'}).json()
            self.assertEqual([r['archive_key'] for r in trash['items']], [ref])
            self.assertEqual(mobile.get(image, params={'download': True}).status_code, 404)
            restored = desktop.post(endpoint + '/' + ref + '/restore')
            self.assertEqual(restored.status_code, 200)
            self.assertEqual(restored.json()['item']['archive_key'], ref)
            self.assertEqual(mobile.get(endpoint, params={'view': 'page'}).json()['total'], 2)
            self.assertEqual(desktop.get(endpoint + '/' + owners[0] + '~aaaaaaaaaaaa-000000002/image').status_code, 404)
