import hashlib
import io
import json
import tempfile
import unittest
from collections import Counter
from concurrent.futures import Future
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

from PIL import Image

import server
from food_compositor.composition_archive import CompositionArchive
from test_catalogs import FakeStorage


class ArchiveMetadataTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def test_source_identity_survives_renaming_and_hashes_once_per_input(self):
        batch = self.root / '123456789abc'
        work, outputs = batch / 'work', batch / 'outputs'
        work.mkdir(parents=True)
        outputs.mkdir()
        templates = [dict(index=i, work=f'template-{i}.png', name=name)
                     for i, name in enumerate(('same', 'renamed', 'same'), 1)]
        products = [dict(index=i, work=f'product-{i}.png', name=name)
                    for i, name in enumerate(('meal', 'other', 'renamed meal'), 1)]
        for entry, color in zip(templates + products, ['red', 'red', 'blue', 'green', 'yellow', 'green']):
            Image.new('RGB', (16, 16), color).save(work / entry['work'])
        expected = {entry['work']: hashlib.sha256((work / entry['work']).read_bytes()).hexdigest()
                    for entry in templates + products}
        (work / 'manifest.json').write_text(json.dumps({'templates': templates, 'items': products}), encoding='utf-8')
        server._write_batch_status(batch, {'status': 'queued', 'total': 9, 'done': 0, 'images': [], 'skipped': [],
                                          'created_at': datetime.now(timezone.utc).isoformat()})
        original_open = Path.open
        reads = Counter()
        def tracked_open(path, mode='r', *args, **kwargs):
            if path.parent == work and mode == 'rb':
                reads[path.name] += 1
            return original_open(path, mode, *args, **kwargs)
        def compose(product, template, output, **kwargs):
            Image.new('RGB', (16, 8), 'red').save(output)
        def submit(function, *args, **kwargs):
            result = Future()
            result.set_result(function(*args))
            return result
        with patch.object(server, 'BATCH_ROOT', self.root), patch.object(server, 'worker_count', return_value=1), \
                patch.object(server, 'compose', side_effect=compose), patch.object(server, 'submit_composition', side_effect=submit), \
                patch.object(Path, 'open', tracked_open):
            server._run_batch_composition(batch.name, 'overlay', '16x8', .78, True, 100)
        state = server._read_batch_status(batch)
        self.assertEqual(state['status'], 'done', state.get('error'))
        self.assertEqual(reads, Counter({name: 1 for name in expected}))
        self.assertEqual([(x['template_index'], x['product_index']) for x in state['images']],
                         [(t, p) for t in range(1, 4) for p in range(1, 4)])
        for image in state['images'] + state['previews']:
            self.assertEqual(image['template_fingerprint'], expected[f"template-{image['template_index']}.png"])
            self.assertEqual(image['product_fingerprint'], expected[f"product-{image['product_index']}.png"])
        self.assertEqual(state['images'][0]['template_fingerprint'], state['images'][3]['template_fingerprint'])
        self.assertNotEqual(state['images'][0]['template_fingerprint'], state['images'][6]['template_fingerprint'])
        self.assertEqual(state['images'][0]['product_fingerprint'], state['images'][2]['product_fingerprint'])

    def test_archive_adds_dimensions_and_identity_without_reencoding_or_renewing(self):
        storage = FakeStorage()
        archive = CompositionArchive(storage.bucket, storage.sdk, 'test/')
        owner, entry = 'a' * 64, '123456789abc-000000001'
        path = self.root / '20261203-test.jpg'
        exif = Image.Exif()
        exif[274] = 6
        Image.new('RGB', (48, 20), 'red').save(path, exif=exif)
        original = path.read_bytes()
        metadata = {'product_name': 'meal', 'template_name': 'poster', 'template_index': 2, 'product_index': 3,
                    'template_fingerprint': 'b' * 64, 'product_fingerprint': 'c' * 64}
        record = archive.save(owner, entry, metadata, path, 'history', download_folder='2026-12-03-zs（1）')
        self.assertEqual((record['width'], record['height']), (20, 48))
        for field in metadata:
            self.assertEqual(record[field], metadata[field])
        key = f'test/{owner}/{entry}'
        self.assertEqual(storage.objects[key + '.jpg'], original)
        self.assertEqual(path.read_bytes(), original)
        for field in ('width', 'height', 'template_fingerprint', 'product_fingerprint', 'template_index', 'product_index'):
            record.pop(field)
        archive._write(key, record)
        repeated = archive.save(owner, entry, metadata, path, 'history')
        for field in ('expires_at', 'saved_at', 'downloaded_at', 'name', 'download_folder'):
            self.assertEqual(repeated[field], record[field])
        self.assertEqual(repeated['template_fingerprint'], metadata['template_fingerprint'])
        self.assertEqual((repeated['width'], repeated['height']), (20, 48))
        self.assertEqual(archive.save(owner, entry, metadata, path, 'history'), repeated)

    def test_dimension_reader_is_bounded_read_only_and_closes_response(self):
        storage = FakeStorage()
        archive = CompositionArchive(storage.bucket, storage.sdk, 'test/')
        exif = Image.Exif()
        exif[274] = 6
        stream = io.BytesIO()
        Image.new('RGB', (1200, 700), 'orange').save(stream, 'JPEG', exif=exif)
        original = stream.getvalue() + b'ignored trailer' * 100000
        reads = []
        class Source(io.BytesIO):
            def read(self, size=-1):
                self.assert_bounded(size)
                data = super().read(size)
                reads.append(len(data))
                return data
            @staticmethod
            def assert_bounded(size):
                if not 0 <= size <= 16 * 1024:
                    raise AssertionError('Unbounded source read')
        source = Source(original)
        with patch.object(storage.bucket, 'get_object', return_value=source) as request, \
                patch.object(archive, '_read', side_effect=AssertionError('no metadata read')), \
                patch.object(archive, '_write', side_effect=AssertionError('no export mutation')):
            self.assertEqual(archive.read_dimensions('a' * 64, '123456789abc-000000001'), (700, 1200))
            self.assertEqual(request.call_count, 1)
        self.assertTrue(source.closed)
        self.assertLess(sum(reads), len(original))
        self.assertLessEqual(sum(reads), 256 * 1024)
        self.assertIsNone(archive.read_dimensions('a' * 64, '123456789abc-000000999'))

    def test_dimension_reader_closes_corrupt_stream_at_limit(self):
        storage = FakeStorage()
        archive = CompositionArchive(storage.bucket, storage.sdk, 'test/')
        source = io.BytesIO(b'not an image' * 100000)
        with patch.object(storage.bucket, 'get_object', return_value=source):
            self.assertIsNone(archive.read_dimensions('a' * 64, '123456789abc-000000001'))
        self.assertTrue(source.closed)


if __name__ == '__main__':
    unittest.main()
