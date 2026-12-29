from __future__ import annotations

import io
import json
import os
import tempfile
import time
import unittest
import uuid
import zipfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from threading import Event
from unittest.mock import patch

from fastapi import HTTPException
from auth_helpers import authenticated_client
from PIL import Image

import server
from food_compositor.export_jobs import ExportJobs
from food_compositor.storage_guard import StorageFull


class RecoveryExportTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.jobs = ExportJobs()
        self.release = Event()
        self.release.set()
        self.saved = {}
        self.oss_failure = False

        @contextmanager
        def archive():
            yield self

        self.patches = [patch.object(server, 'BATCH_ROOT', self.root),
                        patch.object(server, 'export_jobs', self.jobs),
                        patch.object(server, '_composition_archive', archive)]
        for p in self.patches:
            p.start()
        server.app.middleware_stack = None
        self.client = authenticated_client(self)
        self.other = authenticated_client(self, 'other')
        self.batch = self.client.post('/api/batches/reserve').json()['batch_id']
        self.directory = self.root / self.batch
        self.base = f'/api/batches/{self.batch}'
        self.ticket = 'a' * 32
        self.source = io.BytesIO()
        Image.new('RGB', (32, 48), 'orange').save(self.source, 'JPEG', quality=100)
        self.source = self.source.getvalue()

    def tearDown(self):
        self.release.set()
        self.jobs.shutdown()
        self.client.close()
        self.other.close()
        for p in reversed(self.patches):
            p.stop()
        self.temporary.cleanup()

    def save(self, owner, entry_id, image, path, section, **kwargs):
        self.release.wait(5)
        if self.oss_failure:
            raise HTTPException(503, 'OSS 测试中断')
        record = {'id': entry_id, 'name': image['name'], 'section': section, 'archive_key': f'{owner}~{entry_id}'}
        self.saved.setdefault(entry_id, record)
        return self.saved[entry_id]

    def finished(self, count=3):
        (self.directory / 'outputs').mkdir()
        images = []
        for number in range(1, count + 1):
            name = f'20261204-zs-竖版-（{number}）.jpg'
            (self.directory / 'outputs' / name).write_bytes(self.source)
            images.append({'id': f'{number:09d}', 'name': name, 'product_name': '美食', 'template_name': '模板',
                           'url': f'{self.base}/images/{name}', 'product_index': number, 'template_index': 1})
        status = server._read_batch_status(self.directory)
        status.update(status='done', total=count, done=count, images=images, username='zs', mode='overlay', size='32x48')
        server._write_batch_status(self.directory, status)

    def start_export(self, **extra):
        if extra.get('retry') and 'attempt' not in extra:
            previous = self.jobs.read(self.jobs.path(self.directory, self.ticket)) or {}
            extra.update(attempt=uuid.uuid4().hex, retry_of=previous.get('attempt', self.ticket))
        return self.client.post(self.base + '/exports', json={'ticket': self.ticket, **extra})

    def wait_stage(self, *stages):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            response = self.client.get(self.base + '/exports/' + self.ticket)
            self.assertEqual(response.status_code, 200, response.text)
            state = response.json()
            if state['stage'] in stages:
                return state
            time.sleep(.01)
        self.fail(f'No expected export state: {state}')

    def test_async_progress_repeated_post_and_download_preserve_original_bytes(self):
        self.finished()
        self.release.clear()
        self.assertEqual(self.start_export().status_code, 202)
        current = self.wait_stage('archiving')
        reconnected = self.client.post(self.base + '/reconnect')
        self.assertEqual(reconnected.status_code, 200)
        self.assertFalse(reconnected.json()['ready_to_start'])
        self.assertEqual((current['done'], current['total']), (0, 3))
        self.assertEqual(current['bytes_done'], len(self.source) * 3)
        self.assertEqual(self.client.get(self.base + '/downloads/' + self.ticket).status_code, 409)
        self.assertEqual(self.start_export().status_code, 202)
        self.assertEqual(self.start_export(ids=['000000001']).status_code, 409)
        self.release.set()
        ready = self.wait_stage('ready')
        self.assertEqual([item['id'][-9:] for item in ready['items']], ['000000001', '000000002', '000000003'])
        self.assertEqual(len(self.saved), 3)
        for _ in range(2):
            downloaded = self.client.get(ready['url'])
            self.assertEqual(downloaded.status_code, 200)
            with zipfile.ZipFile(io.BytesIO(downloaded.content)) as archive:
                self.assertEqual(len(archive.namelist()), 3)
                for name in archive.namelist():
                    self.assertEqual(archive.read(name), self.source)
        self.assertEqual(len(list(self.directory.glob('download-*.zip'))), 1)
        self.assertNotIn('selection', self.client.get(self.base + '/exports/' + self.ticket).json())

    def test_failed_export_retries_without_rerendering_or_losing_outputs(self):
        self.finished()
        self.oss_failure = True
        self.start_export(ids=['000000001', '000000003'])
        self.assertIn('OSS', self.wait_stage('failed')['error'])
        self.assertFalse(list(self.directory.glob('download-*.zip')))
        self.assertEqual(len(list((self.directory / 'outputs').iterdir())), 3)
        self.oss_failure = False
        self.assertEqual(self.start_export(ids=['000000001', '000000003'], retry=True).status_code, 202)
        ready = self.wait_stage('ready')
        self.assertEqual([r['id'][-9:] for r in ready['items']], ['000000001', '000000003'])
        self.assertEqual(len(self.saved), 2)

    def test_exports_remain_private_to_original_account_and_validate_origin(self):
        self.finished()
        started = self.start_export()
        self.assertEqual(started.status_code, 202, started.text)
        ready = self.wait_stage('ready')
        for url in (self.base + '/status', self.base + '/exports/' + self.ticket, ready['url'], self.base + '/uploads'):
            self.assertEqual(self.other.get(url).status_code, 404)
        self.assertEqual(self.other.post(self.base + '/exports', json={'ticket': self.ticket}).status_code, 404)
        self.assertEqual(self.other.post(self.base + '/reconnect').status_code, 404)
        self.assertEqual(self.client.post(self.base + '/exports', json={'ticket': self.ticket}, headers={'Origin': 'https://invalid.test'}).status_code, 403)

    def test_disk_guard_and_expired_zip_allow_retry_without_changing_outputs(self):
        self.finished()
        with patch.object(server, 'ensure_space', side_effect=StorageFull('磁盘空间不足')):
            self.start_export()
            self.assertIn('磁盘空间不足', self.wait_stage('failed')['error'])
        self.start_export(retry=True)
        ready = self.wait_stage('ready')
        for file in self.directory.glob('download-*.zip'):
            file.unlink()
        self.assertIn('过期', self.wait_stage('failed')['error'])
        self.start_export(retry=True)
        self.assertEqual(self.wait_stage('ready')['filename'], ready['filename'])

    def test_restart_marks_unfinished_export_retryable(self):
        path = self.jobs.path(self.directory, self.ticket)
        self.jobs.write(path, {'stage': 'archiving', 'selection': None, 'ticket': self.ticket})
        self.jobs.interrupted(self.root)
        self.assertEqual(self.jobs.read(path)['stage'], 'failed')
        self.assertIn('无需重新合成', self.jobs.read(path)['error'])

    def test_lost_retry_response_and_old_tab_do_not_repeat_failed_export(self):
        self.finished()
        calls = []

        def fail(*args, **kwargs):
            calls.append(1)
            raise HTTPException(503, 'OSS 测试中断')

        with patch.object(server, '_prepare_batch_download', side_effect=fail):
            self.start_export()
            self.wait_stage('failed')
            first = {'retry': True, 'attempt': 'b' * 32, 'retry_of': self.ticket}
            self.start_export(**first)
            self.assertEqual(self.wait_stage('failed')['attempt'], first['attempt'])
            self.assertEqual(self.start_export(**first).json()['stage'], 'failed')
            self.assertEqual(len(calls), 2)
            second = {'retry': True, 'attempt': 'c' * 32, 'retry_of': first['attempt']}
            self.start_export(**second)
            self.assertEqual(self.wait_stage('failed')['attempt'], second['attempt'])
            self.assertEqual(self.start_export(**first).json()['attempt'], second['attempt'])
            self.assertEqual(len(calls), 3)

    def test_progress_write_failure_reports_terminal_error_and_can_retry(self):
        self.finished()
        write = self.jobs.write

        def disk_failure(path, state):
            if state['stage'] != 'queued':
                raise OSError('test disk write failure')
            write(path, state)

        with patch.object(self.jobs, 'write', side_effect=disk_failure):
            self.start_export()
            self.assertEqual(self.wait_stage('failed')['failed_stage'], 'preparing')
        self.start_export(retry=True)
        self.assertEqual(self.wait_stage('ready')['total'], 3)
        self.assertFalse(self.jobs.failures)

    def test_missing_selected_image_while_queued_is_not_a_partial_success(self):
        self.finished()
        original = server._read_batch_status(self.directory)
        for selection in ({'ids': ['000000001', '000000003']}, {}):
            with self.subTest(selection=selection):
                self.ticket = uuid.uuid4().hex
                server._write_batch_status(self.directory, original)
                self.release.clear()
                self.jobs.pool.submit(lambda: self.release.wait(5))
                self.assertEqual(self.start_export(**selection).status_code, 202)
                server._write_batch_status(self.directory, {**original, 'images': original['images'][:2]})
                self.release.set()
                failed = self.wait_stage('failed')
                self.assertIn('部分所选图片已被移除', failed['error'])
                self.assertFalse(list(self.directory.glob('download-*.zip')))
                self.assertFalse(self.saved)

    def test_corrupt_export_metadata_does_not_prevent_startup_or_other_recovery(self):
        broken = self.jobs.path(self.directory, self.ticket)
        broken.parent.mkdir()
        broken.write_text('{interrupted write', encoding='utf-8')
        valid = self.jobs.path(self.directory, 'b' * 32)
        self.jobs.write(valid, {'stage': 'packing', 'selection': None, 'ticket': 'b' * 32})
        self.jobs.interrupted(self.root)
        self.assertEqual(self.jobs.read(valid)['stage'], 'failed')
        self.assertTrue(self.directory.is_dir())
        self.finished()
        self.start_export(retry=True)
        self.assertEqual(self.wait_stage('ready')['total'], 3)

    def test_invalid_export_state_shapes_are_retryable(self):
        path = self.jobs.path(self.directory, self.ticket)
        path.parent.mkdir()
        for invalid in ([], {}, {'ticket': self.ticket, 'stage': 'not-a-stage'},
                        {'ticket': self.ticket, 'stage': 'ready'}):
            path.write_text(json.dumps(invalid), encoding='utf-8')
            self.assertEqual(self.jobs.read(path)['stage'], 'failed')

    def test_lost_upload_final_responses_can_be_retried_even_after_composition_finishes(self):
        self.finished()
        (self.directory / 'upload.claimed').touch()
        (self.directory / 'upload.complete').touch()
        with patch.object(server, '_run_batch_composition') as compose:
            self.assertEqual(self.client.post(self.base + '/start').status_code, 200)
            self.assertEqual(self.client.post(self.base + '/upload-complete').status_code, 200)
            compose.assert_not_called()
        self.assertEqual(self.other.post(self.base + '/start').status_code, 404)

    def test_identical_plan_can_be_retried_after_lost_response_without_overwriting_inputs(self):
        plan = {'mode': 'overlay', 'size': '32x48', 'products': [{'name': '商品.jpg', 'bytes': len(self.source)}],
                'templates': [{'name': '模板.jpg', 'bytes': len(self.source)}]}
        first = self.client.post(self.base + '/upload-plan', json=plan)
        self.client.put(self.base + '/files/products/1', content=self.source)
        with patch.object(server, 'ensure_space', side_effect=StorageFull('磁盘不足')):
            repeated = self.client.post(self.base + '/upload-plan', json=plan)
        self.assertEqual(repeated.status_code, 200, repeated.text)
        self.assertEqual(repeated.json(), first.json())
        self.assertEqual((self.directory / 'work' / 'product-0001.jpg').read_bytes(), self.source)
        changed = {**plan, 'size': '48x32'}
        self.assertEqual(self.client.post(self.base + '/upload-plan', json=changed).status_code, 409)

    def test_thousand_image_export_keeps_order_and_exact_file_bytes(self):
        self.finished(count=1000)
        self.assertEqual(self.start_export().status_code, 202)
        ready = self.wait_stage('ready')
        self.assertEqual((ready['done'], ready['total'], len(ready['items'])), (1000, 1000, 1000))
        self.assertEqual([record['id'][-9:] for record in ready['items']], [f'{i:09d}' for i in range(1, 1001)])
        downloaded = self.client.get(ready['url'])
        with zipfile.ZipFile(io.BytesIO(downloaded.content)) as archive:
            self.assertEqual(len(archive.namelist()), 1000)
            for name in archive.namelist():
                self.assertEqual(archive.read(name), self.source)

    def test_reconnect_distinguishes_missing_inputs_from_lost_final_acknowledgement(self):
        plan = {'mode': 'overlay', 'size': '32x48', 'products': [{'name': '商品.jpg', 'bytes': len(self.source)}],
                'templates': [{'name': '模板.jpg', 'bytes': len(self.source)}]}
        self.assertEqual(self.client.post(self.base + '/upload-plan', json=plan).status_code, 200)
        self.client.put(self.base + '/files/products/1', content=self.source)
        self.assertEqual(self.client.get(self.base + '/uploads').json(), {'products': [1], 'templates': []})
        self.assertFalse(self.client.post(self.base + '/reconnect').json()['ready_to_start'])
        self.assertFalse((self.directory / 'upload.complete').exists())
        self.client.put(self.base + '/files/templates/1', content=self.source)
        self.assertTrue(self.client.post(self.base + '/reconnect').json()['ready_to_start'])
        self.assertTrue(self.client.get(self.base + '/status').json()['upload_complete'])
        self.assertFalse((self.directory / 'upload.claimed').exists())
        (self.directory / 'upload.claimed').touch()
        self.assertFalse(self.client.post(self.base + '/reconnect').json()['ready_to_start'])
        self.assertEqual(self.client.put(self.base + '/files/products/1', content=self.source).status_code, 409)

    def test_lease_protects_selected_files_without_blocking_same_bucket(self):
        self.finished()
        self.release.clear()
        started = Event()
        save = self.save

        def slow_save(*args, **kwargs):
            started.set()
            return save(*args, **kwargs)

        with patch.object(server, '_batch_locks', [server._batch_locks[0]]), \
                patch.object(self, 'save', side_effect=slow_save), ThreadPoolExecutor(2) as callers:
            try:
                self.assertEqual(self.start_export(ids=['000000001']).status_code, 202)
                self.assertTrue(started.wait(3))
                lease, = self.directory.glob('export-*.lease')
                self.assertEqual(json.loads(lease.read_text('utf-8'))['ids'], ['000000001'])
                status = server._read_batch_status(self.directory)
                name = status['images'][0]['name']
                read = callers.submit(self.client.get, self.base + '/' + name)
                self.assertEqual(read.result(timeout=2).content, self.source)
                deletion = callers.submit(self.client.delete, self.base + '/images/000000001')
                self.assertEqual(deletion.result(timeout=2).status_code, 409)
                other = self.client.post('/api/batches/reserve').json()['batch_id']
                plan = {'mode': 'overlay', 'size': '32x48', 'products': [{'name': 'one.jpg', 'bytes': len(self.source)}],
                        'templates': [{'name': 'two.jpg', 'bytes': len(self.source)}]}
                other_base = f'/api/batches/{other}'
                posted = callers.submit(self.client.post, other_base + '/upload-plan', json=plan)
                self.assertEqual(posted.result(timeout=2).status_code, 200)
                sent = callers.submit(self.client.put, other_base + '/files/products/1', content=self.source)
                self.assertEqual(sent.result(timeout=2).status_code, 200)
                server._write_batch_status(self.directory, {**status, 'finished_at': '2020-01-01T00:00:00+00:00'})
                with patch.dict('os.environ', {'OSS_BUCKET': ''}), patch.object(server, '_OSS_BUCKET', None), \
                        patch.object(server.studio_jobs, 'purge'):
                    server._purge_composition_storage()
                self.assertTrue(lease.exists())
            finally:
                self.release.set()
            self.wait_stage('ready')
            self.assertFalse(lease.exists())
            self.assertEqual(self.client.delete(self.base + '/images/000000001').status_code, 200)

    def test_shutdown_interrupts_export_and_cleans_temporary_zip_and_lease(self):
        self.finished(12)
        self.release.clear()
        self.start_export()
        self.wait_stage('archiving')
        self.jobs.shutdown_event.set()
        self.release.set()
        self.jobs.shutdown(timeout=2)
        state = self.wait_stage('failed')
        self.assertIn('服务重启', state['error'])
        self.assertFalse(list(self.directory.glob('download-*')))
        self.assertFalse(list(self.directory.glob('export-*.lease')))
        self.assertEqual(len(list((self.directory/'outputs').iterdir())), 12)
        stale = self.directory/'export-old.lease'
        stale.touch()
        server._fail_interrupted_batches()
        self.assertFalse(stale.exists())

    def test_export_queue_is_bounded(self):
        self.finished()
        self.release.clear()
        for index in range(4):
            self.ticket = f'{index:032x}'
            self.assertEqual(self.start_export().status_code, 202)
        self.ticket = 'e' * 32
        self.assertEqual(self.start_export().status_code, 429)
        for method in ('GET', 'POST'):
            response = self.client.request(method, self.base + '/download')
            self.assertEqual(response.status_code, 429)
            self.assertEqual(response.headers['retry-after'], '3')
        self.release.set()


if __name__ == '__main__':
    unittest.main()
