from __future__ import annotations

import base64
import hashlib
import hmac
import io
import os
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

from tools import publish_desktop_release as publisher


def manifest(data: bytes, version: str = "1.0.1") -> bytes:
    name = f"FrameFood-Setup-{version}.exe"
    digest = base64.b64encode(hashlib.sha512(data).digest()).decode("ascii")
    return (
        f"version: {version}\nfiles:\n  - url: {name}\n    sha512: {digest}\n    size: {len(data)}\n"
        f"path: {name}\nsha512: {digest}\nreleaseDate: '2026-12-30T08:10:00.000Z'\n"
    ).encode()


class DesktopReleaseAclTests(unittest.TestCase):
    def test_release_puts_sign_the_private_acl_but_reads_and_regular_uploads_do_not(self):
        release = publisher.make_bucket({
            "OSS_ACCESS_KEY_ID": "test-id", "OSS_ACCESS_KEY_SECRET": "test-secret",
            "OSS_ENDPOINT": "https://oss.example.test", "OSS_BUCKET": "test-bucket",
        })
        regular = publisher.oss_rest.Bucket(release.auth, "https://oss.example.test", "test-bucket")
        installer = "FrameFood-Setup-1.0.1.exe"
        with tempfile.TemporaryDirectory() as folder, patch("urllib.request.urlopen") as send:
            path = Path(folder) / installer
            path.write_bytes(b"fixture")
            release.put_object_from_file(installer, str(path))
            release.put_object_from_file(installer + ".blockmap", str(path))
            release.put_object("latest.yml", b"fixture")
            release.get_object("latest.yml")
            regular.put_object("template.png", b"fixture")
        self.assertEqual(send.call_count, 5)
        for index, call in enumerate(send.call_args_list):
            request = call.args[0]
            headers = {k.lower(): v for k, v in request.header_items()}
            if index < 3:
                self.assertEqual(headers["x-oss-object-acl"], "private")
            else:
                self.assertNotIn("x-oss-object-acl", headers)
            acl = "x-oss-object-acl:private\n" if index < 3 else ""
            canonical = (
                f"{request.get_method()}\n\n{headers.get('content-type', '')}\n{headers['date']}\n"
                f"{acl}/test-bucket{request.selector}"
            )
            digest = hmac.new(b"test-secret", canonical.encode(), hashlib.sha1).digest()
            self.assertEqual(headers["authorization"], "OSS test-id:" + base64.b64encode(digest).decode())


class DesktopPublisherTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dist = Path(temp.name)
        self.installer = self.dist / "FrameFood-Setup-1.0.1.exe"
        self.installer.write_bytes(b"test installer")
        self.blockmap = self.dist / (self.installer.name + ".blockmap")
        self.blockmap.write_bytes(b"test blockmap")
        self.latest = self.dist / "latest.yml"
        self.latest.write_bytes(manifest(self.installer.read_bytes()))
        self.settings = {
            "OSS_ACCESS_KEY_ID": "mock-id",
            "OSS_ACCESS_KEY_SECRET": "mock-secret",
            "OSS_BUCKET": "test-bucket",
            "OSS_ENDPOINT": "https://oss.example.test",
        }
        storage = patch.object(publisher.oss_rest, "Bucket", autospec=True)
        self.constructor = storage.start()
        self.addCleanup(storage.stop)
        self.bucket = self.constructor.return_value
        self.bucket.get_object.side_effect = publisher.oss_rest.NoSuchKey()
        self.uploads = []
        self.bucket.put_object_from_file.side_effect = lambda key, path: self.uploads.append((key, Path(path).read_bytes()))
        self.bucket.put_object.side_effect = lambda key, data: self.uploads.append((key, data))

    def cli(self, *args, settings=None):
        output = io.StringIO()
        with patch.dict(os.environ, settings or {}, clear=True), redirect_stdout(output), redirect_stderr(output):
            result = publisher.main(["--dist", str(self.dist), *args])
        return result, output.getvalue()

    def test_dry_run_verifies_artifacts_without_credentials_or_network(self):
        result, text = self.cli("--dry-run")
        self.assertEqual(result, 0)
        self.assertIn("v1.0.1", text)
        self.assertIn("14 字节", text)
        self.assertIn("desktop-releases/win-x64/" + self.blockmap.name, text)
        self.assertIn(publisher.CHECK_URL, text)
        self.constructor.assert_not_called()

    def test_missing_empty_changed_and_oversized_files_are_rejected_before_oss(self):
        for file in (self.latest, self.installer, self.blockmap):
            with self.subTest(name=file.name):
                original = file.read_bytes()
                file.unlink()
                self.assertEqual(self.cli("--dry-run")[0], 1)
                file.write_bytes(b"")
                self.assertEqual(self.cli("--dry-run")[0], 1)
                file.write_bytes(original)
        self.installer.write_bytes(b"Test installer")
        result, text = self.cli(settings=self.settings)
        self.assertEqual(result, 1)
        self.assertIn("SHA-512", text)
        self.installer.write_bytes(b"short")
        self.assertIn("大小", self.cli(settings=self.settings)[1])
        self.latest.write_bytes(b"x" * (64 * 1024 + 1))
        self.assertIn("64 KB", self.cli(settings=self.settings)[1])
        self.constructor.assert_not_called()

    def test_env_file_wins_no_shell_no_secret_output_and_manifest_last(self):
        env = self.dist / ".env"
        env.write_text(
            "export OSS_ENDPOINT=https://oss-private.example.test\n"
            "OSS_ACCESS_KEY_SECRET='$(echo literal)#=/+' # ignored\n"
            'OSS_DESKTOP_RELEASE_PREFIX="updates/windows"\n'
            "OTHER=not executed\n",
            encoding="utf-8-sig",
        )
        result, text = self.cli("--env-file", str(env), settings=self.settings)
        self.assertEqual(result, 0, text)
        args, kwargs = self.constructor.call_args
        self.assertEqual(args[0].access_key_secret, "$(echo literal)#=/+")
        self.assertEqual(args[1:], ("https://oss-private.example.test", "test-bucket"))
        self.assertGreaterEqual(kwargs["connect_timeout"], 300)
        self.assertIs(kwargs["private_uploads"], True)
        self.assertNotIn("mock-id", text)
        self.assertNotIn("literal", text)
        self.assertEqual(self.uploads, [
            ("updates/windows/" + path.name, path.read_bytes())
            for path in (self.installer, self.blockmap, self.latest)
        ])

    def test_disabled_or_invalid_config_never_uploads(self):
        for settings in ({}, dict(self.settings, OSS_ENABLED="0"),
                         dict(self.settings, OSS_DESKTOP_RELEASE_PREFIX="../templates")):
            self.assertEqual(self.cli(settings=settings)[0], 1)
        env = self.dist / ".env"
        env.write_text('OSS_ACCESS_KEY_SECRET="private-unclosed\n', encoding="utf-8")
        result, text = self.cli("--env-file", str(env), settings=self.settings)
        self.assertEqual(result, 1)
        self.assertNotIn("private-unclosed", text)
        self.constructor.assert_not_called()

    def test_failed_transfer_never_replaces_latest(self):
        self.bucket.put_object_from_file.side_effect = [None, publisher.oss_rest.OssError("HTTP 503 mock-id mock-secret")]
        result, text = self.cli(settings=self.settings)
        self.assertEqual(result, 1)
        self.assertIn("HTTP 503", text)
        self.assertNotIn("mock-id", text)
        self.assertNotIn("mock-secret", text)
        self.assertEqual(self.bucket.put_object_from_file.call_count, 2)
        self.bucket.put_object.assert_not_called()

    def test_changed_artifact_during_upload_does_not_publish_manifest(self):
        self.bucket.put_object_from_file.side_effect = lambda key, path: self.installer.write_bytes(b"new")
        self.assertEqual(self.cli(settings=self.settings)[0], 1)
        self.bucket.put_object.assert_not_called()

    def test_republishing_identical_version_is_idempotent_and_conflicts_fail(self):
        self.bucket.get_object.side_effect = [
            io.BytesIO(self.latest.read_bytes()),
            io.BytesIO(manifest(b"other")),
            io.BytesIO(manifest(b"newer", "1.0.10")),
        ]
        self.assertEqual(self.cli(settings=self.settings)[0], 0)
        self.assertIn("递增版本", self.cli(settings=self.settings)[1])
        self.assertIn("阻止降级", self.cli(settings=self.settings)[1])
        self.assertEqual(self.uploads, [])

    def test_refreshes_remote_pointer_after_upload_before_committing(self):
        self.bucket.get_object.side_effect = [
            io.BytesIO(manifest(b"old", "1.0.1-beta.9")),
            io.BytesIO(manifest(b"new", "1.0.2")),
        ]
        self.assertEqual(self.cli(settings=self.settings)[0], 1)
        self.assertEqual(len(self.uploads), 2)
        self.bucket.put_object.assert_not_called()
