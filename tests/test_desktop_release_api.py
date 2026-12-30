from __future__ import annotations

import base64
import hashlib
import hmac
import io
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, unquote, urlsplit

from fastapi.testclient import TestClient

import server
from auth_helpers import SITE, authenticated_client
from food_compositor import oss_rest
from food_compositor.desktop_release import MAX_MANIFEST_BYTES, parse_latest, release_prefix

ENDPOINT = 'https://oss-cn-beijing-internal.aliyuncs.com'
PREFIX = 'desktop-releases/win-x64/'
NAME = 'FrameFood-Setup-1.0.1.exe'
DIGEST = base64.b64encode(hashlib.sha512(b'fixture').digest()).decode()
DATE = '2026-12-30T03:12:13.100Z'
RAW = f"""version: 1.0.1
files:
  - url: {NAME}
    sha512: {DIGEST}
    size: 121677667
path: {NAME}
sha512: {DIGEST}
releaseDate: '{DATE}'
""".encode()
LATEST = '/api/desktop/latest'
DOWNLOAD = '/api/desktop/download'
UPDATES = '/api/desktop/updates/'


def fake_bucket():
    return oss_rest.Bucket(oss_rest.Auth('fixture-id', 'fixture-secret'), ENDPOINT, 'fixture-bucket',
                           connect_timeout=300)


def signature(method, expires, resource):
    message = f'{method}\n\n\n{expires}\n/fixture-bucket/{resource}'.encode()
    return base64.b64encode(hmac.new(b'fixture-secret', message, hashlib.sha1).digest()).decode()


class SigningTest(unittest.TestCase):
    def test_v1_signs_unescaped_disposition_and_clamps_lifetime(self):
        bucket = fake_bucket()
        key = 'releases/图片 + boost.exe'
        disposition = 'attachment; filename="FrameFood-Setup-1.0.1.exe"'
        for lifetime, seconds in ((1, 60), (900, 900), (9999, 3600)):
            with patch('food_compositor.oss_rest.time.time', return_value=1000):
                link = bucket.sign_url('GET', key, lifetime, response_content_disposition=disposition)
            parsed = urlsplit(link)
            self.assertEqual(parsed.scheme, 'https')
            self.assertEqual(parsed.path, '/releases/%E5%9B%BE%E7%89%87%20%2B%20boost.exe')
            params = parse_qs(parsed.query)
            self.assertEqual(params['Expires'], [str(1000 + seconds)])
            self.assertEqual(params['OSSAccessKeyId'], ['fixture-id'])
            self.assertEqual(params['response-content-disposition'], [disposition])
            self.assertEqual(params['Signature'], [
                signature('GET', 1000 + seconds, key + '?response-content-disposition=' + disposition)])
            self.assertNotIn('fixture-secret', link)

    def test_file_put_streams_and_existence_probes_use_head(self):
        bucket = fake_bucket()
        requests = []

        def respond(request, timeout):
            requests.append(request.method)
            self.assertEqual(timeout, 300)
            if request.method == 'PUT':
                self.assertEqual(request.get_header('Content-length'), '7')
                self.assertEqual(request.data.read(3), b'fix')
                self.assertEqual(request.data.read(), b'ture')
            if request.full_url.endswith('missing'):
                raise HTTPError(request.full_url, 404, 'missing', {}, io.BytesIO())
            return io.BytesIO()

        with tempfile.TemporaryDirectory() as tmp, patch('urllib.request.urlopen', side_effect=respond):
            file = Path(tmp) / NAME
            file.write_bytes(b'fixture')
            bucket.put_object_from_file(PREFIX + NAME, str(file))
            self.assertTrue(bucket.object_exists(PREFIX + NAME))
            self.assertFalse(bucket.object_exists(PREFIX + 'missing'))
        self.assertEqual(requests, ['PUT', 'HEAD', 'HEAD'])


class ManifestTest(unittest.TestCase):
    def test_validate_version_file_hash_and_prefix(self):
        self.assertEqual(parse_latest(RAW)['sha512'], DIGEST)
        self.assertEqual(parse_latest(RAW.replace(b'1.0.1', b'1.0.1-beta.1'))['version'], '1.0.1-beta.1')
        self.assertEqual(release_prefix(None), PREFIX)
        self.assertEqual(release_prefix('company/releases'), 'company/releases/')
        for invalid in ('', '/', '../private', 'releases/../archive', 'folder\\sub'):
            with self.assertRaises(ValueError):
                release_prefix(invalid)
        for invalid in (RAW.replace(b'url: ', b'url: ../'), RAW.replace(b'path: ', b'path: nested/'),
                        RAW.replace(b'1.0.1', b'1.0.2', 1), RAW + b'version: 1.0.2\n',
                        RAW.replace(DIGEST.encode(), b'invalid'), RAW.replace(b'size: 121677667', b'size: -1'),
                        RAW.replace(b'path:', b'  - url: second.exe\npath:'), RAW.replace(b'12-30T', b'02-31T'),
                        RAW + b' ' * MAX_MANIFEST_BYTES, RAW + b'packages: {}'):
            with self.subTest(invalid=invalid[:80]), self.assertRaises(ValueError):
                parse_latest(invalid)


class DesktopReleaseAPITest(unittest.TestCase):
    def setUp(self):
        self.anonymous = TestClient(server.app, base_url=SITE, follow_redirects=False)
        self.addCleanup(self.anonymous.close)
        self.bucket = fake_bucket()
        self.bucket.get_object = Mock(side_effect=lambda key: io.BytesIO(RAW))
        self.bucket.object_exists = Mock(return_value=True)
        for change in (patch.object(server, '_oss_bucket', return_value=self.bucket),
                       patch.dict(os.environ, {'OSS_ENABLED': '1', 'OSS_DESKTOP_RELEASE_PREFIX': PREFIX})):
            change.start()
            self.addCleanup(change.stop)

    def test_private_metadata_and_download_public_feed_only(self):
        for route in (LATEST, DOWNLOAD, '/api/desktop/future'):
            self.assertEqual(self.anonymous.get(route).status_code, 401)
        self.assertEqual(self.anonymous.post(UPDATES + NAME).status_code, 401)
        self.bucket.get_object.assert_not_called()
        response = self.anonymous.get(UPDATES + 'latest.yml')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.content, RAW)
        self.assertEqual(response.headers['content-type'], 'text/yaml; charset=utf-8')
        self.assertEqual(response.headers['cache-control'], 'no-store')
        head = self.anonymous.head(UPDATES + 'latest.yml')
        self.assertEqual(head.status_code, 200)
        self.assertEqual(head.content, b'')
        self.assertEqual(head.headers['content-length'], str(len(RAW)))
        self.bucket.get_object.assert_called_once_with(PREFIX + 'latest.yml')

    def test_browser_download_and_feed_share_cache_but_generate_fresh_signatures(self):
        client = authenticated_client(self)
        with patch('food_compositor.desktop_release_api.time') as clock:
            clock.monotonic.return_value = 10
            metadata = client.get(LATEST)
            self.assertEqual(metadata.status_code, 200)
            self.assertEqual(metadata.json(), {
                'available': True, 'version': '1.0.1', 'filename': NAME, 'size': 121677667,
                'releaseDate': DATE, 'downloadUrl': DOWNLOAD,
            })
            clock.monotonic.return_value = 69
            download = client.get(DOWNLOAD, follow_redirects=False)
            self.check_redirect(download, 'GET', NAME, attachment=True)
            self.check_redirect(self.anonymous.get(UPDATES + NAME, headers={'Range': 'bytes=1-4'}), 'GET', NAME)
            self.bucket.object_exists.assert_not_called()
            self.bucket.get_object.assert_called_once_with(PREFIX + 'latest.yml')
            clock.monotonic.return_value = 70
            self.assertEqual(client.get(LATEST).status_code, 200)
            self.assertEqual(self.bucket.get_object.call_count, 2)

    def check_redirect(self, response, method, name, attachment=False):
        self.assertEqual(response.status_code, 302)
        self.assertEqual(response.headers['cache-control'], 'no-store')
        url = urlsplit(response.headers['location'])
        self.assertEqual(url.scheme, 'https')
        self.assertEqual(url.netloc, 'fixture-bucket.oss-cn-beijing.aliyuncs.com')
        resource = PREFIX + name
        self.assertEqual(unquote(url.path), '/' + resource)
        params = parse_qs(url.query)
        if attachment:
            disposition = f'attachment; filename="{name}"'
            self.assertEqual(params['response-content-disposition'], [disposition])
            resource += '?response-content-disposition=' + disposition
        else:
            self.assertNotIn('response-content-disposition', params)
        self.assertEqual(params['Signature'], [signature(method, params['Expires'][0], resource)])

    def test_sdk_signatures_for_production_transport(self):
        import oss2
        sdk = oss2.Bucket(oss2.Auth('fixture-id', 'fixture-secret'), ENDPOINT, 'fixture-bucket')
        sdk.get_object = self.bucket.get_object
        sdk.object_exists = self.bucket.object_exists
        with patch.object(server, '_oss_bucket', return_value=sdk):
            client = authenticated_client(self)
            self.check_redirect(client.get(DOWNLOAD, follow_redirects=False), 'GET', NAME, attachment=True)
            self.check_redirect(self.anonymous.head(UPDATES + NAME), 'HEAD', NAME)

    def test_historical_blockmap_and_missing_artifact(self):
        for name in (NAME + '.blockmap', 'FrameFood-Setup-1.0.0.exe.blockmap', 'FrameFood-Setup-1.0.0.exe'):
            self.check_redirect(self.anonymous.get(UPDATES + name), 'GET', name)
            self.check_redirect(self.anonymous.head(UPDATES + name), 'HEAD', name)
            self.bucket.object_exists.assert_called_with(PREFIX + name)
        self.bucket.object_exists.return_value = False
        self.assertEqual(self.anonymous.get(UPDATES + 'FrameFood-Setup-0.0.1.exe').status_code, 404)
        self.bucket.get_object.assert_called_once_with(PREFIX + 'latest.yml')

    def test_reject_unexpected_paths_before_any_oss_access(self):
        for name in ('', 'readme.md', 'other/latest.yml', 'latest.yml/', '%2e%2e%2fprivate.jpg',
                     '%2Fattachments', 'x%5Clatest.yml', 'FrameFood-Setup-1.exe', NAME + '.txt',
                     'FrameFood-Setup-1.0.1-beta..bad.exe', 'FrameFood-Setup-1.0.1%00.exe',
                     'FrameFood-Setup-1.0.1.exe%2fwrong.blockmap', 'FrameFood-Setup-1.0.1.exe%0a'):
            with self.subTest(name=name):
                self.assertEqual(self.anonymous.get(UPDATES + name).status_code, 404)
                self.assertEqual(self.anonymous.head(UPDATES + name).status_code, 404)
        self.bucket.get_object.assert_not_called()
        self.bucket.object_exists.assert_not_called()

    def test_disabled_missing_and_invalid_releases(self):
        client = authenticated_client(self)
        with patch.dict(os.environ, {'OSS_ENABLED': 'false'}):
            self.assertEqual(client.get(LATEST).json(), {'available': False})
            self.assertEqual(client.get(DOWNLOAD).status_code, 404)
            self.assertEqual(self.anonymous.get(UPDATES + NAME).status_code, 404)
            self.bucket.get_object.assert_not_called()
        with patch('food_compositor.desktop_release_api.time') as clock:
            clock.monotonic.return_value = 10
            self.bucket.get_object.side_effect = oss_rest.NoSuchKey()
            self.assertEqual(client.get(LATEST).json(), {'available': False})
            clock.monotonic.return_value = 24
            self.assertEqual(self.anonymous.get(UPDATES + 'latest.yml').status_code, 404)
            self.bucket.get_object.assert_called_once_with(PREFIX + 'latest.yml')
            clock.monotonic.return_value = 25
            self.bucket.get_object.side_effect = lambda key: io.BytesIO(RAW + b'\n' * MAX_MANIFEST_BYTES)
            self.assertEqual(client.get(LATEST).json(), {'available': False})
            self.assertEqual(self.bucket.get_object.call_count, 2)
            clock.monotonic.return_value = 40
            self.bucket.get_object.side_effect = lambda key: io.BytesIO(RAW)
            self.assertTrue(client.get(LATEST).json()['available'])
