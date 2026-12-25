from __future__ import annotations

import hashlib
import io
import json
import os
import tempfile
import time
import unittest
import zipfile
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.parse import unquote

from PIL import Image

import server
from auth_helpers import SITE, authenticated_client
from food_compositor import composition_archive
from food_compositor.archive_thumbs import ArchiveThumbCache, archive_thumb_key
from food_compositor.record_cache import RecordCache
from test_catalogs import FakeStorage

API = "/api/composition-archive"
FOLDER = "2026-12-24-zs（2）"
BATCH = "a123456789ab"
ORIGIN = {"Origin": SITE}


def picture(mode="RGB", fmt="JPEG", size=(1200, 1800)):
    data = io.BytesIO()
    Image.new(mode, size, "white").save(data, fmt)
    return data.getvalue()


class ThumbnailTests(unittest.TestCase):
    def test_single_decode_atomic_write_hit_throttle_and_decode_fallback(self):
        with tempfile.TemporaryDirectory() as root:
            cache = ArchiveThumbCache(root)
            load = Mock(return_value=picture("RGBA", "PNG"))
            key = archive_thumb_key("a", "x", "1")
            self.assertNotEqual(key, archive_thumb_key("a", "x", "2"))
            with ThreadPoolExecutor(8) as pool:
                images = list(pool.map(lambda _: cache.get_or_create(key, load), range(12)))
            load.assert_called_once()
            self.assertEqual(len(set(images)), 1)
            with Image.open(io.BytesIO(images[0])) as thumb:
                self.assertEqual((thumb.format, thumb.size, thumb.mode), ("JPEG", (480, 720), "RGB"))
            path = Path(root) / key
            with patch("food_compositor.archive_thumbs.os.utime") as touch:
                self.assertEqual(cache.get_or_create(key, load), images[0])
                touch.assert_not_called()
            old = time.time() - 120
            os.utime(path, (old, old))
            cache.get_or_create(key, load)
            self.assertGreater(path.stat().st_mtime, old)
            self.assertIsNone(cache.get_or_create("gone", lambda: None))
            self.assertEqual(cache.get_or_create("broken", lambda: b"broken"), b"broken")
            self.assertEqual(list(Path(root).iterdir()), [path])

    def test_lru_prunes_on_file_count_and_bytes(self):
        content = picture(size=(40, 20))
        for limits in ({"max_files": 5}, {"max_bytes": 5 * len(content)}):
            with self.subTest(limits=limits), tempfile.TemporaryDirectory() as root:
                cache = ArchiveThumbCache(root, **limits)
                for n in range(5):
                    cache.get_or_create(str(n), lambda: content)
                    old = time.time() - 300 + n
                    os.utime(Path(root) / f"{n}.jpg", (old, old))
                cache.get_or_create("0", lambda: None)
                cache.get_or_create("5", lambda: content)
                self.assertEqual({p.stem for p in Path(root).iterdir()}, {"0", "3", "4", "5"})


class SpaceStationTests(unittest.TestCase):
    def setUp(self):
        self.storage = FakeStorage()
        self.client = authenticated_client(self)
        self.cache = ArchiveThumbCache(self._accounts_dir / "cache")
        for obj, attr, value in [(server, "_oss_bucket", lambda: self.storage.bucket),
                                 (server, "_oss_sdk", lambda: self.storage.sdk),
                                 (server, "archive_thumbs", self.cache),
                                 (composition_archive, "_catalogs", RecordCache())]:
            change = patch.object(obj, attr, value)
            change.start()
            self.addCleanup(change.stop)
        self.now = datetime.now(timezone.utc)
        self.owner = hashlib.sha256(b"account:zs").hexdigest()

    def save(self, n, *, username="zs", owner=None, content=None, **fields):
        entry = f"{BATCH}-{n:09d}"
        owner = owner or self.owner
        saved = (self.now - timedelta(minutes=300 - n)).isoformat()
        record = {"id": entry, "section": "history", "username": username, "download_folder": FOLDER,
                  "product_name": f"Food{n}", "template_name": "A" if n % 2 else "B", "name": "促销.jpg",
                  "saved_at": saved, "expires_at": (self.now + timedelta(days=6)).isoformat(),
                  "width": 1200, "height": 1800, "exported": False, **fields}
        base = f"{server.ARCHIVE_PREFIX}{owner}/{entry}"
        self.storage.put(base + ".json", json.dumps(record))
        self.storage.put(base + ".jpg", content or f"jpg-{n}".encode())
        return owner + "~" + entry

    def post(self, suffix, payload):
        return self.client.post(API + suffix, headers=ORIGIN, json=payload)

    def test_thumbnail_never_replaces_an_original_or_marks_it_exported(self):
        original = picture()
        ref = self.save(1, content=original)
        url = f"{API}/{ref}/image"
        initial = self.storage.objects.copy()
        for _ in range(2):
            response = self.client.get(url + "?thumb=1")
            self.assertEqual(response.headers["Cache-Control"], "private, max-age=3600")
            self.assertIn("Cookie", response.headers["Vary"])
            with Image.open(io.BytesIO(response.content)) as image:
                self.assertEqual((image.format, image.width, image.height), ("JPEG", 480, 720))
        self.assertEqual(sum(key.endswith(".jpg") for key in self.storage.reads), 1)
        self.assertEqual(self.client.get(url).content, original)
        self.assertEqual(self.storage.objects, initial)
        response = self.client.get(url + "?download=true&thumb=1")
        self.assertEqual(response.content, original)
        self.assertIn("attachment", response.headers["Content-Disposition"])
        self.assertIn("Cookie", response.headers["Vary"])
        self.assertEqual(response.headers["Cache-Control"], "private, no-store")
        self.assertTrue(json.loads(next(v for k, v in self.storage.objects.items() if k.endswith(".json")))["exported"])
        self.save(1, section="trash", content=original)
        self.assertEqual(self.client.get(url + "?thumb=1").status_code, 200)
        self.assertEqual(self.client.get(url + "?download=true&thumb=1").status_code, 404)
        self.save(1, expires_at=self.now.isoformat())
        self.assertEqual(self.client.get(url + "?thumb=1").status_code, 404)

    def test_directory_previews_are_per_account_and_match_pages(self):
        for n in range(1, 12):
            self.save(n)
        self.save(12, section="trash", username=None)
        params = {"view": "batch_folders", "previews": 7}
        for client, allowed in [(self.client, True), (authenticated_client(self, "bob"), False)]:
            response = client.get(API, params=params)
            self.assertEqual(response.headers["Cache-Control"], "private, no-store")
            self.assertIn("Cookie", response.headers["Vary"])
            group, = response.json()["folders"]
            self.assertEqual(group["templates"], [{"name": "A", "count": 6}, {"name": "B", "count": 5}])
            previews = group["preview_items"]
            self.assertEqual(len(previews), 7)
            self.assertTrue(group["more_preview_key"].endswith("-000000004"))
            self.assertTrue(all(item["can_manage"] is allowed and item["width"] == 1200 for item in previews))
            page = client.get(API, params={"view": "page", "folder": FOLDER, "batch": BATCH, "limit": 7}).json()
            self.assertEqual([p["archive_key"] for p in previews], [p["archive_key"] for p in page["items"]])
        group, = self.client.get(API, params={**params, "section": "trash"}).json()["folders"]
        self.assertEqual(group["username"], "zs")
        self.assertTrue(group["preview_items"][0]["can_manage"])
        self.assertNotIn("preview_items", self.client.get(API + "?view=batch_folders").json()["folders"][0])
        self.assertEqual(self.client.get(API + "?view=batch_folders&previews=13").status_code, 400)

    def test_search_filters_whole_batch_and_binds_cursor(self):
        for n in range(20):
            self.save(n, product_name="Cold TEA" if n < 14 else "coffee")
        params = {"view": "page", "folder": FOLDER, "batch": BATCH, "limit": 3, "q": " tea ", "template_name": "A"}
        seen = []
        while True:
            data = self.client.get(API, params=params).json()
            self.assertEqual(data["total"], 7)
            self.assertEqual(data["templates"], [{"name": "A", "count": 7}, {"name": "B", "count": 7}])
            seen.extend(int(item["id"][-9:]) for item in data["items"])
            if not data["next_cursor"]:
                break
            params["cursor"] = data["next_cursor"]
        self.assertEqual(seen, [13, 11, 9, 7, 5, 3, 1])
        for bad in ({"q": "coffee"}, {"template_name": "B"}, {"cursor": "!"}, {"q": "x" * 121}):
            self.assertEqual(self.client.get(API, params={**params, **bad}).status_code, 400)

    def test_batch_permissions_idempotence_origin_and_partial_failure(self):
        mine = [self.save(1), self.save(2)]
        other = self.save(3, username="bob", owner="b" * 64)
        legacy = self.save(4, username=None, owner="c" * 64, download_folder=None)
        missing = self.save(5, expires_at=self.now.isoformat())
        for suffix in ("/batch/trash", "/batch/restore", "/export-zip"):
            payload = {"entry_keys": mine, "mode": "selected"}
            self.assertEqual(self.client.post(API + suffix, json=payload).status_code, 403)
            self.assertEqual(self.client.post(API + suffix, json=payload, headers={"Origin": "https://other.test"}).status_code, 403)
        for operation, target in [("trash", "trash"), ("restore", "history")]:
            suffix = "/batch/" + operation
            for refs, status in [([], 400), ([str(i) for i in range(201)], 400), ([other, legacy], 403), ([missing], 404)]:
                self.assertEqual(self.post(suffix, {"entry_keys": refs}).status_code, status)
            result = self.post(suffix, {"entry_keys": [*mine, other, legacy, missing, mine[0]]}).json()
            self.assertEqual([r["archive_key"] for r in result["succeeded"]], mine)
            self.assertTrue(all(r["can_manage"] and r["section"] == target for r in result["succeeded"]))
            self.assertEqual([r["status"] for r in result["failed"]], [403, 403, 404])
            self.assertEqual(self.post(suffix, {"entry_keys": mine}).json()["succeeded"], result["succeeded"])
            stored = self.client.get(API).json()["items"]
            self.assertTrue(all(r["section"] == (target if r["archive_key"] in mine else "history") for r in stored))

    def test_zip_is_lossless_flat_bounded_and_cleans_up(self):
        mine, other = self.save(1), self.save(2, username="bob", owner="b" * 64)
        unsafe = self.save(3, name="../foo\\bar.jpg")
        trash = self.save(4, section="trash")
        expired = self.save(5, expires_at=self.now.isoformat())
        before = self.storage.objects.copy()
        selected = {"mode": "selected", "entry_keys": [mine, other, unsafe, trash, expired, mine], "filename": "../今日\n合成"}
        batch = {"mode": "batch", "folder": FOLDER, "batch": BATCH, "template_name": "A", "q": "food"}
        with patch.object(tempfile, "tempdir", str(self._accounts_dir)):
            for payload, expected in [(selected, [1, 2, 3]), (batch, [3, 1])]:
                response = self.post("/export-zip", payload)
                self.assertEqual(response.status_code, 200, response.content[:160])
                self.assertIn("Cookie", response.headers["Vary"])
                self.assertEqual(response.headers["Cache-Control"], "private, no-store")
                name = unquote(response.headers["Content-Disposition"].split("UTF-8''")[1])
                self.assertTrue(name.endswith(".zip") and "/" not in name and "\n" not in name)
                with zipfile.ZipFile(io.BytesIO(response.content)) as output:
                    self.assertEqual([output.read(n) for n in output.namelist()], [f"jpg-{n}".encode() for n in expected])
                    self.assertTrue(all("/" not in info.filename and "\\" not in info.filename and info.compress_type == zipfile.ZIP_STORED
                                        for info in output.infolist()))
                    if payload == selected:
                        self.assertIn("促销_2.jpg", output.namelist())
                self.assertFalse(list(self._accounts_dir.glob("*.zip")))
            self.assertEqual(self.storage.objects, before)
            with patch.object(server, "ARCHIVE_ZIP_MAX_BYTES", 5):
                self.assertEqual(self.post("/export-zip", selected).status_code, 400)
            with patch.object(server, "ARCHIVE_ZIP_MAX_ITEMS", 1):
                self.assertEqual(self.post("/export-zip", batch).status_code, 400)
            for fields, status in [({"entry_keys": [trash, expired]}, 404), ({"entry_keys": []}, 400),
                                   ({"entry_keys": [str(i) for i in range(201)]}, 400),
                                   ({"mode": "batch", "folder": ".."}, 400),
                                   ({"mode": "batch", "folder": FOLDER, "batch": "xyz"}, 400)]:
                self.assertEqual(self.post("/export-zip", {**selected, **fields}).status_code, status)
            self.assertFalse(list(self._accounts_dir.glob("*.zip")))
