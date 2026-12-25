from __future__ import annotations

import asyncio
import io
import json
import os
import tempfile
import time
import unittest
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from auth_helpers import authenticated_client
import httpx
from PIL import Image

import server
from food_compositor.storage_guard import StorageFull


class ProgressiveUploadTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.pool = ThreadPoolExecutor(max_workers=2)
        self.runner = ThreadPoolExecutor(max_workers=2)
        self.futures, self.calls = [], []
        self.run = server._run_batch_composition

        def background(*args, **kwargs):
            self.futures.append(self.runner.submit(self.run, *args, **kwargs))

        def submit(fn, *args, estimated_bytes=None, cancel_check=None, **kwargs):
            if cancel_check:
                cancel_check()
            return self.pool.submit(fn, *args, **kwargs)

        def compose(product, template, output, **kwargs):
            t = int(template.stem.split('-')[-1])
            p = int(product.stem.split('-')[-1]) if product else 1
            self.calls.append((t, p, kwargs['mode'], kwargs.get('manual_slot')))
            Image.new('RGB', (80, 100), (t * 45, p * 50, 0)).save(output)

        self.patches = [patch.object(server, 'BATCH_ROOT', self.root),
                        patch.object(server, '_run_batch_composition', side_effect=background),
                        patch.object(server, 'submit_composition', side_effect=submit),
                        patch.object(server, 'worker_count', return_value=2),
                        patch.object(server, 'compose', side_effect=compose)]
        for mock in self.patches:
            mock.start()
        server.app.middleware_stack = None
        self.client = authenticated_client(self)
        self.content = io.BytesIO()
        Image.new('RGB', (80, 100), 'red').save(self.content, 'PNG')
        self.content = self.content.getvalue()

    def tearDown(self):
        for directory in self.root.iterdir():
            if directory.is_dir():
                (directory / 'cancel.requested').touch()
        self.runner.shutdown(wait=True)
        self.pool.shutdown(wait=True)
        self.client.close()
        for mock in reversed(self.patches):
            mock.stop()
        self.temp.cleanup()

    def plan(self, template_count=3, products=3, **extra):
        task = self.client.post('/api/batches/reserve').json()
        data = {'mode': 'auto', 'size': '80x100',
                'products': [{'name': f'商品{i}.png', 'bytes': len(self.content)} for i in range(products)],
                'templates': [{'name': f'模板{i}.png', 'bytes': len(self.content), 'mode': mode}
                              for i, mode in enumerate(['auto', 'cutout', 'overlay'][:template_count])], **extra}
        response = self.client.post(f"/api/batches/{task['batch_id']}/upload-plan", json=data)
        self.assertEqual(response.status_code, 200, response.text)
        return task

    def upload(self, task, kind, index, content=None):
        return self.client.put(f"/api/batches/{task['batch_id']}/files/{kind}/{index}",
                               content=self.content if content is None else content)

    def start(self, task):
        response = self.client.post(f"/api/batches/{task['batch_id']}/start")
        self.assertEqual(response.status_code, 200, response.text)

    def wait_for(self, task, condition):
        end = time.monotonic() + 4
        while time.monotonic() < end:
            status = self.client.get(task['status_url']).json()
            if condition(status):
                return status
            time.sleep(.02)
        self.fail(f'Expected status not reached: {status}')

    def test_samples_arrive_before_remaining_uploads_and_are_reused_in_order(self):
        task = self.plan()
        directory = self.root / task['batch_id']
        status = server._read_batch_status(directory)
        status.update(username='zs', created_at='2026-12-01T16:01:00+00:00')
        server._write_batch_status(directory, status)
        self.assertEqual(self.upload(task, 'products', 1).status_code, 200)
        self.assertEqual(self.upload(task, 'templates', 1).status_code, 200)
        self.start(task)
        first = self.wait_for(task, lambda s: len(s.get('previews', [])) == 1)
        self.assertEqual((first['status'], first['done'], first['total']), ('processing', 1, 9))
        # No second product or second template exists yet; the first preview is
        # a downloadable finished image, not a local placeholder or mock URL.
        preview = self.client.get(first['previews'][0]['url'])
        self.assertEqual(preview.status_code, 200)
        self.assertFalse((directory / 'work' / 'product-0002.png').exists())
        self.assertEqual(self.client.post(f"/api/batches/{task['batch_id']}/upload-complete").status_code, 409)
        for i in (2, 3):
            self.assertEqual(self.upload(task, 'templates', i).status_code, 200)
        samples = self.wait_for(task, lambda s: s.get('phase') == 'composing')
        self.assertEqual(samples['done'], 3)
        self.assertEqual([p['template_index'] for p in samples['previews']], [1, 2, 3])
        self.assertEqual(self.upload(task, 'products', 2).status_code, 200)
        overlapping = self.wait_for(task, lambda s: s['done'] == 4)
        self.assertEqual(overlapping['status'], 'processing')
        self.assertFalse((directory / 'work' / 'product-0003.png').exists())
        self.assertEqual([(t, p) for t, p, _, _ in self.calls[:4]], [(1, 1), (2, 1), (3, 1), (1, 2)])
        self.assertEqual(self.upload(task, 'products', 3).status_code, 200)
        # Rendering may finish before the final HTTP acknowledgement. Keep the
        # input files until that acknowledgement so cleanup cannot race uploads.
        self.wait_for(task, lambda s: s.get('phase') == 'waiting_upload' and s['done'] == 9)
        self.assertTrue((directory / 'work').exists())
        self.assertEqual(self.client.post(f"/api/batches/{task['batch_id']}/upload-complete").status_code, 200)
        finished = self.wait_for(task, lambda s: s['status'] == 'done')
        self.assertEqual((finished['done'], len(finished['images'])), (9, 9))
        self.assertEqual([(x['template_index'], x['product_index']) for x in finished['images']],
                         [(t, p) for t in range(1, 4) for p in range(1, 4)])
        self.assertEqual([x['name'] for x in finished['images']], [f'20261202-zs-竖版-（{i}）.jpg' for i in range(1, 10)])
        self.assertEqual(Counter((t, p) for t, p, _, _ in self.calls), Counter((t, p) for t in range(1, 4) for p in range(1, 4)))
        self.assertEqual(self.client.get(finished['images'][0]['url']).content, preview.content)
        self.assertEqual({mode for _, _, mode, _ in self.calls}, {'auto', 'cutout', 'overlay'})
        self.assertEqual(self.client.get(first['previews'][0]['url']).content, preview.content)
        self.assertFalse((directory / 'work').exists())
        self.assertFalse(list((directory / 'incoming').iterdir()))

    def test_stop_after_first_preview_does_not_block_remaining_uploads(self):
        task = self.plan()
        base = f"/api/batches/{task['batch_id']}"
        self.upload(task, 'templates', 1)
        self.upload(task, 'products', 1)
        self.start(task)
        self.wait_for(task, lambda s: s.get('done') == 1)
        self.assertEqual(self.client.post(base + '/templates/2/stop').status_code, 409)
        self.assertEqual(self.client.post(base + '/templates/1/stop').status_code, 200)
        for i in (2, 3):
            self.assertEqual(self.upload(task, 'templates', i).status_code, 200)
        self.wait_for(task, lambda s: s.get('current_template_index') == 2)
        for i in (2, 3):
            self.assertEqual(self.upload(task, 'products', i).status_code, 200)
        self.assertEqual(self.client.post(base + '/upload-complete').status_code, 200)
        final = self.wait_for(task, lambda s: s['status'] == 'done')
        self.assertEqual(final['done'] + final['stopped_count'], final['total'])
        self.assertEqual(final['stopped_templates'], [1])
        self.assertEqual([(im['template_index'], im['product_index']) for im in final['images']],
                         [(1, 1), (2, 1), (2, 2), (2, 3), (3, 1), (3, 2), (3, 3)])

    def test_group_stream_publishes_complete_inputs_before_request_finishes(self):
        task = self.plan(template_count=1)
        directory = self.root / task['batch_id']
        self.upload(task, 'products', 1)
        self.upload(task, 'templates', 1)
        self.start(task)
        self.wait_for(task, lambda s: s['done'] == 1)
        second, third = self.content, bytes(reversed(self.content))

        async def check():
            async def chunks():
                yield second[:17]
                self.assertFalse((directory / 'work' / 'product-0002.png').exists())
                yield second[17:] + third[:19]
                self.assertEqual((directory / 'work' / 'product-0002.png').read_bytes(), second)
                self.assertFalse((directory / 'work' / 'product-0003.png').exists())
                self.wait_for(task, lambda s: s['done'] == 2)
                yield third[19:]
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url=self.client.base_url,
                                         cookies=dict(self.client.cookies)) as client:
                return await client.put(f"/api/batches/{task['batch_id']}/file-groups/products?indices=2,3", content=chunks())
        response = asyncio.run(check())
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual((directory / 'work' / 'product-0003.png').read_bytes(), third)
        self.wait_for(task, lambda s: s.get('phase') == 'waiting_upload')
        self.client.post(f"/api/batches/{task['batch_id']}/upload-complete")
        self.wait_for(task, lambda s: s['status'] == 'done')

    def test_invalid_group_requests_and_partial_inputs_cannot_corrupt_other_files(self):
        task = self.plan()
        directory = self.root / task['batch_id']
        url = f"/api/batches/{task['batch_id']}/file-groups/products?indices="
        for indices in ('0,1', '1,1', '1,4', '-1', 'abc', ','.join(str(i) for i in range(1, 34))):
            self.assertIn(self.client.put(url + indices, content=self.content).status_code, (400, 404))
        self.assertEqual(self.client.put(url + '2,3', content=self.content[:17]).status_code, 400)
        self.assertEqual(self.client.put(url + '2,3', content=self.content * 2 + b'x').status_code, 413)
        self.assertFalse(list((directory / 'incoming').iterdir()))
        self.assertFalse((directory / 'work' / 'product-0002.png').exists())
        with patch.object(server, 'MAX_UPLOAD_GROUP_BYTES', len(self.content)):
            self.assertEqual(self.client.put(url + '2,3', content=self.content * 2).status_code, 413)
        stranger = authenticated_client(self, 'other')
        self.assertEqual(stranger.put(url + '2,3', content=self.content * 2).status_code, 404)
        stranger.close()
        with patch.object(server, 'ensure_space', side_effect=StorageFull('磁盘不足')):
            self.assertEqual(self.client.put(url + '2,3', content=self.content * 2).status_code, 507)
        # A different request owns this part. Failed multi-file claims may only
        # remove their own parts, never another request's partially received file.
        claim = directory / 'incoming' / 'products-3.part'
        claim.write_bytes(b'owned-by-another-request')
        self.assertEqual(self.client.put(url + '2,3', content=self.content * 2).status_code, 409)
        self.assertEqual(claim.read_bytes(), b'owned-by-another-request')
        self.assertFalse((directory / 'incoming' / 'products-2.part').exists())
        claim.unlink()
        # Index mapping, rather than arrival order, determines which file is used.
        second = bytes(reversed(self.content))
        self.assertEqual(self.client.put(url + '3,2', content=self.content + second).status_code, 200)
        self.assertEqual((directory / 'work' / 'product-0002.png').read_bytes(), second)
        self.assertEqual((directory / 'work' / 'product-0003.png').read_bytes(), self.content)
        self.assertEqual(self.upload(task, 'products', 2).status_code, 409)

    def test_cancel_mid_group_keeps_completed_results_and_removes_partial_files(self):
        task = self.plan(template_count=1)
        directory = self.root / task['batch_id']
        self.upload(task, 'products', 1)
        self.upload(task, 'templates', 1)
        self.start(task)
        self.wait_for(task, lambda s: s['done'] == 1)
        async def check():
            async def chunks():
                yield self.content + self.content[:20]
                self.wait_for(task, lambda s: s['done'] == 2)
                self.client.post(f"/api/batches/{task['batch_id']}/cancel")
                yield self.content[20:]
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url=self.client.base_url,
                                         cookies=dict(self.client.cookies)) as client:
                return await client.put(f"/api/batches/{task['batch_id']}/file-groups/products?indices=2,3", content=chunks())
        self.assertEqual(asyncio.run(check()).status_code, 409)
        finished = self.wait_for(task, lambda s: s['status'] == 'cancelled')
        self.assertEqual(len(finished['images']), 2)
        self.assertEqual(self.client.get(finished['images'][1]['url']).status_code, 200)
        self.assertFalse(list((directory / 'incoming').iterdir()))
        self.assertFalse((directory / 'work').exists())

    def test_cancel_while_uploading_retains_samples_and_refuses_late_files(self):
        task = self.plan()
        self.upload(task, 'products', 1)
        self.upload(task, 'templates', 1)
        self.start(task)
        self.wait_for(task, lambda s: s.get('done') == 1)
        self.client.post(f"/api/batches/{task['batch_id']}/cancel")
        finished = self.wait_for(task, lambda s: s['status'] == 'cancelled')
        self.assertEqual(len(finished['images']), 1)
        self.assertEqual(self.client.get(finished['images'][0]['url']).status_code, 200)
        self.assertEqual(self.upload(task, 'products', 2).status_code, 409)
        self.assertEqual(len(self.calls), 1)

    def test_cancel_before_start_does_not_leave_cancelling_forever(self):
        task = self.plan()
        self.upload(task, 'products', 1)
        self.assertEqual(self.client.post(f"/api/batches/{task['batch_id']}/cancel").json()['status'], 'cancelled')
        self.assertEqual(self.upload(task, 'templates', 1).status_code, 409)
        self.assertEqual(self.client.post(f"/api/batches/{task['batch_id']}/start").status_code, 409)

    def test_partial_file_is_not_published_and_existing_file_cannot_be_overwritten(self):
        task = self.plan()
        self.assertEqual(self.upload(task, 'products', 1, self.content[:20]).status_code, 400)
        directory = self.root / task['batch_id']
        self.assertFalse((directory / 'work' / 'product-0001.png').exists())
        self.assertFalse(list((directory / 'incoming').iterdir()))
        self.assertEqual(self.upload(task, 'products', 1, self.content + b'x').status_code, 413)
        self.assertEqual(self.upload(task, 'products', 1).status_code, 200)
        self.assertEqual(self.upload(task, 'products', 1).status_code, 409)
        self.assertEqual((directory / 'work' / 'product-0001.png').read_bytes(), self.content)
        self.assertEqual(self.client.post(f"/api/batches/{task['batch_id']}/start").status_code, 409)

    def test_cancel_in_the_middle_of_receiving_a_file_removes_the_partial_input(self):
        task = self.plan()
        directory = self.root / task['batch_id']
        async def check():
            async def chunks():
                yield self.content[:20]
                self.assertTrue((directory / 'incoming' / 'products-1.part').exists())
                self.client.post(f"/api/batches/{task['batch_id']}/cancel")
                yield self.content[20:]
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url=self.client.base_url,
                                         cookies=dict(self.client.cookies)) as client:
                return await client.put(f"/api/batches/{task['batch_id']}/files/products/1", content=chunks())
        self.assertEqual(asyncio.run(check()).status_code, 409)
        self.assertFalse(list((directory / 'incoming').iterdir()))
        self.assertFalse((directory / 'work').exists())

    def test_uploads_and_plans_cannot_cross_workspace_and_disk_guard_is_kept(self):
        task = self.plan()
        stranger = authenticated_client(self, 'other')
        self.assertEqual(stranger.put(f"/api/batches/{task['batch_id']}/files/products/1", content=self.content).status_code, 404)
        self.assertEqual(stranger.post(f"/api/batches/{task['batch_id']}/start").status_code, 404)
        stranger.close()
        with patch.object(server, 'ensure_space', side_effect=StorageFull('磁盘不足')):
            self.assertEqual(self.upload(task, 'products', 1).status_code, 507)
        self.assertFalse(list((self.root / task['batch_id'] / 'incoming').iterdir()))
        self.assertEqual(self.upload(task, 'products', 1).status_code, 200)

    def test_template_replace_uses_no_products_and_keeps_manual_slot(self):
        task = self.plan(template_count=1, products=0, mode='template_replace', slot='.1,.2,.5,.6',
                         templates=[{'name': '模板.png', 'bytes': len(self.content), 'mode': 'template_replace'}])
        self.upload(task, 'templates', 1)
        self.start(task)
        self.wait_for(task, lambda s: len(s.get('previews', [])) == 1)
        self.client.post(f"/api/batches/{task['batch_id']}/upload-complete")
        self.wait_for(task, lambda s: s['status'] == 'done')
        self.assertEqual(self.calls, [(1, 1, 'template_replace', (.1, .2, .5, .6))])

    def test_abandoned_upload_times_out_and_preserves_first_output(self):
        task = self.plan()
        self.upload(task, 'products', 1)
        self.upload(task, 'templates', 1)
        self.start(task)
        self.wait_for(task, lambda s: s.get('done') == 1)
        os.utime(self.root / task['batch_id'] / 'upload.activity', (time.time() - 601,) * 2)
        finished = self.wait_for(task, lambda s: s['status'] == 'failed')
        self.assertEqual(len(finished['images']), 1)
        self.assertIn('上传已中断', finished['error'])

    def test_empty_worker_exception_is_reported_instead_of_crashing_preview_publication(self):
        task = self.plan(template_count=1, products=1)
        self.upload(task, 'products', 1)
        self.upload(task, 'templates', 1)
        with patch.object(server, 'compose', side_effect=MemoryError()):
            self.start(task)
            self.wait_for(task, lambda s: s.get('phase') == 'waiting_upload')
            self.client.post(f"/api/batches/{task['batch_id']}/upload-complete")
            status = self.wait_for(task, lambda s: s['status'] == 'failed')
        self.assertEqual(status['skipped'][0]['error'], 'MemoryError')
        self.assertEqual(status['previews'], [])
        self.assertNotIn("'name'", status['error'])

    def test_plan_rejects_total_byte_count_mode_and_output_limit(self):
        task = self.client.post('/api/batches/reserve').json()
        url = f"/api/batches/{task['batch_id']}/upload-plan"
        image = {'name': 'x.png', 'bytes': len(self.content)}
        plan = {'mode': 'auto', 'products': [image], 'templates': [image]}
        with patch.object(server, 'MAX_BATCH_UPLOAD_BYTES', 1):
            self.assertEqual(self.client.post(url, json=plan).status_code, 413)
        with patch.object(server, 'MAX_BATCH_OUTPUTS', 0):
            self.assertEqual(self.client.post(url, json=plan).status_code, 413)
        self.assertEqual(self.client.post(url, json={**plan, 'templates': [{**image, 'mode': 'bad'}]}).status_code, 400)
        self.assertEqual(self.client.post(url, json=plan).status_code, 200)
        # Replaying an identical plan recovers a lost response; changing any
        # input remains forbidden once the immutable plan has been committed.
        self.assertEqual(self.client.post(url, json=plan).status_code, 200)
        self.assertEqual(self.client.post(url, json={**plan, 'mode': 'overlay'}).status_code, 409)
