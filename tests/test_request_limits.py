import asyncio
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace

from fastapi import FastAPI, File, UploadFile
from fastapi.testclient import TestClient

from food_compositor.request_limits import RequestLimits


class RequestLimitTest(unittest.TestCase):
    def test_multipart_and_zip_temporary_files_use_application_storage(self):
        import server
        from pathlib import Path
        with tempfile.NamedTemporaryFile() as stream:
            stream.write(b'x' * 1024)
            stream.flush()
            self.assertEqual(Path(stream.name).parent.resolve(), server.UPLOAD_TEMP_ROOT)
        with tempfile.SpooledTemporaryFile(max_size=16) as stream:
            stream.write(b'x' * 1024)
            self.assertTrue(stream._rolled)
            stream.seek(0)
            self.assertEqual(stream.read(), b'x' * 1024)

    def test_disk_shortage_while_parsing_upload_returns_507_without_composition(self):
        app = FastAPI()
        calls = []
        @app.post('/api/compose')
        async def compose(file: UploadFile = File()):
            calls.append(True)
            return {'ok': True}
        with tempfile.TemporaryDirectory() as directory:
            app.add_middleware(RequestLimits, storage=directory)
            # Admission checks input storage and the multipart spool directory;
            # disk space disappears before the parser writes the body.
            free = [SimpleNamespace(free=20*1024**3), SimpleNamespace(free=20*1024**3), SimpleNamespace(free=0)]
            with patch('food_compositor.storage_guard.shutil.disk_usage', side_effect=free):
                response = TestClient(app).post('/api/compose', files={'file': ('test.png', b'data', 'image/png')})
            self.assertEqual(response.status_code, 507)
            self.assertEqual(calls, [])

    def test_oversized_chunked_body_is_rejected_before_composition(self):
        app = FastAPI()
        calls = []
        @app.post('/api/compose')
        async def compose(file: UploadFile = File()):
            calls.append(True)
            return {'ok': True}
        with tempfile.TemporaryDirectory() as directory:
            gate = RequestLimits(app, directory)
            gate.max_bytes = 32
            async def check():
                sent = []
                messages = iter([{'type': 'http.request', 'body': b'x' * 64, 'more_body': False}])
                async def receive():
                    return next(messages)
                async def send(message):
                    sent.append(message)
                scope = {'type': 'http', 'asgi': {'version': '3.0'}, 'method': 'POST', 'path': '/api/compose',
                         'headers': [(b'content-type', b'multipart/form-data; boundary=test')], 'query_string': b'',
                         'client': ('test', 1), 'server': ('test', 80), 'scheme': 'http', 'root_path': ''}
                await gate(scope, receive, send)
                return sent
            messages = asyncio.run(check())
            self.assertEqual(messages[0]['status'], 413)
            self.assertEqual(calls, [])
            self.assertEqual(gate.active, {})

    def test_rate_limit_does_not_block_read_routes(self):
        app = FastAPI()
        @app.post('/api/compose')
        async def compose():
            return {'ok': True}
        @app.get('/api/health')
        async def health():
            return {'status': 'ok'}
        with tempfile.TemporaryDirectory() as directory:
            app.add_middleware(RequestLimits, storage=directory)
            with patch.dict('os.environ', {'MAX_TASKS_PER_MINUTE': '1'}):
                client = TestClient(app)
                self.assertEqual(client.post('/api/compose').status_code, 200)
                response = client.post('/api/compose')
                self.assertEqual(response.status_code, 429)
                self.assertIn('Retry-After', response.headers)
                self.assertEqual(client.get('/api/health').status_code, 200)

    def test_progressive_start_obeys_admission_but_each_file_does_not_count_as_a_task(self):
        app = FastAPI()
        @app.post('/api/batches/{batch_id}/start')
        async def start(batch_id: str):
            return {'ok': True}
        @app.put('/api/batches/{batch_id}/files/products/{index}')
        async def upload(batch_id: str, index: int):
            return {'ok': True}
        with tempfile.TemporaryDirectory() as directory:
            app.add_middleware(RequestLimits, storage=directory)
            with patch.dict('os.environ', {'MAX_TASKS_PER_MINUTE': '1'}):
                client = TestClient(app)
                self.assertEqual(client.post('/api/batches/123456abcdef/start').status_code, 200)
                self.assertEqual(client.post('/api/batches/223456abcdef/start').status_code, 429)
                for i in range(1, 20):
                    self.assertEqual(client.put(f'/api/batches/123456abcdef/files/products/{i}').status_code, 200)
