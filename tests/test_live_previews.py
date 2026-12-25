from __future__ import annotations

import json
import tempfile
import threading
import unittest
from collections import Counter
from contextlib import closing
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from auth_helpers import authenticated_client
from PIL import Image, ImageDraw

import server
from food_compositor.cancellation import check_cancelled
from food_compositor.core import compose as real_compose
from food_compositor.storage_guard import StorageFull


class LivePreviewTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)
        server.app.middleware_stack = None
        self.client = authenticated_client(self)
        self.pool = ThreadPoolExecutor(max_workers=2)
        self.runner = ThreadPoolExecutor(max_workers=1)
        self.remaining_started = threading.Event()
        self.release = threading.Event()
        self.fail_first = False
        self.calls = []

        def submit(fn, *args, estimated_bytes=None, cancel_check=None, **kwargs):
            if cancel_check:
                cancel_check()
            return self.pool.submit(fn, *args, **kwargs)

        self.patches = [patch.object(server, 'BATCH_ROOT', self.root),
                        patch.object(server, 'worker_count', return_value=2),
                        patch.object(server, 'submit_composition', side_effect=submit),
                        patch.object(server, 'compose', side_effect=self.compose)]
        for mock in self.patches:
            mock.start()

    def tearDown(self):
        self.release.set()
        self.runner.shutdown(wait=True)
        self.pool.shutdown(wait=True)
        for mock in reversed(self.patches):
            mock.stop()
        self.client.close()
        self.directory.cleanup()

    def compose(self, product, template, output, **kwargs):
        template_index = int(template.stem.split('-')[-1])
        product_index = int(product.stem.split('-')[-1]) if product else 1
        self.calls.append((template_index, product_index, kwargs['mode']))
        if product_index > 1:
            self.remaining_started.set()
            while not self.release.wait(.01):
                check_cancelled()
        if self.fail_first and product_index == 1:
            raise ValueError('首张商品不可处理')
        Image.new('RGB', (80, 100), (template_index * 50, product_index * 50, 0)).save(output)

    def prepare(self, products=3, username='zs', template_only=False):
        task = self.client.post('/api/batches/reserve').json()
        directory = self.root / task['batch_id']
        work = directory / 'work'
        work.mkdir()
        (directory / 'outputs').mkdir()
        templates = [{'index': i, 'work': f'template-{i}.png', 'name': f'模板{i}',
                      'mode': 'template_replace' if template_only else mode}
                     for i, mode in enumerate(('auto', 'cutout', 'overlay'), 1)]
        items = [{'index': i, 'work': None if template_only else f'product-{i}.png', 'name': f'商品{i}'}
                 for i in range(1, products + 1)]
        for item in templates + items:
            if item['work']:
                Image.new('RGB', (80, 100), 'red').save(work / item['work'])
        (work / 'manifest.json').write_text(json.dumps({'templates': templates, 'items': items}), encoding='utf-8')
        status = server._read_batch_status(directory)
        status.update(status='queued', total=len(items) * len(templates), username=username,
                      created_at='2026-12-01T16:01:00+00:00')
        server._write_batch_status(directory, status)
        return task, directory

    def start(self, task):
        return self.runner.submit(server._run_batch_composition, task['batch_id'], 'auto', '80x100', .78, True, 100)

    def test_live_previews_are_readable_before_account_naming_and_reused_in_final_order(self):
        task, directory = self.prepare()
        future = self.start(task)
        self.assertTrue(self.remaining_started.wait(3))
        status = self.client.get(task['status_url'] + '?summary=true').json()
        self.assertEqual((status['status'], status['done'], status['total']), ('processing', 3, 9))
        self.assertNotIn('images', status)
        self.assertNotIn('owner', status)
        self.assertEqual([(image['template_index'], image['product_index']) for image in status['previews']], [(1, 1), (2, 1), (3, 1)])
        self.assertEqual({call[:2] for call in self.calls[:3]}, {(1, 1), (2, 1), (3, 1)})
        previews = []
        for image in status['previews']:
            response = self.client.get(image['url'])
            self.assertEqual(response.status_code, 200)
            self.assertIn('private', response.headers['Cache-Control'])
            previews.append(response.content)
        with closing(authenticated_client(self, 'other')) as stranger:
            self.assertEqual(stranger.get(status['previews'][0]['url']).status_code, 404)
        self.assertEqual(self.client.get(f"/api/batches/{task['batch_id']}/previews/99").status_code, 404)
        self.release.set()
        future.result(timeout=4)
        finished = self.client.get(task['status_url']).json()
        self.assertEqual((finished['status'], finished['done']), ('done', 9))
        self.assertEqual([(image['template_index'], image['product_index']) for image in finished['images']],
                         [(t, p) for t in range(1, 4) for p in range(1, 4)])
        self.assertEqual([image['name'] for image in finished['images']], [f'20261202-zs-竖版-（{i}）.jpg' for i in range(1, 10)])
        self.assertEqual(Counter((t, p) for t, p, mode in self.calls), Counter((t, p) for t in range(1, 4) for p in range(1, 4)))
        for index, original in enumerate(status['previews']):
            self.assertEqual(self.client.get(original['url']).content, previews[index])
            self.assertEqual(self.client.get(finished['images'][index * 3]['url']).content, previews[index])
        self.assertFalse(list((directory / 'outputs').glob('result-*.jpg')))

    def test_stop_one_upcoming_template_is_owned_idempotent_and_does_not_cancel_the_batch(self):
        task, directory = self.prepare()
        future = self.start(task)
        self.assertTrue(self.remaining_started.wait(3))
        url = f"/api/batches/{task['batch_id']}/templates/2/stop"
        # A second browser must not run the server startup/restart hook.
        with closing(authenticated_client(self, 'other')) as stranger:
            self.assertEqual(stranger.post(url).status_code, 404)
        self.assertEqual(self.client.post(url, headers={'origin': 'https://example.org'}).status_code, 403)
        self.assertEqual(self.client.post(url.replace('/2/', '/99/')).status_code, 404)
        for _ in range(2):
            self.assertTrue(self.client.post(url).json()['requested'])
        interim = self.client.get(task['status_url'] + '?summary=true').json()
        self.assertEqual((interim['stopped_templates'], interim['stopped_count']), ([2], 2))
        self.assertNotIn('images', interim)
        self.assertNotIn('_result_bytes', interim)
        self.assertFalse((directory / 'cancel.requested').exists())
        self.release.set()
        future.result(timeout=5)
        status = self.client.get(task['status_url']).json()
        self.assertEqual((status['status'], status['total'], status['done'], status['stopped_count']), ('done', 9, 7, 2))
        self.assertEqual(status['template_done'], [3, 1, 3])
        self.assertEqual(status['skipped'], [])
        self.assertEqual([i['id'] for i in status['images']], [f'{i:09d}' for i in (1, 2, 3, 4, 7, 8, 9)])
        self.assertEqual([i['name'] for i in status['images']], [f'20261202-zs-竖版-（{i}）.jpg' for i in range(1, 8)])
        self.assertEqual([p for t, p, _ in self.calls if t == 2], [1])
        self.assertEqual(self.client.post(url.replace('/2/', '/3/')).status_code, 409)
        self.assertFalse((directory / 'results.jsonl').exists())

    def test_stop_running_template_interrupts_only_its_workers_and_keeps_first_result(self):
        task, _ = self.prepare(username=None)
        other_started = threading.Event()
        original = self.compose

        def gated(product, template, output, **kwargs):
            if template.stem == 'template-2' and product.stem != 'product-1':
                other_started.set()
            original(product, template, output, **kwargs)

        with patch.object(server, 'compose', side_effect=gated):
            future = self.start(task)
            self.assertTrue(self.remaining_started.wait(3))
            url = f"/api/batches/{task['batch_id']}/templates/1/stop"
            self.assertEqual(self.client.post(url).status_code, 200)
            self.assertTrue(other_started.wait(4), 'active jobs did not observe the per-template stop')
            self.release.set()
            future.result(timeout=5)
        status = self.client.get(task['status_url'] + '?summary=true').json()
        self.assertEqual(status['template_done'], [1, 3, 3])
        self.assertEqual(status['skipped'], [])
        self.assertEqual([int(i['id']) for i in status['images']], [1, 4, 5, 6, 7, 8, 9])
        self.assertEqual(self.client.get(status['previews'][0]['url']).content,
                         self.client.get(status['images'][0]['url']).content)

    def test_stopping_all_remaining_templates_preserves_ordered_account_samples(self):
        task, directory = self.prepare()
        future = self.start(task)
        self.assertTrue(self.remaining_started.wait(3))
        for index in (3, 2, 1):
            url = f"/api/batches/{task['batch_id']}/templates/{index}/stop"
            self.assertEqual(self.client.post(url).status_code, 200)
        future.result(timeout=5)
        status = self.client.get(task['status_url']).json()
        self.assertEqual((status['status'], status['done'], status['stopped_count']), ('done', 3, 6))
        self.assertEqual(status['stopped_templates'], [1, 2, 3])
        self.assertEqual([int(i['id']) for i in status['images']], [1, 4, 7])
        self.assertEqual([i['name'] for i in status['images']], [f'20261202-zs-竖版-（{i}）.jpg' for i in range(1, 4)])
        self.assertFalse(list((directory / 'outputs').glob('result-*.jpg')))

    def test_original_image_index_revalidates_owner_and_membership(self):
        task, directory = self.prepare(products=1)
        self.start(task).result(timeout=5)
        status = self.client.get(task['status_url']).json()
        url = status['images'][0]['url']
        with patch.object(server, '_read_batch_status', wraps=server._read_batch_status) as reads:
            response = self.client.get(url)
            self.assertEqual(response.content, (directory / 'outputs' / status['images'][0]['name']).read_bytes())
            conditional = {'If-None-Match': response.headers['etag']}
            self.assertEqual(self.client.get(url, headers=conditional).status_code, 304)
            self.assertEqual(self.client.get(status['images'][1]['url']).status_code, 200)
            self.assertEqual(reads.call_count, 1)
        with closing(authenticated_client(self, 'other')) as stranger:
            self.assertEqual(stranger.get(url, headers=conditional).status_code, 404)
        current = server._read_batch_status(directory)
        current['images'].pop(0)
        server._write_batch_status(directory, current)
        self.assertEqual(self.client.get(url, headers=conditional).status_code, 404)

    def test_progress_checkpoint_is_append_only_and_survives_interruption(self):
        task, directory = self.prepare()
        journal = server.BatchJournal(directory)
        status = server._read_batch_status(directory)
        status.update(status='processing', images=[{'id': '000000004'}], done=1)
        server._write_batch_status(directory, journal.checkpoint(status))
        first = journal.path.read_bytes()
        status['images'].append({'id': '000000001'})
        status['skipped'].append({'index': 2, 'error': 'bad input'})
        status['done'] = 3
        checkpoint = journal.checkpoint(status)
        self.assertEqual(journal.checkpoint(status), checkpoint)
        self.assertEqual(journal.path.read_bytes().count(first), 1)
        # A reader between journal append and atomic status publication sees
        # only the old checkpoint, even if a newer line has reached disk.
        self.assertEqual(self.client.get(task['status_url']).json()['images'], [{'id': '000000004'}])
        server._write_batch_status(directory, checkpoint)
        with journal.path.open('ab') as stream:
            stream.write(b'[{"id":')
        summary = self.client.get(task['status_url'] + '?summary=true').json()
        self.assertNotIn('images', summary)
        self.assertNotIn('_result_bytes', summary)
        self.assertEqual(summary['done'], 3)
        server._fail_interrupted_batches()
        recovered = self.client.get(task['status_url']).json()
        self.assertEqual(recovered['status'], 'failed')
        self.assertEqual(recovered['images'], sorted(status['images'], key=lambda row: row['id']))
        self.assertEqual(recovered['skipped'], status['skipped'])
        self.assertFalse(journal.path.exists())

    def test_cancel_preserves_completed_later_template_samples_despite_unstarted_gaps(self):
        task, _ = self.prepare()
        future = self.start(task)
        self.assertTrue(self.remaining_started.wait(3))
        self.client.post(f"/api/batches/{task['batch_id']}/cancel")
        future.result(timeout=3)
        status = self.client.get(task['status_url']).json()
        self.assertEqual((status['status'], status['done']), ('cancelled', 3))
        self.assertEqual([image['id'] for image in status['images']], ['000000001', '000000004', '000000007'])
        self.assertEqual([image['name'] for image in status['images']], [f'20261202-zs-竖版-（{i}）.jpg' for i in range(1, 4)])
        self.assertEqual(status['skipped'], [])
        self.assertFalse(any(template > 1 and product > 1 for template, product, _ in self.calls))
        for image in status['images'] + status['previews']:
            self.assertEqual(self.client.get(image['url']).status_code, 200)

    def test_failed_first_product_falls_back_to_next_success_without_blocking_other_results(self):
        self.fail_first = True
        self.release.set()
        task, _ = self.prepare()
        self.start(task).result(timeout=4)
        status = self.client.get(task['status_url']).json()
        self.assertEqual((status['status'], status['done']), ('done', 9))
        self.assertEqual(len(status['skipped']), 3)
        self.assertEqual(len(status['images']), 6)
        self.assertEqual([image['template_index'] for image in status['previews']], [1, 2, 3])
        self.assertTrue(all(image['product_index'] > 1 for image in status['previews']))

    def test_cancel_during_preview_pass_stops_pending_templates(self):
        task, _ = self.prepare()
        second_sample = threading.Event()

        def block_sample(product, template, output, **kwargs):
            if template.stem == 'template-2':
                second_sample.set()
                while not self.release.wait(.01):
                    check_cancelled()
            self.compose(product, template, output, **kwargs)

        with patch.object(server, 'worker_count', return_value=1), patch.object(server, 'compose', side_effect=block_sample):
            future = self.start(task)
            self.assertTrue(second_sample.wait(3))
            self.client.post(f"/api/batches/{task['batch_id']}/cancel")
            future.result(timeout=3)
        status = self.client.get(task['status_url']).json()
        self.assertEqual((status['status'], status['done'], len(status['images'])), ('cancelled', 1, 1))
        self.assertEqual([image['template_index'] for image in status['previews']], [1])
        self.assertEqual([call[:2] for call in self.calls], [(1, 1)])

    def test_template_only_and_one_product_batches_do_not_run_an_extra_pass(self):
        for template_only in (False, True):
            self.calls.clear()
            task, _ = self.prepare(products=1, template_only=template_only)
            self.start(task).result(timeout=3)
            status = self.client.get(task['status_url']).json()
            self.assertEqual((status['status'], status['done'], len(status['previews'])), ('done', 3, 3))
            self.assertEqual(len(self.calls), 3)

    def test_preview_disk_failure_does_not_discard_finished_outputs(self):
        task, _ = self.prepare(products=1)
        with patch.object(server.shutil, 'copyfile', side_effect=StorageFull('preview disk fixture')):
            self.start(task).result(timeout=3)
        status = self.client.get(task['status_url']).json()
        self.assertEqual((status['status'], status['done'], len(status['images'])), ('done', 3, 3))
        self.assertEqual(status['previews'], [])

    def test_real_compositor_matches_original_quality_for_mixed_modes(self):
        task, directory = self.prepare(products=2)
        work = directory / 'work'
        for index in (1, 2):
            template = Image.new('RGB', (80, 100), (180, 70, 50))
            ImageDraw.Draw(template).rounded_rectangle((10, 25, 70, 90), radius=5, fill=(0, 255, 0))
            template.save(work / f'template-{index}.png')
        overlay = Image.new('RGBA', (80, 100), (0, 0, 0, 0))
        ImageDraw.Draw(overlay).rectangle((0, 0, 79, 20), fill=(220, 80, 50, 255))
        overlay.save(work / 'template-3.png')
        expected = []
        for template, mode in enumerate(('auto', 'cutout', 'overlay'), 1):
            for product in (1, 2):
                output = self.root / 'expected.jpg'
                real_compose(work / f'product-{product}.png', work / f'template-{template}.png', output,
                             mode=mode, size='80x100', outline_strength=.78, preserve_logo_pill=True, quality=100)
                expected.append(output.read_bytes())
        with patch.object(server, 'compose', side_effect=real_compose):
            self.start(task).result(timeout=10)
        status = self.client.get(task['status_url']).json()
        self.assertEqual((status['status'], status['done'], status['skipped']), ('done', 6, []))
        self.assertEqual([self.client.get(image['url']).content for image in status['images']], expected)
        self.assertEqual([self.client.get(image['url']).content for image in status['previews']], expected[::2])


if __name__ == '__main__':
    unittest.main()
