"""Team text library, legacy preset storage and preflight regression coverage."""
from __future__ import annotations

import ast
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from food_compositor.studio_api import StudioJobs
from food_compositor.studio_store import StudioStore

URL = "/api/studio/text-snippets"
PRESETS = "/api/studio/poster-presets"
PREFLIGHT = "/api/studio/preflight"


def open_store(root: Path) -> StudioStore:
    return StudioStore(root / "studio.sqlite3", logo_dir=root / "logos",
                       builtin_fonts_dir=root / "fonts", include_system_fonts=False)


@pytest.fixture
def library(tmp_path):
    store = open_store(tmp_path)
    jobs = StudioJobs(tmp_path / "batches", store, lambda *_: "owner", lambda *_: None,
                      get_username=lambda req: req.headers.get("x-user", "designer"))
    app = FastAPI()
    app.include_router(jobs.router)
    with TestClient(app) as client:
        yield client, store, jobs


def test_python39_syntax():
    root = Path(__file__).resolve().parents[1] / "food_compositor"
    for filename in ("studio_store.py", "studio_api.py"):
        ast.parse((root / filename).read_text(encoding="utf-8"), feature_version=(3, 9))


def test_migration_from_existing_v4_is_atomic_and_seeds_only_once(tmp_path):
    db = tmp_path / "studio.sqlite3"
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.execute("CREATE TABLE studio_schema_migrations (version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)")
        conn.execute("INSERT INTO studio_schema_migrations VALUES (4, '004_poster_preset_batch_slot', '2026-01-01')")
        conn.execute("""CREATE TABLE studio_poster_presets (
            id TEXT PRIMARY KEY, name TEXT, description TEXT, width INTEGER, height INTEGER,
            background TEXT, watermarks_json TEXT, texts_json TEXT, batch_slot_json TEXT,
            created_by TEXT, created_at TEXT, updated_at TEXT)""")
        conn.execute("""INSERT INTO studio_poster_presets VALUES (
            'old', '旧预设', '', 1080, 1920, 'transparent', '[]', '[]', ?, '', '2026-01-01', '2026-01-01')""",
                     ('{"x_pct":0,"y_pct":0,"w_pct":50,"h_pct":25,"fit_mode":"width"}',))

    with patch.object(StudioStore, "_insert_snippet", side_effect=RuntimeError("seed failure")):
        with pytest.raises(RuntimeError, match="seed failure"):
            open_store(tmp_path)
    with closing(sqlite3.connect(db)) as conn:
        assert conn.execute("SELECT version FROM studio_schema_migrations").fetchall() == [(4,)]
        assert not conn.execute("SELECT 1 FROM sqlite_master WHERE name='studio_text_snippets'").fetchone()
        assert "shapes_json" not in [row[1] for row in conn.execute("PRAGMA table_info(studio_poster_presets)")]

    store = open_store(tmp_path)
    old = store.get_poster_preset("old")
    assert old["shapes"] == [] and old["batch_slot"]["fit_mode"] == "width"
    snippets = store.list_text_snippets()
    assert {s["title"] for s in snippets} == {"促销主标", "平台规则", "促销角标", "价格标签", "优惠利益点", "引流口号"}
    assert any(s["content"] == "免费领券\n立享优惠" and s["style"]["stroke_enabled"] for s in snippets)
    assert any(s["content"] == "限时特惠" and s["style"]["bg_enabled"] for s in snippets)
    assert open_store(tmp_path).list_text_snippets() == snippets
    for item in snippets:
        assert store.delete_text_snippet(item["id"])
    assert open_store(tmp_path).list_text_snippets() == []


def test_snippet_crud_search_whitelist_and_optimistic_lock(library):
    client, store, _ = library
    style = {
        "font_size_base": "width", "font_size_pct": 12.34, "font_id": "noto-sans-sc-bold", "align": "right",
        "color": "#D23", "stroke_enabled": True, "stroke_size": 17, "stroke_color": "#FEDCBA", "line_height": 1.5,
        "bg_enabled": True, "bg_radius_pct": 4, "shadow_enabled": True, "shadow_offset_y_pct": -2, "opacity": .75,
    }
    response = client.post(URL, json={"title": "  品牌广告  ", "content": "优惠 20%\n今日 ONLY", "category": "品牌",
                                      "style": dict(style, id="bad", locked=True, offset_x_pct=-52, z_index=111),
                                      "created_by": "spoof", "usage_count": 123})
    assert response.status_code == 201
    item = response.json()
    assert item["created_by"] == "designer" and item["usage_count"] == 0
    assert item["title"] == "品牌广告" and item["content"] == "优惠 20%\n今日 ONLY"
    assert {"id", "locked", "z_index", "offset_x_pct", "content"}.isdisjoint(item["style"])
    assert {key: item["style"][key] for key in style} == {**style, "color": "#DD2233"}
    for search in ("广告", "only", "%"):
        found = client.get(URL, params={"category": "品牌", "query": search}, headers={"x-user": "other"})
        assert found.headers["cache-control"] == "private, no-store"
        assert found.json()["snippets"] == [item]
    assert client.get(URL, params={"q": "only", "category": "促销"}).json()["snippets"] == []
    assert client.get(URL, params={"q": "_"}).json()["snippets"] == []
    path = URL + "/" + item["id"]
    assert client.put(path, json={"title": "无版本"}).status_code == 400
    version = {"expected_updated_at": item["updated_at"]}
    assert store.increment_text_snippet_usage(item["id"])
    updated = client.put(path, json={"content": "更新", **version}).json()
    assert updated["style"] == item["style"] and updated["usage_count"] == 1
    assert updated["content"] == "更新" and updated["updated_at"] != item["updated_at"]
    assert client.put(path, json={"title": "旧版本", **version}).status_code == 409
    assert client.delete(path, params=version).status_code == 409
    # A fresh service instance must see the same normalized styles and version, not only the writer.
    assert open_store(store.db_path.parent).list_text_snippets(category="品牌") == [updated]
    assert client.delete(path, params={"expected_updated_at": updated["updated_at"]}).status_code == 200
    assert client.delete(path).status_code == 404
    assert client.put(path, json=version).status_code == 404


def test_invalid_snippets_and_failed_updates_do_not_corrupt_saved_item(library):
    client, store, _ = library
    payload = {"title": "标题", "content": "文案"}
    item = client.post(URL, json=payload).json()
    assert item["category"] == "常用文案"
    for invalid in ({"title": ""}, {"title": "a" * 81}, {"content": "\n"}, {"content": "x" * 501},
                    {"category": "x" * 33}, {"category": False}, {"style": None}, {"style": ["f"]},
                    {"style": {"font_id": "../abc"}}, {"style": {"color": "url(...)"}},
                    {"style": {"align": "middle"}}, {"style": {"font_size_pct": 0}},
                    {"style": {"line_height": 5}}, {"style": {"stroke_size": 101}},
                    {"style": {"shadow_opacity": True}}):
        assert client.post(URL, json={**payload, **invalid}).status_code == 400
        response = client.put(URL + "/" + item["id"], json={**invalid, "expected_updated_at": item["updated_at"]})
        assert response.status_code == 400
    assert client.post(URL, content=b"x" * 16385).status_code == 413
    assert store.list_text_snippets(category="常用文案") == [item]


def test_concurrent_snippet_writers_and_capacity(library):
    client, store, _ = library
    first = store.list_text_snippets()[0]

    def update(title):
        return client.put(URL + "/" + first["id"], json={
            "title": title, "expected_updated_at": first["updated_at"],
        }).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(update, ("改稿 A", "改稿 B"))) == [200, 409]
    with closing(sqlite3.connect(store.db_path)) as conn, conn:
        conn.executemany("""INSERT INTO studio_text_snippets
            (id, title, content, style_json, created_by, created_at, updated_at)
            VALUES (?, 'n', 'x', '{}', '', '', '')""", ((str(i),) for i in range(493)))
    with ThreadPoolExecutor(max_workers=2) as pool:
        def add(title):
            return client.post(URL, json={"title": title, "content": "末条"}).status_code
        assert sorted(pool.map(add, ("A", "B"))) == [201, 400]
    assert len(store.list_text_snippets()) == 500


def test_preset_shapes_round_trip_preserves_legacy_writes(library):
    client, _, _ = library
    shapes = [{"id": "hole", "variant": "circle", "fill_mode": "cutout", "z_index": 100},
              {"id": "curve", "variant": "brush_arrow", "points": [[0, 1], [1, 0]], "locked": True}]
    result = client.post(PRESETS, json={"name": "模板", "width": 300, "height": 400, "shapes": shapes})
    assert result.status_code == 201
    saved = result.json()
    assert saved["shapes"][0]["fill_mode"] == "cutout"
    assert saved["shapes"][1]["points"] == [[0, 1], [1, 0]] and saved["shapes"][1]["locked"]
    path = PRESETS + "/" + saved["id"]
    assert client.put(path, json={"name": "重命名"}).json()["shapes"] == saved["shapes"]
    for invalid in (None, "[]", [{}] * 25, [{"variant": "brush_arrow", "points": [[0, 1]]}]):
        assert client.put(path, json={"shapes": invalid}).status_code == 400
    assert client.get(PRESETS).json()["presets"][0]["shapes"] == saved["shapes"]
    assert client.put(path, json={"shapes": []}).json()["shapes"] == []


def test_preflight_allows_bounded_freehand_paths_and_rejects_malformed_shapes(library):
    client, _, _ = library
    paths = [{"id": f"stroke-{n}", "variant": "brush_arrow",
              "points": [[i / 255, (255 - i) / 255] for i in range(256)]} for n in range(24)]
    response = client.post(PREFLIGHT, json={"shapes": paths})
    assert response.status_code == 200 and response.json()["has_cutout"] is False
    assert client.post(PREFLIGHT, json={"shapes": "bad"}).status_code == 400
    assert client.post(PREFLIGHT, content=b"x" * (512 * 1024 + 1)).status_code == 413


def test_preflight_checks_effective_callouts_and_cutout(library):
    client, store, jobs = library
    callout = {"id": "dim", "variant": "dimension_bar", "callout_text": "尺寸", "callout_font_id": "demo"}
    cutout = {"id": "slot", "variant": "rect", "fill_mode": "cutout"}
    with patch.object(store, "font_map", return_value={"demo": ("demo.ttf", 400)}), \
         patch.object(store, "default_font_id", return_value="demo"), \
         patch("food_compositor.studio_api.font_supports_text_chars", return_value=(False, ["寸"])) as check:
        result = client.post(PREFLIGHT, json={"glyphs": {"demo": "尺"}, "shapes": [callout, cutout]}).json()
        assert result["missing"] == {"demo": ["寸"]} and result["has_cutout"]
        check.assert_called_once_with("demo.ttf", 400, "尺寸")
        result = client.post(PREFLIGHT, json={"shapes": [{**callout, "callout_font_id": "missing"}]}).json()
        assert result["unavailable"] == ["missing"]
        inactive = [{**callout, "enabled": False}, {**cutout, "opacity": 0}]
        result = client.post(PREFLIGHT, json={"shapes": inactive}).json()
        assert not result["has_cutout"] and not result["missing"]
        assert client.post(PREFLIGHT, json={"shapes": [{**callout, "callout_text": "长" * 81}]}).status_code == 400
        with patch.object(store, "default_font_spec", return_value=("demo.ttf", 400)):
            resources = jobs._resolve_recipe_resources({}, override={"shapes": {"dim": {**callout, "added": True}}})
            assert resources[2:] == ({"demo": ("demo.ttf", 400)}, ("demo.ttf", 400))
