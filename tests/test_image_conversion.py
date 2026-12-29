from __future__ import annotations

import asyncio
import io
import os
import tempfile
import threading
import time
import unittest
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

import httpx
import numpy as np
from fastapi import FastAPI
from fastapi.testclient import TestClient
from auth_helpers import authenticated_client
from PIL import Image

import server
from food_compositor import image_conversion as core
from food_compositor.cancellation import check_cancelled
from food_compositor.conversion_api import ConversionJobs
from food_compositor.request_limits import RequestLimits
from food_compositor.storage_guard import StorageFull


def encoded(image, format='PNG', **options):
    output = io.BytesIO()
    image.save(output, format, **options)
    return output.getvalue()


class ConversionCoreTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)

    def tearDown(self):
        self.directory.cleanup()

    def test_compression_and_transparency(self):
        source, output = self.root/'source.png', self.root/'output'
        Image.new('RGBA', (32, 32), (255, 255, 255, 0)).save(source)
        core.convert_image(source, output, 'jpeg', background='#000000')
        with Image.open(output) as image:
            self.assertEqual(image.getpixel((0, 0)), (0, 0, 0))
        for invalid in (True, 75.5, 101):
            with self.assertRaises(ValueError):
                core.convert_image(source, output, 'jpeg', quality=invalid)
        noise = Image.fromarray(np.random.default_rng(1).integers(256, size=(128, 128, 3), dtype=np.uint8))
        for fmt in ('jpeg', 'webp'):
            if fmt == 'webp':
                noise.putalpha(90)
            noise.save(source, 'PNG')
            original = self.root/f'original.{fmt}'
            core.convert_image(source, original, fmt)
            core.convert_image(original, output, fmt, quality=95)
            self.assertEqual(original.read_bytes(), output.read_bytes())
            core.convert_image(original, output, fmt, quality=75)
            self.assertLess(output.stat().st_size, original.stat().st_size)
            if fmt == 'webp':
                with Image.open(output) as image:
                    self.assertEqual(image.getchannel('A').getextrema(), (90, 90))

    def test_png_preserves_jpeg_dimensions_pixels_and_exif_without_rotation(self):
        pixels = np.zeros((30, 90, 3), dtype=np.uint8)
        pixels[:15, :45] = (220, 20, 30)
        pixels[15:, 45:] = (20, 40, 220)
        source = Image.fromarray(pixels)
        exif = Image.Exif(); exif[274] = 6
        source.save(self.root/'source.jpg', quality=98, exif=exif)
        metadata = core.convert_image(self.root/'source.jpg', self.root/'result.png', 'png')
        with Image.open(self.root/'source.jpg') as original, Image.open(self.root/'result.png') as result:
            self.assertEqual(result.size, (90, 30))
            self.assertEqual(result.getexif()[274], 6)
            np.testing.assert_array_equal(np.asarray(result), np.asarray(original))
        self.assertEqual((metadata['width'], metadata['height']), (90, 30))

    def test_same_static_format_is_copied_without_reencoding(self):
        for format, suffix, mode in [('JPEG', '.jpg', 'RGB'), ('PNG', '.png', 'RGBA')]:
            source = self.root/('source'+suffix)
            Image.new(mode, (43, 27), 'red').save(source)
            target = self.root/('copy'+suffix)
            core.convert_image(source, target, format.lower())
            self.assertEqual(source.read_bytes(), target.read_bytes())

    def test_transparency_png_retained_and_jpeg_flattened_to_white(self):
        image = Image.new('RGBA', (30, 20), (250, 10, 20, 0))
        source = self.root/'source.webp'
        image.save(source, lossless=True)
        core.convert_image(source, self.root/'alpha.png', 'png')
        core.convert_image(source, self.root/'white.jpg', 'jpeg')
        with Image.open(self.root/'alpha.png') as result:
            self.assertEqual(result.getchannel('A').getextrema(), (0, 0))
        with Image.open(self.root/'white.jpg') as result:
            self.assertGreaterEqual(min(result.getpixel((5, 5))), 253)

    def test_selected_gif_frame_not_always_first_frame(self):
        frames = [Image.new('RGB', (35, 23), color) for color in ('red', 'green', 'blue')]
        source = self.root/'animation.gif'
        frames[0].save(source, save_all=True, append_images=frames[1:], duration=60, loop=0, disposal=2)
        self.assertEqual(core.inspect_image(source)['frames'], 3)
        with self.assertRaisesRegex(ValueError, '选择'):
            core.convert_image(source, self.root/'missing.png', 'png')
        result = core.convert_image(source, self.root/'third.png', 'png', frame=2)
        with Image.open(self.root/'third.png') as image:
            self.assertEqual(image.size, (35, 23))
            self.assertEqual(image.convert('RGB').getpixel((5, 5)), (0, 0, 255))
            self.assertEqual(getattr(image, 'n_frames', 1), 1)
        self.assertEqual(result['frame'], 2)
        self.assertIn('第 3', result['warnings'][0])

    def test_selected_tiff_page_keeps_its_own_dimensions(self):
        source = self.root/'pages.tiff'
        page = Image.new('RGB', (45, 70), 'blue')
        page.paste('red', (0, 0, 12, 15))
        Image.new('RGB', (30, 20), 'red').save(source, save_all=True, append_images=[page], tiffinfo={274: 6})
        inspection = core.inspect_image(source)
        self.assertEqual((inspection['width'], inspection['height'], inspection['frames']), (30, 20, 2))
        metadata = core.convert_image(source, self.root/'second.png', 'png', frame=1)
        self.assertEqual((metadata['width'], metadata['height']), page.size)
        with Image.open(self.root/'second.png') as result:
            self.assertEqual(result.size, page.size)
            self.assertEqual(result.getexif()[274], 6)
            self.assertEqual(result.tobytes(), page.tobytes())

    def test_tiff_orientation_keeps_stored_pixels_and_display_metadata(self):
        source = self.root/'photo.tiff'
        pixels = Image.new('RGB', (85, 45), '#d60000')
        pixels.paste('#0011ee', (0, 0, 27, 19))
        for orientation in range(2, 9):
            with self.subTest(orientation=orientation):
                pixels.save(source, tiffinfo={274: orientation})
                result_path = self.root/'export.png'
                core.convert_image(source, result_path, 'png')
                with Image.open(result_path) as result:
                    self.assertEqual(result.size, pixels.size)
                    self.assertEqual(result.getexif()[274], orientation)
                    self.assertEqual(result.tobytes(), pixels.tobytes())

    def test_true_content_detection_and_multiple_raster_formats(self):
        for format in ('BMP', 'TIFF', 'WEBP', 'ICO', 'AVIF', 'JPEG2000'):
            with self.subTest(format=format):
                source = self.root/'misleading.bin'
                source.write_bytes(encoded(Image.new('RGB', (32, 32), 'red'), format))
                core.convert_image(source, self.root/'result.png', 'png')
                with Image.open(self.root/'result.png') as result:
                    self.assertEqual(result.size, (32, 32))

    def test_heic_when_plugin_is_available(self):
        if not core.capabilities()['heif']:
            self.skipTest('HEIF plugin not installed')
        source = self.root/'phone.heic'
        Image.new('RGB', (45, 27), 'blue').save(source, 'HEIF', quality=95)
        core.convert_image(source, self.root/'phone.png', 'png')
        with Image.open(self.root/'phone.png') as result:
            self.assertEqual(result.size, (45, 27))

    def test_no_poster_size_or_300kb_constraint(self):
        image = Image.fromarray(np.random.default_rng(5).integers(0, 256, (512, 512, 3), dtype=np.uint8))
        image.save(self.root/'source.bmp')
        for output in ('png', 'jpeg'):
            path = self.root/('output.'+output)
            metadata = core.convert_image(self.root/'source.bmp', path, output)
            self.assertEqual((metadata['width'], metadata['height']), (512, 512))
            self.assertGreater(path.stat().st_size, 300_000)

    def test_16bit_grayscale_and_invalid_inputs(self):
        Image.fromarray(np.array([[0, 65535]], dtype=np.uint16)).save(self.root/'gray.tiff')
        core.convert_image(self.root/'gray.tiff', self.root/'gray.png', 'png')
        with Image.open(self.root/'gray.png') as result:
            self.assertEqual(result.getextrema(), (0, 65535))
        core.convert_image(self.root/'gray.tiff', self.root/'gray.jpg', 'jpeg')
        with Image.open(self.root/'gray.jpg') as result:
            self.assertEqual(result.mode, 'L')
            result = result.convert('RGB')
            self.assertLess(max(result.getpixel((0, 0))), 4)
            self.assertGreater(min(result.getpixel((1, 0))), 250)
        with patch.object(core, 'MAX_PIXELS', 1), self.assertRaisesRegex(ValueError, '像素'):
            core.convert_image(self.root/'gray.tiff', self.root/'oversized.png', 'png')
        self.assertFalse((self.root/'oversized.png').exists())
        with self.assertRaisesRegex(ValueError, '输出格式'):
            core.convert_image(self.root/'gray.tiff', self.root/'output.bmp', 'bmp')


class ConversionAPITest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)
        self.jobs = ConversionJobs(self.root, server._workspace_owner, server._write_upload, get_username=server._request_username)
        app = FastAPI()
        app.include_router(self.jobs.router)
        app.add_middleware(RequestLimits, storage=self.root)
        app.add_middleware(server.RequireAccount)
        self.client = authenticated_client(self, app=app)
        self.other = authenticated_client(self, 'other', app=app)
        self.executor = ThreadPoolExecutor(max_workers=2)
        def submit(function, *args, estimated_bytes=None, cancel_check=None, **kwargs):
            if cancel_check:
                cancel_check()
            return self.executor.submit(function, *args, **kwargs)
        self.patches = [patch('food_compositor.conversion_api.submit_composition', side_effect=submit),
                        patch('food_compositor.conversion_api.worker_count', return_value=2)]
        for value in self.patches: value.start()

    def tearDown(self):
        self.jobs.job_manager.wait_and_shutdown()
        self.executor.shutdown(wait=True)
        for value in reversed(self.patches): value.stop()
        self.client.close(); self.other.close(); self.directory.cleanup()

    def upload(self, files, format='png'):
        job = self.client.post('/api/converter/reserve').json()['id']
        response = self.client.post('/api/converter/upload', data={'job': job, 'output_format': format},
                                    files=[('files', (name, content, 'application/octet-stream')) for name, content in files])
        self.assertEqual(response.status_code, 200, response.text)
        return job, self.wait_status(job, selecting=True)

    def wait_status(self, job, selecting=False):
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            response = self.client.get(f'/api/converter/{job}')
            response.raise_for_status()
            state = response.json()
            if state['status'] in {'failed', 'done', 'cancelled'} or (selecting and state['status'] == 'selecting'):
                return state
            time.sleep(.01)
        self.fail(f'Conversion did not finish: {job}')

    def test_converter_json_cache_headers(self):
        for response in (self.client.get('/api/converter/capabilities'),
                         self.client.post('/api/converter/reserve')):
            self.assertEqual(response.headers['cache-control'], 'private, no-store')
            self.assertIn('Cookie', response.headers['vary'])

    def test_options_webp_and_selected_zip(self):
        job = self.client.post('/api/converter/reserve').json()['id']
        content = encoded(Image.new('RGBA', (20, 20), (10, 20, 30, 100)))
        files = [('files', (name, content)) for name in ('a.png', 'b.png')]
        for invalid in ({'quality': 0}, {'quality': 101}, {'background': '#xyz'}, {'output_format': 'gif'}):
            response = self.client.post('/api/converter/upload', data={'job': job, **invalid}, files=files)
            self.assertEqual(response.status_code, 400)
        options = {'output_format': 'webp', 'quality': 75, 'background': '#AABBCC'}
        self.client.post('/api/converter/upload', data={'job': job, **options}, files=files)
        self.wait_status(job, selecting=True)
        self.client.post('/api/converter/start', json={'id': job, 'frames': {}})
        state = self.wait_status(job)
        self.assertEqual((state['quality'], state['background']), (75, '#aabbcc'))
        first, second = state['images']
        self.assertEqual(first['input_bytes'], len(content))
        for url in (first['url'], first['download_url']):
            response = self.client.get(url)
            self.assertEqual(response.headers['content-type'], 'image/webp')
            self.assertIn('Cookie', response.headers['vary'])
            self.assertIn('private, no-store', response.headers['cache-control'])
        endpoint = f'/api/converter/{job}/download'
        for ids in ([], ['unknown'], [1], 'bad', [first['id'], '']):
            self.assertEqual(self.client.post(endpoint, json={'ids': ids}).status_code, 400)
        self.assertEqual(self.client.post(endpoint, content=b' '*65537).status_code, 413)
        ticket = self.client.post(endpoint, json={'ids': [second['id']]}).json()['url']
        with zipfile.ZipFile(io.BytesIO(self.client.get(ticket).content)) as archive:
            self.assertEqual(archive.namelist(), [second['name']])

    def test_independent_png_batch_bad_file_unique_names_mime_ownership_and_zip(self):
        with patch.object(server, '_oss_bucket', side_effect=AssertionError('converter must not access OSS')):
            job, state = self.upload([('重复.jpg', encoded(Image.new('RGB', (73, 41), 'red'), 'BMP')),
                                      ('重复.jpg', encoded(Image.new('RGBA', (29, 63), (20, 30, 40, 0)))), ('bad.bin', b'invalid image')])
            self.assertEqual(state['status'], 'selecting')
            self.assertEqual(self.other.get('/api/converter/'+job).status_code, 404)
            response = self.client.post('/api/converter/start', json={'id': job, 'frames': {}})
            self.assertEqual(response.status_code, 200, response.text)
            state = self.wait_status(job)
            self.assertEqual((state['status'], state['done'], len(state['images']), len(state['skipped'])), ('done', 3, 2, 1))
            first, second = state['images']
            self.assertNotEqual(first['name'], second['name'])
            preview = self.client.get(second['url'])
            self.assertEqual(preview.headers['content-type'], 'image/png')
            with Image.open(io.BytesIO(preview.content)) as image:
                self.assertEqual(image.size, (29, 63))
                self.assertEqual(image.getchannel('A').getextrema(), (0, 0))
            self.assertEqual(self.other.get(second['download_url']).status_code, 404)
            self.assertEqual(self.client.get(first['download_url']).status_code, 200)
            with patch.object(self.jobs, 'read', wraps=self.jobs.read) as read:
                download = self.client.post(f'/api/converter/{job}/download').json()['url']
                self.assertEqual(read.call_count, 1)
            self.assertEqual(self.other.get(download).status_code, 404)
            with zipfile.ZipFile(io.BytesIO(self.client.get(download).content)) as archive:
                self.assertEqual(archive.namelist(), [first['name'], second['name']])
                self.assertTrue(all(name.endswith('.png') for name in archive.namelist()))
            self.assertFalse((self.root/job/'inputs').exists())

    def test_result_thumbnail_is_private_cached_and_keeps_the_full_download(self):
        original = Image.new('RGBA', (960, 600), (20, 30, 40, 0))
        original.paste((220, 60, 20, 255), (480, 0, 960, 600))
        content = encoded(original)
        job, _ = self.upload([('transparent.png', content)])
        self.client.post('/api/converter/start', json={'id': job, 'frames': {}})
        output = self.wait_status(job)['images'][0]
        url = output['url'] + '/thumb'
        self.assertEqual(self.other.get(url).status_code, 404)
        with patch('food_compositor.conversion_api.result_thumbnail', wraps=core.result_thumbnail) as renderer:
            response = self.client.get(url)
            self.assertEqual(response.status_code, 200, response.text if response.status_code != 200 else '')
            self.assertEqual(response.headers['content-type'], 'image/webp')
            self.assertEqual(self.client.get(url).content, response.content)
            self.assertEqual(renderer.call_count, 1)
        with Image.open(io.BytesIO(response.content)) as thumb:
            self.assertEqual(thumb.size, (480, 300))
            self.assertEqual(thumb.getchannel('A').getextrema(), (0, 255))
        self.assertEqual(self.client.get(output['download_url']).content, content)

    def test_selected_frame_is_required_validated_previewed_and_exported(self):
        frames = [Image.new('RGB', (40, 35), color) for color in ('red', 'blue')]
        content = encoded(frames[0], 'GIF', save_all=True, append_images=frames[1:], duration=80)
        job, state = self.upload([('animation.gif', content)])
        self.assertEqual(state['inputs'][0]['frames'], 2)
        self.assertEqual(self.client.post('/api/converter/start', json={'id': job, 'frames': {}}).status_code, 400)
        self.assertEqual(self.client.post('/api/converter/start', json={'id': job, 'frames': {'1': 2}}).status_code, 400)
        self.assertEqual(self.other.get(f'/api/converter/{job}/frame/1/1').status_code, 404)
        self.assertEqual(self.client.get(f'/api/converter/{job}/frame/1/2').status_code, 400)
        preview = self.client.get(f'/api/converter/{job}/frame/1/1')
        self.assertEqual(preview.status_code, 200)
        self.assertEqual(Image.open(io.BytesIO(preview.content)).convert('RGB').getpixel((2, 2)), (0, 0, 255))
        self.client.post('/api/converter/start', json={'id': job, 'frames': {'1': 1}})
        output = self.wait_status(job)['images'][0]
        self.assertEqual(output['frame'], 1)
        self.assertEqual(Image.open(io.BytesIO(self.client.get(output['url']).content)).convert('RGB').getpixel((2, 2)), (0, 0, 255))

    def test_cancel_reserved_and_selecting_jobs_and_reject_duplicate_upload(self):
        job = self.client.post('/api/converter/reserve').json()['id']
        self.assertEqual(self.client.post(f'/api/converter/{job}/cancel').json()['status'], 'cancelled')
        self.assertEqual(self.client.post('/api/converter/upload', data={'job': job}, files={'files': ('a.png', encoded(Image.new('RGB', (5, 5))))}).status_code, 409)
        job, _ = self.upload([('a.png', encoded(Image.new('RGB', (5, 5))))])
        self.assertEqual(self.client.post(f'/api/converter/{job}/cancel').json()['status'], 'cancelled')
        self.assertFalse((self.root/job/'inputs').exists())
        self.assertEqual(self.client.post('/api/converter/start', json={'id': job, 'frames': {}}).status_code, 409)

    def test_status_retries_transient_file_access_during_update(self):
        job = self.client.post('/api/converter/reserve').json()['id']
        state_path = self.root/job/'state.json'
        read = Path.read_text
        attempts = []
        def read_during_replace(path, *args, **kwargs):
            if path == state_path:
                attempts.append(path)
                if len(attempts) == 1:
                    raise PermissionError('state replacement in progress')
            return read(path, *args, **kwargs)
        with patch.object(Path, 'read_text', read_during_replace):
            response = self.client.get(f'/api/converter/{job}')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['status'], 'reserved')
        self.assertEqual(len(attempts), 2)

    def test_cancellation_keeps_completed_results_and_next_job_works(self):
        job, _ = self.upload([(f'{i}.png', encoded(Image.new('RGB', (40, 30), 'red'))) for i in range(3)])
        started = threading.Event()
        original = core.convert_image
        calls = []
        def convert(source, destination, *args, **kwargs):
            calls.append(Path(source).name)
            if len(calls) == 2:
                started.set()
                deadline = time.monotonic()+3
                while time.monotonic()<deadline:
                    check_cancelled(); time.sleep(.01)
            return original(source, destination, *args, **kwargs)
        with patch('food_compositor.conversion_api.worker_count', return_value=1), patch('food_compositor.conversion_api.convert_image', side_effect=convert), ThreadPoolExecutor(max_workers=1) as caller:
            result = caller.submit(self.client.post, '/api/converter/start', json={'id': job, 'frames': {}})
            self.assertTrue(started.wait(3))
            owner = TestClient(self.client.app, base_url='https://workbench.test'); owner.cookies.update(self.client.cookies)
            self.assertEqual(owner.post(f'/api/converter/{job}/cancel').status_code, 200)
            result.result(timeout=4)
            owner.close()
        state = self.wait_status(job)
        self.assertEqual((state['status'], state['done'], len(state['images'])), ('cancelled', 1, 1))
        self.assertEqual(len(calls), 2)
        self.assertEqual(self.client.get(state['images'][0]['url']).status_code, 200)
        next_job, _ = self.upload([('next.png', encoded(Image.new('RGB', (10, 20))))])
        self.client.post('/api/converter/start', json={'id': next_job, 'frames': {}})
        self.assertEqual(self.wait_status(next_job)['status'], 'done')

    def test_zip_disk_guard_keeps_results_and_cleanup_expiration(self):
        job, _ = self.upload([('a.png', encoded(Image.new('RGB', (40, 30))))])
        self.client.post('/api/converter/start', json={'id': job, 'frames': {}})
        state = self.wait_status(job)
        with patch('food_compositor.conversion_api.ensure_space', side_effect=StorageFull('磁盘不足')):
            self.assertEqual(self.client.post(f'/api/converter/{job}/download').status_code, 507)
        self.assertEqual(list((self.root/job).glob('*.zip')), [])
        self.assertEqual(self.client.get(state['images'][0]['url']).status_code, 200)
        old = self.jobs.read(job); old['finished_at'] = '2020-01-01T00:00:00+00:00'; self.jobs.write(job, old)
        self.jobs.purge()
        self.assertEqual(self.client.get('/api/converter/'+job).status_code, 404)

    def test_frame_preview_does_not_lock_out_cancel_or_delete_inputs_too_early(self):
        frames = [Image.new('RGB', (40, 35), color) for color in ('red', 'blue')]
        job, _ = self.upload([('a.gif', encoded(frames[0], 'GIF', save_all=True, append_images=frames[1:]))])
        started = threading.Event()
        def preview(*args):
            started.set()
            deadline = time.monotonic()+3
            while time.monotonic()<deadline:
                check_cancelled(); time.sleep(.01)
            return b'not used'
        with patch('food_compositor.conversion_api.preview_frame', side_effect=preview), ThreadPoolExecutor(max_workers=1) as caller:
            result = caller.submit(self.client.get, f'/api/converter/{job}/frame/1/0')
            self.assertTrue(started.wait(3))
            owner = TestClient(self.client.app, base_url='https://workbench.test'); owner.cookies.update(self.client.cookies)
            before = time.monotonic()
            self.assertEqual(owner.post(f'/api/converter/{job}/cancel').json()['status'], 'cancelled')
            self.assertLess(time.monotonic()-before, 1)
            self.assertEqual(result.result(timeout=2).status_code, 400)
            owner.close()
        self.assertFalse((self.root/job/'inputs').exists())
        self.assertEqual(list((self.root/job).glob('preview-*.lease')), [])

    def group_plan(self, files):
        job = self.client.post('/api/converter/reserve').json()['id']
        base = f'/api/converter/{job}'
        plan = {'output_format': 'webp', 'quality': 79, 'background': '#AABBCC',
                'files': [{'name': name, 'bytes': len(data)} for name, data in files]}
        self.assertEqual(self.client.post(base + '/plan', json=plan).status_code, 200)
        return job, base, plan

    def test_grouped_upload_resumes_after_truncation_and_preserves_order_and_options(self):
        data = [encoded(Image.new('RGB', (i, 8), 'red')) for i in (13, 14, 15)]
        job, base, plan = self.group_plan(list(zip(('one.png', 'two.png', 'three.png'), data)))
        group = base + '/file-groups?indices='
        self.assertEqual(self.other.get(base + '/uploads').status_code, 404)
        self.assertEqual(self.other.put(group + '1', content=data[0]).status_code, 404)
        self.assertEqual(self.client.put(group + '2,3', content=data[1] + data[2][:6]).status_code, 400)
        result = self.client.get(base + '/uploads')
        self.assertEqual(result.json(), {'received': [2]})
        self.assertEqual(result.headers['cache-control'], 'private, no-store')
        self.assertFalse(list((self.root/job/'incoming').iterdir()))
        self.assertEqual(self.client.post(base + '/upload-complete').status_code, 409)
        self.assertEqual(self.client.post(base + '/plan', json=plan).status_code, 200)
        self.assertEqual(self.client.post(base + '/plan', json={**plan, 'quality': 99}).status_code, 409)
        self.assertEqual(self.client.put(group + '2', content=data[1]).status_code, 409)
        self.assertEqual(self.client.put(group + '3,1', content=data[2] + data[0]).status_code, 200)
        for i, expected in enumerate(data, 1):
            self.assertEqual((self.root/job/'inputs'/f'{i:04d}.image').read_bytes(), expected)
        with patch.object(self.jobs, 'inspect', wraps=self.jobs.inspect) as inspect, \
                patch('food_compositor.request_limits.ensure_space', side_effect=StorageFull('no multipart space')):
            for _ in range(2):
                self.assertEqual(self.client.post(base + '/upload-complete').status_code, 200)
            state = self.wait_status(job, selecting=True)
            self.assertEqual(inspect.call_count, 1)
        self.assertEqual([item['name'] for item in state['inputs']], ['one.png', 'two.png', 'three.png'])
        self.assertEqual((state['quality'], state['background']), (79, '#aabbcc'))
        self.assertEqual(self.client.post('/api/converter/start', json={'id': job, 'frames': {}}).status_code, 200)
        state = self.wait_status(job)
        self.assertEqual(state['status'], 'done')
        self.assertEqual([image['name'] for image in state['images']],
                         ['000000001_one.webp', '000000002_two.webp', '000000003_three.webp'])

    def test_group_limits_large_single_stream_and_cancel_cleanup(self):
        big = b'z' * (8 * 1024 ** 2 + 1)
        job, base, _ = self.group_plan([('big.png', big)] + [('small.jpg', b'abc')] * 33)
        group = base + '/file-groups?indices='
        for invalid in ('1,1', '0', 'a', ',1', ','.join(str(n) for n in range(1, 34))):
            self.assertEqual(self.client.put(group + invalid).status_code, 400)
        self.assertEqual(self.client.put(group + '1,2').status_code, 413)
        self.assertEqual(self.client.put(group + '1', content=big).status_code, 200)
        self.assertEqual((self.root/job/'inputs'/'0001.image').stat().st_size, len(big))
        self.assertEqual(self.client.put(group + '2', content=b'abcd').status_code, 413)

        async def cancel_stream():
            async def chunks():
                yield b'abcx'
                self.assertEqual((self.root/job/'inputs'/'0002.image').read_bytes(), b'abc')
                self.assertTrue((self.root/job/'incoming'/'0003.part').is_file())
                self.assertEqual(self.client.post(base + '/cancel').json()['status'], 'cancelled')
                yield b'yz'

            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=self.client.app),
                                         base_url=self.client.base_url, cookies=dict(self.client.cookies)) as client:
                return await client.put(group + '2,3', content=chunks())
        self.assertEqual(asyncio.run(cancel_stream()).status_code, 409)
        self.assertFalse(list((self.root/job).rglob('*.part')))
        self.assertFalse((self.root/job/'inputs').exists())

    def test_abandoned_group_upload_is_cleaned_after_inactivity(self):
        job, base, _ = self.group_plan([('x.jpg', b'abc'), ('y.jpg', b'xyz')])
        self.assertEqual(self.client.put(base + '/file-groups?indices=1', content=b'abc').status_code, 200)
        self.jobs.purge()
        self.assertEqual(self.jobs.read(job)['status'], 'uploading')
        os.utime(self.root/job/'upload.activity', (1, 1))
        self.jobs.purge()
        self.assertEqual(self.jobs.read(job)['status'], 'failed')
        self.assertFalse((self.root/job/'inputs').exists())

    def test_group_plan_validation_and_storage_guard(self):
        job = self.client.post('/api/converter/reserve').json()['id']
        plan = f'/api/converter/{job}/plan'
        valid = {'files': [{'name': 'x.png', 'bytes': 10}]}
        for fields in ({'files': []}, {'files': [{'name': 'x', 'bytes': True}]}, {'files': [{'name': 'x', 'bytes': 0}]},
                       {'files': [{'name': 'x', 'bytes': 201 * 1024**2}]}, {'quality': 0}, {'quality': 101},
                       {'background': 'red'}, {'output_format': 'gif'}):
            self.assertIn(self.client.post(plan, json={**valid, **fields}).status_code, (400, 413))
        with patch.object(self.jobs, 'max_batch_bytes', 5):
            self.assertEqual(self.client.post(plan, json=valid).status_code, 413)
        with patch('food_compositor.conversion_api.ensure_space', side_effect=StorageFull('空间不足')):
            self.assertEqual(self.client.post(plan, json=valid).status_code, 507)
        self.assertEqual(self.client.post(plan, content=b' ' * (2 * 1024**2 + 1)).status_code, 413)
        self.assertEqual(self.jobs.read(job)['status'], 'reserved')

    def test_shutdown_interrupts_inspection_and_conversion(self):
        for inspecting in (True, False):
            self.jobs.job_manager.startup()
            started, release = threading.Event(), threading.Event()
            data = encoded(Image.new('RGB', (12, 12)))
            job, base, _ = self.group_plan([('file.png', data)])
            self.client.put(base + '/file-groups?indices=1', content=data)
            if not inspecting:
                self.client.post(base + '/upload-complete')
                self.wait_status(job, selecting=True)

            def slow(*args, **kwargs):
                started.set()
                release.wait(4)
                return {}

            target = '_inspect' if inspecting else '_convert'
            with patch('food_compositor.conversion_api.' + target, side_effect=slow):
                try:
                    if inspecting:
                        self.client.post(base + '/upload-complete')
                    else:
                        self.client.post('/api/converter/start', json={'id': job, 'frames': {}})
                    self.assertTrue(started.wait(2))
                    self.jobs.job_manager.wait_and_shutdown(timeout=1)
                    self.assertEqual(self.jobs.job_manager.stats()['active_jobs'], 0)
                    state = self.jobs.read(job)
                    self.assertEqual(state['status'], 'failed')
                    self.assertIn('服务重启', state['error'])
                    self.assertFalse((self.root/job/'inputs').exists())
                    self.assertEqual(self.client.post('/api/converter/reserve').status_code, 503)
                finally:
                    release.set()
