from __future__ import annotations

import gzip
import io
import json
import os
import sqlite3
import tempfile
import unittest
from contextlib import closing, redirect_stdout
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import server
from food_compositor import db_backup, oss_rest
from food_compositor.composition_archive import RETENTION
from food_compositor.db_backup import DailyBackupScheduler, backup_sqlite_to_gzip, run_db_backup
from food_compositor.storage_guard import StorageFull

PREFIX = 'picture-workflow/backups/db/'
NOW = datetime(2026, 12, 24, 16, 30, 45, tzinfo=timezone.utc)


class MemoryBucket:
    def __init__(self):
        self.objects = {}
        self.sdk = SimpleNamespace(ObjectIteratorV2=self.list_objects, exceptions=oss_rest.exceptions)

    def put_object_from_file(self, key, path):
        self.objects[key] = Path(path).read_bytes()

    def get_object(self, key):
        return io.BytesIO(self.objects[key])

    def list_objects(self, bucket, prefix):
        return [SimpleNamespace(key=key) for key in self.objects if key.startswith(prefix)]

    def delete_object(self, key):
        del self.objects[key]


class DatabaseBackupTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.bucket = MemoryBucket()
        self.paths = {name: self.root / (name + '.sqlite3') for name in ('studio', 'accounts')}
        for name, path in self.paths.items():
            with closing(sqlite3.connect(path)) as database, database:
                database.execute('CREATE TABLE data (value TEXT)')
                database.execute('INSERT INTO data VALUES (?)', (name,))
        self.state = self.root / 'db-backup-state.json'
        naming_path = patch.object(server.naming_store, 'path', self.root / 'naming.sqlite3')
        naming_path.start()
        self.addCleanup(naming_path.stop)
        env = patch.dict(os.environ, {'DB_BACKUP_RETENTION_DAYS': '30', 'OSS_DB_BACKUP_PREFIX': PREFIX})
        env.start()
        self.addCleanup(env.stop)

    def assert_backup(self, content, rows):
        restored = self.root / 'restore.sqlite3'
        restored.write_bytes(gzip.decompress(content))
        with closing(sqlite3.connect(restored)) as db:
            self.assertEqual(db.execute('PRAGMA quick_check').fetchall(), [('ok',)])
            self.assertEqual(db.execute('SELECT value FROM data ORDER BY rowid').fetchall(), [(row,) for row in rows])
        restored.unlink()

    def test_wal_snapshot_contains_commits_but_not_pending_writes(self):
        source = self.root / '中文 #100% & test.sqlite3'
        output = self.root / 'out' / 'copy.sqlite3.gz'
        self.assertEqual(backup_sqlite_to_gzip(source, output), 0)
        self.assertFalse(source.exists())
        self.assertFalse(output.exists())
        with closing(sqlite3.connect(source)) as writer:
            self.assertEqual(writer.execute('PRAGMA journal_mode=WAL').fetchone(), ('wal',))
            writer.execute('PRAGMA wal_autocheckpoint=0')
            writer.execute('CREATE TABLE data(value TEXT)')
            writer.execute("INSERT INTO data VALUES ('committed')")
            writer.commit()
            writer.execute("INSERT INTO data VALUES ('not committed')")
            self.assertGreater(Path(str(source) + '-wal').stat().st_size, 0)
            self.assertEqual(backup_sqlite_to_gzip(source, output), output.stat().st_size)
            self.assert_backup(output.read_bytes(), ['committed'])
            self.assertTrue(writer.in_transaction)
            writer.commit()
            self.assertEqual(writer.execute('SELECT count(*) FROM data').fetchone(), (2,))
        self.assertEqual(list(output.parent.iterdir()), [output])

    def test_source_and_previous_backup_are_safe_on_invalid_destination_or_low_disk(self):
        source = self.paths['accounts']
        with self.assertRaises(ValueError):
            backup_sqlite_to_gzip(source, source)
        destination = self.root / 'backup.gz'
        destination.write_bytes(b'previous')
        with patch.object(db_backup, 'ensure_space', side_effect=StorageFull), self.assertRaises(StorageFull):
            backup_sqlite_to_gzip(source, destination)
        self.assertEqual(destination.read_bytes(), b'previous')
        with closing(sqlite3.connect(source)) as db:
            self.assertEqual(db.execute('SELECT value FROM data').fetchone(), ('accounts',))

    def test_settings_and_prefix_are_bounded(self):
        del os.environ['OSS_DB_BACKUP_PREFIX'], os.environ['DB_BACKUP_RETENTION_DAYS']
        self.assertEqual(db_backup.default_backup_prefix(), PREFIX)
        self.assertEqual(db_backup.default_backup_retention_days(), 30)
        for value, expected in [('1', 1), (' 7 ', 7), ('-1', 1), ('366', 365), ('bad', 30)]:
            os.environ['DB_BACKUP_RETENTION_DAYS'] = value
            self.assertEqual(db_backup.default_backup_retention_days(), expected)
        for value, expected in [(' /custom/db// ', 'custom/db/'), ('///', PREFIX), ('', PREFIX)]:
            os.environ['OSS_DB_BACKUP_PREFIX'] = value
            self.assertEqual(db_backup.default_backup_prefix(), expected)

    def test_upload_restore_and_conservative_rotation(self):
        expired = [PREFIX + '20261125-003044-studio.sqlite3.gz', PREFIX + '20260201-102030-accounts.sqlite3.gz']
        retained = [PREFIX + '20261125-003045-studio.sqlite3.gz', PREFIX + '20261205-102030-accounts.sqlite3.gz',
                    PREFIX + '20260101-000000-other.sqlite3.gz', PREFIX + '20260231-000000-studio.sqlite3.gz',
                    PREFIX + 'subdir/20260101-000000-studio.sqlite3.gz', PREFIX + 'notes.txt',
                    'other/20260101-000000-accounts.sqlite3.gz']
        self.bucket.objects.update(dict.fromkeys(expired + retained, b'old'))
        report = run_db_backup(self.bucket, self.bucket.sdk, self.paths, now=NOW)
        uploaded = [PREFIX + f'20261225-003045-{name}.sqlite3.gz' for name in self.paths]
        self.assertEqual(report, {'uploaded': uploaded, 'deleted': expired, 'skipped': []})
        self.assertEqual(set(self.bucket.objects), set(retained + uploaded))
        for key, name in zip(uploaded, self.paths):
            self.assert_backup(self.bucket.objects[key], [name])

    def test_missing_source_preserves_its_last_backup_even_when_expired(self):
        self.paths['accounts'].unlink()
        old = 'custom/20261001-101010-accounts.sqlite3.gz'
        last = 'custom/20261101-101010-accounts.sqlite3.gz'
        self.bucket.objects.update({old: b'old', last: b'last'})
        report = run_db_backup(self.bucket, self.bucket.sdk, self.paths, prefix='custom', now=NOW, retention_days=1)
        self.assertEqual(report['skipped'], ['accounts'])
        self.assertEqual(report['deleted'], [old])
        self.assertEqual(self.bucket.objects[last], b'last')
        self.assertEqual(report['uploaded'], ['custom/20261225-003045-studio.sqlite3.gz'])

    def test_scheduler_tracks_beijing_days_across_restarts_and_supports_force(self):
        first = DailyBackupScheduler(self.state)
        args = self.bucket, self.bucket.sdk, self.paths
        before = NOW - timedelta(hours=1)
        with patch.object(db_backup, 'run_db_backup', wraps=run_db_backup) as backup:
            self.assertEqual(len(first.maybe_run(*args, now=before)['uploaded']), 2)
            self.assertIsNone(first.maybe_run(*args, now=before + timedelta(minutes=1)))
            after_restart = DailyBackupScheduler(self.state)
            self.assertIsNone(after_restart.maybe_run(*args, now=before))
            self.assertEqual(backup.call_count, 1)
            after_restart.maybe_run(*args, now=NOW)
            self.assertEqual(backup.call_count, 2)
            self.assertEqual(json.loads(self.state.read_text(encoding='utf-8'))['date'], '2026-12-25')
            after_restart.maybe_run(*args, now=NOW, force=True)
            self.assertEqual(backup.call_count, 3)

    def test_corrupt_db_or_incomplete_listing_does_not_mark_day_successful(self):
        scheduler = DailyBackupScheduler(self.state)
        args = self.bucket, self.bucket.sdk, self.paths
        good = self.paths['studio'].read_bytes()
        self.paths['studio'].write_bytes(b'invalid database' * 100)
        with self.assertLogs(db_backup.LOGGER, level='WARNING'):
            result = scheduler.maybe_run(*args, now=NOW)
        self.assertEqual(result['skipped'], ['studio'])
        self.assertEqual(result['uploaded'], [PREFIX + '20261225-003045-accounts.sqlite3.gz'])
        self.assertFalse(self.state.exists())
        self.paths['studio'].write_bytes(good)
        old = PREFIX + '20261001-111111-studio.sqlite3.gz'
        self.bucket.objects[old] = b'old'
        def interrupted(bucket, prefix):
            yield from self.bucket.list_objects(bucket, prefix)
            raise OSError('listing interrupted')
        with patch.object(self.bucket.sdk, 'ObjectIteratorV2', interrupted), self.assertLogs(db_backup.LOGGER, level='WARNING'):
            self.assertIsNone(scheduler.maybe_run(*args, now=NOW))
        self.assertFalse(self.state.exists())
        self.assertIn(old, self.bucket.objects)
        with patch.object(self.bucket, 'put_object_from_file', side_effect=OSError), self.assertLogs(db_backup.LOGGER, level='WARNING'):
            self.assertEqual(scheduler.maybe_run(*args, now=NOW)['uploaded'], [])
        self.assertFalse(self.state.exists())
        self.assertEqual(len(scheduler.maybe_run(*args, now=NOW)['uploaded']), 2)
        self.assertTrue(self.state.is_file())

    def test_manual_entry_point_forces_a_backup_and_prints_json(self):
        scheduler = DailyBackupScheduler(self.state)
        scheduler.maybe_run(self.bucket, self.bucket.sdk, self.paths)
        self.bucket.objects.clear()
        output = io.StringIO()
        with patch.object(server, '_oss_bucket', return_value=self.bucket), patch.object(server, '_oss_sdk', return_value=self.bucket.sdk), \
                patch.object(server.studio_store, 'db_path', self.paths['studio']), patch.object(server.account_store, 'path', self.paths['accounts']), \
                patch.object(db_backup, 'DailyBackupScheduler', return_value=scheduler), redirect_stdout(output):
            self.assertEqual(db_backup.main(), 0)
        result = json.loads(output.getvalue())
        self.assertEqual(len(result['uploaded']), 2)
        self.assertEqual(result['skipped'], ['naming'])
        self.assertEqual(set(result['uploaded']), set(self.bucket.objects))

    def test_cleanup_tick_backs_up_three_stores_and_preserves_seven_day_history(self):
        server.naming_store.list_rules()
        now = datetime.now(timezone.utc)
        keys = []
        for age in (3, 8):
            entry = f'123456789abc-{age:09d}'
            key = server.ARCHIVE_PREFIX + 'e' * 64 + '/' + entry
            keys.append(key)
            saved = now - timedelta(days=age)
            self.bucket.objects[key + '.jpg'] = b'image'
            self.bucket.objects[key + '.json'] = json.dumps({
                'id': entry, 'section': 'history', 'saved_at': saved.isoformat(), 'expires_at': (saved + RETENTION).isoformat(),
            }).encode()
        with patch.dict(os.environ, {'OSS_BUCKET': 'test'}), patch.object(server, 'BATCH_ROOT', self.root), \
                patch.object(server, '_oss_bucket', return_value=self.bucket), patch.object(server, '_oss_sdk', return_value=self.bucket.sdk), \
                patch.object(server.studio_jobs, 'purge'), patch.object(server.studio_store, 'db_path', self.paths['studio']), \
                patch.object(server.account_store, 'path', self.paths['accounts']), \
                patch.object(server, '_db_backup_scheduler', DailyBackupScheduler(self.state)):
            server._purge_composition_storage()
        for extension in ('.jpg', '.json'):
            self.assertIn(keys[0] + extension, self.bucket.objects)
            self.assertNotIn(keys[1] + extension, self.bucket.objects)
        backups = [key for key in self.bucket.objects if key.startswith(PREFIX)]
        self.assertEqual(len(backups), 3)
        self.assertTrue(any(key.endswith('-naming.sqlite3.gz') for key in backups))
        self.assertTrue(self.state.is_file())


class BatchRetentionTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        for fixture in (patch.object(server, 'BATCH_ROOT', self.root), patch.object(server.studio_jobs, 'purge'),
                        patch.object(server, '_OSS_BUCKET', None), patch.dict(os.environ, {'OSS_BUCKET': ''})):
            fixture.start()
            self.addCleanup(fixture.stop)
        os.environ.pop('COMPOSITION_LOCAL_RETENTION_HOURS', None)

    def batch(self, index, age, status=None):
        directory = self.root / f'{index:012x}'
        directory.mkdir()
        timestamp = datetime.now(timezone.utc) - timedelta(hours=age)
        if status:
            payload = {'status': status, 'created_at': timestamp.isoformat()}
            if status == 'done':
                payload.update(created_at=(timestamp - timedelta(days=3)).isoformat(), finished_at=timestamp.isoformat())
            server._write_batch_status(directory, payload)
        os.utime(directory, (timestamp.timestamp(), timestamp.timestamp()))
        return directory

    def test_batch_retention_keeps_recent_active_and_unrelated_files(self):
        self.assertEqual(server._local_batch_retention(), timedelta(hours=48))
        self.assertEqual(RETENTION, timedelta(days=7))
        expired = [self.batch(i, 49, state) for i, state in enumerate(('done', 'failed', 'cancelled', None))]
        kept = [self.batch(10, 10, 'done'), self.batch(11, 10), self.batch(12, 100, 'processing'),
                self.batch(13, 100, 'queued'), self.batch(14, 100, 'uploading'), self.batch(15, 100, 'cancelling')]
        (kept[4] / 'upload.claimed').touch()
        invalid = self.root / 'not-a-batch'
        invalid.mkdir()
        os.utime(invalid, (1, 1))
        for name in ('download-folders.sqlite3', 'abcdef123456'):
            path = self.root / name
            path.write_bytes(b'keep')
            os.utime(path, (1, 1))
            kept.append(path)
        with patch.object(server, '_db_backup_scheduler') as scheduler, self.assertLogs(server.LOGGER, level='WARNING'):
            server._purge_composition_storage()
            scheduler.maybe_run.assert_not_called()
        self.assertFalse(any(path.exists() for path in expired))
        self.assertTrue(all(path.exists() for path in kept + [invalid]))
        with patch.dict(os.environ, {'COMPOSITION_LOCAL_RETENTION_HOURS': ' 8 '}):
            server._purge_composition_storage()
        self.assertFalse(kept[0].exists())
        self.assertFalse(kept[1].exists())
        for raw, hours in [('0', 2), ('abc', 48), ('72', 72)]:
            with patch.dict(os.environ, {'COMPOSITION_LOCAL_RETENTION_HOURS': raw}):
                self.assertEqual(server._local_batch_retention(), timedelta(hours=hours))

    def test_cleanup_and_backups_are_independent_when_oss_fails(self):
        old = self.batch(1, 49, 'done')
        bucket = MemoryBucket()
        with patch.object(server, '_OSS_BUCKET', bucket), patch.object(server, '_oss_sdk', return_value=bucket.sdk), \
                patch.object(server, '_composition_archive') as archive, patch.object(server, '_db_backup_scheduler') as scheduler:
            scheduler.maybe_run.side_effect = OSError('offline')
            with self.assertLogs(server.LOGGER, level='WARNING'):
                server._purge_composition_storage()
            self.assertFalse(old.exists())
            archive.return_value.__enter__.return_value.purge_expired.assert_called_once_with()
            scheduler.maybe_run.assert_called_once_with(bucket, bucket.sdk, {
                'studio': server.studio_store.db_path, 'accounts': server.account_store.path, 'naming': server.naming_store.path,
            })
            archive.side_effect = OSError('offline')
            scheduler.maybe_run.side_effect = None
            with self.assertLogs(server.LOGGER, level='WARNING'):
                server._purge_composition_storage()
            self.assertEqual(scheduler.maybe_run.call_count, 2)
