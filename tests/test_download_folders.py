import sqlite3
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import patch

from food_compositor.download_folders import allocate_download_folder


class DownloadFolderTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.path = self.root / 'download-folders.sqlite3'
        self.day = date(2026, 11, 23)

    def test_wal_schema_cache_and_day_index_for_guest_sequence_and_cleanup(self):
        first = allocate_download_folder(self.root, 'guest', 'one', self.day)
        index = 'idx_download_folders_day_owner_seq'
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute('PRAGMA journal_mode').fetchone()[0], 'wal')
            db.execute(f'DROP INDEX {index}')
            db.execute('PRAGMA journal_mode = DELETE')

        # A legacy database without the index must preserve previously allocated names.
        self.assertEqual(allocate_download_folder(self.root, 'guest', 'one', self.day), first)
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute('PRAGMA journal_mode').fetchone()[0], 'wal')
            columns = [row[2] for row in db.execute(f'PRAGMA index_info({index})')]
            self.assertEqual(columns, ['day', 'owner', 'sequence'])
            for query in (
                "SELECT MAX(sequence) FROM download_folders WHERE day = ? AND owner NOT LIKE 'account:%'",
                "DELETE FROM download_folders WHERE day < ?",
            ):
                plan = db.execute('EXPLAIN QUERY PLAN ' + query, (self.day.isoformat(),)).fetchall()
                self.assertTrue(any(index in row[3] and 'SEARCH' in row[3] for row in plan), plan)

        statements = []

        def connect(*args, **kwargs):
            db = sqlite3.Connection(*args, **kwargs)
            db.set_trace_callback(statements.append)
            return db

        with patch('sqlite3.connect', connect):
            self.assertEqual(allocate_download_folder(self.root, 'other', 'two', self.day), '2026-11-23（2）')
        self.assertFalse(any('CREATE' in sql for sql in statements))
        self.assertEqual(statements.count('BEGIN IMMEDIATE'), 1)
        self.assertIn('PRAGMA busy_timeout = 5000', statements)
        self.assertIn('PRAGMA synchronous = NORMAL', statements)

    def test_concurrent_guest_allocations_are_contiguous_and_retries_are_idempotent(self):
        start = threading.Barrier(8)

        def allocate(i):
            start.wait(timeout=5)
            return allocate_download_folder(self.root, f'guest-{i % 3}', str(i), self.day)

        with ThreadPoolExecutor(max_workers=8) as pool:
            names = list(pool.map(allocate, [i // 2 for i in range(48)]))
        self.assertEqual(names[::2], names[1::2])
        self.assertEqual(set(names), {f'2026-11-23（{i}）' for i in range(1, 25)})
        self.assertEqual(allocate_download_folder(self.root, 'guest-0', '0', self.day + timedelta(days=1)), names[0])

    def test_account_sequence_is_independent_and_cleanup_keeps_eight_day_boundary(self):
        for name in ('alice', 'bob'):
            self.assertEqual(allocate_download_folder(self.root, 'guest', 'one', self.day, name),
                             f'2026-11-23-{name}（1）')
        self.assertEqual(allocate_download_folder(self.root, 'guest', 'one', self.day), '2026-11-23（1）')
        for days, remaining in ((8, 3), (9, 0)):
            allocate_download_folder(self.root, 'guest', str(days), self.day + timedelta(days=days))
            with closing(sqlite3.connect(self.path)) as db:
                count = db.execute('SELECT COUNT(*) FROM download_folders WHERE day = ?', (self.day.isoformat(),))
                self.assertEqual(count.fetchone()[0], remaining)
