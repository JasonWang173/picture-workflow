from __future__ import annotations

import gzip
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

import server
from auth_helpers import SITE, authenticated_client
from food_compositor import naming_store
from food_compositor.db_backup import run_db_backup
from food_compositor.naming_store import BUILTIN_RULE, NamingStore
from test_db_backup import MemoryBucket

RULES = "/api/naming/rules"
PRODUCTS = "/api/naming/products"
RULE = {"name": "主图", "prefix": "图文", "mid_tag": "活动", "separator": "_",
        "id_separator": "-", "seq_pad": 3, "require_id": False}


class NamingApiTest(unittest.TestCase):
    def setUp(self):
        self.client = authenticated_client(self)
        self.client.headers["Origin"] = SITE
        self.path = self._accounts_dir / "naming.sqlite3"
        database = patch.object(server.naming_store, "path", self.path)
        database.start()
        self.addCleanup(database.stop)

    def private(self, response, status):
        self.assertEqual(response.status_code, status, response.text)
        self.assertEqual(response.headers["Cache-Control"], "private, no-store")
        self.assertIn("Cookie", response.headers["Vary"])
        return response.json()

    def test_auth_and_origins(self):
        anonymous = TestClient(server.app, base_url=SITE)
        self.addCleanup(anonymous.close)
        for url in (RULES, PRODUCTS):
            self.private(anonymous.get(url), 401)
            self.private(anonymous.post(url, json={}), 401)
        self.client.headers.pop("origin")
        for method, url in (("POST", RULES), ("POST", PRODUCTS), ("PUT", RULES + "/x"),
                            ("DELETE", RULES + "/x"), ("DELETE", PRODUCTS + "/x")):
            self.private(self.client.request(method, url, json={}), 403)
            self.private(self.client.request(method, url, headers={"Origin": "https://wrong.test"}), 403)
        self.assertFalse(self.path.exists())

    def test_rule_library(self):
        self.assertEqual(self.private(self.client.get(RULES), 200), {"rules": [BUILTIN_RULE]})
        self.assertEqual(BUILTIN_RULE["name"], "广义新视频")
        self.private(self.client.put(RULES + "/guangyi", json=RULE), 400)
        self.private(self.client.delete(RULES + "/guangyi"), 400)
        for change in ({"name": "广义新视频"}, {"id": "guangyi"}, {"prefix": "x" * 61}, {"mid_tag": "a\\b"},
                       {"prefix": "../"}, {"separator": "+"}, {"id_separator": "*"}, {"name": "a/b"},
                       {"require_id": "false"}, {"seq_pad": 1}, {"name": "x" * 41}):
            self.private(self.client.post(RULES, json={**RULE, **change}), 400)
        created = self.private(self.client.post(RULES, json=RULE), 201)["rule"]
        self.assertEqual(created["created_by"], "zs")
        self.assertIs(created["require_id"], False)
        self.assertFalse(created["builtin"])
        self.private(self.client.post(RULES, json=RULE), 400)
        url = RULES + "/" + created["id"]
        changed = self.private(self.client.put(url, json={"name": "新主图", "require_id": True}), 200)["rule"]
        self.assertEqual(changed["name"], "新主图")
        self.assertEqual(changed["created_at"], created["created_at"])
        self.assertIs(changed["require_id"], True)
        self.assertEqual(NamingStore(self.path).list_rules(), [BUILTIN_RULE, changed])
        self.private(self.client.delete(url), 200)
        self.private(self.client.delete(url), 404)
        self.private(self.client.put(url, json=RULE), 404)
        self.assertEqual(NamingStore(self.path).list_rules(), [BUILTIN_RULE])

    def test_product_conflicts_and_recency(self):
        def save(product, value, status=200, **options):
            payload = dict(product=product, product_id=value, **options)
            return self.private(self.client.post(PRODUCTS, json=payload), status)

        self.assertEqual(self.private(self.client.get(PRODUCTS), 200), {"products": []})
        for product, value in (("", "1"), ("甲 ", "1"), ("甲\n", "1"), ("甲", 1), ("甲", "３"), ("甲", "1" * 65)):
            save(product, value, 400)
        first = save("甲A", "001")["product"]
        save("乙", "002")
        again = save("甲a", "001")["product"]
        self.assertEqual((again["id"], again["use_count"]), (first["id"], 2))
        self.assertEqual(self.private(self.client.get(PRODUCTS + "?limit=1"), 200)["products"], [again])
        self.assertIn("冲突", save("甲a", "003", 409)["detail"])
        save("丙", "001", 409)
        save("甲A", "002", 409, replace=True)
        updated = save("甲A", "003", replace=True)["product"]
        self.assertEqual(updated["product_id"], "003")
        url = PRODUCTS + "/" + first["id"]
        self.private(self.client.delete(url), 200)
        self.private(self.client.delete(url), 404)
        self.assertEqual([p["product"] for p in NamingStore(self.path).list_products()], ["乙"])


class NamingStorageTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    @patch.object(naming_store, "MAX_CUSTOM_RULES", 1)
    @patch.object(naming_store, "MAX_NAMING_PRODUCTS", 1)
    def test_naming_limits_and_schema_repair(self):
        path = self.root / "team.sqlite3"
        with patch.dict("os.environ", {"NAMING_DB_PATH": str(path)}):
            store = NamingStore()
        store.create_rule(RULE, "editor")
        store.upsert_product("甲", "1", "editor")
        with self.assertRaises(ValueError):
            store.create_rule({**RULE, "name": "其他"}, "editor")
        with self.assertRaises(ValueError):
            store.upsert_product("乙", "2", "editor")
        self.assertEqual(store.upsert_product("甲", "1", "editor")["use_count"], 2)
        with patch.object(store, "_initialize", wraps=store._initialize) as initialize:
            store.list_rules()
            initialize.assert_not_called()
            with closing(sqlite3.connect(path)) as db:
                self.assertEqual(db.execute("PRAGMA journal_mode").fetchone(), ("wal",))
                db.execute("DROP TABLE naming_products")
            self.assertFalse(store.list_products())
            initialize.assert_called_once()

    def test_naming_online_backup(self):
        bucket = MemoryBucket()
        store = NamingStore(self.root / "naming.sqlite3")
        paths = {"naming": store.path}
        self.assertEqual(run_db_backup(bucket, bucket.sdk, paths)["skipped"], ["naming"])
        self.assertFalse(store.path.exists())
        rule = store.create_rule(RULE, "editor")
        product = store.upsert_product("甲", "001", "editor")
        result = run_db_backup(bucket, bucket.sdk, paths)
        key, = result["uploaded"]
        self.assertTrue(key.endswith("-naming.sqlite3.gz"))
        restored = NamingStore(self.root / "restored.sqlite3")
        restored.path.write_bytes(gzip.decompress(bucket.objects[key]))
        with closing(sqlite3.connect(restored.path)) as db:
            self.assertEqual(db.execute("PRAGMA quick_check").fetchall(), [("ok",)])
        self.assertEqual(restored.list_rules(), [BUILTIN_RULE, rule])
        self.assertEqual(restored.list_products(), [product])
