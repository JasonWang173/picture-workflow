import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from PIL import Image

from food_compositor.gallery_metadata import GallerySources


class GallerySourcesTests(unittest.TestCase):
    def test_retained_batch_indices_and_header_are_reused_without_oss_or_decoding(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            batch = root / '123456789abc'
            (batch / 'outputs').mkdir(parents=True)
            status = batch / 'status.json'
            status.write_text(json.dumps({'images': [{'id': '000000001', 'template_index': 4, 'product_index': 9}]}))
            exif = Image.Exif()
            exif[274] = 6
            Image.new('RGB', (80, 40)).save(batch / 'outputs/poster.jpg', exif=exif)
            remote = Mock(side_effect=AssertionError('No OSS for retained outputs'))
            reader = GallerySources(root, remote)
            ref = 'a'*64 + '~123456789abc-000000001'
            records = [{'archive_key': ref, 'name': 'poster.jpg'}, {'archive_key': ref, 'template_index': 7}]
            enriched = reader.enrich(records)
            self.assertEqual(enriched[0]['template_index'], 4)
            self.assertEqual(enriched[1]['template_index'], 7)
            with patch.object(Image.Image, 'load', side_effect=AssertionError('Header only')):
                self.assertEqual(reader.dimensions({'reference': ref, 'name': 'poster.jpg'}), (40, 80))
            self.assertEqual(records[0], {'archive_key': ref, 'name': 'poster.jpg'})
            self.assertEqual(remote.call_count, 0)

    def test_missing_local_image_uses_bounded_remote_header_and_invalid_path_cannot_escape(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            remote = Mock(return_value=(1080, 1920))
            reader = GallerySources(root, remote)
            ref = 'a'*64 + '~123456789abc-000000001'
            self.assertEqual(reader.dimensions({'reference': ref, 'name': '../../secret.jpg'}), (1080, 1920))
            remote.assert_called_once_with('a'*64, '123456789abc-000000001')
            self.assertIsNone(reader.dimensions({'reference': '../bad~entry', 'name': 'image.jpg'}))
            self.assertEqual(remote.call_count, 1)


if __name__ == '__main__':
    unittest.main()
