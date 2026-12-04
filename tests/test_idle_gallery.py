import hashlib
import io
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from PIL import Image
from fastapi.testclient import TestClient

from food_compositor.activity import foreground_busy, foreground_work
from food_compositor.idle_gallery import IdleGallery, record_day
from food_compositor.composition_archive import CompositionArchive
from test_catalogs import FakeStorage
import server


class IdleGalleryTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)
        self.now = datetime(2026, 12, 3, 3, tzinfo=timezone.utc)
        self.records = []
        self.reads = []
        image = Image.new('RGB', (1080, 1920), '#ea8c32')
        stream = io.BytesIO()
        image.save(stream, 'JPEG', quality=95)
        self.original = stream.getvalue()
        self.gallery = self.create()

    def tearDown(self):
        self.directory.cleanup()

    def create(self, **kwargs):
        def read(reference):
            self.reads.append(reference)
            return self.original
        return IdleGallery(self.root, lambda: self.records, read, namespace='test',
                           now=lambda: self.now, busy=foreground_busy, **kwargs)

    def record(self, index=1, day='20261202', **kwargs):
        return dict(archive_key='a'*64 + f'~123456789abc-{index:09}',
                    name=f'{day}-zs-竖版-（{index}）.jpg', section='history',
                    saved_at=self.now.isoformat(), downloaded_at=self.now.isoformat(),
                    expires_at=(self.now + timedelta(days=6)).isoformat(), **kwargs)

    def test_only_exported_nonexpired_history_and_beijing_day(self):
        good = self.record()
        trash = {**self.record(2), 'section': 'trash'}
        never_exported = self.record(3, exported=False)
        expired = {**self.record(4), 'expires_at': (self.now-timedelta(seconds=1)).isoformat()}
        self.records = [good, trash, never_exported, expired, self.record(5, '20261203')]
        self.gallery.step()
        page = self.gallery.catalog()
        self.assertEqual((page['day'], page['total']), ('2026-12-02', 1))
        self.assertEqual(record_day(good), '2026-12-02')  # Downloaded today, composed yesterday.
        self.assertNotIn('archive_key', page['items'][0])
        self.assertNotIn('reference', page['items'][0])
        self.now = datetime(2026, 12, 3, 16, tzinfo=timezone.utc)  # Beijing midnight.
        self.assertEqual(self.gallery.catalog()['day'], '2026-12-03')
        self.now += timedelta(days=1)
        self.assertEqual(self.gallery.catalog()['day'], '2026-12-03')  # Empty yesterday fallback.

    def test_public_api_is_local_only_and_original_unchanged(self):
        self.records = [self.record()]
        self.gallery.step()
        token = self.gallery.catalog()['items'][0]['id']
        client = TestClient(server.app)
        with patch.object(server, 'idle_gallery', self.gallery), \
                patch.object(self.gallery, 'read_image', side_effect=AssertionError('HTTP must not read OSS')), \
                patch.object(self.gallery, 'load_records', side_effect=AssertionError('HTTP must not list OSS')):
            # The wall and shared space are both public, across devices.
            self.assertEqual(client.get('/api/idle-gallery').status_code, 200)
            response = client.get(f'/api/idle-gallery/{token}/image')
            self.assertEqual(response.content, self.original)
            preview = client.get(f'/api/idle-gallery/{token}/preview')
            with Image.open(io.BytesIO(preview.content)) as image:
                self.assertEqual(image.size, (540, 960))
            self.assertEqual(client.get('/api/idle-gallery/'+'f'*32+'/image').status_code, 404)
            self.assertEqual(client.get('/api/idle-gallery?limit=999999').status_code, 400)

    def test_version_poll_is_cached_does_not_enqueue_images_and_detects_changes(self):
        self.records = [self.record(width=1080, height=1920)]
        self.gallery.step()
        self.gallery.pending.clear()
        first = self.gallery.version()
        summary = self.gallery.catalog_summary
        with patch.object(self.gallery, 'load_records', side_effect=AssertionError('no directory reads')), \
                patch.object(self.gallery, 'read_image', side_effect=AssertionError('no image reads')), \
                patch.object(server, 'idle_gallery', self.gallery):
            client = TestClient(server.app)
            self.addCleanup(client.close)
            for _ in range(20):
                response = client.get('/api/idle-gallery/version')
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json(), first)
                self.assertLess(len(response.content), 120)
            self.assertIs(summary, self.gallery.catalog_summary)
            self.assertEqual(len(self.gallery.pending), 0)
            self.gallery.changed(self.record(2)['archive_key'], self.record(2))
            added = self.gallery.version()
            self.assertNotEqual(added, first)
            token = next(key for key, value in self.gallery.records.items() if value['reference'] == self.record(2)['archive_key'])
            self.gallery._remember_dimensions(token, 1280, 720)
            classified = self.gallery.version()
            self.assertNotEqual(classified, added)
            self.gallery.changed(self.record(2)['archive_key'], None)
            self.assertEqual(self.gallery.version(), first)
            # An unchanged fallback day still advances the reminder at Beijing midnight.
            self.now = datetime(2026, 12, 3, 16, tzinfo=timezone.utc)
            self.assertNotEqual(self.gallery.version()['version'], first['version'])
            self.assertEqual(len(self.gallery.pending), 0)

    def test_restarts_offline_without_oss_and_removes_deleted_immediately(self):
        self.records = [self.record()]
        self.gallery.step()
        token = self.gallery.catalog()['items'][0]['id']
        restarted = self.create()
        self.assertEqual(restarted.file(token, False)[0][0].read_bytes(), self.original)
        self.gallery.changed(self.records[0]['archive_key'], None)
        self.assertEqual(self.gallery.file(token, False), (None, False))
        self.assertEqual(self.create().catalog()['total'], 0)
        other = IdleGallery(self.root, lambda: [], lambda _: None, namespace='other', now=lambda: self.now)
        self.assertEqual(other.catalog()['total'], 0)

    def test_foreground_pauses_all_optional_oss_and_encoding_work(self):
        self.records = [self.record()]
        with foreground_work():
            self.assertTrue(foreground_busy())
            self.gallery.step()
            self.assertEqual(self.reads, [])
            self.assertEqual(self.gallery.records, {})
        self.assertFalse(foreground_busy())
        self.gallery.step()
        self.assertEqual(len(self.reads), 1)

    def test_todays_first_screen_is_warmed_before_midnight_without_publishing_it(self):
        self.records = [self.record(), self.record(2, '20261203')]
        self.gallery.step()
        self.gallery.step()
        self.assertEqual(len(self.reads), 2)
        today = self.gallery._normal(self.records[1])['id']
        self.assertTrue((self.root / (today + '.jpg')).is_file())
        self.assertEqual(self.gallery.file(today, False), (None, False))
        self.now = datetime(2026, 12, 3, 16, tzinfo=timezone.utc)
        self.assertEqual(self.gallery.catalog()['day'], '2026-12-03')
        self.assertEqual(self.gallery.file(today, False)[0][0].read_bytes(), self.original)

    def test_slow_refresh_cannot_resurrect_deleted_record(self):
        self.records = [self.record()]
        self.gallery.step()
        def stale():
            self.gallery.changed(self.records[0]['archive_key'], None)
            return self.records
        self.gallery.load_records = stale
        self.gallery.dirty = True
        self.gallery.step()
        self.assertEqual(self.gallery.catalog()['total'], 0)

    def test_expiry_is_enforced_without_refresh_and_failed_reads_backoff(self):
        self.records = [self.record()]
        self.gallery.read_image = lambda ref: self.reads.append(ref)
        self.gallery.step()
        self.gallery.step()
        self.assertEqual(len(self.reads), 1)
        token = self.gallery.catalog()['items'][0]['id']
        self.assertEqual(self.gallery.file(token, False), (None, True))
        self.now += timedelta(days=7)
        self.assertEqual(self.gallery.file(token, False), (None, False))

    def test_cache_budget_and_disk_guard_preserve_source(self):
        self.records = [self.record()]
        self.gallery.max_bytes = 100
        self.gallery.step()
        self.assertEqual(self.reads, [])
        self.assertEqual(list(self.root.glob('*.jpg')), [])
        self.gallery.max_bytes = 10*1024**2
        self.gallery.failed.clear()
        with patch('food_compositor.idle_gallery.ensure_space', side_effect=OSError('disk reserve')):
            with self.assertLogs('food_compositor.idle_gallery', level='WARNING'):
                self.gallery.step()
        self.assertEqual(self.reads, [])

    def test_restore_of_never_exported_trash_stays_private_until_download(self):
        storage = FakeStorage()
        archive = CompositionArchive(storage.bucket, storage.sdk, 'test/')
        path = self.root / '20261202-zs-竖版-（1）.jpg'
        path.write_bytes(self.original)
        owner, entry = 'a'*64, '123456789abc-000000001'
        info = {'product_name': 'food', 'template_name': 'poster'}
        self.assertFalse(archive.save(owner, entry, info, path, 'trash')['exported'])
        self.assertFalse(archive.restore(owner, entry)['exported'])
        self.assertTrue(archive.save(owner, entry, info, path, 'history')['exported'])

    def test_restored_picture_enters_wall_only_after_explicit_public_archive_download(self):
        storage = FakeStorage()
        archive = CompositionArchive(storage.bucket, storage.sdk, server.ARCHIVE_PREFIX)
        self.gallery.source_namespace = archive._cache_key(None)
        cookie, entry = '2'*64, '123456789abc-000000001'
        owner = hashlib.sha256(cookie.encode()).hexdigest()
        path = self.root / '20261202-zs-竖版-（1）.jpg'
        path.write_bytes(self.original)
        info = {'product_name': 'food', 'template_name': 'poster'}
        archive.save(owner, entry, info, path, 'trash', download_folder='2026-12-02-zs（1）')
        restored = archive.restore(owner, entry)
        endpoint = f'/api/composition-archive/{owner}~{entry}/image'
        client = TestClient(server.app)
        self.addCleanup(client.close)
        with patch.object(server, '_oss_bucket', return_value=storage.bucket), \
                patch.object(server, '_oss_sdk', return_value=storage.sdk):
            self.assertEqual(client.get('/api/composition-archive/invalid/image').status_code, 404)
            self.assertEqual(client.get(endpoint).content, self.original)
            # Warming a public display copy is never a user export.
            self.assertEqual(server._idle_gallery_image(f'{owner}~{entry}'), self.original)
            self.assertFalse(archive.get(owner, entry)['exported'])
            self.assertEqual(self.gallery.catalog()['total'], 0)
            response = client.get(endpoint, params={'download': True})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.content, self.original)
            self.assertIn('attachment;', response.headers['content-disposition'])
            exported = archive.get(owner, entry)
            self.assertTrue(exported['exported'])
            for field in ('expires_at', 'saved_at', 'name', 'download_folder'):
                self.assertEqual(exported[field], restored[field])
            self.assertEqual(self.gallery.catalog()['total'], 1)
            self.assertEqual(client.get(endpoint, params={'download': True}).status_code, 200)
            self.assertEqual(archive.get(owner, entry), exported)

    def test_missing_restored_image_is_not_marked_as_exported(self):
        storage = FakeStorage()
        archive = CompositionArchive(storage.bucket, storage.sdk, server.ARCHIVE_PREFIX)
        cookie, entry = '3'*64, '123456789abc-000000001'
        owner = hashlib.sha256(cookie.encode()).hexdigest()
        path = self.root / '20261202-zs-竖版-（1）.jpg'
        path.write_bytes(self.original)
        archive.save(owner, entry, {'product_name': 'food', 'template_name': 'poster'}, path, 'trash')
        archive.restore(owner, entry)
        storage.objects.pop(f'{server.ARCHIVE_PREFIX}{owner}/{entry}.jpg')
        client = TestClient(server.app)
        self.addCleanup(client.close)
        client.cookies.set(server.WORKSPACE_COOKIE, cookie)
        with patch.object(server, '_oss_bucket', return_value=storage.bucket), \
                patch.object(server, '_oss_sdk', return_value=storage.sdk):
            response = client.get(f'/api/composition-archive/{entry}/image', params={'download': True})
        self.assertEqual(response.status_code, 404)
        self.assertFalse(archive.get(owner, entry)['exported'])

    def test_orientation_catalog_uses_dimensions_not_names_and_paginates_each_group(self):
        self.records = [self.record(1, width=1280, height=720), self.record(2, width=1080, height=1920),
                        self.record(3, width=700, height=700), self.record(4),
                        self.record(5, width=1920, height=1080), self.record(6, width=720, height=1280)]
        # All names say portrait, but only actual dimensions determine the group.
        self.gallery.records = {r['id']: r for r in map(self.gallery._normal, self.records)}
        all_items = self.gallery.catalog()
        horizontal = self.gallery.catalog(limit=2, orientation='landscape')
        rest = self.gallery.catalog(offset=2, limit=2, orientation='landscape')
        self.assertEqual(horizontal['orientations'], {'landscape': 3, 'portrait': 2, 'unknown': 1})
        self.assertEqual((horizontal['day_total'], horizontal['total'], horizontal['next_offset']), (6, 3, 2))
        self.assertEqual(len(rest['items']), 1)
        self.assertIsNone(rest['next_offset'])
        self.assertTrue(all(r['width'] >= r['height'] and r['orientation'] == 'landscape'
                            for r in horizontal['items'] + rest['items']))
        vertical = self.gallery.catalog(orientation='portrait')
        self.assertEqual(vertical['total'], 2)
        self.assertTrue(all(r['width'] < r['height'] for r in vertical['items']))
        self.assertEqual(all_items['version'], vertical['version'])
        client = TestClient(server.app)
        with patch.object(server, 'idle_gallery', self.gallery), \
                patch.object(self.gallery, 'read_image', side_effect=AssertionError('no OSS')), \
                patch('food_compositor.idle_gallery.Image.open', side_effect=AssertionError('no HTTP file scan')):
            response = client.get('/api/idle-gallery?orientation=portrait').json()
            self.assertEqual(response['total'], 2)
            self.assertEqual(client.get('/api/idle-gallery?orientation=diagonal').status_code, 400)
        self.gallery.changed(self.records[1]['archive_key'], None)
        self.assertEqual(self.gallery.catalog(orientation='portrait')['total'], 1)

    def test_learned_dimensions_survive_restarts_refreshes_and_record_updates(self):
        self.records = [self.record()]
        self.gallery.step()
        page = self.gallery.catalog(orientation='portrait')
        self.assertEqual(page['total'], 1)
        self.assertEqual((page['items'][0]['width'], page['items'][0]['height']), (1080, 1920))
        restarted = self.create()
        self.assertEqual(restarted.catalog(orientation='portrait')['total'], 1)
        # Source OSS metadata has no dimensions; normal refresh must retain the
        # learned local metadata instead of dropping its orientation every minute.
        restarted.step()
        self.assertEqual(restarted.catalog(orientation='portrait')['total'], 1)
        restarted.changed(self.records[0]['archive_key'], self.records[0])
        self.assertEqual(self.create().catalog(orientation='portrait')['total'], 1)
        self.assertEqual(restarted.catalog()['version'], page['version'])

    def test_legacy_cache_is_classified_offline_in_idle_bounded_steps_and_honors_exif(self):
        self.records = [self.record(i) for i in range(1, 27)]
        self.gallery.records = {r['id']: r for r in map(self.gallery._normal, self.records)}
        stream = io.BytesIO()
        image = Image.new('RGB', (1280, 720), 'blue')
        exif = Image.Exif()
        exif[274] = 6  # Displayed as a portrait despite encoded landscape pixels.
        image.save(stream, 'JPEG', exif=exif)
        for token in self.gallery.records:
            (self.root / (token + '.jpg')).write_bytes(stream.getvalue())
        self.gallery._save()
        restarted = self.create()
        before = restarted.catalog()
        with patch.object(restarted, 'load_records', side_effect=AssertionError('offline')), \
                patch.object(restarted, 'read_image', side_effect=AssertionError('offline')):
            with foreground_work():
                restarted.step()
                self.assertEqual(restarted.catalog()['orientations']['unknown'], 26)
            restarted.step()
            first = restarted.catalog(orientation='portrait')
            self.assertEqual(first['total'], 24)
            self.assertEqual(first['orientations']['unknown'], 2)
            self.assertEqual((first['items'][0]['width'], first['items'][0]['height']), (720, 1280))
            self.assertEqual(first['version'], before['version'])
            restarted.step()
            self.assertEqual(restarted.catalog(orientation='portrait')['total'], 26)
        self.assertEqual(self.create().catalog(orientation='portrait')['total'], 26)

    def test_dimension_recovery_prioritizes_displayed_day_before_standby_and_older_days(self):
        self.records = ([self.record(i, '20261203') for i in range(1, 28)]
                        + [self.record(28, '20261201'), self.record(29)])
        self.gallery.records = {r['id']: r for r in map(self.gallery._normal, self.records)}
        for token in self.gallery.records:
            (self.root / (token + '.jpg')).write_bytes(self.original)
        self.gallery._save()
        restarted = self.create()
        restarted.step()
        self.assertEqual(restarted.catalog(orientation='portrait')['total'], 1)
        old_token = restarted._normal(self.records[27])['id']
        self.assertNotIn('width', restarted.records[old_token])
        self.now = datetime(2026, 12, 3, 16, tzinfo=timezone.utc)
        before = restarted.catalog()
        self.assertEqual(before['day'], '2026-12-03')
        self.assertGreater(before['orientations']['unknown'], 0)
        restarted.step()
        self.assertEqual(restarted.catalog(orientation='portrait')['total'], 27)

    def test_large_local_recovery_yields_to_refresh_and_resumes_after_offline_failure(self):
        self.records = [self.record(i) for i in range(1, 101)]
        self.gallery.records = {r['id']: r for r in map(self.gallery._normal, self.records)}
        for token in self.gallery.records:
            (self.root / (token + '.jpg')).write_bytes(self.original)
        self.gallery._save()
        restarted = self.create()
        with patch.object(restarted, 'load_records', side_effect=OSError('offline')) as refresh, \
                patch.object(restarted, 'read_image', side_effect=AssertionError('use cached images first')):
            restarted.step()
            restarted.step()
            self.assertEqual(refresh.call_count, 0)
            self.assertEqual(restarted.catalog(orientation='portrait')['total'], 48)
            with self.assertLogs('food_compositor.idle_gallery', level='WARNING'):
                restarted.step()
            self.assertEqual(refresh.call_count, 1)
            restarted.step()
            self.assertEqual(restarted.catalog(orientation='portrait')['total'], 72)
            self.assertEqual(refresh.call_count, 1)
            restarted.load_records = lambda: self.records
            restarted.dirty = True
            restarted.step()
            restarted.step()  # A due successful refresh also retains discoveries.
            self.assertFalse(restarted.dirty)
            self.assertEqual(restarted.catalog(orientation='portrait')['total'], 96)

    def test_every_template_is_represented_before_second_and_third_products(self):
        # Same template contents across owners/batches and renamed files group
        # together. Same filenames with different source contents stay separate.
        self.records = [self.record(t * 10 + p, template_fingerprint=f'{t:064x}',
                                    product_fingerprint=f'{p:064x}', template_name='same.png',
                                    product_name='renamed.png', width=1280, height=720)
                        for t in range(1, 8) for p in range(1, 6)]
        duplicate = {**self.records[0], 'archive_key': 'b'*64+'~abcdef123456-000000001',
                     'template_name': 'renamed-template.png'}
        self.records.append(duplicate)
        self.gallery.max_bytes = 100
        self.gallery.step()
        expected = {f'{t:064x}' for t in range(1, 8)}
        all_items = []
        offset = 0
        while True:
            page = self.gallery.catalog(offset, 5, orientation='landscape')
            self.assertEqual((page['source_total'], page['template_total'], page['total']), (36, 7, 21))
            all_items.extend(page['items'])
            if page['next_offset'] is None:
                break
            offset = page['next_offset']
        chosen = [self.gallery.records[item['id']] for item in all_items]
        self.assertEqual({r['template_fingerprint'] for r in chosen[:7]}, expected)
        for template in expected:
            products = [r['product_fingerprint'] for r in chosen if r['template_fingerprint'] == template]
            self.assertEqual(len(products), 3)
            self.assertEqual(len(set(products)), 3)

    def test_legacy_same_named_templates_in_separate_slots_and_batches_are_not_lost(self):
        self.records = [self.record(i, template_name='poster.png', product_name=f'food-{i}', template_index=t)
                        for i, t in ((1, 1), (2, 1), (3, 2), (4, 2))]
        self.records += [{**self.record(5, template_name='poster.png', product_name='food', template_index=1),
                          'archive_key': 'b'*64+'~abcdef123456-000000001'}]
        self.gallery.step()
        self.assertEqual((self.gallery.catalog()['template_total'], self.gallery.catalog()['total']), (3, 5))

    def test_full_photo_cache_does_not_block_all_template_orientation_discovery(self):
        self.records = [self.record(t * 10 + p, template_index=t, product_index=p)
                        for t in range(1, 41) for p in range(1, 5)]
        calls = []
        self.gallery.read_dimensions = lambda r: calls.append(r['id']) or ((1280, 720) if r['template_index'] % 2 else (1080, 1920))
        self.gallery.max_bytes = 100
        for _ in range(20):
            self.gallery.step()
        page = self.gallery.catalog()
        self.assertEqual((page['source_total'], page['template_total'], page['total']), (160, 40, 120))
        self.assertEqual(page['orientations'], {'landscape': 60, 'portrait': 60, 'unknown': 0})
        self.assertEqual(len(calls), 120)
        self.assertEqual(self.reads, [])  # No full-image reads or cache budget increase.
        self.assertEqual(list(self.root.glob('*.jpg')), [])
        self.gallery._save()
        restarted = self.create()
        self.assertEqual(restarted.catalog()['orientations'], page['orientations'])

    def test_header_discovery_pauses_for_composition_and_recovers_after_one_bad_file(self):
        self.records = [self.record(1), self.record(2)]
        self.gallery.max_bytes = 100
        calls = []
        def header(record):
            calls.append(record['id'])
            if record['reference'].endswith('000000001'):
                raise RuntimeError('OSS unavailable for one header')
            return (1280, 720)
        self.gallery.read_dimensions = header
        with foreground_work():
            self.gallery.step()
        self.assertEqual(calls, [])
        self.gallery.step()
        self.assertEqual(self.gallery.catalog()['orientations'], {'landscape': 1, 'portrait': 0, 'unknown': 1})
        self.gallery.step()
        self.assertEqual(len(calls), 2)  # Bad headers back off without starving other templates.

    def test_today_fallback_does_not_warm_extra_unpublished_samples(self):
        self.records = [self.record(p, '20261203', template_index=1, product_index=p) for p in range(1, 9)]
        for _ in range(8):
            self.gallery.step()
        page = self.gallery.catalog()
        self.assertEqual((page['day'], page['total'], page['template_total']), ('2026-12-03', 3, 1))
        self.assertEqual(len(self.reads), 3)


if __name__ == '__main__':
    unittest.main()
