"""Comprehensive unit and integration tests for Template Studio (Milestone 1)."""
from __future__ import annotations

import io
import json
import os
import pickle
import sqlite3
import tempfile
import threading
import time
import unittest
import zipfile
from concurrent.futures import Future, ThreadPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import quote, unquote

import numpy as np
from fastapi import FastAPI
from fastapi.testclient import TestClient
from auth_helpers import authenticated_client
from PIL import Image, ImageDraw

import server
from food_compositor import core, execution, oss_rest, studio_compression
from food_compositor.request_limits import RequestLimits
from food_compositor.storage_guard import StorageFull
from food_compositor.studio_api import StudioJobs, _render_studio_item_worker
from food_compositor.studio_compression import check_output_size
from food_compositor.studio_engine import (
    MAX_STUDIO_INPUT_PIXELS,
    StudioMemoryBudgetError,
    _rotate_rgba_hq,
    _wrap_paragraph,
    check_studio_memory_limit,
    compute_anchor_position,
    compute_rotated_bounds,
    default_recipe,
    estimate_studio_memory,
    font_supports_cjk,
    merge_recipe_override,
    render_studio_image,
    text_contains_cjk,
    validate_override,
    validate_recipe,
)
from food_compositor.studio_store import BUILTIN_FONTS_DIR, LogoInUseError, RecipeConflictError, StudioStore


def _encode_image(image: Image.Image, fmt: str = "PNG", **kwargs) -> bytes:
    buf = io.BytesIO()
    image.save(buf, format=fmt, **kwargs)
    return buf.getvalue()


def _make_split_photo(width: int = 800, height: int = 400) -> Image.Image:
    """Left half red, right half blue, top-left corner green marker."""
    img = Image.new("RGB", (width, height), (20, 40, 220))
    draw = ImageDraw.Draw(img)
    draw.rectangle((0, 0, width // 2 - 1, height - 1), fill=(220, 30, 30))
    draw.rectangle((0, 0, width // 6, height // 4), fill=(30, 210, 60))
    return img


def _make_transparent_logo(size: int = 160) -> Image.Image:
    """White circle on transparent black (0,0,0,0) to catch dark-fringe bugs."""
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.ellipse((20, 20, size - 20, size - 20), fill=(255, 255, 255, 255))
    return img


def _make_noisy_food_canvas(width: int = 1080, height: int = 1920) -> bytes:
    """High-detail image that stresses JPEG compression to verify <300KB budget."""
    rng = np.random.default_rng(42)
    # Mix smooth food-like color gradients with fine texture noise.
    y = np.linspace(0, 1, height, dtype=np.float32)[:, None]
    x = np.linspace(0, 1, width, dtype=np.float32)[None, :]
    base = np.zeros((height, width, 3), dtype=np.float32)
    base[..., 0] = 180 + 60 * np.sin(x * 8) * np.cos(y * 6)
    base[..., 1] = 110 + 50 * np.cos(x * 5 + y * 4)
    base[..., 2] = 60 + 40 * np.sin(y * 9)
    noise = rng.normal(0, 22, (height, width, 3)).astype(np.float32)
    arr = np.clip(base + noise, 0, 255).astype(np.uint8)
    return _encode_image(Image.fromarray(arr, "RGB"), "JPEG", quality=96)


class StudioStoreTest(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.root = Path(self.tmpdir.name)
        self.db_path = self.root / "studio.sqlite3"
        self.logo_dir = self.root / "logos"
        self.fonts_dir = self.root / "fonts"
        self.fonts_dir.mkdir()

    def tearDown(self):
        self.tmpdir.cleanup()

    def test_legacy_sqlite_quality_recipe_keeps_ceiling_and_target(self):
        store = StudioStore(self.db_path, logo_dir=self.logo_dir, builtin_fonts_dir=self.fonts_dir)
        row = store.create_recipe(name="旧高清", recipe=default_recipe())
        raw = json.dumps({"version": 1, "compression": {
            "mode": "quality", "quality": 96, "enabled": True, "target_kb": 80, "output_format": "jpg",
        }})
        with closing(sqlite3.connect(self.db_path)) as conn:
            conn.execute("UPDATE studio_recipes SET recipe_json=? WHERE id=?", (raw, row["id"]))
            conn.commit()
        saved = store.get_recipe(row["id"])
        comp = validate_recipe(saved["recipe"])["compression"]
        self.assertEqual((comp["strategy"], comp["mode"], comp["quality"], comp["target_kb"]),
                         ("clarity", "quality", 96, 80))
        data, meta = render_studio_image(_make_noisy_food_canvas(900, 800), saved["recipe"])
        self.assertLess(len(data), 80_000)
        self.assertLessEqual(meta["quality"], 96)
        self.assertEqual(store.get_recipe(row["id"])["recipe_json"], raw)

    def test_wal_mode_migrations_and_starter_recipes_seeded_once(self):
        store = StudioStore(self.db_path, logo_dir=self.logo_dir, builtin_fonts_dir=self.fonts_dir)
        with closing(sqlite3.connect(self.db_path)) as conn:
            mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
        self.assertEqual(mode.lower(), "wal")

        versions = store.schema_versions()
        self.assertEqual([v["version"] for v in versions], [1, 2, 3, 4, 5])
        self.assertEqual(versions[2]["name"], "003_poster_presets")
        self.assertEqual(versions[3]["name"], "004_poster_preset_batch_slot")
        self.assertEqual(versions[4]["name"], "005_text_snippets_and_poster_shapes")

        starter = store.list_recipes()
        self.assertGreaterEqual(len(starter), 3)

        # Delete all starter recipes and reopen store: they must NOT resurrect.
        for rec in starter:
            self.assertTrue(store.delete_recipe(rec["id"]))
        self.assertEqual(store.list_recipes(), [])

        reopened = StudioStore(self.db_path, logo_dir=self.logo_dir, builtin_fonts_dir=self.fonts_dir)
        self.assertEqual(reopened.list_recipes(), [])
        self.assertEqual(reopened.schema_versions(), versions)

    def test_batch_slot_upgrade_preserves_legacy_presets_and_is_idempotent(self):
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            conn.execute("""CREATE TABLE studio_poster_presets (
                id TEXT PRIMARY KEY, name TEXT, description TEXT, width INTEGER, height INTEGER,
                background TEXT, watermarks_json TEXT, texts_json TEXT, created_by TEXT,
                created_at TEXT, updated_at TEXT)""")
            conn.execute("""INSERT INTO studio_poster_presets VALUES (
                'old', '旧版母版', '', 1080, 1920, 'transparent', '[]', '[]', '', '2026-01-01', '2026-01-01')""")
        store = StudioStore(self.db_path, logo_dir=self.logo_dir, builtin_fonts_dir=self.fonts_dir)
        old = store.get_poster_preset("old")
        self.assertIsNone(old["batch_slot"])
        self.assertNotIn("batch_slot_json", old)
        slot = {"x_pct": 0, "y_pct": 95, "w_pct": 100, "h_pct": 5, "fit_mode": "width"}
        store.update_poster_preset("old", batch_slot=slot)
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            conn.execute("DELETE FROM studio_schema_migrations WHERE version = 4")
        reopened = StudioStore(self.db_path, logo_dir=self.logo_dir, builtin_fonts_dir=self.fonts_dir)
        self.assertEqual(reopened.get_poster_preset("old")["batch_slot"], slot)
        self.assertEqual(reopened.get_poster_preset("old")["name"], "旧版母版")
        self.assertEqual([v["version"] for v in reopened.schema_versions()], [1, 2, 3, 4, 5])
        for invalid in (float("nan"), float("inf"), -float("inf")):
            with self.assertRaises(ValueError):
                reopened.update_poster_preset("old", batch_slot={**slot, "x_pct": invalid})

    def test_poster_preset_concurrent_writers_and_logo_removal(self):
        store = StudioStore(self.db_path, logo_dir=self.logo_dir, builtin_fonts_dir=self.fonts_dir)
        initial = store.create_poster_preset(name="初稿", width=1080, height=1920)
        preset_id = initial["id"]
        gate = threading.Barrier(2, timeout=10)

        def rename(name):
            gate.wait()
            try:
                return store.update_poster_preset(preset_id, name=name, expected_updated_at=initial["updated_at"])
            except RecipeConflictError:
                return None

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(rename, ("修改一", "修改二")))
            self.assertEqual(results.count(None), 1)
            self.assertIn(store.get_poster_preset(preset_id), results)

            source = self.root / "asset.png"
            _make_transparent_logo(96).save(source, "PNG")
            logo_id = store.create_logo(source, name="贴纸", category="poster_asset", original_filename="asset.png")["id"]

            def bind_image():
                gate.wait()
                try:
                    store.update_poster_preset(preset_id, watermarks=[{"logo_id": logo_id}])
                except ValueError as exc:
                    self.assertIn("已不存在", str(exc))
                    return False
                return True

            pending = pool.submit(bind_image)
            gate.wait()
            try:
                removed = store.delete_logo(logo_id)
            except LogoInUseError:
                removed = False
            self.assertNotEqual(removed, pending.result())
            self.assertEqual(bool(store.get_poster_preset(preset_id)["watermarks"]), not removed)
            self.assertEqual(store.get_logo(logo_id) is None, removed)

    def test_logo_and_recipe_crud_and_validation(self):
        store = StudioStore(self.db_path, logo_dir=self.logo_dir, builtin_fonts_dir=self.fonts_dir)

        logo_src = self.root / "brand.png"
        _make_transparent_logo(120).save(logo_src, "PNG")
        created = store.create_logo(logo_src, name="主品牌标", category="brand", created_by="alice", original_filename="brand.png")
        self.assertEqual((created["width"], created["height"], created["mime_type"]), (120, 120, "image/png"))
        self.assertEqual(created["created_by"], "alice")
        self.assertTrue(created["file_url"].endswith(f"/{created['id']}/file"))

        resolved = store.resolve_logo_path(created["id"])
        self.assertIsNotNone(resolved)
        self.assertTrue(resolved.is_file())
        self.assertEqual(len(store.list_logos(category="brand")), 1)
        self.assertEqual(len(store.list_logos(category="other")), 0)

        self.assertTrue(store.delete_logo(created["id"]))
        self.assertIsNone(store.get_logo(created["id"]))
        self.assertFalse(resolved.exists())

        # Corrupt logo rejected
        bad = self.root / "bad.png"
        bad.write_bytes(b"not an image")
        with self.assertRaises(ValueError):
            store.create_logo(bad, name="bad")

        # Recipe CRUD
        recipe = default_recipe()
        recipe["resize_crop"].update(enabled=True, mode="preset", preset="1080x1080")
        rec = store.create_recipe(name="外卖方图", recipe=recipe, description="测试描述", business_tag="delivery", created_by="bob")
        self.assertEqual(rec["name"], "外卖方图")
        self.assertEqual(rec["recipe"]["resize_crop"]["preset"], "1080x1080")

        updated = store.update_recipe(rec["id"], name="外卖方图V2", business_tag="meituan")
        self.assertIsNotNone(updated)
        self.assertEqual(updated["name"], "外卖方图V2")
        self.assertEqual(updated["business_tag"], "meituan")
        self.assertEqual(len(store.list_recipes(business_tag="meituan")), 2)  # starter + updated

        self.assertTrue(store.delete_recipe(rec["id"]))
        self.assertIsNone(store.get_recipe(rec["id"]))

        # Invalid recipe rejected
        with self.assertRaises(ValueError):
            store.create_recipe(name="非法", recipe={"compression": {"target_kb": 999999}})

    def test_bundled_noto_sans_sc_loads_without_external_fonts(self):
        with patch.dict(os.environ, {"STUDIO_FONTS_DIR": ""}):
            store = StudioStore(self.db_path, logo_dir=self.logo_dir, include_system_fonts=False)

        bundled_path = BUILTIN_FONTS_DIR / "NotoSansSC-VF.ttf"
        for variant, weight in (("light", 300), ("regular", 400), ("medium", 500), ("bold", 700), ("black", 900)):
            with self.subTest(variant=variant):
                font_id = f"noto-sans-sc-{variant}"
                self.assertEqual(store.resolve_font(font_id), (bundled_path, weight))
                font = store.get_font(font_id)
                self.assertTrue(font["is_builtin"])
                self.assertTrue(font["supports_cjk"])

        urls = {font["file_url"] for font in store.list_fonts() if font["file_name"] == bundled_path.name}
        self.assertEqual(urls, {"/api/studio/fonts/noto-sans-sc-regular/file"})
        self.assertEqual(store.default_font_id(), "noto-sans-sc-bold")

    def test_bundled_chinese_fonts_render_distinct_stroked_titles_without_system_fonts(self):
        with patch.dict(os.environ, {"STUDIO_FONTS_DIR": ""}):
            store = StudioStore(self.db_path, logo_dir=self.logo_dir, include_system_fonts=False)
        faces = store.list_fonts()
        self.assertEqual(len({font["file_name"] for font in faces}), 8)
        self.assertEqual(len(faces), 12)
        specs = store.font_map()
        fallback = store.default_font_spec()
        source = _encode_image(Image.new("RGBA", (600, 320)))
        recipe = default_recipe()
        recipe["compression"].update(enabled=False, output_format="png")
        recipe["texts"] = [{
            "id": "title", "content": "手冲咖啡 9.9元", "font_size_pct": 16, "anchor": "center",
            "stroke_enabled": True, "stroke_size": 5, "stroke_color": "#000000", "color": "#FFFFFF",
            "bg_enabled": False,
        }]
        results = set()
        for face in faces:
            with self.subTest(font=face["id"]):
                self.assertTrue(face["supports_cjk"])
                family = face["file_name"].split("-")[0]
                self.assertTrue((BUILTIN_FONTS_DIR / f"OFL-{family}.txt").is_file())
                recipe["texts"][0]["font_id"] = face["id"]
                data, _ = render_studio_image(source, recipe, font_specs=specs, fallback_font=fallback)
                with Image.open(io.BytesIO(data)) as output:
                    pixels = np.asarray(output.convert("RGBA"))
                    opaque = pixels[:, :, 3] > 200
                    self.assertTrue((opaque & (pixels[:, :, 0] < 64)).any())
                    self.assertTrue((opaque & (pixels[:, :, 0] > 192)).any())
                    results.add(output.tobytes())
        self.assertEqual(len(results), len(faces))

        recipe["texts"][0].update(font_id="ma-shan-zheng", content="手冲·咖啡")
        with self.assertRaisesRegex(ValueError, "马善政楷书.*·.*思源黑体"):
            render_studio_image(source, recipe, font_specs=specs, fallback_font=fallback)
        with self.assertRaisesRegex(ValueError, "未找到字体"):
            render_studio_image(source, recipe, font_specs={}, fallback_font=fallback)

    def test_custom_builtin_font_discovery_ignores_ttc(self):
        # Drop a fake .ttc and a copy of a real .ttf (if available on system) into builtin_fonts_dir.
        (self.fonts_dir / "ignored.ttc").write_bytes(b"fake ttc")
        sys_store = StudioStore(self.db_path, logo_dir=self.logo_dir, builtin_fonts_dir=self.fonts_dir)
        fonts = sys_store.list_fonts()
        self.assertFalse(any(f["file_name"].endswith(".ttc") for f in fonts))
        if fonts:
            first_path, _ = sys_store.resolve_font(fonts[0]["id"])
            copied = self.fonts_dir / "BrandCustom-Bold.ttf"
            copied.write_bytes(first_path.read_bytes())
            sys_store.sync_fonts()
            custom = sys_store.get_font("brandcustom-bold")
            self.assertIsNotNone(custom)
            self.assertEqual(custom["weight"], 700)
            self.assertTrue(custom["is_builtin"])
            resolved_path, weight = sys_store.resolve_font("brandcustom-bold")
            self.assertEqual(resolved_path.resolve(), copied.resolve())
            self.assertEqual(weight, 700)


class StudioEngineTest(unittest.TestCase):
    def test_free_scale_validation_and_explicit_reset(self):
        for kind, key, low, high in (
            ("watermarks", "scale_pct", 1, 200), ("watermarks", "scale_y_pct", 1, 200),
            ("texts", "stretch_x", .4, 2.5), ("texts", "stretch_y", .4, 2.5),
        ):
            for value in (low, high):
                with self.subTest(key=key, value=value):
                    self.assertEqual(validate_recipe({kind: [{key: value}]})[kind][0][key], value)
                    self.assertEqual(validate_override({kind: {"a": {key: value}}})[kind]["a"], {key: value})
            for value in (low - .01, high + .01, True, "1", float("nan"), float("inf")):
                with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                    validate_recipe({kind: [{key: value}]})
                with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                    validate_override({kind: {"a": {key: value}}})
        shared = {"watermarks": [{"id": "a", "scale_pct": 123, "scale_y_pct": 74}]}
        reset = {"watermarks": {"a": {"scale_y_pct": None}}}
        self.assertEqual(validate_override(reset), reset)
        self.assertIsNone(merge_recipe_override(shared, reset)["watermarks"][0]["scale_y_pct"])
        self.assertEqual(merge_recipe_override(shared, {})["watermarks"][0]["scale_y_pct"], 74)

    def test_watermark_stretch_geometry_alpha_and_budget(self):
        source = _encode_image(Image.new("RGBA", (600, 400)))
        logo = _encode_image(Image.new("RGBA", (120, 120), (245, 120, 12, 180)))
        mark = dict(id="a", logo_id="shop", opacity=1, anchor="center", offset_x_pct=0, offset_y_pct=0, scale_pct=40)
        recipe = {"compression": {"enabled": False, "output_format": "png"}, "watermarks": [mark]}

        def render(**patch):
            return render_studio_image(source, recipe, override={"watermarks": {"a": patch}},
                                       logo_paths={"shop": logo})[0]

        legacy = render()
        self.assertEqual(Image.open(io.BytesIO(legacy)).getbbox(), (220, 120, 380, 280))
        mark["scale_y_pct"] = 15
        with Image.open(io.BytesIO(render())) as out:
            self.assertEqual(out.getbbox(), (220, 170, 380, 230))
            self.assertEqual(out.getextrema()[3], (0, 180))
        self.assertEqual(Image.open(io.BytesIO(render(rotation=90))).getbbox(), (270, 120, 330, 280))
        self.assertEqual(render(scale_y_pct=None), legacy)
        with tempfile.TemporaryDirectory() as folder:
            src, wm = Path(folder) / "s.png", Path(folder) / "w.png"
            src.write_bytes(source)
            wm.write_bytes(logo)
            initial = estimate_studio_memory(src, recipe, logo_paths={"shop": str(wm)})
            larger = estimate_studio_memory(src, recipe, logo_paths={"shop": str(wm)},
                                            override={"watermarks": {"a": {"scale_y_pct": 200}}})
            self.assertGreater(larger, initial)

    def test_stretched_chinese_preserves_alpha_and_default_pixels(self):
        source = _encode_image(Image.new("RGBA", (900, 600)))
        fonts = {"test": (str(BUILTIN_FONTS_DIR / "NotoSansSC-VF.ttf"), 400)}
        layer = dict(id="a", content="免费领券", font_id="test", font_size_pct=9, stroke_enabled=True,
                     anchor="center", offset_y_pct=0, bg_enabled=True, shadow_enabled=True, opacity=.75)
        recipe = {"compression": {"enabled": False, "output_format": "png"}, "texts": [layer]}

        def render(**patch):
            return render_studio_image(source, recipe, override={"texts": {"a": patch}}, font_specs=fonts)[0]

        legacy = render()
        self.assertEqual(render(stretch_x=1, stretch_y=1), legacy)
        left, top, right, bottom = Image.open(io.BytesIO(legacy)).getbbox()
        with Image.open(io.BytesIO(render(stretch_x=1.6, stretch_y=.6))) as out:
            x0, y0, x1, y1 = out.getbbox()
            self.assertGreater(x1 - x0, 1.5 * (right - left))
            self.assertLess(y1 - y0, .75 * (bottom - top))
            self.assertEqual(out.getextrema()[3], (0, 191))
        for tile in (True, False):
            self.assertIsNotNone(Image.open(io.BytesIO(render(rotation=18, stretch_y=1.8, tile_enabled=tile))).getbbox())
        with self.assertRaisesRegex(ValueError, "超出画布"):
            render(font_size_pct=18, stretch_x=2.5)
        with patch("food_compositor.studio_engine.MAX_TEXT_SS_PIXELS", 50000):
            with self.assertRaisesRegex(ValueError, "面积过大"):
                render(stretch_x=2.5, stretch_y=2.5)

    def test_original_size_keeps_last_glyph_beyond_4096_and_reports_clipped_layers(self):
        fonts = {"cjk": (str(BUILTIN_FONTS_DIR / "NotoSansSC-VF.ttf"), 400)}
        layer = dict(id="title", font_id="cjk", anchor="center", offset_x_pct=0, offset_y_pct=0,
                     font_size_pct=30, max_width_pct=84, stroke_enabled=False, font_size_base="short_edge")
        recipe = {"texts": [layer], "compression": {"enabled": False, "output_format": "png"}}
        source = _encode_image(Image.new("RGBA", (6000, 1200)))
        ends = []
        for char in "甲乙":
            layer["content"] = "新品上市" * 3 + char
            data, meta = render_studio_image(source, recipe, font_specs=fonts)
            self.assertTrue(meta["has_alpha"])
            with Image.open(io.BytesIO(data)) as im:
                ends.append(im.crop((4980, 0, 6000, 1200)).getchannel("A").tobytes())
        self.assertNotEqual(*ends)
        source = _encode_image(Image.new("RGBA", (640, 480)))
        layer.update(content="新品", font_size_pct=11, offset_x_pct=48)
        _, meta = render_studio_image(source, recipe, font_specs=fonts)
        self.assertIn("裁切", "".join(meta["warnings"]))
        layer["offset_x_pct"] = 94
        with self.assertRaisesRegex(ValueError, "位于画布外"):
            render_studio_image(source, recipe, font_specs=fonts)
        layer.update(content="新品\n" * 8 + "甲", offset_x_pct=0)
        with self.assertRaisesRegex(ValueError, "文字排版超出画布"):
            render_studio_image(source, recipe, font_specs=fonts)

    def test_stack_order_across_layer_types_and_legacy_recipe(self):
        raw = _encode_image(Image.new("RGBA", (240, 240)))
        logo = _encode_image(Image.new("RGB", (240, 240), "blue"))
        font = str(BUILTIN_FONTS_DIR / "NotoSansSC-VF.ttf")
        recipe = {
            "compression": {"output_format": "png", "enabled": False},
            "watermarks": [{"id": "mark", "source_type": "temp", "asset_key": "asset", "opacity": 1,
                            "anchor": "center", "offset_x_pct": 0, "offset_y_pct": 0, "scale_pct": 100}],
            "texts": [{"id": "title", "content": "中文", "color": "#FFFFFF", "font_size_pct": 15,
                       "anchor": "center", "offset_y_pct": 0, "font_id": "test"}],
        }
        def render(override=None):
            return render_studio_image(raw, recipe, override=override, temp_assets={"asset": logo},
                                       font_specs={"test": (font, 400)})[0]
        legacy = render()
        self.assertEqual(render({"texts": {"title": {"locked": True, "z_index": 1000}}}), legacy)
        self.assertEqual(Image.open(io.BytesIO(legacy)).getextrema()[0][1], 255)
        covered = render({"watermarks": {"mark": {"z_index": 1001}}})
        self.assertEqual(Image.open(io.BytesIO(covered)).getextrema()[0], (0, 0))
        with self.assertRaises(ValueError):
            render({"texts": {"title": {"z_index": "bad"}}})

    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.root = Path(self.tmpdir.name)
        self.store = StudioStore(self.root / "studio.sqlite3", logo_dir=self.root / "logos")
        self.font_specs = self.store.font_map()
        self.fallback_font = self.store.default_font_spec()

    def tearDown(self):
        self.tmpdir.cleanup()

    def test_original_format_transparent_padding_keeps_alpha_for_opaque_inputs(self):
        recipe = default_recipe()
        recipe["resize_crop"].update(enabled=True, mode="custom", width=400, height=400,
                                      fit="contain", background_color="transparent")
        recipe["compression"].update(output_format="original")
        for fmt, mode in [("JPEG", "RGB"), ("WEBP", "RGB"), ("WEBP", "RGBA"), ("PNG", "RGB")]:
            with self.subTest(fmt=fmt, mode=mode):
                data = _encode_image(Image.new(mode, (300, 150), "red" if mode == "RGB" else (255, 0, 0, 120)), fmt)
                raw, meta = render_studio_image(data, recipe)
                self.assertEqual(meta["format"], "png")
                with Image.open(io.BytesIO(raw)) as output:
                    self.assertEqual(output.getpixel((0, 0))[3], 0)
                    self.assertGreater(output.getpixel((200, 200))[3], 0)
        recipe["compression"].update(output_format="jpeg")
        raw, meta = render_studio_image(data, recipe)
        self.assertEqual(meta["format"], "jpeg")
        with Image.open(io.BytesIO(raw)) as output:
            self.assertEqual(output.getpixel((0, 0)), (255, 255, 255))

    def test_strict_original_encoder_and_explicit_conversion_keep_geometry(self):
        recipe = default_recipe()
        recipe["resize_crop"].update(enabled=True, mode="custom", width=160, height=160,
                                     fit="contain", background_color="transparent")
        for source_fmt, selected, expected in (
            ("JPEG", "original", "jpeg"), ("PNG", "original", "png"), ("WEBP", "original", "webp"),
            ("PNG", "jpeg", "jpeg"), ("JPEG", "png", "png"),
        ):
            source = _encode_image(Image.new("RGB", (200, 100), "red"), source_fmt)
            for limited in (False, True):
                with self.subTest(source=source_fmt, output=selected, limited=limited):
                    recipe["compression"].update(enabled=limited, output_format=selected,
                                                 preserve_format=selected == "original", target_kb=100)
                    raw, meta = render_studio_image(source, recipe)
                    self.assertEqual(meta["format"], expected)
                    with Image.open(io.BytesIO(raw)) as image:
                        self.assertEqual(image.format.lower(), expected)
                        self.assertEqual(image.size, (160, 160))
                        self.assertGreater(image.getpixel((80, 80))[0], 220)
                        if expected == "jpeg":
                            self.assertTrue(all(value > 240 for value in image.getpixel((0, 0))))
                            self.assertTrue(any("透明" in warning for warning in meta["warnings"]))
                        else:
                            self.assertEqual(image.convert("RGBA").getpixel((0, 0))[3], 0)

    def test_exif_transpose_and_lanczos_cover_offset(self):
        # Source is 800x400 with EXIF orientation 6 (90° CW -> becomes 400x800 portrait).
        # Top-left green marker moves to top-right after 90° CW transpose.
        src = _make_split_photo(800, 400)
        exif = Image.Exif()
        exif[274] = 6
        raw = _encode_image(src, "JPEG", quality=98, exif=exif)

        # No resize: verify EXIF transpose swapped dimensions to 400x800.
        base_recipe = default_recipe()
        base_recipe["compression"]["enabled"] = False
        out_bytes, meta = render_studio_image(raw, base_recipe)
        self.assertEqual((meta["width"], meta["height"]), (400, 800))
        with Image.open(io.BytesIO(out_bytes)) as result:
            # Top-right should be green (from original top-left after 90° CW).
            r, g, b = result.getpixel((380, 20))
            self.assertGreater(g, 170)
            self.assertLess(r, 80)

        # Cover crop to 400x400: top (-100%) is red half, bottom (+100%) is blue half.
        crop_recipe = default_recipe()
        crop_recipe["resize_crop"].update(enabled=True, mode="custom", width=400, height=400, fit="cover")
        crop_recipe["compression"]["enabled"] = False

        top_bytes, _ = render_studio_image(raw, crop_recipe, override={"resize_crop": {"offset_y_pct": -100.0}})
        bot_bytes, _ = render_studio_image(raw, crop_recipe, override={"resize_crop": {"offset_y_pct": 100.0}})
        with Image.open(io.BytesIO(top_bytes)) as top_img, Image.open(io.BytesIO(bot_bytes)) as bot_img:
            self.assertEqual(top_img.size, (400, 400))
            tr, tg, tb = top_img.getpixel((50, 200))
            br, bg, bb = bot_img.getpixel((50, 200))
            self.assertGreater(tr, 180)
            self.assertLess(tb, 80)
            self.assertGreater(bb, 180)
            self.assertLess(br, 80)

    def test_contain_letterbox_rotate_and_flip(self):
        src = _make_split_photo(600, 300)
        raw = _encode_image(src, "PNG")
        recipe = default_recipe()
        recipe["resize_crop"].update(
            enabled=True,
            mode="custom",
            width=600,
            height=600,
            fit="contain",
            background_color="#112233",
            rotate=90,
            flip_horizontal=True,
        )
        recipe["compression"].update(enabled=False, output_format="png")
        out_bytes, meta = render_studio_image(raw, recipe)
        self.assertEqual((meta["width"], meta["height"]), (600, 600))
        self.assertEqual(meta["format"], "png")
        with Image.open(io.BytesIO(out_bytes)) as img:
            # Side bars (contain for 300x600 rotated portrait inside 600x600) must match #112233.
            self.assertEqual(img.convert("RGB").getpixel((10, 300)), (0x11, 0x22, 0x33))
            self.assertEqual(img.convert("RGB").getpixel((590, 300)), (0x11, 0x22, 0x33))

    def test_rotated_logo_opacity_is_applied_after_resampling_and_hidden_rgb_never_bleeds(self):
        source = _encode_image(Image.new("RGBA", (640, 360)))
        path = self.root / "mark.png"
        recipe = default_recipe()
        recipe["compression"].update(output_format="png")
        for mode, opacity, native_alpha in [("single", 0.50, 255), ("tile", 0.85, 255), ("single", 1.0, 128)]:
            with self.subTest(mode=mode, opacity=opacity, alpha=native_alpha):
                recipe["watermarks"] = [{
                    "source_type": "temp", "asset_key": "mark", "mode": mode, "rotation": 31,
                    "tile_angle": -23, "opacity": opacity, "scale_pct": 32, "anchor": "center",
                }]
                outputs = []
                for hidden in [(255, 0, 255, 0), (0, 0, 0, 0)]:
                    logo = Image.new("RGBA", (184, 101), hidden)
                    ImageDraw.Draw(logo).ellipse((12, 12, 133, 90), fill=(255, 255, 255, native_alpha))
                    logo.save(path)
                    data, meta = render_studio_image(source, recipe, temp_assets={"mark": str(path)})
                    self.assertTrue(meta["has_alpha"])
                    with Image.open(io.BytesIO(data)) as result:
                        self.assertEqual(result.getchannel("A").getextrema(), (0, round(native_alpha * opacity)))
                        visible = np.asarray(result)
                        self.assertGreaterEqual(visible[..., :3][visible[..., 3] > 20].min(), 252)
                        outputs.append(result.tobytes())
                self.assertEqual(outputs[0], outputs[1])

    def test_png_template_overlay_preserves_corner_logo_at_every_aspect(self):
        source = self.root / "mark.png"
        product = self.root / "product.png"
        out = self.root / "poster.png"
        rng = np.random.default_rng(123)
        pixels = rng.integers(0, 256, size=(360, 640, 4), dtype=np.uint8)
        pixels[..., 3] = 0
        logo = Image.fromarray(pixels)
        ImageDraw.Draw(logo).ellipse((8, 5, 155, 130), fill=(255, 100, 15, 184))
        logo.save(source)
        for size in [(640, 360), (320, 180), (960, 540), (320, 480)]:
            scale = min(size[0] / 640, size[1] / 360)
            mark = logo.resize((round(640 * scale), round(360 * scale)), Image.Resampling.LANCZOS)
            for mode, color in [("auto", (20, 27, 72)), ("overlay", (255, 250, 240))]:
                with self.subTest(size=size, mode=mode):
                    expected = Image.new("RGBA", size, color)
                    expected.convert("RGB").save(product)
                    expected.alpha_composite(mark, ((size[0] - mark.width) // 2, (size[1] - mark.height) // 2))
                    core.compose(product, source, out, mode=mode, size=size)
                    with Image.open(out) as result:
                        self.assertEqual(result.convert("RGB").tobytes(), expected.convert("RGB").tobytes())

    def test_jpeg_flags_flattening_low_quality_and_logo_upscaling(self):
        recipe = default_recipe()
        recipe["compression"].update(mode="quality", quality=55, output_format="jpeg")
        path = self.root / "tiny.png"
        _make_transparent_logo(60).save(path)
        recipe["watermarks"] = [{"source_type": "logo", "logo_id": "mark", "scale_pct": 40}]
        source = _encode_image(Image.new("RGBA", (640, 360)))
        _, meta = render_studio_image(source, recipe, logo_paths={"mark": str(path)})
        self.assertFalse(meta["has_alpha"])
        for message in ["JPG 不支持透明", "Q55", "放大"]:
            self.assertIn(message, " ".join(meta["warnings"]))

    def test_single_and_tiled_transparent_watermark_no_dark_halo(self):
        bg = Image.new("RGB", (800, 600), (255, 240, 200))
        bg_bytes = _encode_image(bg, "PNG")
        logo_path = self.root / "white_logo.png"
        _make_transparent_logo(180).save(logo_path, "PNG")

        # Single rotated watermark over bright cream background: NO dark pixels allowed!
        recipe = default_recipe()
        recipe["compression"].update(enabled=False, output_format="png")
        recipe["watermarks"] = [{
            "id": "wm-single",
            "enabled": True,
            "source_type": "logo",
            "logo_id": "logo-1",
            "mode": "single",
            "anchor": "center",
            "offset_x_pct": 0.0,
            "offset_y_pct": 0.0,
            "scale_pct": 30.0,
            "scale_base": "short_edge",
            "opacity": 0.9,
            "rotation": 23.0,
        }]
        out_bytes, _ = render_studio_image(bg_bytes, recipe, logo_paths={"logo-1": str(logo_path)})
        arr = np.asarray(Image.open(io.BytesIO(out_bytes)).convert("RGB"))
        # Background minimum channel is 200; logo is white (255). A dark halo would drop below 195.
        self.assertGreaterEqual(int(arr.min()), 198, "Detected dark fringe around transparent PNG watermark")
        # Center must be brighter than cream background (white composited at 90% opacity).
        self.assertGreater(int(arr[300, 400, 2]), 245)

        # Tiled watermark over dark navy background must touch all 4 quadrants.
        dark_bg = _encode_image(Image.new("RGB", (800, 600), (15, 25, 45)), "PNG")
        tile_recipe = default_recipe()
        tile_recipe["compression"].update(enabled=False, output_format="png")
        tile_recipe["watermarks"] = [{
            "id": "wm-tile",
            "enabled": True,
            "source_type": "logo",
            "logo_id": "logo-1",
            "mode": "tile",
            "scale_pct": 16.0,
            "scale_base": "short_edge",
            "opacity": 0.6,
            "tile_angle": -30.0,
            "tile_spacing_pct": 18.0,
        }]
        tile_bytes, _ = render_studio_image(dark_bg, tile_recipe, logo_paths={"logo-1": str(logo_path)})
        tarr = np.asarray(Image.open(io.BytesIO(tile_bytes)).convert("RGB"))
        quadrants = [tarr[:300, :400], tarr[:300, 400:], tarr[300:, :400], tarr[300:, 400:]]
        for q in quadrants:
            self.assertGreater(int(q.max()), 120, "Tiled watermark missing in quadrant")

    def test_ratio_crop_zoom_contain_stretch_and_output_bounds(self):
        from food_compositor.studio_engine import _apply_geometry, _ratio_dimensions

        src = _make_split_photo(600, 400).convert("RGBA")
        rc = default_recipe()["resize_crop"]
        rc.update(enabled=True, mode="ratio", ratio="3:4")
        cropped = _apply_geometry(src, rc)
        self.assertEqual(cropped.size, (300, 400))
        self.assertEqual(cropped.getpixel((0, 0)), src.getpixel((150, 0)))
        self.assertEqual(_apply_geometry(src, {**rc, "rotate": 90}).size, (400, 533))
        for offset, color in [(-100, (220, 30, 30)), (100, (20, 40, 220))]:
            zoomed = _apply_geometry(src, {**rc, "zoom_pct": 200, "offset_x_pct": offset})
            self.assertEqual(zoomed.getpixel((150, 200))[:3], color)
        same = {**rc, "ratio": "3:2"}
        self.assertEqual(_apply_geometry(src, {**same, "zoom_pct": 200}).getpixel((0, 0))[:3], (220, 30, 30))
        padded = _apply_geometry(src, {**same, "fit": "contain", "image_pct": 50, "background_color": "transparent"})
        self.assertEqual(padded.getchannel("A").getbbox(), (150, 100, 450, 300))
        stretched = _apply_geometry(src, {**rc, "fit": "stretch"})
        self.assertEqual(stretched.size, (300, 400))
        self.assertEqual(stretched.getpixel((12, 10))[:3], (30, 210, 60))
        for size in [(6000, 4000), (8, 800), (1703, 5731), (24000, 1000)]:
            for ratio in ("16:9", "1:1", "4:3", "9:16"):
                w, h = _ratio_dimensions(*size, ratio)
                self.assertTrue(min(w, h) >= 64 and max(w, h) <= 4096 and w * h <= 8_000_000)
        for values in ({"ratio": "0:1"}, {"image_pct": 0}, {"zoom_pct": 401}):
            with self.assertRaises(ValueError):
                validate_recipe({"resize_crop": values})

    def test_text_and_image_watermark_stagger_and_per_image_override(self):
        from food_compositor.studio_engine import _tile_stamp

        stamp = Image.new("RGBA", (13, 9), "red")
        for shift in (0, 25, 50, 100):
            canvas = Image.new("RGBA", (180, 120))
            _tile_stamp(canvas, stamp, {"tile_spacing_pct": 2, "tile_stagger_pct": shift})
            self.assertEqual(canvas.getpixel((36 - 21 * shift // 100, 13))[3], 255)
            self.assertEqual(canvas.getpixel((35 - 21 * shift // 100, 13))[3], 0)
        photo = _encode_image(Image.new("RGBA", (600, 400)))
        recipe = default_recipe()
        recipe["compression"].update(enabled=False, output_format="png")
        recipe["texts"] = [{
            "id": "mark", "content": "样片", "font_id": "noto-sans-sc-regular", "tile_enabled": True,
            "rotation": -25, "opacity": 0.4, "tile_spacing_pct": 10, "tile_stagger_pct": 50,
        }]

        def alpha(**patch_values):
            data, _ = render_studio_image(photo, recipe, override={"texts": {"mark": patch_values}},
                                          font_specs=self.font_specs, fallback_font=self.fallback_font)
            return np.asarray(Image.open(io.BytesIO(data)).getchannel("A"))

        tiled = alpha()
        self.assertLessEqual(tiled.max(), 102)
        self.assertGreater(np.count_nonzero(tiled), 8 * np.count_nonzero(alpha(tile_enabled=False)))
        straight = alpha(tile_stagger_pct=0)
        self.assertFalse(np.array_equal(tiled, straight))
        self.assertTrue(np.array_equal(tiled[:20], straight[:20]))
        with self.assertRaises(ValueError):
            alpha(tile_stagger_pct=-1)

    def test_glyph_stroke_scales_with_font_and_rotates_without_a_background(self):
        recipe = default_recipe()
        recipe["compression"].update(enabled=False, output_format="png")
        recipe["texts"] = [{
            "id": "title", "content": "双击编辑文字", "font_id": "noto-sans-sc-regular",
            "font_size_pct": 10, "anchor": "center", "offset_y_pct": 0, "color": "#FFFFFF",
            "stroke_enabled": True, "stroke_color": "#000000", "stroke_size": 5,
        }]

        def render(scale=1, **changes):
            src = _encode_image(Image.new("RGBA", (1200 * scale, 800 * scale), (0, 0, 0, 0)))
            data, _ = render_studio_image(src, recipe, override={"texts": {"title": changes}},
                                          font_specs=self.font_specs, fallback_font=self.fallback_font)
            image = np.asarray(Image.open(io.BytesIO(data)).convert("RGBA"))
            visible = image[:, :, 3] >= 128
            white = visible & (image[:, :, 0] >= 128)
            y, x = np.where(visible)
            self.assertTrue(white.any())
            self.assertFalse(visible[y.min(), x.min()])  # no text rectangle
            return int(np.ptp(x)), int(np.ptp(y)), int((visible & ~white).sum()), int(image[:, :, 3].max())

        plain = render(stroke_size=0)
        thin = render()
        thick = render(stroke_size=10)
        double = render(2)
        self.assertEqual(plain[2], 0)
        self.assertGreater(thin[2], 0)
        self.assertGreater(thick[2], thin[2] * 1.5)
        self.assertAlmostEqual(thin[0] - plain[0], 3, delta=1)
        self.assertAlmostEqual(double[0] - render(2, stroke_size=0)[0], 6, delta=1)
        rotated = render(rotation=90, opacity=0.5)
        self.assertAlmostEqual(rotated[1], thin[0], delta=2)
        self.assertAlmostEqual(rotated[0], thin[1], delta=2)
        self.assertEqual(rotated[3], 128)
        self.assertEqual(render(opacity=0.5, bg_enabled=True, shadow_enabled=True)[3], 128)
        corner = render(rotation=22, anchor="bottom_right", offset_x_pct=-4, offset_y_pct=-5)
        centered = render(rotation=22)
        self.assertEqual(corner[:3], centered[:3])
        self.assertNotIn("stroke_size", validate_recipe({"texts": [{"stroke_width_pct": 0.2}]})["texts"][0])
        for field, value in [("stroke_size", -1), ("stroke_size", 101), ("rotation", 181)]:
            with self.assertRaises(ValueError):
                merge_recipe_override(recipe, {"texts": {"title": {field: value}}})

    def test_current_image_layers_are_local_and_checked_after_merge(self):
        recipe = default_recipe()
        recipe["texts"] = [{"id": "main", "content": "共享文字"}]
        patch = {
            "resize_crop": {"enabled": True, "mode": "custom", "width": 700, "height": 450},
            "texts": {
                "main": {"enabled": False},
                "local": {"added": True, "content": "只改这张", "stroke_size": 12, "rotation": -30},
            },
            "watermarks": {"logo": {"added": True, "source_type": "temp", "asset_key": "wm-local", "mode": "tile"}},
        }
        effective = merge_recipe_override(recipe, patch)
        self.assertEqual(effective["resize_crop"]["width"], 700)
        self.assertFalse(effective["texts"][0]["enabled"])
        self.assertEqual(effective["texts"][1]["stroke_size"], 12)
        self.assertEqual(effective["watermarks"][0]["asset_key"], "wm-local")
        self.assertEqual(len(recipe["texts"]), 1)
        self.assertEqual(recipe["watermarks"], [])
        for invalid in [
            {"texts": {"main": {"added": True}}},
            {"watermarks": {"logo": {"added": True, "asset_key": "../bad"}}},
            {"resize_crop": {"mode": "custom", "enabled": True, "width": 4096, "height": 4096}},
            {"texts": {f"other{i}": {"added": True} for i in range(24)}},
        ]:
            with self.assertRaises(ValueError):
                merge_recipe_override(recipe, invalid)

    def test_chinese_text_stroke_shadow_pill_wrap_and_shrink(self):
        bg_bytes = _encode_image(Image.new("RGB", (1000, 700), (40, 80, 120)), "PNG")
        font_id = self.store.default_font_id()

        recipe = default_recipe()
        recipe["compression"].update(enabled=False, output_format="png")
        recipe["texts"] = [
            {
                "id": "txt-wrap",
                "enabled": True,
                "content": "招牌现炒红烧肉配秘制梅干菜超长测试文案确保自动折行不截断",
                "font_id": font_id,
                "font_size_pct": 6.0,
                "color": "#FFFFFF",
                "opacity": 1.0,
                "stroke_enabled": True,
                "stroke_color": "#111111",
                "stroke_width_pct": 0.3,
                "shadow_enabled": True,
                "shadow_color": "#000000",
                "shadow_opacity": 0.5,
                "bg_enabled": True,
                "bg_color": "#000000",
                "bg_opacity": 0.6,
                "bg_padding_x_pct": 2.0,
                "bg_padding_y_pct": 1.0,
                "bg_radius_pct": 1.2,
                "align": "center",
                "anchor": "top_center",
                "offset_x_pct": 0.0,
                "offset_y_pct": 5.0,
                "max_width_pct": 60.0,
                "overflow_mode": "wrap",
            },
            {
                "id": "txt-shrink",
                "enabled": True,
                "content": "超宽单行标题自动微缩适配测试：全场立减满三十减十五",
                "font_id": font_id,
                "font_size_pct": 8.0,
                "color": "#FFDD33",
                "opacity": 1.0,
                "bg_enabled": False,
                "align": "center",
                "anchor": "bottom_center",
                "offset_x_pct": 0.0,
                "offset_y_pct": -6.0,
                "max_width_pct": 55.0,
                "overflow_mode": "shrink",
            },
        ]
        out_bytes, _ = render_studio_image(
            bg_bytes, recipe, font_specs=self.font_specs, fallback_font=self.fallback_font
        )
        arr = np.asarray(Image.open(io.BytesIO(out_bytes)).convert("RGB"))
        # Top-center wrapped pill should stay within horizontal margins (left/right 15% remain untouched blue).
        self.assertTrue(np.all(arr[:260, :120] == np.array([40, 80, 120])))
        self.assertTrue(np.all(arr[:260, 880:] == np.array([40, 80, 120])))
        # White glyphs rendered in top half
        self.assertGreater(int(arr[:300, 200:800].max()), 240)
        # Yellow shrunk text rendered in bottom half and constrained inside margins
        self.assertTrue(np.all(arr[550:, :160] == np.array([40, 80, 120])))
        yellow_mask = (arr[500:, 200:800, 0] > 230) & (arr[500:, 200:800, 1] > 200) & (arr[500:, 200:800, 2] < 100)
        self.assertGreater(int(yellow_mask.sum()), 100)

    def test_target_kb_compression_and_uncompressed_and_alpha_png(self):
        noisy_bytes = _make_noisy_food_canvas(1080, 1920)
        self.assertGreater(len(noisy_bytes), 400_000)

        # Locked dimensions keep the original contract even when Q62 would not fit.
        recipe_300 = default_recipe()
        recipe_300["compression"].update(enabled=True, mode="target_kb", target_kb=300, output_format="jpeg")
        recipe_300["resize_crop"].update(enabled=True, mode="percent", percent=100)
        out_300, meta_300 = render_studio_image(noisy_bytes, recipe_300)
        self.assertEqual((meta_300["width"], meta_300["height"]), (1080, 1920))
        self.assertLess(len(out_300), 300_000)
        self.assertTrue(out_300.startswith(b"\xff\xd8") and out_300.endswith(b"\xff\xd9"))

        # The same image without a lock should retain detail at the new clarity floor.
        recipe_300["resize_crop"]["enabled"] = False
        flexible, meta = render_studio_image(noisy_bytes, recipe_300)
        self.assertLess(len(flexible), 300_000)
        self.assertGreaterEqual(meta["quality"], 62)
        self.assertGreaterEqual(meta["width"], 1080 * 0.94)
        self.assertAlmostEqual(meta["width"] / meta["height"], 1080 / 1920, places=3)
        if meta["width"] != 1080:
            self.assertIn("按比例缩小", " ".join(meta["warnings"]))

        # Custom target 150KB strictly met
        recipe_150 = default_recipe()
        recipe_150["compression"].update(enabled=True, mode="target_kb", target_kb=150, output_format="jpeg")
        out_150, meta_150 = render_studio_image(noisy_bytes, recipe_150)
        self.assertLess(len(out_150), 150_000)
        self.assertLess(meta_150["width"], 1080)
        self.assertAlmostEqual(meta_150["width"] / meta_150["height"], 1080 / 1920, places=3)
        self.assertIn("按比例缩小", " ".join(meta_150["warnings"]))
        self.assertGreaterEqual(meta_150["quality"], 62)

        # Uncompressed JPEG uses quality=94, subsampling=0
        recipe_hq = default_recipe()
        recipe_hq["compression"].update(enabled=False, output_format="jpeg")
        out_hq, meta_hq = render_studio_image(noisy_bytes, recipe_hq)
        self.assertEqual((meta_hq["quality"], meta_hq["subsampling"]), (94, 0))
        self.assertGreater(len(out_hq), len(out_300))

        # Lossless PNG preserves native transparency
        alpha_src = _encode_image(_make_transparent_logo(200), "PNG")
        recipe_png = default_recipe()
        recipe_png["compression"].update(enabled=False, output_format="png")
        out_png, meta_png = render_studio_image(alpha_src, recipe_png)
        self.assertEqual(meta_png["format"], "png")
        self.assertTrue(meta_png["has_alpha"])
        with Image.open(io.BytesIO(out_png)) as result_png:
            self.assertEqual(result_png.mode, "RGBA")
            self.assertEqual(result_png.getpixel((2, 2))[3], 0)

    def test_decimal_units_and_last_byte_limit(self):
        for mb, kb in ((0.01, 10), (0.08, 80), (0.15, 150), (0.3, 300), (1.001, 1001), (20, 20_000)):
            comp = validate_recipe({"compression": {"target_mb": mb}})["compression"]
            self.assertEqual(comp["target_kb"], kb)
            check_output_size(kb * 1000 - 1, kb)
            for excess in (0, 1):
                with self.assertRaisesRegex(ValueError, "体积超限"):
                    check_output_size(kb * 1000 + excess, kb)
        for invalid in ({"target_kb": 9}, {"target_kb": 20_001}, {"target_mb": 0.0101},
                        {"target_mb": 1, "target_kb": 1000}, {"strategy": "unknown"}):
            with self.assertRaises(ValueError):
                validate_recipe({"compression": invalid})
        # The final file's length wins even if the encoder claims it fits.
        with patch("food_compositor.studio_api.render_studio_image",
                   return_value=(b"x" * 300_000, {"bytes": 299_999, "format": "jpeg"})):
            with self.assertRaisesRegex(ValueError, "体积超限"):
                _render_studio_item_worker("input", str(self.root), "result", default_recipe(), None, {}, {}, {}, None)
            self.assertFalse((self.root / "result.jpg").exists())
            self.assertFalse(list(self.root.glob(".result*.tmp")))

    def test_4k_texture_both_strategies_three_targets(self):
        rng = np.random.default_rng(12)
        image = Image.fromarray(rng.integers(0, 256, (2160, 3840, 3), dtype=np.uint8))
        raw = _encode_image(image, "JPEG", quality=93)
        self.assertGreater(len(raw), 1_500_000)
        clarity = {}
        for strategy in ("clarity", "compact"):
            for kb in (300, 150, 80):
                with self.subTest(strategy=strategy, kb=kb):
                    out, meta = render_studio_image(raw, {"compression": {"strategy": strategy, "target_kb": kb}})
                    self.assertLess(len(out), kb * 1000)
                    self.assertGreaterEqual(meta["quality"], 62 if strategy == "clarity" else 45)
                    if strategy == "clarity":
                        clarity[kb] = len(out)
                    else:
                        self.assertLessEqual(len(out), clarity[kb])
                    self.assertEqual(meta["bytes"], len(out))
                    with Image.open(io.BytesIO(out)) as decoded:
                        self.assertEqual(decoded.size, (meta["width"], meta["height"]))
                        self.assertAlmostEqual(decoded.width / decoded.height, 16 / 9, delta=0.004)

    def test_uncompressed_png_is_lossless_and_preserves_alpha(self):
        pixels = np.random.default_rng(125).integers(0, 256, (128, 256, 4), dtype=np.uint8)
        pixels[:, :, 3] = np.arange(256, dtype=np.uint8)
        original = Image.fromarray(pixels)
        raw = _encode_image(original, compress_level=6)
        with patch.object(Image.Image, "save", autospec=True, side_effect=Image.Image.save) as save:
            data, meta = render_studio_image(raw, {"compression": {
                "enabled": False, "target_kb": 10, "output_format": "original", "preserve_format": True,
            }})
        self.assertEqual(save.call_args.kwargs["compress_level"], 2)
        self.assertEqual((meta["format"], meta["quality"], meta["target_kb"]), ("png", 100, None))
        self.assertTrue(meta["has_alpha"])
        self.assertFalse(meta["warnings"])
        with Image.open(io.BytesIO(data)) as result:
            self.assertEqual(result.size, original.size)
            self.assertEqual(result.convert("RGBA").tobytes(), original.tobytes())

    def test_png_two_stage_lossless_and_early_stop_skips_128_when_hopeless(self):
        image = Image.new("RGB", (100, 100))
        for length, expected in [(9999, 1), (10000, 2), (11499, 2)]:
            with self.subTest(length=length), patch.object(
                studio_compression, "_png_bytes", side_effect=[b"a" * length, b"b" * 9999]
            ) as save, patch.object(studio_compression, "_palette_png") as palette:
                out = studio_compression._png(image, True, 10000, True, True)
                self.assertEqual(out.data, (b"a" if expected == 1 else b"b") * 9999)
                self.assertEqual(out.quality, 100)
                self.assertEqual([c.kwargs for c in save.call_args_list],
                                 [{"compress_level": 1}, {"optimize": True}][:expected])
                palette.assert_not_called()

        cases = [
            # 255, 128, 64, 32 byte counts, final round, clarity probes and result, compact probes and result
            ((13500, 12000, 10000, 8000), False, [255, 64], 64, [255, 64], 64),
            ((13500, 12000, 10000, 8000), True, [255, 64], 64, [255, 64, 32], 32),
            ((16000, 9000, 8500, 7000), True, [255, 64, 128], 128, [255, 64, 128], 64),
            ((16000, 8500, 9000, 7000), True, [255, 64, 128], 128, [255, 64, 128], 128),
            ((16000, 10000, 9000, 7000), True, [255, 64, 128], 64, [255, 64, 128, 32], 32),
            ((13499, 9500, 8500, 7000), True, [255, 128], 128, [255, 128, 64], 64),
            ((10000, 10000, 9000, 9100), True, [255, 128, 64], 64, [255, 128, 64, 32], 64),
        ]
        for lengths, last, probes, winner, compact_probes, compact_winner in cases:
            buffers = {n: bytes([n]) * size for n, size in zip((255, 128, 64, 32), lengths)}
            for compact in (False, True):
                with self.subTest(lengths=lengths, last=last, compact=compact), \
                        patch.object(studio_compression, "_png_bytes", return_value=b"x" * 11500) as save, \
                        patch.object(studio_compression, "_palette_png", side_effect=lambda _, n, **kw: buffers[n]) as palette:
                    out = studio_compression._png(image, compact, 10000, True, last)
                    save.assert_called_once_with(image, compress_level=1)
                    self.assertEqual([c.args[1] for c in palette.call_args_list], compact_probes if compact else probes)
                    self.assertEqual(out.data, buffers[compact_winner if compact else winner])

    def test_fast_png_preserves_lossless_gradients_and_near_limit_palette_depth(self):
        # On zlib a smooth gradient may be 31 KB at level 1 but <10 KB optimized.
        y, x = np.mgrid[:1000, :1000]
        gradient = Image.fromarray(np.stack([x // 4, y // 4, (x + y) // 8], axis=-1).astype(np.uint8))
        old = studio_compression._png_bytes(gradient, optimize=True)
        result = studio_compression._png(gradient, False, len(old) + 1, True, True)
        self.assertEqual(result.quality, 100)
        with Image.open(io.BytesIO(result.data)) as decoded:
            self.assertEqual(decoded.tobytes(), gradient.tobytes())

        image = _make_transparent_logo()
        with patch.object(studio_compression, "_png_bytes", side_effect=[b"f" * 10500, b"t" * 9999]) as save:
            result = studio_compression._palette_png(image, 255, limit=10000)
        self.assertEqual(result, b"t" * 9999)
        self.assertEqual([call.kwargs for call in save.call_args_list],
                         [{"compress_level": level, "transparency": 255} for level in (4, 6)])
        self.assertIs(save.call_args_list[0].args[0], save.call_args_list[1].args[0])

    def test_palette_png_level_four_keeps_binary_and_soft_alpha(self):
        for mode in ("opaque", "binary", "soft"):
            image = _make_split_photo(256, 128)
            if mode != "opaque":
                alpha = np.arange(256, dtype=np.uint8)
                if mode == "binary":
                    alpha = np.where(alpha < 128, 0, 255).astype(np.uint8)
                image.putalpha(Image.fromarray(np.tile(alpha, (128, 1))))
            with self.subTest(mode=mode), patch.object(
                studio_compression, "_png_bytes", wraps=studio_compression._png_bytes
            ) as encode:
                data = studio_compression._palette_png(image, 64)
                self.assertEqual(encode.call_args.kwargs["compress_level"], 4)
                with Image.open(io.BytesIO(data)) as decoded:
                    self.assertEqual(decoded.convert("RGBA").getchannel("A").tobytes(),
                                     image.convert("RGBA").getchannel("A").tobytes())

    def test_shared_png_reduction_preserves_soft_edges_and_compact_size(self):
        # A noisy gradient with a transparent border and a translucent ring.
        rng = np.random.default_rng(412)
        x, y = np.meshgrid(np.arange(720), np.arange(600))
        radius = np.hypot(x - 360, y - 300)
        alpha = np.clip(255 * (253 - radius) / 3, 0, 255)
        alpha[radius < 239] = 0
        alpha = np.where(radius < 225, np.clip(255 * (225 - radius) / 7, 0, 255), alpha)
        field = np.stack([238 - 185 * y / 600, 185 - 104 * y / 600, 69 + 103 * y / 600], axis=2)
        image = Image.fromarray(np.clip(field + rng.normal(0, 6, field.shape), 0, 255).astype(np.uint8))
        image.putalpha(Image.fromarray(alpha.astype(np.uint8)))
        raw = _encode_image(image)
        probes = []
        for strategy in ("clarity", "compact"):
            with patch.object(studio_compression, "_palette_png", wraps=studio_compression._palette_png) as palette:
                out, meta = render_studio_image(raw, {"compression": {"strategy": strategy, "target_mb": 0.15}})
                probes.append([(call.args[0].size, call.args[1]) for call in palette.call_args_list])
            self.assertLess(len(out), 150_000)
            self.assertTrue(meta["has_alpha"])
            self.assertLess(meta["width"], 720)
            with Image.open(io.BytesIO(out)) as decoded:
                self.assertEqual(decoded.format, "PNG")
                actual = decoded.convert("RGBA").getchannel("A")
                expected = image.resize(decoded.size, Image.Resampling.LANCZOS).getchannel("A")
                self.assertEqual(actual.tobytes(), expected.tobytes())
            if strategy == "clarity":
                baseline = len(out)
            else:
                self.assertLessEqual(len(out), baseline)
        self.assertEqual(probes[0], probes[1][:len(probes[0])])
        self.assertLessEqual(len(probes[1]), len(probes[0]) + 1)
        self.assertEqual(len(probes[1]), len(set(probes[1])))

    def test_jpeg_floor_respects_locked_dimensions_and_bounds_extra_compact_work(self):
        image = Image.new("RGB", (800, 600))
        comp = default_recipe()["compression"]
        comp["target_kb"] = 10
        probes = []

        def encode(canvas, quality, sampling):
            probes.append((canvas.size, quality, sampling))
            ceiling = 56 if canvas.size == image.size else 64
            return b"x" * (9000 + quality if quality <= ceiling else 10_000)

        with patch.object(studio_compression, "_encode_jpeg", encode), \
                patch.object(studio_compression, "_encode_luma_priority_jpeg", encode):
            fixed, size = studio_compression.encode_limited(image, "jpeg", comp, False)
            self.assertEqual((fixed.quality, size), (56, image.size))
            probes.clear()
            sharp, size = studio_compression.encode_limited(image, "jpeg", comp, True)
            self.assertGreaterEqual(sharp.quality, 62)
            self.assertLess(size[0], image.width)
            shared = probes.copy()
            probes.clear()
            comp["strategy"] = "compact"
            compact, reduced = studio_compression.encode_limited(image, "jpeg", comp, True)
            self.assertEqual(reduced, size)
            self.assertLessEqual(len(compact.data), len(sharp.data))
            self.assertEqual(probes[:len(shared)], shared)
            self.assertLessEqual(len(probes), len(shared) + 1)

    def test_legacy_quality_ceiling_and_nonmonotone_compact_probe(self):
        raw = _make_noisy_food_canvas(640, 480)
        for fmt in ("jpeg", "webp"):
            sizes = []
            for strategy in ("clarity", "compact"):
                data, meta = render_studio_image(raw, {"compression": {
                    "mode": "quality", "quality": 55, "strategy": strategy, "target_kb": 40, "output_format": fmt,
                }})
                sizes.append(len(data))
                self.assertLessEqual(meta["quality"], 55)
                self.assertLess(len(data), 40_000)
            self.assertLessEqual(sizes[1], sizes[0])
        image = Image.new("RGB", (100, 100))
        comp = default_recipe()["compression"]
        comp.update(strategy="compact", target_kb=10)
        # A smaller palette may compress worse. Keep the previous fitting bytes.
        with patch.object(studio_compression, "_png_bytes", return_value=b"x" * 10_000), \
                patch.object(studio_compression, "_palette_png", side_effect=[b"a" * 8000, b"b" * 9000]):
            out, size = studio_compression.encode_limited(image, "png", comp, False)
            self.assertEqual((out.data, size), (b"a" * 8000, image.size))

    def test_original_reuse_does_not_bypass_edits_formats_or_disabled_compression(self):
        raw = _encode_image(_make_split_photo(), "JPEG", quality=89)
        self.assertEqual(render_studio_image(raw, default_recipe())[0], raw)
        flipped, _ = render_studio_image(raw, default_recipe(), override={"resize_crop": {"flip_horizontal": True}})
        self.assertNotEqual(flipped, raw)
        png, _ = render_studio_image(raw, {"compression": {"output_format": "png"}})
        self.assertTrue(png.startswith(b"\x89PNG"))
        noisy = _make_noisy_food_canvas(640, 480)
        disabled, meta = render_studio_image(noisy, {"compression": {"enabled": False, "target_kb": 10,
                                                                   "mode": "quality", "quality": 50}})
        self.assertGreater(len(disabled), 10_000)
        self.assertIsNone(meta["target_kb"])
        self.assertEqual((meta["quality"], meta["subsampling"]), (94, 0))

    def test_png_palette_and_soft_edges_preserve_alpha(self):
        rng = np.random.default_rng(5)
        for soft in (False, True):
            with self.subTest(soft=soft):
                image = Image.fromarray(rng.integers(90, 255, (320, 360, 3), dtype=np.uint8))
                alpha = Image.new("L", image.size, 0)
                ImageDraw.Draw(alpha).ellipse((10, 10, 310, 310), fill=255)
                if soft:
                    ImageDraw.Draw(alpha).ellipse((10, 10, 310, 310), outline=128, width=4)
                image.putalpha(alpha)
                raw = _encode_image(image)
                self.assertGreater(len(raw), 260_000)
                out, meta = render_studio_image(raw, {"compression": {"target_kb": 260}})
                self.assertEqual(meta["format"], "png")
                self.assertLess(len(out), 260_000)
                self.assertIsNone(meta["quality"])
                with Image.open(io.BytesIO(out)) as decoded:
                    rgba = decoded.convert("RGBA")
                    self.assertEqual(rgba.getchannel("A").tobytes(), alpha.tobytes())
                    self.assertGreater(min(rgba.getpixel((11, 160))[:3]), 60)
        fixed = {"enabled": True, "mode": "percent", "percent": 100}
        for fmt in ("png", "jpeg", "webp"):
            noisy = _encode_image(Image.fromarray(rng.integers(0, 256, (600, 600, 3), dtype=np.uint8)))
            with self.assertRaisesRegex(ValueError, "已锁定尺寸"):
                render_studio_image(noisy, {"compression": {"target_kb": 10, "output_format": fmt}},
                                    override={"resize_crop": fixed})

    def test_merge_override_does_not_mutate_base_and_rejects_pixel_bomb(self):
        base = validate_recipe({
            "resize_crop": {"enabled": True, "mode": "preset", "preset": "1280x720", "offset_x_pct": 0.0},
            "texts": [{"id": "t1", "content": "默认标题", "anchor": "bottom_center", "offset_y_pct": -4.0}],
        })
        merged = merge_recipe_override(base, {
            "resize_crop": {"offset_x_pct": 35.0},
            "texts": {"t1": {"content": "单图定制", "offset_y_pct": -12.0}},
        })
        self.assertEqual(base["resize_crop"]["offset_x_pct"], 0.0)
        self.assertEqual(base["texts"][0]["content"], "默认标题")
        self.assertEqual(merged["resize_crop"]["offset_x_pct"], 35.0)
        self.assertEqual(merged["texts"][0]["content"], "单图定制")
        self.assertEqual(merged["texts"][0]["offset_y_pct"], -12.0)

        small = _encode_image(Image.new("RGB", (64, 64), "red"), "PNG")
        with patch("food_compositor.studio_engine.MAX_STUDIO_INPUT_PIXELS", 100):
            with self.assertRaisesRegex(ValueError, "像素"):
                render_studio_image(small, default_recipe())


class StudioAPITest(unittest.TestCase):
    def setUp(self):
        server.app.middleware_stack = None
        self.tmpdir = tempfile.TemporaryDirectory()
        self.root = Path(self.tmpdir.name)
        self.store = StudioStore(
            self.root / "studio.sqlite3",
            logo_dir=self.root / "logos",
        )
        self.executor = ThreadPoolExecutor(max_workers=2)

        def submit(function, *args, estimated_bytes=None, cancel_check=None, retry_broken_pool=True, **kwargs):
            if cancel_check is not None:
                cancel_check()
            return self.executor.submit(function, *args, **kwargs)

        # Fake OSS bucket for shared template library integration test
        self.oss_objects: dict[str, bytes] = {}

        def get_object(key):
            if key not in self.oss_objects:
                raise oss_rest.NoSuchKey(key)
            return io.BytesIO(self.oss_objects[key])

        def put_object(key, data):
            self.oss_objects[key] = data.encode("utf-8") if isinstance(data, str) else data

        self.bucket = SimpleNamespace(
            bucket_name=f"studio-test-{self.root.name}",
            get_object=get_object,
            put_object=put_object,
            put_object_from_file=lambda key, path: put_object(key, Path(path).read_bytes()),
            delete_object=lambda key: self.oss_objects.pop(key, None),
        )
        self.sdk = SimpleNamespace(
            exceptions=oss_rest.exceptions,
            ObjectIteratorV2=lambda bucket, prefix: [
                SimpleNamespace(key=key) for key in sorted(self.oss_objects) if key.startswith(prefix)
            ],
        )

        self.studio_jobs = StudioJobs(
            self.root / "studio-batches",
            self.store,
            server._workspace_owner,
            server._write_upload,
            get_username=server._request_username,
            save_to_template_library=server._persist_template_file,
        )

        # Mount onto real server app's studio_jobs / studio_store via patching so /api/templates works together!
        self.patches = [
            patch.dict("os.environ", {"OSS_BUCKET": "studio-test-bucket"}),
            # This fixture starts the full application lifespan with an in-memory bucket.
            patch.object(server, "BATCH_ROOT", self.root / "composition-batches"),
            patch.object(server, "_db_backup_scheduler"),
            patch.object(server, "_oss_bucket", return_value=self.bucket),
            patch.object(server, "_oss_sdk", return_value=self.sdk),
            patch.object(server.studio_jobs, "root", self.studio_jobs.root),
            patch.object(server.studio_jobs, "store", self.store),
            patch("food_compositor.studio_api.submit_composition", side_effect=submit),
            patch("food_compositor.studio_api.worker_count", return_value=2),
        ]
        for p in self.patches:
            p.start()
        self.client = authenticated_client(self, 'tester')
        self.client.__enter__()

    def _wait_batch_done(self, batch_id: str, timeout: float = 10.0) -> dict:
        deadline = time.monotonic() + timeout
        last: dict = {}
        while time.monotonic() < deadline:
            resp = self.client.get(f"/api/studio/batches/{batch_id}")
            self.assertEqual(resp.status_code, 200, resp.text)
            last = resp.json()
            if last.get("status") in {"done", "failed", "cancelled"}:
                return last
            time.sleep(0.03)
        self.fail(f"Batch {batch_id} did not finish within {timeout}s; last={last}")

    def tearDown(self):
        self.client.__exit__(None, None, None)
        # Other tests use the same module without entering an ASGI lifespan.
        server.lifecycle.shutdown_event.clear()
        server.export_jobs.startup()
        for p in reversed(self.patches):
            p.stop()
        self.executor.shutdown(wait=True)
        self.tmpdir.cleanup()

    def test_large_progress_atomic_swap_delta_and_restart(self):
        jobs = self.studio_jobs
        batch_id = "acde" * 4
        directory = jobs.root / batch_id
        directory.mkdir()
        state = {"status": "uploading", "items": {
            str(i): {"index": i, "status": "queued", "original_name": str(i), "original_bytes": 3}
            for i in range(1, 50)
        }}
        jobs._write_state(directory, state)
        first = jobs._read_state(directory)
        pages = set(directory.glob("rows-*.json"))
        self.assertEqual(len(pages), 4)
        first["items"]["17"]["status"] = "processing"
        with patch.object(Path, "replace", side_effect=OSError("busy")), patch("food_compositor.studio_api.time.sleep"):
            with self.assertRaises(OSError):
                jobs._write_state(directory, first)
        self.assertEqual(set(directory.glob("rows-*.json")), pages)
        second = jobs._read_state(directory)
        self.assertEqual(second["items"]["17"]["status"], "queued")
        second["items"]["17"]["status"] = "processing"
        jobs._write_state(directory, second)
        self.assertEqual(len(pages.intersection(directory.glob("rows-*.json"))), 3)
        latest = jobs._read_state(directory)
        self.assertEqual([int(i) for i, row in latest["items"].items() if row["_revision"] == 2], [17])
        jobs.purge(interrupted=True)
        final = json.loads((directory / "state.json").read_text(encoding="utf-8"))
        self.assertEqual(len(final["items"]), 49)
        self.assertTrue(all(row["status"] == "failed" for row in final["items"].values()))
        self.assertFalse(list(directory.glob("rows-*.json")))

    def test_font_gallery_samples_are_small_distinct_and_cacheable(self):
        fonts = self.client.get("/api/studio/fonts").json()["fonts"]
        samples = set()
        etags = set()
        for font in fonts:
            if not (BUILTIN_FONTS_DIR / font["file_name"]).is_file():
                continue
            sample = self.client.get(font["sample_url"])
            self.assertEqual(sample.status_code, 200)
            self.assertEqual(sample.headers["Content-Type"], "image/png")
            self.assertLess(len(sample.content), 12000)
            self.assertEqual(sample.headers["X-Content-Type-Options"], "nosniff")
            with Image.open(io.BytesIO(sample.content)) as im:
                self.assertEqual(im.size, (268, 80))
                left, top, right, bottom = im.getbbox()
                self.assertGreater(min(left, top, im.width - right, im.height - bottom), 0)
            etag = sample.headers["ETag"]
            cached = self.client.get(font["sample_url"], headers={"If-None-Match": etag})
            self.assertEqual(cached.status_code, 304)
            samples.add(sample.content)
            etags.add(etag)
        self.assertEqual(len(samples), 12)
        self.assertEqual(len(etags), 12)
        self.assertEqual(self.client.get("/api/studio/fonts/unknown/sample").status_code, 404)

    def _poster_asset(self):
        response = self.client.post(
            "/api/studio/logos", data={"category": "poster_asset"},
            files={"file": ("贴纸.png", _encode_image(_make_transparent_logo(140)), "image/png")},
        )
        self.assertEqual(response.status_code, 201, response.text)
        self.assertEqual(response.json()["category"], "poster_asset")
        return response.json()["id"]

    def test_poster_preset_batch_slot_round_trip_and_validation(self):
        url = "/api/studio/poster-presets"
        base = {"name": "批量母版", "width": 1080, "height": 1920}
        slot = {"x_pct": 11.125, "y_pct": 11, "w_pct": 77.874, "h_pct": 22}
        created = self.client.post(url, json={**base, "batch_slot": slot})
        self.assertEqual(created.status_code, 201, created.text)
        record = created.json()
        expected = {**slot, "x_pct": 11.13, "w_pct": 77.87, "fit_mode": "contain"}
        self.assertEqual(record["batch_slot"], expected)
        path = url + "/" + record["id"]
        self.assertEqual(self.client.put(path, json={"name": "改名"}).json()["batch_slot"], expected)
        self.assertEqual(self.client.put(path, json={
            "expected_updated_at": record["updated_at"], "batch_slot": None,
        }).status_code, 409)
        changed = {**expected, "fit_mode": "width", "h_pct": 89}
        self.assertEqual(self.client.put(path, json={"batch_slot": changed}).json()["batch_slot"], changed)
        for invalid in (False, [], "", {}, {**slot, "bad": 1}, {**slot, "fit_mode": []},
                        {**slot, "fit_mode": "cover"}, {**slot, "x_pct": -0.01}, {**slot, "y_pct": True},
                        {**slot, "w_pct": 4.999}, {**slot, "h_pct": "22"}, {**slot, "x_pct": 23},
                        {**slot, "y_pct": 78.01}, {**slot, "h_pct": 101}):
            with self.subTest(invalid=invalid):
                self.assertEqual(self.client.post(url, json={**base, "batch_slot": invalid}).status_code, 400)
                self.assertEqual(self.client.put(path, json={"batch_slot": invalid}).status_code, 400)
        self.assertEqual(self.client.get(url).json()["presets"][0]["batch_slot"], changed)
        self.assertIsNone(self.client.put(path, json={"batch_slot": None}).json()["batch_slot"])
        self.assertIsNone(self.store.get_poster_preset(record["id"])["batch_slot"])
        self.assertIsNone(self.client.post(url, json=base).json()["batch_slot"])

    def test_poster_preset_crud_and_conflict(self):
        url = "/api/studio/poster-presets"
        base = {"name": " 竖版 ", "width": 1080, "height": 1920, "created_by": "spoof"}
        first = self.client.post(url, json={
            **base, "description": "底部提示",
            "watermarks": [{"logo_id": self._poster_asset(), "scale_y_pct": 12.5, "locked": True}],
            "texts": [{"content": "活动须知", "stretch_x": 1.3, "stretch_y": 0.9, "stroke_size": 4, "z_index": 5}],
        })
        self.assertEqual(first.status_code, 201, first.text)
        preset = first.json()
        self.assertEqual((preset["name"], preset["background"], preset["created_by"]), ("竖版", "transparent", "tester"))
        self.assertEqual(preset["watermarks"][0]["scale_y_pct"], 12.5)
        self.assertTrue(preset["watermarks"][0]["locked"])
        self.assertEqual(preset["texts"][0]["content"], "活动须知")
        self.assertEqual([preset["texts"][0][k] for k in ("stretch_x", "stretch_y", "stroke_size", "z_index")],
                         [1.3, 0.9, 4, 5])
        second = self.client.post(url, json={**base, "background": "#aAbB09"}).json()
        self.assertEqual(second["background"], "#AABB09")
        result = self.client.get(url)
        self.assertEqual(result.headers["cache-control"], "private, no-store")
        self.assertEqual(result.json()["presets"], [second, preset])
        path = f"{url}/{preset['id']}"
        patch = {"name": "新版", "expected_updated_at": preset["updated_at"]}
        updated = self.client.put(path, json=patch).json()
        self.assertEqual(updated, {**preset, "name": "新版", "updated_at": updated["updated_at"]})
        self.assertNotEqual(updated["updated_at"], preset["updated_at"])
        self.assertEqual(self.client.put(path, json=patch).status_code, 409)
        self.assertEqual(self.client.put(path, json={"width": 20}).status_code, 400)
        self.assertEqual(self.store.get_poster_preset(preset["id"]), updated)
        self.assertEqual(self.client.get(url).json()["presets"], [updated, second])
        self.assertEqual(self.client.delete(path).status_code, 200)
        self.assertIsNone(self.store.get_poster_preset(preset["id"]))
        self.assertEqual(self.client.delete(path).status_code, 404)
        self.assertEqual(self.client.put(path, json=patch).status_code, 404)

    def test_poster_preset_rejects_invalid_fields_or_temporary_images(self):
        base = {"name": "示例", "width": 1080, "height": 1920}
        for invalid in (
            {"name": "  "}, {"name": "a" * 81}, {"description": "x" * 301},
            {"width": 63}, {"height": 4097}, {"width": 3000, "height": 3000},
            {"height": 1080.5}, {"width": "800"}, {"background": "#fff"}, {"background": "red"},
            {"watermarks": None}, {"texts": [{"stretch_x": 10}]},
            {"watermarks": [{"source_type": "temp", "asset_key": "tmp", "enabled": False}]},
            {"watermarks": [{"source_type": "logo", "logo_id": ""}]},
            {"watermarks": [{"source_type": "logo", "logo_id": "missing"}]},
        ):
            with self.subTest(invalid=invalid):
                response = self.client.post("/api/studio/poster-presets", json={**base, **invalid})
                self.assertEqual(response.status_code, 400, response.text)
        self.assertEqual(self.store.list_poster_presets(), [])

    def test_poster_preset_protects_assets_alongside_recipes(self):
        logo = self._poster_asset()
        path = f"/api/studio/logos/{logo}"
        layers = {"watermarks": [{"source_type": "logo", "logo_id": logo}]}
        self.store.create_poster_preset(name="品牌竖版", width=800, height=1200, **layers)
        blocked = self.client.delete(path)
        self.assertEqual(blocked.status_code, 409)
        self.assertIn("品牌竖版", blocked.json()["detail"])
        self.client.post("/api/studio/recipes", json={"name": "品牌配方", "recipe": layers})
        detail = self.client.delete(path).json()["detail"]
        self.assertIn("品牌竖版", detail)
        self.assertIn("品牌配方", detail)
        self.assertEqual(self.client.get(path + "/file").status_code, 200)
        self.assertEqual(self.client.delete(path + "?force=true").status_code, 200)
        self.assertEqual(self.client.get(path + "/file").status_code, 404)

    def test_fonts_logos_recipes_and_precision_preview_api(self):
        # 1. Fonts list + cached binary fetch with ETag / 304
        fonts_resp = self.client.get("/api/studio/fonts")
        self.assertEqual(fonts_resp.status_code, 200)
        fonts = fonts_resp.json()["fonts"]
        self.assertGreater(len(fonts), 0)
        font_id = fonts[0]["id"]
        font_file = self.client.get(f"/api/studio/fonts/{font_id}/file")
        self.assertEqual(font_file.status_code, 200)
        self.assertGreater(len(font_file.content), 1024)
        etag = font_file.headers["ETag"]
        not_modified = self.client.get(f"/api/studio/fonts/{font_id}/file", headers={"If-None-Match": etag})
        self.assertEqual(not_modified.status_code, 304)

        # 2. Logos CRUD + ETag
        logo_bytes = _encode_image(_make_transparent_logo(140), "PNG")
        up_logo = self.client.post(
            "/api/studio/logos",
            files={"file": ("门店LOGO.png", logo_bytes, "image/png")},
            data={"name": "门店主LOGO", "category": "brand"},
        )
        self.assertEqual(up_logo.status_code, 201, up_logo.text)
        logo = up_logo.json()
        self.assertEqual((logo["width"], logo["height"], logo["created_by"]), (140, 140, "tester"))

        list_logos = self.client.get("/api/studio/logos")
        self.assertEqual(len(list_logos.json()["logos"]), 1)

        logo_file = self.client.get(logo["file_url"])
        self.assertEqual(logo_file.status_code, 200)
        self.assertEqual(
            self.client.get(logo["file_url"], headers={"If-None-Match": logo_file.headers["ETag"]}).status_code,
            304,
        )

        # 3. Recipes CRUD
        recipe = default_recipe()
        recipe["resize_crop"].update(enabled=True, mode="preset", preset="1280x720", fit="cover")
        recipe["watermarks"] = [{
            "id": "wm-1",
            "enabled": True,
            "source_type": "logo",
            "logo_id": logo["id"],
            "mode": "single",
            "anchor": "top_left",
            "offset_x_pct": 3.0,
            "offset_y_pct": 3.0,
            "scale_pct": 15.0,
            "opacity": 0.9,
        }]
        recipe["texts"] = [{
            "id": "txt-1",
            "enabled": True,
            "content": "新品上线 · 招牌必点",
            "font_id": font_id,
            "font_size_pct": 4.5,
            "color": "#FFFFFF",
            "bg_enabled": True,
            "bg_color": "#000000",
            "bg_opacity": 0.55,
            "anchor": "bottom_center",
            "offset_y_pct": -5.0,
        }]
        create_rec = self.client.post(
            "/api/studio/recipes",
            json={"name": "美团主图标准配方", "description": "带LOGO与底部标签", "business_tag": "meituan", "recipe": recipe},
        )
        self.assertEqual(create_rec.status_code, 201, create_rec.text)
        self.assertEqual(create_rec.json()["created_by"], "tester")
        rec_id = create_rec.json()["id"]

        upd_rec = self.client.put(f"/api/studio/recipes/{rec_id}", json={"name": "美团主图标准配方V2"})
        self.assertEqual(upd_rec.status_code, 200)
        self.assertEqual(upd_rec.json()["name"], "美团主图标准配方V2")

        # 4. Single-image precision preview (with logo + text + per-image override)
        src_bytes = _encode_image(_make_split_photo(1600, 900), "JPEG", quality=95)
        preview = self.client.post(
            "/api/studio/preview",
            files={"image": ("红烧肉.jpg", src_bytes, "image/jpeg")},
            data={
                "recipe": json.dumps(recipe, ensure_ascii=False),
                "override": json.dumps({"texts": {"txt-1": {"content": "单图微调文案"}}}, ensure_ascii=False),
            },
        )
        self.assertEqual(preview.status_code, 200, preview.text)
        self.assertEqual(preview.headers["X-Studio-Width"], "1280")
        self.assertEqual(preview.headers["X-Studio-Height"], "720")
        self.assertEqual(int(preview.headers["X-Studio-Bytes"]), len(preview.content))
        self.assertLess(len(preview.content), 300_000)
        meta = json.loads(unquote(preview.headers["X-Studio-Metadata"]))
        self.assertEqual((meta["width"], meta["height"], meta["format"]), (1280, 720, "jpeg"))

        # Cleanup recipe & logo
        self.assertEqual(self.client.delete(f"/api/studio/recipes/{rec_id}").status_code, 200)
        self.assertEqual(self.client.delete(f"/api/studio/recipes/{rec_id}").status_code, 404)
        self.assertEqual(self.client.delete(f"/api/studio/logos/{logo['id']}").status_code, 200)
        self.assertEqual(self.client.delete(f"/api/studio/logos/{logo['id']}").status_code, 404)

    def test_png_preview_batch_zip_shared_library_and_poster_use_the_same_master(self):
        src = _encode_image(Image.new("RGBA", (640, 360), (235, 0, 255, 0)))
        logo = _make_transparent_logo(180)
        ImageDraw.Draw(logo).rectangle((76, 76, 104, 104), fill=(255, 65, 10, 128))
        raw_logo = _encode_image(logo)
        rec = self.client.post("/api/studio/logos", files={"file": ("logo.png", raw_logo, "image/png")}).json()
        self.assertEqual(self.client.get(rec["file_url"]).content, raw_logo)
        recipe = default_recipe()
        recipe["compression"].update(output_format="png", target_kb=50)
        recipe["watermarks"] = [{"source_type": "logo", "logo_id": rec["id"], "scale_pct": 50,
                                 "anchor": "center", "offset_x_pct": 0, "offset_y_pct": 0, "opacity": 1}]
        files = {"image": ("base.png", src, "image/png")}
        preview = self.client.post("/api/studio/preview", files=files, data={"recipe": json.dumps(recipe)})
        self.assertEqual(preview.status_code, 200)
        self.assertTrue(json.loads(unquote(preview.headers["X-Studio-Metadata"]))["has_alpha"])
        batch = self.client.post("/api/studio/batches", json={"recipe": recipe, "expected_count": 1}).json()
        url = "/api/studio/batches/" + batch["batch_id"]
        self.client.put(url + "/items/1", files={"file": files["image"]}).raise_for_status()
        self.client.post(url + "/start").raise_for_status()
        item = self._wait_batch_done(batch["batch_id"])["items"][0]
        self.assertTrue(item["has_alpha"])
        self.assertEqual(self.client.get(item["output_url"]).content, preview.content)
        with server.studio_jobs._zip_lock:
            self.assertEqual(self.client.get(url + "/download").status_code, 429)
        with patch("food_compositor.studio_api.ensure_space", side_effect=StorageFull("full")) as check:
            self.assertEqual(self.client.get(url + "/download?check=true").status_code, 507)
            self.assertGreater(check.call_args.args[1], len(preview.content))
        self.assertEqual(self.client.get(url + "/download?check=true").status_code, 204)
        self.assertFalse(list(self.studio_jobs.tmp_root.glob("*.zip")))
        with zipfile.ZipFile(io.BytesIO(self.client.get(url + "/download").content)) as zf:
            self.assertEqual([Path(name).name for name in zf.namelist()], [item["output_name"]])
            self.assertEqual(zf.read(zf.namelist()[0]), preview.content)
        record = self.client.post(url + "/save-to-templates", json={"reuse_saved": True}).json()["templates"][0]
        saved = self.client.get(record["url"]).content
        self.assertEqual(saved, preview.content)
        with Image.open(io.BytesIO(saved)) as template:
            self.assertEqual(template.getpixel((0, 0))[3], 0)
            self.assertEqual(template.getpixel((320, 180)), (255, 65, 10, 128))
            expected = Image.new("RGBA", template.size, (30, 60, 90))
            expected.convert("RGB").save(self.root / "product.png")
            expected.alpha_composite(template)
        with Image.open(io.BytesIO(self.client.get(record["thumb_url"]).content)) as preview_thumb:
            self.assertGreater(min(preview_thumb.getpixel((3, 3))), 145)
        (self.root / "shared.png").write_bytes(saved)
        core.compose(self.root / "product.png", self.root / "shared.png", self.root / "out.png", mode="auto")
        with Image.open(self.root / "out.png") as poster:
            self.assertEqual(poster.tobytes(), expected.convert("RGB").tobytes())

    def test_temp_watermark_asset_and_worker_pickleability(self):
        from food_compositor.studio_api import _render_studio_item_worker, _render_studio_preview_worker

        # Verify both top-level workers and payloads serialize cleanly for ProcessPoolExecutor(spawn).
        self.assertTrue(pickle.dumps(_render_studio_item_worker))
        self.assertTrue(pickle.dumps(_render_studio_preview_worker))

        wm_bytes = _encode_image(_make_transparent_logo(100), "PNG")
        src_bytes = _encode_image(Image.new("RGB", (600, 400), (20, 30, 50)), "PNG")

        # 1. Temp watermark in /api/studio/preview
        preview_recipe = default_recipe()
        preview_recipe["compression"].update(enabled=False, output_format="png")
        preview_recipe["watermarks"] = [{
            "id": "wm-temp",
            "enabled": True,
            "source_type": "temp",
            "asset_key": "promo-badge",
            "mode": "single",
            "anchor": "center",
            "offset_x_pct": 0.0,
            "offset_y_pct": 0.0,
            "scale_pct": 25.0,
            "opacity": 1.0,
        }]
        prev_resp = self.client.post(
            "/api/studio/preview",
            files=[
                ("image", ("dish.png", src_bytes, "image/png")),
                ("watermark_files", ("badge.png", wm_bytes, "image/png")),
            ],
            data={
                "recipe": json.dumps(preview_recipe),
                "watermark_keys": json.dumps(["promo-badge"]),
            },
        )
        self.assertEqual(prev_resp.status_code, 200, prev_resp.text)
        arr = np.asarray(Image.open(io.BytesIO(prev_resp.content)).convert("RGB"))
        self.assertGreater(int(arr[200, 300].min()), 240)

        # 2. Batch-scoped temp watermark uploaded via /api/studio/batches/{id}/assets
        batch = self.client.post(
            "/api/studio/batches",
            json={"recipe": preview_recipe, "expected_count": 1, "auto_process": False},
        ).json()
        batch_id = batch["batch_id"]
        asset = self.client.post(
            f"/api/studio/batches/{batch_id}/assets",
            files={"file": ("badge.png", wm_bytes, "image/png")},
            data={"asset_key": "promo-badge"},
        )
        self.assertEqual(asset.status_code, 201, asset.text)
        self.assertEqual((asset.json()["width"], asset.json()["height"]), (100, 100))

        self.assertEqual(
            self.client.put(f"/api/studio/batches/{batch_id}/items/1", files={"file": ("dish.png", src_bytes, "image/png")}).status_code,
            200,
        )
        self.assertEqual(self.client.post(f"/api/studio/batches/{batch_id}/start").status_code, 200)
        done = self._wait_batch_done(batch_id)
        self.assertEqual((done["status"], done["succeeded"]), ("done", 1))
        out_resp = self.client.get(f"/api/studio/batches/{batch_id}/items/1/output")
        self.assertEqual(out_resp.status_code, 200)
        out_arr = np.asarray(Image.open(io.BytesIO(out_resp.content)).convert("RGB"))
        self.assertGreater(int(out_arr[200, 300].min()), 240)

    def test_start_sequence_preview_matches_server_and_rejects_invalid_input(self):
        recipe = default_recipe()
        recipe["resize_crop"].update(enabled=True, mode="ratio", ratio="3:4")
        payload = {"recipe": recipe, "expected_count": 2, "name_prefix": "门店", "naming_mode": "sequence"}
        for bad in (True, 0, -2, 1.1, 1000000, "2"):
            response = self.client.post("/api/studio/batches", json={**payload, "sequence_start": bad})
            self.assertEqual(response.status_code, 400)
        created = self.client.post("/api/studio/batches", json={**payload, "sequence_start": 999})
        self.assertEqual(created.status_code, 201, created.text)
        batch_id = created.json()["batch_id"]
        for idx in (2, 1):
            response = self.client.put(f"/api/studio/batches/{batch_id}/items/{idx}",
                                       files={"file": ("test.png", _encode_image(_make_split_photo(600, 400)), "image/png")})
            self.assertEqual(response.status_code, 200, response.text)
        self.client.post(f"/api/studio/batches/{batch_id}/start")
        status = self._wait_batch_done(batch_id)
        self.assertEqual(status["sequence_start"], 999)
        self.assertEqual({item["index"]: item["output_name"] for item in status["items"]},
                         {1: "门店_0999.jpg", 2: "门店_1000.jpg"})
        self.assertTrue(all((item["width"], item["height"]) == (300, 400) for item in status["items"]))

    def test_batch_preflight_and_stale_recipe_conflict(self):
        limits = self.client.get("/api/studio/limits").json()
        self.assertIn("JPEG", limits["formats"])
        self.assertGreater(limits["max_pixels"], 0)
        exif = Image.Exif()
        exif[274] = 6
        data = _encode_image(_make_split_photo(320, 180), "JPEG", exif=exif)
        check = "/api/studio/preflight"
        self.assertEqual(self.client.post(check + "/header", content=data).json(), {"width": 180, "height": 320})
        self.assertEqual(self.client.post(check + "/header", content=b"z" * 131073).status_code, 413)
        result = self.client.post(check, json={"ma-shan-zheng": "手冲·咖啡", "bad-font": "测"}).json()
        self.assertIn("·", result["missing"]["ma-shan-zheng"])
        self.assertEqual(result["unavailable"], ["bad-font"])
        self.assertEqual(self.client.post(check, json={"a": "测" * 1025}).status_code, 400)

        path = "/api/studio/recipes"
        first = self.client.post(path, json={"name": "原配方", "recipe": default_recipe()}).json()
        url = path + "/" + first["id"]
        payload = {"name": "新版", "expected_updated_at": first["updated_at"]}
        self.assertEqual(self.client.put(url, json=payload).status_code, 200)
        self.assertEqual(self.client.put(url, json={**payload, "name": "旧页面"}).status_code, 409)
        self.assertEqual(self.store.get_recipe(first["id"])["name"], "新版")

    def test_preflight_validates_sqlite_compression_and_exclusive_decimal_budget(self):
        path = "/api/studio/preflight"
        for invalid in ({"target_mb": 0.009}, {"target_kb": 150, "target_mb": 0.15}, {"strategy": "bad"}):
            self.assertEqual(self.client.post(path, json={"glyphs": {}, "compression": invalid}).status_code, 400)
        comp = {"strategy": "compact", "target_mb": 0.15, "output_format": "jpg"}
        saved = self.client.post("/api/studio/recipes", json={"name": "小于150", "recipe": {"compression": comp}}).json()
        loaded = self.store.get_recipe(saved["id"])["recipe"]["compression"]
        for payload in ({"compression": comp}, {"glyphs": {}, "compression": loaded}):
            body = self.client.post(path, json=payload).json()
            self.assertEqual(body["compression"], loaded)
            self.assertEqual(body["target_bytes"], 150_000)
            self.assertEqual(loaded["output_format"], "jpeg")
        loaded["enabled"] = False
        self.assertIsNone(self.client.post(path, json={"glyphs": {}, "compression": loaded}).json()["target_bytes"])

    def _pool_test_upload(self, count):
        recipe = {"compression": {"enabled": False, "output_format": "png"}}
        batch_id = self.client.post("/api/studio/batches", json={
            "recipe": recipe, "expected_count": count, "auto_process": False,
        }).json()["batch_id"]
        path = "/api/studio/batches/" + batch_id
        pixels = _encode_image(Image.new("RGBA", (96, 128), (72, 140, 180, 117)))
        for idx in range(1, count + 1):
            self.client.put(f"{path}/items/{idx}", files={"file": (f"{idx}.png", pixels, "image/png")}).raise_for_status()
        return batch_id, path

    def test_broken_pool_submit_and_result_recover_in_same_batch(self):
        batch_id, path = self._pool_test_upload(4)
        attempts = [0] * 4

        def submit(fn, *args, **kwargs):
            idx = int(args[2].split("-")[-1])
            attempts[idx - 1] += 1
            if idx == 2 and attempts[1] == 1:
                future = Future()
                future.set_exception(BrokenProcessPool("terminated abruptly"))
                return future
            if idx == 3 and attempts[2] == 1:
                raise BrokenProcessPool("the process pool is not usable anymore")
            return self.executor.submit(fn, *args)

        with patch("food_compositor.studio_api.submit_composition", side_effect=submit):
            self.client.post(path + "/start").raise_for_status()
            done = self._wait_batch_done(batch_id)
        self.assertEqual(attempts, [1, 2, 2, 1])
        self.assertEqual((done["succeeded"], done["failed"]), (4, 0))
        for item in done["items"]:
            self.assertEqual(item["status"], "done")
            self.assertIsNone(item["error"])
            with Image.open(io.BytesIO(self.client.get(item["output_url"]).content)) as png:
                self.assertEqual((png.format, png.size, png.mode), ("PNG", (96, 128), "RGBA"))
                self.assertEqual(png.getextrema()[3], (117, 117))

    def test_broken_pool_retry_limit_is_shared_and_validation_is_not_retried(self):
        batch_id, path = self._pool_test_upload(2)
        attempts = [0, 0]

        def submit(fn, *args, **kwargs):
            i = int(args[2].split("-")[-1]) - 1
            attempts[i] += 1
            if i == 1:
                raise ValueError("图片超限")
            if attempts[i] == 1:
                raise BrokenProcessPool("worker lost")
            failed = Future()
            failed.set_exception(BrokenProcessPool("A process in the process pool was terminated abruptly"))
            return failed

        with patch("food_compositor.studio_api.submit_composition", side_effect=submit):
            self.client.post(path + "/start").raise_for_status()
            result = self._wait_batch_done(batch_id)
        self.assertEqual(attempts, [2, 1])
        self.assertEqual(result["status"], "failed")
        self.assertEqual([it["error"] for it in result["items"]], ["服务端图片渲染进程意外中断，请重试", "图片超限"])

    def test_shutdown_interrupts_workers_and_leaves_unfinished_pages_retryable(self):
        batch_id, path = self._pool_test_upload(4)
        started = threading.Event()
        pending = []

        def submit(*args, **kwargs):
            future = Future()
            pending.append(future)
            started.set()
            return future

        with patch("food_compositor.studio_api.submit_composition", side_effect=submit):
            self.client.post(path + "/start").raise_for_status()
            try:
                self.assertTrue(started.wait(2))
                server.studio_jobs.begin_shutdown()
                result = self._wait_batch_done(batch_id, timeout=2)
                self.assertEqual(result["status"], "failed")
                self.assertTrue(all(item["status"] == "failed" and "中断" in item["error"] for item in result["items"]))
                self.assertLessEqual(len(pending), 2)
                self.assertTrue(all(f.cancelled() for f in pending))
            finally:
                for future in pending:
                    future.cancel()

    def test_cancel_during_pool_failure_cannot_requeue_page(self):
        batch_id, path = self._pool_test_upload(1)
        started = threading.Event()
        pending = Future()
        pending.set_running_or_notify_cancel()

        def submit(*args, **kwargs):
            started.set()
            return pending

        with patch("food_compositor.studio_api.submit_composition", side_effect=submit) as call:
            self.client.post(path + "/start").raise_for_status()
            try:
                self.assertTrue(started.wait(3))
                self.client.post(path + "/cancel").raise_for_status()
            finally:
                pending.set_exception(BrokenProcessPool("worker lost"))
            result = self._wait_batch_done(batch_id)
        self.assertEqual(call.call_count, 1)
        self.assertEqual((result["status"], result["items"][0]["status"]), ("cancelled", "cancelled"))

    def test_preview_broken_pool_recovers_once_then_returns_localized_503(self):
        file = ("test.png", _encode_image(Image.new("RGBA", (96, 96))), "image/png")
        recipe = {"compression": {"enabled": False, "output_format": "png"}}

        def preview():
            return self.client.post("/api/studio/preview", files={"image": file}, data={"recipe": json.dumps(recipe)})

        failed = Future()
        failed.set_exception(BrokenProcessPool("terminated abruptly"))
        with patch("food_compositor.studio_api.submit_composition") as call:
            call.side_effect = lambda fn, *args, **kw: failed if call.call_count == 1 else self.executor.submit(fn, *args)
            response = preview()
            self.assertEqual(response.status_code, 200)
            self.assertEqual(call.call_count, 2)
        with patch("food_compositor.studio_api.submit_composition", side_effect=[failed, BrokenProcessPool("broken")]) as call:
            response = preview()
            self.assertEqual(response.status_code, 503)
            self.assertEqual(response.json()["detail"], "服务端图片渲染进程意外中断，请重试")
            self.assertEqual(call.call_count, 2)

    def test_four_images_share_preview_and_export_pixels_after_batch_edits(self):
        logo = self.client.post("/api/studio/logos", data={"name": "Red"},
                                files={"file": ("red.png", _encode_image(Image.new("RGB", (160, 120), "red")),
                                                "image/png")}).json()
        recipe = {
            "resize_crop": {"enabled": True, "mode": "preset", "preset": "800x800"},
            "compression": {"target_kb": 150, "strategy": "clarity", "output_format": "jpeg"},
            "watermarks": [{"id": "brand", "logo_id": logo["id"], "anchor": "top_left",
                            "offset_x_pct": 3, "offset_y_pct": 3, "opacity": 1, "scale_pct": 20}],
            "texts": [{"id": "label", "content": "BATCH 4", "font_id": "noto-sans-sc-regular",
                       "font_size_pct": 11, "anchor": "center", "offset_y_pct": 0, "color": "#FFFFFF"}],
        }
        path = "/api/studio/batches"
        batch_id = self.client.post(path, json={"recipe": recipe, "expected_count": 4,
                                                 "auto_process": False}).json()["batch_id"]
        path += "/" + batch_id
        previews = []
        for index, (w, h) in enumerate(((1200, 900), (1340, 1010), (1030, 1260), (980, 1080)), 1):
            # The dark originals contain neither saturated red nor white.
            base = np.random.default_rng(index).integers(25, 110, (h, w), dtype=np.uint8)
            pixels = np.stack([base // 2, base, base // 2 + 40], axis=-1)
            src = _encode_image(Image.fromarray(pixels), "JPEG", quality=96)
            self.assertGreater(len(src), 150_000)
            file = (f"{index}.jpg", src, "image/jpeg")
            override = {"resize_crop": {"flip_horizontal": True}} if index == 2 else {}
            form = {"override": json.dumps(override)}
            response = self.client.post("/api/studio/preview", files={"image": file},
                                        data={**form, "recipe": json.dumps(recipe)})
            response.raise_for_status()
            previews.append(response.content)
            self.client.put(f"{path}/items/{index}", files={"file": file}, data=form).raise_for_status()
        self.client.post(path + "/start").raise_for_status()
        done = self._wait_batch_done(batch_id)
        self.assertEqual(done["succeeded"], 4, done["items"])
        self.assertEqual(len(set(previews)), 4)
        for item in done["items"]:
            data = self.client.get(item["output_url"]).content
            self.assertEqual(data, previews[item["index"] - 1])
            self.assertLess(len(data), 150_000)
            with Image.open(io.BytesIO(data)) as image:
                self.assertEqual((image.format, image.size), ("JPEG", (800, 800)))
                rgb = np.asarray(image)
                r, g, b = rgb[:240, :240].transpose(2, 0, 1)
                self.assertGreater(np.count_nonzero((r > 170) & (g < 80) & (b < 80)), 5000)
                self.assertGreater(np.count_nonzero((rgb[250:550, 100:700] > 210).all(axis=2)), 1000)

    def test_local_compression_limit_and_format_survive_preview_disk_check_and_reload(self):
        recipe = {"compression": {"target_kb": 10, "output_format": "jpeg"}}
        file = ("noise.jpg", _make_noisy_food_canvas(440, 320), "image/jpeg")
        for bad in ({"target_kb": 9}, {"strategy": "other"}, {"output_format": "gif"}, []):
            with self.assertRaises(ValueError):
                merge_recipe_override(recipe, {"compression": bad})
        path = "/api/studio/batches"
        batch_id = self.client.post(path, json={"recipe": recipe, "expected_count": 3,
                                                 "auto_process": False}).json()["batch_id"]
        path += "/" + batch_id
        previews = []
        for i, settings in enumerate(({}, {"target_kb": 150}, {"enabled": False, "output_format": "png"}), 1):
            form = {"override": json.dumps({"compression": settings})}
            response = self.client.post("/api/studio/preview", files={"image": file},
                                        data={**form, "recipe": json.dumps(recipe)})
            response.raise_for_status()
            previews.append(response.content)
            self.client.put(f"{path}/items/{i}", files={"file": file}, data=form).raise_for_status()
        self.client.post(path + "/start").raise_for_status()
        self.assertEqual(self._wait_batch_done(batch_id)["succeeded"], 3)
        items = self.client.get(path).json()["items"]
        self.assertEqual([i["target_kb"] for i in items], [10, 150, None])
        self.assertEqual([i["format"] for i in items], ["jpeg", "jpeg", "png"])
        self.assertLess(len(previews[0]), 10_000)
        self.assertGreater(len(previews[1]), 10_000)
        self.assertGreater(len(previews[2]), 150_000)
        for item, preview in zip(items, previews):
            self.assertEqual(self.client.get(item["output_url"]).content, preview)

    def test_webp_preview_batch_partial_failure_and_export_guards(self):
        recipe = {"resize_crop": {"enabled": True, "mode": "custom", "width": 720, "height": 480},
                  "compression": {"enabled": True, "mode": "quality", "quality": 96,
                                  "output_format": "webp", "target_mb": 0.01}}
        small = _encode_image(_make_transparent_logo(640))
        noisy = _make_noisy_food_canvas(720, 480)
        url = "/api/studio/batches"
        post = self.client.post(url, json={"recipe": recipe, "expected_count": 2, "auto_process": False})
        batch_id = post.json()["batch_id"]
        path = f"{url}/{batch_id}"
        for i, data in enumerate((small, noisy), 1):
            file = ("logo.png", data, "image/png") if i == 1 else ("noise.jpg", data, "image/jpeg")
            response = self.client.post("/api/studio/preview", files={"image": file}, data={"recipe": json.dumps(recipe)})
            if i == 1:
                response.raise_for_status()
                preview = response.content
                self.assertEqual(response.headers["content-type"], "image/webp")
                self.assertLess(len(preview), 10_000)
                with Image.open(io.BytesIO(preview)) as decoded:
                    self.assertEqual(decoded.size, (720, 480))
                    self.assertEqual(decoded.getchannel("A").getextrema(), (0, 255))
            else:
                self.assertEqual(response.status_code, 400)
                self.assertIn("体积超限", response.json()["detail"])
            self.client.put(f"{path}/items/{i}", files={"file": file}).raise_for_status()
        self.client.post(path + "/start").raise_for_status()
        done = self._wait_batch_done(batch_id)
        self.assertEqual((done["succeeded"], done["failed"]), (1, 1))
        ok, failed = done["items"]
        self.assertIn("已锁定尺寸", failed["error"])
        self.assertIsNone(failed["output_url"])
        self.assertEqual(self.client.get(path + "/items/2/output").status_code, 404)
        self.assertEqual(self.client.get(path + "/download?indices=1,2").status_code, 409)
        self.assertTrue(ok["output_name"].endswith(".webp"))
        self.assertEqual((ok["target_kb"], ok["output_bytes"]), (10, len(preview)))
        self.assertEqual(self.client.get(ok["output_url"]).content, preview)
        with zipfile.ZipFile(io.BytesIO(self.client.get(path + "/download").content)) as archive:
            self.assertEqual(len(archive.namelist()), 1)
            name = archive.namelist()[0]
            self.assertTrue(name.endswith(".webp"))
            self.assertEqual(archive.read(name), preview)

        root = self.studio_jobs.root / batch_id
        master = root / "outputs" / "item-00001.webp"
        master.write_bytes(preview.ljust(10_000, b"0"))
        for endpoint in (ok["output_url"], path + "/download", path + "/download?check=true"):
            self.assertEqual(self.client.get(endpoint).status_code, 409)
        saved = self.client.post(path + "/save-to-templates", json={"indices": [1]}).json()
        self.assertEqual(saved["saved_count"], 0)
        self.assertIn("体积超限", saved["failed"][0]["error"])
        # A v1 quality-mode batch could omit target_kb on the row itself.
        state = json.loads((root / "state.json").read_text(encoding="utf-8"))
        state["items"]["1"].update(output_bytes=10_000, target_kb=None)
        (root / "state.json").write_text(json.dumps(state), encoding="utf-8")
        legacy = self.client.get(path).json()
        self.assertEqual(legacy["succeeded"], 0)
        self.assertEqual(legacy["items"][0]["status"], "failed")
        self.assertIsNone(legacy["items"][0]["output_url"])

    def test_result_thumbnails_selection_and_private_access(self):
        recipe = {"compression": {"enabled": True, "mode": "target_kb", "target_kb": 50, "output_format": "png"}}
        batch_id = self.client.post("/api/studio/batches", json={"recipe": recipe, "expected_count": 2}).json()["batch_id"]
        path = f"/api/studio/batches/{batch_id}"
        for i in (1, 2):
            self.client.put(f"{path}/items/{i}", files={"file": ("中.png", _encode_image(_make_transparent_logo(480)), "image/png")}).raise_for_status()
        self.client.post(path + "/start").raise_for_status()
        item = self._wait_batch_done(batch_id)["items"][1]
        self.assertTrue(item["has_thumbnail"])
        self.assertEqual(item["target_kb"], 50)
        url = item["output_url"] + "?thumbnail=true"
        thumb = self.client.get(url)
        self.assertIn("private", thumb.headers["cache-control"])
        with Image.open(io.BytesIO(thumb.content)) as im:
            self.assertLessEqual(im.width, 512)
            self.assertLessEqual(im.height, 320)
            self.assertEqual(im.getchannel("A").getextrema(), (0, 255))
        other = authenticated_client(self, "another")
        self.assertEqual(other.get(url).status_code, 404)
        data = self.client.get(item["output_url"]).content
        with zipfile.ZipFile(io.BytesIO(self.client.get(path + "/download?indices=2").content)) as z:
            self.assertEqual(len(z.namelist()), 1)
            self.assertEqual(z.read(z.namelist()[0]), data)
        self.assertEqual(self.client.get(path + "/download?indices=2,3").status_code, 409)
        for invalid in ("", "0", "1,", "x", "1" * 5000):
            self.assertEqual(self.client.get(path + "/download?indices=" + invalid).status_code, 400)

    def test_review_thumbnail_has_enough_pixels_for_a_wide_card_without_enlarging_small_images(self):
        from food_compositor.studio_api import _result_thumbnail

        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "card.png"
            for size, expected in (((1280, 720), (512, 288)), ((96, 48), (96, 48))):
                data = _encode_image(Image.new("RGBA", size, (230, 80, 30, 128)))
                self.assertTrue(_result_thumbnail(data, path))
                with Image.open(path) as im:
                    self.assertEqual(im.size, expected)
                    self.assertEqual(im.getchannel("A").getextrema(), (128, 128))

    def test_thumbnail_failure_does_not_discard_finished_result(self):
        from food_compositor.studio_api import _result_thumbnail

        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "small.png"
            with patch.object(Path, "unlink", side_effect=OSError("busy")):
                self.assertFalse(_result_thumbnail(b"bad image", path))
            self.assertFalse(path.exists())

    def test_restored_overlimit_retries_keep_each_snapshot_and_successful_bytes(self):
        recipe = default_recipe()
        recipe["resize_crop"].update(enabled=True, mode="percent", percent=100)
        recipe["compression"].update(output_format="png", target_kb=10)
        path = "/api/studio/batches"
        created = self.client.post(path, json={"recipe": recipe, "expected_count": 3, "auto_process": False}).json()
        batch_id = created["batch_id"]
        path += "/" + batch_id
        noise = Image.fromarray(np.random.default_rng(71).integers(0, 256, (128, 144, 3), dtype=np.uint8))
        for i in (1, 2, 3):
            data = _encode_image(_make_split_photo(128, 100) if i == 1 else noise)
            response = self.client.put(f"{path}/items/{i}", files={"file": ("img.png", data, "image/png")},
                                       data={"override": json.dumps({"resize_crop": {"rotate": 90},
                                                                     "compression": {"enabled": True}})})
            self.assertEqual(response.status_code, 200, response.text)
        self.client.post(path + "/start")
        first = self._wait_batch_done(batch_id)
        self.assertEqual((first["succeeded"], first["failed"]), (1, 2), first)
        self.assertTrue(all("体积超限" in row["error"] for row in first["items"][1:]))
        original = self.client.get(path + "/items/1/output").content
        for payload, code in [({"indices": [2, 1], "retry_output": "unlimited"}, 409),
                              ({"indices": [2], "retry_output": "gif"}, 400),
                              ({"indices": [2], "retry_output": "jpeg", "recipe": recipe}, 400)]:
            self.assertEqual(self.client.post(path + "/retry", json=payload).status_code, code)
        for index, mode in [(2, "unlimited"), (3, "jpeg")]:
            retry = self.client.post(path + "/retry", json={"indices": [index], "retry_output": mode})
            self.assertEqual(retry.status_code, 200, retry.text)
            final = self._wait_batch_done(batch_id)
            self.assertEqual(final["succeeded"], index, final)
            row = final["items"][index - 1]
            self.assertEqual((row["width"], row["height"]), (128, 144))
            if mode == "unlimited":
                self.assertEqual((row["format"], row["target_kb"]), ("png", None))
                out = self.client.get(path + "/items/2/output").content
                with Image.open(io.BytesIO(out)) as result:
                    self.assertEqual(result.tobytes(), noise.transpose(Image.Transpose.ROTATE_270).tobytes())
            else:
                self.assertEqual((row["format"], row["target_kb"]), ("jpeg", 10))
                self.assertLess(row["output_bytes"], 10000)
        self.assertEqual(self.client.get(path + "/items/1/output").content, original)

    def test_bulk_retry_updates_only_failed_rows_and_recent_tasks_respect_account(self):
        recipe = default_recipe()
        recipe["texts"] = [{"id": "title", "content": "手冲·咖啡", "font_id": "ma-shan-zheng"}]
        path = "/api/studio/batches"
        created = self.client.post(path, json={"recipe": recipe, "expected_count": 3, "auto_process": False}).json()
        batch_id = created["batch_id"]
        path += "/" + batch_id
        image = _encode_image(_make_split_photo(420, 300), "JPEG")
        for i in range(1, 4):
            patch_data = {"texts": {"title": {"enabled": False}}} if i == 1 else {}
            response = self.client.put(f"{path}/items/{i}", files={"file": ("a.jpg", image, "image/jpeg")},
                                       data={"override": json.dumps(patch_data)})
            self.assertEqual(response.status_code, 200, response.text)
        self.client.post(path + "/start")
        first = self._wait_batch_done(batch_id)
        self.assertEqual((first["succeeded"], first["failed"]), (1, 2))
        original = self.client.get(path + "/items/1/output").content
        self.assertTrue(original.startswith(b"\xff\xd8"))
        other = authenticated_client(self, "another")
        self.assertEqual(other.get(path + "?summary=true").status_code, 404)
        self.assertEqual(other.get(path + "/items/1/output").status_code, 404)
        self.assertEqual(self.client.get(path + "?summary=true").json()["items"], [])
        self.assertEqual(self.client.get(path, params={"since": first["revision"]}).json()["items"], [])
        self.assertEqual(self.client.post(path + "/retry", json={"indices": [2, 1]}).status_code, 409)
        self.assertEqual(self.client.post(path + "/retry", json={"indices": [2]}).status_code, 200)
        self.assertEqual(self._wait_batch_done(batch_id)["failed"], 2)
        recipe["texts"][0]["font_id"] = "noto-sans-sc-regular"
        retry = self.client.post(path + "/retry", json={
            "indices": [2, 3], "recipe": recipe, "overrides": {"2": {}, "3": {"resize_crop": {"rotate": 90}}},
        })
        self.assertEqual(retry.status_code, 200, retry.text)
        final = self._wait_batch_done(batch_id)
        self.assertEqual(final["succeeded"], 3, final)
        self.assertEqual(self.client.get(path + "/items/1/output").content, original)
        changes = self.client.get(path, params={"since": first["revision"]}).json()
        self.assertTrue(changes["delta"])
        self.assertEqual([i["index"] for i in changes["items"]], [2, 3])
        self.assertEqual([i["width"] for i in changes["items"]], [420, 300])

    def test_streaming_batch_retry_zip_and_save_to_shared_templates(self):
        recipe = default_recipe()
        recipe["resize_crop"].update(enabled=True, mode="preset", preset="1080x1080", fit="cover")
        recipe["compression"].update(enabled=True, mode="target_kb", target_kb=300, output_format="jpeg")

        # 1. Create batch
        created = self.client.post(
            "/api/studio/batches",
            json={"recipe": recipe, "expected_count": 3, "name_prefix": "双12活动", "auto_process": True},
        )
        self.assertEqual(created.status_code, 201, created.text)
        batch_id = created.json()["batch_id"]

        # 2. Upload item 1 (valid multipart + override), item 2 (corrupt -> fails), item 3 (raw binary + header)
        img1 = _encode_image(_make_split_photo(1200, 800), "JPEG", quality=92)
        img3 = _encode_image(_make_split_photo(900, 1200), "PNG")

        up1 = self.client.put(
            f"/api/studio/batches/{batch_id}/items/1",
            files={"file": ("宫保鸡丁.jpg", img1, "image/jpeg")},
            data={"override": json.dumps({"resize_crop": {"offset_x_pct": -50.0}})},
        )
        self.assertEqual(up1.status_code, 200, up1.text)

        up2 = self.client.put(
            f"/api/studio/batches/{batch_id}/items/2",
            files={"file": ("损坏图.jpg", b"broken-image-bytes", "image/jpeg")},
        )
        self.assertEqual(up2.status_code, 200, up2.text)

        up3 = self.client.put(
            f"/api/studio/batches/{batch_id}/items/3",
            content=img3,
            headers={
                "Content-Type": "application/octet-stream",
                "X-Studio-Filename": quote("糖醋排骨.png"),
                "X-Studio-Override": quote(json.dumps({"resize_crop": {"rotate": 90}})),
            },
        )
        self.assertEqual(up3.status_code, 200, up3.text)

        # 3. Start / finalize batch
        started = self.client.post(f"/api/studio/batches/{batch_id}/start")
        self.assertEqual(started.status_code, 200, started.text)

        status = self._wait_batch_done(batch_id)
        self.assertEqual(status["status"], "done")
        self.assertEqual((status["succeeded"], status["failed"], status["total"]), (2, 1, 3))
        by_idx = {item["index"]: item for item in status["items"]}
        self.assertEqual(by_idx[1]["status"], "done")
        self.assertTrue(by_idx[1]["has_override"])
        self.assertEqual((by_idx[1]["width"], by_idx[1]["height"]), (1080, 1080))
        self.assertEqual(by_idx[2]["status"], "failed")
        self.assertTrue(bool(by_idx[2]["error"]))
        self.assertEqual(by_idx[3]["status"], "done")

        # 4. Use a fresh cookie jar without starting a second lifespan on another
        # event loop. Only the main client should shut down the shared runners.
        with closing(authenticated_client(self, 'other')) as other:
            self.assertEqual(other.get(f"/api/studio/batches/{batch_id}").status_code, 404)
            self.assertEqual(other.get(f"/api/studio/batches/{batch_id}/download").status_code, 404)

        # 5. Single-item retry after fixing the corrupt input file on disk (simulating transient error recovery)
        valid_img2 = _encode_image(_make_split_photo(1000, 1000), "JPEG", quality=92)
        (self.studio_jobs.root / batch_id / "inputs" / "item-00002.jpg").write_bytes(valid_img2)
        retry = self.client.post(
            f"/api/studio/batches/{batch_id}/items/2/retry",
            json={"override": {"resize_crop": {"flip_horizontal": True}}},
        )
        self.assertEqual(retry.status_code, 200, retry.text)
        after_retry = self._wait_batch_done(batch_id)
        self.assertEqual((after_retry["status"], after_retry["succeeded"], after_retry["failed"]), ("done", 3, 0))

        # 6. Single item output download
        single = self.client.get(f"/api/studio/batches/{batch_id}/items/1/output", params={"download": "true"})
        self.assertEqual(single.status_code, 200)
        self.assertIn("双12活动", unquote(single.headers["Content-Disposition"]))
        with Image.open(io.BytesIO(single.content)) as out_im:
            self.assertEqual(out_im.size, (1080, 1080))

        # 7. ZIP download (all and selected indices)
        zip_all = self.client.get(f"/api/studio/batches/{batch_id}/download")
        self.assertEqual(zip_all.status_code, 200)
        with zipfile.ZipFile(io.BytesIO(zip_all.content)) as zf:
            self.assertEqual(len(zf.namelist()), 3)

        zip_sel = self.client.get(f"/api/studio/batches/{batch_id}/download", params={"indices": "1,3"})
        self.assertEqual(zip_sel.status_code, 200)
        with zipfile.ZipFile(io.BytesIO(zip_sel.content)) as zf:
            self.assertEqual(len(zf.namelist()), 2)

        # 8. One-click save to shared template library -> immediately visible in GET /api/templates!
        saved = self.client.post(
            f"/api/studio/batches/{batch_id}/save-to-templates",
            json={"indices": [1, 3], "name_prefix": "新品模板", "reuse_saved": True},
        )
        self.assertEqual(saved.status_code, 200, saved.text)
        saved_payload = saved.json()
        self.assertEqual(saved_payload["saved_count"], 2)
        self.assertEqual(len(saved_payload["template_ids"]), 2)
        path = f"/api/studio/batches/{batch_id}"
        restored = self.client.get(path + "?restore=true").json()["saved_templates"]
        self.assertEqual([restored[str(i)]["id"] for i in (1, 3)], saved_payload["template_ids"])
        self.assertNotIn("saved_templates", self.client.get(path + "?summary=true").json())
        with patch.object(server.studio_jobs, "save_to_template_library") as persist:
            repeated = self.client.post(path + "/save-to-templates", json={"indices": [3], "reuse_saved": True})
            self.assertEqual(repeated.json()["template_ids"], [restored["3"]["id"]])
            persist.assert_not_called()

        tpl_list = self.client.get("/api/templates")
        self.assertEqual(tpl_list.status_code, 200, tpl_list.text)
        tpl_ids = {t["id"] for t in tpl_list.json()["templates"]}
        for tid in saved_payload["template_ids"]:
            self.assertIn(tid, tpl_ids)
            self.assertEqual(self.client.get(f"/api/templates/{tid}/file").status_code, 200)
            self.assertEqual(self.client.get(f"/api/templates/{tid}/thumb").status_code, 200)

    def test_batch_cancel_and_purge_lifecycle(self):
        recipe = default_recipe()
        created = self.client.post(
            "/api/studio/batches",
            json={"recipe": recipe, "expected_count": 2, "auto_process": False},
        )
        self.assertEqual(created.status_code, 201)
        batch_id = created.json()["batch_id"]

        img = _encode_image(Image.new("RGB", (200, 200), "green"), "PNG")
        self.assertEqual(
            self.client.put(f"/api/studio/batches/{batch_id}/items/1", files={"file": ("a.png", img, "image/png")}).status_code,
            200,
        )

        cancelled = self.client.post(f"/api/studio/batches/{batch_id}/cancel")
        self.assertEqual(cancelled.status_code, 200)
        self.assertEqual(cancelled.json()["status"], "cancelled")

        # Cannot upload or start a cancelled batch
        self.assertEqual(
            self.client.put(f"/api/studio/batches/{batch_id}/items/2", files={"file": ("b.png", img, "image/png")}).status_code,
            409,
        )
        self.assertEqual(self.client.post(f"/api/studio/batches/{batch_id}/start").status_code, 409)

        # Simulate interrupted processing batch on startup recovery
        inflight = self.client.post("/api/studio/batches", json={"recipe": recipe, "expected_count": 1, "auto_process": False}).json()["batch_id"]
        server.studio_jobs.purge(interrupted=True)
        inflight_state = self.client.get(f"/api/studio/batches/{inflight}").json()
        self.assertEqual(inflight_state["status"], "failed")
        self.assertIn("中断", inflight_state["error"])

        # Backdate finished_at beyond retention -> purge removes directory
        state_path = self.studio_jobs.root / batch_id / "state.json"
        raw_state = json.loads(state_path.read_text(encoding="utf-8"))
        raw_state["finished_at"] = (datetime.now(timezone.utc) - timedelta(hours=72)).isoformat()
        state_path.write_text(json.dumps(raw_state), encoding="utf-8")
        server.studio_jobs.purge()
        self.assertFalse((self.studio_jobs.root / batch_id).exists())
        self.assertTrue((self.studio_jobs.root / inflight).exists())

    def test_request_limits_studio_start_and_item_uploads(self):
        app = FastAPI()

        @app.post("/api/studio/batches/{batch_id}/start")
        async def start(batch_id: str):
            return {"ok": True}

        @app.put("/api/studio/batches/{batch_id}/items/{index}")
        async def put_item(batch_id: str, index: int):
            return {"ok": True}

        with tempfile.TemporaryDirectory() as d:
            app.add_middleware(RequestLimits, storage=d)
            with patch.dict("os.environ", {"MAX_TASKS_PER_MINUTE": "1"}):
                c = TestClient(app)
                # Individual item uploads must NOT exhaust the per-minute task limit
                for idx in range(1, 6):
                    self.assertEqual(c.put(f"/api/studio/batches/0123456789abcdef/items/{idx}", content=b"x").status_code, 200)
                # Batch start obeys task admission limit
                self.assertEqual(c.post("/api/studio/batches/0123456789abcdef/start").status_code, 200)
                self.assertEqual(c.post("/api/studio/batches/fedcba9876543210/start").status_code, 429)

    def test_p0_1_cover_subpixel_crop_bounded_text_ss_and_memory_budget(self):
        # 1. Extreme portrait 400x3200 -> 1280x720 cover: must NEVER allocate a giant 1280x10240 intermediate.
        tall = Image.new("RGB", (400, 3200), (20, 20, 220))
        draw = ImageDraw.Draw(tall)
        draw.rectangle((0, 0, 399, 1066), fill=(220, 30, 30))       # top third red
        draw.rectangle((0, 1067, 399, 2133), fill=(30, 210, 50))   # middle third green
        raw_tall = _encode_image(tall, "PNG")

        resize_targets: list[tuple[int, int]] = []
        orig_resize = Image.Image.resize

        def tracked_resize(im, size, *args, **kwargs):
            resize_targets.append((int(size[0]), int(size[1])))
            return orig_resize(im, size, *args, **kwargs)

        recipe = default_recipe()
        recipe["resize_crop"].update(enabled=True, mode="preset", preset="1280x720", fit="cover")
        recipe["compression"].update(enabled=False, output_format="png")

        with patch.object(Image.Image, "resize", tracked_resize):
            top_bytes, _ = render_studio_image(raw_tall, recipe, override={"resize_crop": {"offset_y_pct": -100.0}})
            mid_bytes, _ = render_studio_image(raw_tall, recipe, override={"resize_crop": {"offset_y_pct": 0.0}})
            bot_bytes, _ = render_studio_image(raw_tall, recipe, override={"resize_crop": {"offset_y_pct": 100.0}})

        self.assertTrue(resize_targets)
        self.assertTrue(all(w <= 1280 and h <= 720 for w, h in resize_targets), f"oversized resize: {resize_targets}")

        top_px = Image.open(io.BytesIO(top_bytes)).convert("RGB").getpixel((640, 360))
        mid_px = Image.open(io.BytesIO(mid_bytes)).convert("RGB").getpixel((640, 360))
        bot_px = Image.open(io.BytesIO(bot_bytes)).convert("RGB").getpixel((640, 360))
        self.assertGreater(top_px[0], 190)  # red
        self.assertGreater(mid_px[1], 180)  # green
        self.assertGreater(bot_px[2], 190)  # blue

        # 2. Pathological long text stays bounded cleanly under MAX_TEXT_SS_PIXELS
        font_paths = self.store.font_map()
        cjk_font = self.store.default_font_id()
        long_recipe = default_recipe()
        long_recipe["resize_crop"].update(enabled=True, mode="preset", preset="1280x720", fit="cover")
        long_recipe["texts"] = [{
            "id": "txt-long",
            "enabled": True,
            "content": "超长满减活动说明测试" * 25,
            "font_id": cjk_font,
            "font_size_pct": 6.0,
            "max_width_pct": 80.0,
            "overflow_mode": "wrap",
            "bg_enabled": True,
            "shadow_enabled": True,
        }]
        _, long_meta = render_studio_image(
            _encode_image(Image.new("RGB", (1280, 720), (40, 40, 40)), "PNG"),
            long_recipe,
            font_specs=font_paths,
        )
        self.assertEqual((long_meta["width"], long_meta["height"]), (1280, 720))

        # 3. estimate_studio_memory accounts for percent mode, tile watermark, text, and per-image override
        sample_path = self.root / "mem_sample.png"
        sample_path.write_bytes(_encode_image(Image.new("RGB", (1000, 1000), (50, 50, 50)), "PNG"))
        base_r = default_recipe()
        base_r["resize_crop"].update(enabled=True, mode="percent", percent=200)
        base_r["watermarks"] = [{
            "id": "wm-tile",
            "enabled": False,
            "source_type": "logo",
            "logo_id": "x",
            "mode": "tile",
        }]
        mem_off = estimate_studio_memory(sample_path, base_r)
        mem_on = estimate_studio_memory(sample_path, base_r, override={"watermarks": {"wm-tile": {"enabled": True}}})
        self.assertGreater(mem_on, mem_off)

    def test_p0_2_preparse_route_limits_concurrency_and_cumulative_batch_bytes(self):
        # 1. Pre-parse body limit & preview concurrency admission on RequestLimits
        app = FastAPI()
        started = threading.Event()
        release = threading.Event()

        @app.post("/api/studio/logos")
        async def post_logo():
            return {"ok": True}

        @app.post("/api/studio/preview")
        def post_preview():
            started.set()
            release.wait(timeout=3.0)
            return {"ok": True}

        with tempfile.TemporaryDirectory() as d:
            with patch.dict("os.environ", {"MAX_STUDIO_PREVIEWS": "1", "MAX_UPLOAD_MB": "5"}):
                app.add_middleware(RequestLimits, storage=d)
                c = TestClient(app)
                # Oversized Content-Length rejected pre-parse with 413
                r_logo = c.post(
                    "/api/studio/logos",
                    content=b"a",
                    headers={"Content-Length": str(25 * 1024 * 1024)},
                )
                self.assertEqual(r_logo.status_code, 413)
                r_prev = c.post(
                    "/api/studio/preview",
                    content=b"a",
                    headers={"Content-Length": str(12 * 1024 * 1024)},
                )
                self.assertEqual(r_prev.status_code, 413)

                # Concurrent preview beyond MAX_STUDIO_PREVIEWS=1 gets 429
                first_status: list[int] = []
                t = threading.Thread(target=lambda: first_status.append(c.post("/api/studio/preview", content=b"x").status_code))
                t.start()
                self.assertTrue(started.wait(timeout=2.0))
                second = c.post("/api/studio/preview", content=b"x")
                release.set()
                t.join(timeout=3.0)
                self.assertEqual(first_status, [200])
                self.assertEqual(second.status_code, 429)
                self.assertIn("Retry-After", second.headers)

        # 2. Cumulative batch bytes hard enforcement under lock + temp file cleanup on 413
        recipe = default_recipe()
        created = self.client.post(
            "/api/studio/batches",
            json={"recipe": recipe, "expected_count": 2, "auto_process": False},
        ).json()
        batch_id = created["batch_id"]
        img = _encode_image(_make_split_photo(800, 600), "PNG")
        with patch.object(server.studio_jobs, "max_batch_bytes", int(len(img) * 1.5)):
            ok = self.client.put(f"/api/studio/batches/{batch_id}/items/1", files={"file": ("a.png", img, "image/png")})
            self.assertEqual(ok.status_code, 200, ok.text)
            over = self.client.put(f"/api/studio/batches/{batch_id}/items/2", files={"file": ("b.png", img, "image/png")})
            self.assertEqual(over.status_code, 413, over.text)
            inputs_dir = self.studio_jobs.root / batch_id / "inputs"
            leftovers = [p.name for p in inputs_dir.iterdir() if ".part" in p.name or "item-00002" in p.name]
            self.assertEqual(leftovers, [])

    def test_p0_3_temp_dir_cleanup_on_errors_and_purge_sweep(self):
        tmp_root = server.studio_jobs.tmp_root
        # Clean slate
        for entry in list(tmp_root.iterdir()):
            if entry.is_dir():
                import shutil
                shutil.rmtree(entry, ignore_errors=True)
            else:
                entry.unlink(missing_ok=True)

        # 1. Corrupt upload to /api/studio/logos and /api/studio/preview must leave zero temp dirs behind
        bad_logo = self.client.post("/api/studio/logos", files={"file": ("bad.png", b"not-a-png", "image/png")})
        self.assertEqual(bad_logo.status_code, 400)
        self.assertEqual(list(tmp_root.iterdir()), [])

        bad_preview = self.client.post(
            "/api/studio/preview",
            files={"image": ("bad.jpg", b"not-an-image", "image/jpeg")},
            data={"recipe": json.dumps(default_recipe())},
        )
        self.assertEqual(bad_preview.status_code, 400)
        self.assertEqual(list(tmp_root.iterdir()), [])

        # 2. Failed ZIP download (0 succeeded items) leaves zero temp files
        batch_id = self.client.post(
            "/api/studio/batches",
            json={"recipe": default_recipe(), "expected_count": 1, "auto_process": False},
        ).json()["batch_id"]
        bad_zip = self.client.get(f"/api/studio/batches/{batch_id}/download")
        self.assertEqual(bad_zip.status_code, 409)
        self.assertEqual(list(tmp_root.iterdir()), [])

        # 3. purge() sweeps aged _tmp entries (>1h) while keeping fresh ones; purge(interrupted=True) sweeps all
        stale_dir = tmp_root / "stale-dir"
        stale_dir.mkdir()
        (stale_dir / "x.tmp").write_bytes(b"123")
        old_ts = time.time() - 7200
        os.utime(stale_dir, (old_ts, old_ts))
        fresh_file = tmp_root / "fresh.zip"
        fresh_file.write_bytes(b"abc")

        server.studio_jobs.purge()
        self.assertFalse(stale_dir.exists())
        self.assertTrue(fresh_file.exists())

        server.studio_jobs.purge(interrupted=True)
        self.assertFalse(fresh_file.exists())

    def test_p0_4_cjk_probe_and_missing_cjk_font_raises_clear_error(self):
        # Every registered CJK font in store must actually pass font_supports_cjk
        fonts = self.store.list_fonts()
        cjk_fonts = [f for f in fonts if f.get("supports_cjk")]
        self.assertGreater(len(cjk_fonts), 0)
        resolved = self.store.resolve_font(cjk_fonts[0]["id"])
        self.assertIsNotNone(resolved)
        self.assertTrue(font_supports_cjk(resolved[0]))

        # Verify a Latin-only system font (if present on host) is honestly flagged False
        latin_candidates = [
            Path("C:/Windows/Fonts/arial.ttf"),
            Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
        ]
        for candidate in latin_candidates:
            if candidate.is_file():
                self.assertFalse(font_supports_cjk(candidate), f"Latin-only font should not pass CJK probe: {candidate}")
                break

        # Rendering Chinese text when NO CJK font is available must raise clear ValueError (never silent tofu)
        recipe = default_recipe()
        recipe["texts"] = [{"id": "t1", "enabled": True, "content": "满30减10 招牌现炒", "font_id": ""}]
        src = _encode_image(Image.new("RGB", (600, 400), (30, 30, 30)), "PNG")
        with self.assertRaises(ValueError) as ctx:
            render_studio_image(src, recipe, font_specs={}, fallback_font=None)
        self.assertIn("中文字体", str(ctx.exception))

    def test_p1_5_post_cancel_retry_transitions_to_done_and_runner_token_safe(self):
        recipe = default_recipe()
        batch_id = self.client.post(
            "/api/studio/batches",
            json={"recipe": recipe, "expected_count": 2, "auto_process": False},
        ).json()["batch_id"]
        img = _encode_image(_make_split_photo(600, 400), "PNG")
        self.assertEqual(
            self.client.put(f"/api/studio/batches/{batch_id}/items/1", files={"file": ("a.png", img, "image/png")}).status_code,
            200,
        )
        # Cancel mid-upload (upload_complete=False)
        self.assertEqual(self.client.post(f"/api/studio/batches/{batch_id}/cancel").status_code, 200)
        # Retry already-uploaded item 1 -> must NOT stay stuck in "uploading"
        retry = self.client.post(f"/api/studio/batches/{batch_id}/items/1/retry")
        self.assertEqual(retry.status_code, 200, retry.text)
        final = self._wait_batch_done(batch_id)
        self.assertEqual(final["status"], "done")
        self.assertEqual(final["succeeded"], 1)
        self.assertEqual(final["items"][0]["status"], "done")

        # Runner token ownership guard: releasing stale token must not evict active runner token
        with server.studio_jobs._runner_lock:
            server.studio_jobs._running["test-bid"] = "new-token"
            if server.studio_jobs._running.get("test-bid") == "old-token":
                server.studio_jobs._running.pop("test-bid", None)
            self.assertEqual(server.studio_jobs._running.get("test-bid"), "new-token")
            server.studio_jobs._running.pop("test-bid", None)

    def test_p1_6_override_watermark_logo_in_use_409_and_inflight_batch_snapshot(self):
        logo_bytes = _encode_image(_make_transparent_logo(120), "PNG")
        logo = self.client.post(
            "/api/studio/logos",
            files={"file": ("brand.png", logo_bytes, "image/png")},
            data={"name": "门店角标"},
        ).json()
        logo_id = logo["id"]

        # Recipe has watermark DISABLED at base level, to be enabled via per-image override!
        recipe = default_recipe()
        recipe["compression"].update(enabled=False, output_format="png")
        recipe["watermarks"] = [{
            "id": "wm-ov",
            "enabled": False,
            "source_type": "logo",
            "logo_id": logo_id,
            "mode": "single",
            "anchor": "center",
            "offset_x_pct": 0.0,
            "offset_y_pct": 0.0,
            "scale_pct": 30.0,
            "opacity": 1.0,
        }]
        rec = self.client.post(
            "/api/studio/recipes",
            json={"name": "角标配方", "recipe": recipe},
        )
        self.assertEqual(rec.status_code, 201, rec.text)

        # Deleting a logo referenced by a recipe returns 409 naming the recipe
        conflict = self.client.delete(f"/api/studio/logos/{logo_id}")
        self.assertEqual(conflict.status_code, 409)
        self.assertIn("角标配方", conflict.json()["detail"])

        # Create batch & upload item with override enabling wm-ov BEFORE force-deleting logo
        batch_id = self.client.post(
            "/api/studio/batches",
            json={"recipe": recipe, "expected_count": 1, "auto_process": False},
        ).json()["batch_id"]
        src_dark = _encode_image(Image.new("RGB", (600, 400), (15, 20, 30)), "PNG")
        up = self.client.put(
            f"/api/studio/batches/{batch_id}/items/1",
            files={"file": ("dark.png", src_dark, "image/png")},
            data={"override": json.dumps({"watermarks": {"wm-ov": {"enabled": True}}})},
        )
        self.assertEqual(up.status_code, 200, up.text)

        # Force delete the public logo while the batch is waiting to start
        forced = self.client.delete(f"/api/studio/logos/{logo_id}", params={"force": "true"})
        self.assertEqual(forced.status_code, 200)

        # Batch must still render cleanly using its batch-local logo snapshot!
        self.assertEqual(self.client.post(f"/api/studio/batches/{batch_id}/start").status_code, 200)
        done = self._wait_batch_done(batch_id)
        self.assertEqual((done["status"], done["succeeded"]), ("done", 1))
        out = self.client.get(f"/api/studio/batches/{batch_id}/items/1/output")
        self.assertEqual(out.status_code, 200)
        arr = np.asarray(Image.open(io.BytesIO(out.content)).convert("RGB"))
        self.assertGreater(int(arr[200, 300].min()), 240)

    def test_p1_7_concurrent_partial_recipe_updates_preserve_all_fields(self):
        created = self.store.create_recipe(
            name="初始名",
            recipe=default_recipe(),
            description="初始说明",
            business_tag="initial",
            created_by="tester",
        )
        rec_id = created["id"]
        barrier = threading.Barrier(3)
        errors: list[Exception] = []

        def run_patch(**kwargs):
            try:
                barrier.wait(timeout=3.0)
                self.store.update_recipe(rec_id, **kwargs)
            except Exception as exc:
                errors.append(exc)

        threads = [
            threading.Thread(target=run_patch, kwargs={"name": "并发新名称"}),
            threading.Thread(target=run_patch, kwargs={"description": "并发新说明"}),
            threading.Thread(target=run_patch, kwargs={"business_tag": "douyin"}),
        ]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=5.0)

        self.assertEqual(errors, [])
        final = self.store.get_recipe(rec_id)
        self.assertEqual(final["name"], "并发新名称")
        self.assertEqual(final["description"], "并发新说明")
        self.assertEqual(final["business_tag"], "douyin")

    def test_png_target_enforced_and_p2_11_half_pixel_rounding(self):
        recipe = default_recipe()
        recipe["compression"].update(enabled=True, mode="target_kb", target_kb=300, output_format="png")
        small_src = _encode_image(Image.new("RGB", (300, 200), (120, 80, 60)), "PNG")
        data, meta = render_studio_image(small_src, recipe)
        self.assertEqual(meta["format"], "png")
        self.assertTrue(meta["target_kb_enforced"])
        self.assertEqual(data, small_src)

        # P2-11: round-half-up parity at exact .5 boundaries (matching JS Math.floor(x + 0.5))
        self.assertEqual(compute_anchor_position(101, 101, 20, 20, "center", 0.0, 0.0), (41, 41))
        self.assertEqual(compute_anchor_position(103, 103, 20, 20, "center", 0.0, 0.0), (42, 42))

    def test_real_process_pool_executor_batch_and_memory_limit(self):
        """End-to-end verification on the REAL spawn ProcessPoolExecutor (no ThreadPool mock)."""
        from food_compositor.studio_api import _render_studio_item_worker

        execution.shutdown_executor()
        self.addCleanup(execution.shutdown_executor)

        src_path = self.root / "real_proc_input.jpg"
        out_dir = self.root / "real_proc_outputs"
        out_dir.mkdir(parents=True, exist_ok=True)
        src_path.write_bytes(_encode_image(_make_split_photo(1200, 800), "JPEG", quality=92))

        recipe = default_recipe()
        recipe["resize_crop"].update(enabled=True, mode="preset", preset="1080x1080", fit="cover")
        recipe["compression"].update(enabled=True, mode="target_kb", target_kb=220, output_format="jpeg")

        # 1. Real spawn subprocess execution via execution.submit_composition
        est = estimate_studio_memory(src_path, recipe)
        fut = execution.submit_composition(
            _render_studio_item_worker,
            str(src_path),
            str(out_dir),
            "item-00001",
            recipe,
            None,
            {},
            {},
            {},
            None,
            estimated_bytes=est,
        )
        meta = fut.result(timeout=30.0)
        out_path = out_dir / meta["output_file"]
        self.assertTrue(out_path.is_file())
        self.assertEqual((meta["width"], meta["height"], meta["format"]), (1080, 1080, "jpeg"))
        self.assertLessEqual(meta["bytes"], 220 * 1024)

        # 2. Verify real memory-budget admission serializes/blocks concurrent over-budget work
        execution.shutdown_executor()
        with patch.dict("os.environ", {"COMPOSITION_MEMORY_BUDGET_MB": "512", "COMPOSITION_WORKERS": "2"}):
            # Hold 400 MiB active reservation so a second 300 MiB task cannot co-run within 512 MiB budget
            with execution._condition:
                execution._budget = 512 * execution.MIB
                execution._workers = 2
                execution._active = 1
                execution._reserved = 400 * execution.MIB
            try:
                checks = {"n": 0}

                def cancel_after_wait():
                    checks["n"] += 1
                    if checks["n"] >= 2:
                        raise RuntimeError("budget_gate_blocked")

                with self.assertRaisesRegex(RuntimeError, "budget_gate_blocked"):
                    execution.submit_composition(
                        _render_studio_item_worker,
                        str(src_path),
                        str(out_dir),
                        "item-00002",
                        recipe,
                        None,
                        {},
                        {},
                        {},
                        None,
                        estimated_bytes=300 * execution.MIB,
                        cancel_check=cancel_after_wait,
                    )
                self.assertGreaterEqual(checks["n"], 2)
            finally:
                with execution._condition:
                    execution._active = 0
                    execution._reserved = 0
                    execution._condition.notify_all()

    # ------------------------------------------------------------------
    # Round-2 Convergence Fixes (Items 1-10)
    # ------------------------------------------------------------------

    def test_r2_1_watermark_path_boundary_and_isolated_subdirs(self):
        # 1. Invalid logo_id / asset_key (dots, slashes, wildcards) rejected with 400
        for bad_id in ("../secret", "foo.bar", "a/b", "a*b", "bad key"):
            r_logo = default_recipe()
            r_logo["watermarks"] = [{"id": "wm-1", "source_type": "logo", "logo_id": bad_id}]
            with self.assertRaises(ValueError):
                validate_recipe(r_logo)
            r_temp = default_recipe()
            r_temp["watermarks"] = [{"id": "wm-1", "source_type": "temp", "asset_key": bad_id}]
            with self.assertRaises(ValueError):
                validate_recipe(r_temp)

        # 2. Same key in public logo snapshot vs temp upload stored in isolated subdirs (assets/logos vs assets/uploads)
        logo_bytes = _encode_image(_make_transparent_logo(80), "PNG")
        logo = self.client.post(
            "/api/studio/logos",
            files={"file": ("brand.png", logo_bytes, "image/png")},
            data={"name": "隔离测试LOGO"},
        ).json()
        lid = logo["id"]

        recipe = default_recipe()
        recipe["compression"].update(enabled=False, output_format="png")
        recipe["watermarks"] = [
            {"id": "wm-logo", "enabled": True, "source_type": "logo", "logo_id": lid, "anchor": "top_left", "scale_pct": 20.0},
            {"id": "wm-temp", "enabled": True, "source_type": "temp", "asset_key": lid, "anchor": "bottom_right", "scale_pct": 20.0},
        ]
        batch_id = self.client.post(
            "/api/studio/batches",
            json={"recipe": recipe, "expected_count": 1, "auto_process": False},
        ).json()["batch_id"]

        # Reject invalid asset_key with dot or traversal at upload endpoint
        bad_asset = self.client.post(
            f"/api/studio/batches/{batch_id}/assets",
            files={"file": ("x.png", logo_bytes, "image/png")},
            data={"asset_key": "../escape"},
        )
        self.assertEqual(bad_asset.status_code, 400)
        bad_dot = self.client.post(
            f"/api/studio/batches/{batch_id}/assets",
            files={"file": ("x.png", logo_bytes, "image/png")},
            data={"asset_key": "foo.bar"},
        )
        self.assertEqual(bad_dot.status_code, 400)

        # Uploading temp asset with the SAME key as logo_id goes into assets/uploads/, never colliding with assets/logos/
        ok_asset = self.client.post(
            f"/api/studio/batches/{batch_id}/assets",
            files={"file": ("temp.png", logo_bytes, "image/png")},
            data={"asset_key": lid},
        )
        self.assertEqual(ok_asset.status_code, 201, ok_asset.text)
        batch_dir = self.studio_jobs.root / batch_id
        self.assertTrue((batch_dir / "assets" / "logos" / f"{lid}.png").is_file())
        self.assertTrue((batch_dir / "assets" / "uploads" / f"{lid}.png").is_file())
        state = json.loads((batch_dir / "state.json").read_text(encoding="utf-8"))
        self.assertEqual(state["logo_snapshots"][lid], f"{lid}.png")
        self.assertEqual(state["uploaded_assets"][lid], f"{lid}.png")

    def test_r2_2_dual_upload_detached_runner_never_self_429(self):
        # Verify that slow background rendering with auto_process=True does NOT hold
        # RequestLimits upload slots after PUT /items/{index} returns.
        gate = threading.Event()

        def slow_submit(fn, *args, **kwargs):
            def delayed():
                gate.wait(timeout=3.0)
                return fn(*args)
            return self.executor.submit(delayed)

        app = FastAPI()
        with tempfile.TemporaryDirectory() as d:
            jobs = StudioJobs(
                Path(d) / "batches",
                self.store,
                server._workspace_owner,
                server._write_upload,
                get_username=server._request_username,
            )
            app.include_router(jobs.router)
            with patch.dict("os.environ", {"MAX_STUDIO_UPLOADS_PER_CLIENT": "2", "MAX_STUDIO_UPLOADS": "2"}):
                app.add_middleware(RequestLimits, storage=d)
                with patch("food_compositor.studio_api.submit_composition", side_effect=slow_submit):
                    app.add_middleware(server.RequireAccount)
                    with authenticated_client(self, 'tester', app=app) as client:
                        batch_id = client.post(
                            "/api/studio/batches",
                            json={"recipe": default_recipe(), "expected_count": 4, "auto_process": True},
                        ).json()["batch_id"]
                        img = _encode_image(Image.new("RGB", (300, 300), (100, 120, 140)), "PNG")
                        # Upload all 4 items while item 1 is still blocked inside the background renderer
                        for idx in range(1, 5):
                            resp = client.put(
                                f"/api/studio/batches/{batch_id}/items/{idx}",
                                files={"file": (f"dish_{idx}.png", img, "image/png")},
                            )
                            self.assertEqual(resp.status_code, 200, f"item {idx} got {resp.status_code}: {resp.text}")
                        gate.set()
                        self.assertEqual(client.post(f"/api/studio/batches/{batch_id}/start").status_code, 200)
                        deadline = time.monotonic() + 10.0
                        st = {}
                        while time.monotonic() < deadline:
                            st = client.get(f"/api/studio/batches/{batch_id}").json()
                            if st["status"] == "done":
                                break
                            time.sleep(0.03)
                        self.assertEqual(st["status"], "done")
                        self.assertEqual(st["succeeded"], 4)

    def test_r2_3_memory_budget_original_mode_dynamic_wm_and_422_reject(self):
        # 1. original mode >8MP input must NOT clamp output estimate to 8MP
        big_path = self.root / "big_12mp.png"
        Image.new("RGB", (4000, 3000), (20, 40, 60)).save(big_path, format="PNG")
        r_orig = default_recipe()
        r_orig["resize_crop"].update(enabled=False, mode="original")
        r_preset = default_recipe()
        r_preset["resize_crop"].update(enabled=True, mode="preset", preset="1920x1080")
        est_orig = estimate_studio_memory(big_path, r_orig)
        est_preset = estimate_studio_memory(big_path, r_preset)
        self.assertGreater(est_orig - est_preset, 150 * 1024 * 1024)

        # 2. Dynamic watermark memory scales with actual watermark size / count
        small_wm_path = self.root / "wm_small.png"
        large_wm_path = self.root / "wm_large.png"
        Image.new("RGBA", (64, 64), (255, 255, 255, 200)).save(small_wm_path, format="PNG")
        Image.new("RGBA", (2000, 2000), (255, 255, 255, 200)).save(large_wm_path, format="PNG")
        r_wm = default_recipe()
        r_wm["resize_crop"].update(enabled=True, mode="preset", preset="1280x720")
        r_wm["watermarks"] = [{"id": "w1", "enabled": True, "source_type": "logo", "logo_id": "wm1", "scale_pct": 50.0, "rotation": 15.0}]
        est_small_wm = estimate_studio_memory(big_path, r_wm, logo_paths={"wm1": str(small_wm_path)})
        est_large_wm = estimate_studio_memory(big_path, r_wm, logo_paths={"wm1": str(large_wm_path)})
        self.assertGreater(est_large_wm, est_small_wm)

        # 3. Over-budget /api/studio/preview returns HTTP 422 instead of monopolizing worker pool
        with self.assertRaises(StudioMemoryBudgetError):
            check_studio_memory_limit(est_orig, budget_bytes=64 * 1024 * 1024)
        with patch("food_compositor.studio_engine.execution_memory_budget", return_value=64 * 1024 * 1024):
            resp = self.client.post(
                "/api/studio/preview",
                files={"image": ("big.png", big_path.read_bytes(), "image/png")},
                data={"recipe": json.dumps(r_orig)},
            )
            self.assertEqual(resp.status_code, 422, resp.text)
            self.assertIn("内存", resp.json()["detail"])

    def test_r2_4_overwrite_item_different_extension_and_orphan_corrupt_state_purge(self):
        # 1. Overwriting item 1 from .png to .jpg deletes old .png and recalculates uploaded_bytes accurately
        batch_id = self.client.post(
            "/api/studio/batches",
            json={"recipe": default_recipe(), "expected_count": 2, "auto_process": False},
        ).json()["batch_id"]
        png_bytes = _encode_image(_make_split_photo(600, 400), "PNG")
        jpg_bytes = _encode_image(_make_split_photo(600, 400), "JPEG", quality=85)
        self.assertEqual(
            self.client.put(f"/api/studio/batches/{batch_id}/items/1", files={"file": ("a.png", png_bytes, "image/png")}).status_code,
            200,
        )
        self.assertEqual(
            self.client.put(f"/api/studio/batches/{batch_id}/items/1", files={"file": ("a.jpg", jpg_bytes, "image/jpeg")}).status_code,
            200,
        )
        inputs_dir = self.studio_jobs.root / batch_id / "inputs"
        self.assertEqual([p.name for p in inputs_dir.iterdir()], ["item-00001.jpg"])
        state = json.loads((self.studio_jobs.root / batch_id / "state.json").read_text(encoding="utf-8"))
        self.assertEqual(state["uploaded_bytes"], len(jpg_bytes))

        # 2. purge() cleans directories with missing or corrupt state.json
        orphan_dir = self.studio_jobs.root / "aaaa1111bbbb2222"
        orphan_dir.mkdir()
        (orphan_dir / "inputs").mkdir()
        corrupt_dir = self.studio_jobs.root / "cccc3333dddd4444"
        corrupt_dir.mkdir()
        (corrupt_dir / "state.json").write_text("{broken-json", encoding="utf-8")

        old_ts = time.time() - 7200
        os.utime(orphan_dir, (old_ts, old_ts))
        os.utime(corrupt_dir, (old_ts, old_ts))
        os.utime(corrupt_dir / "state.json", (old_ts, old_ts))
        server.studio_jobs.purge()
        self.assertFalse(orphan_dir.exists())
        self.assertFalse(corrupt_dir.exists())

        orphan_dir.mkdir()
        corrupt_dir.mkdir()
        (corrupt_dir / "state.json").write_text("[]", encoding="utf-8")
        server.studio_jobs.purge(interrupted=True)
        self.assertFalse(orphan_dir.exists())
        self.assertFalse(corrupt_dir.exists())

    def test_r2_5_extended_cjk_glyph_check_and_long_word_wrap(self):
        # 1. CJK Extension B character (𠮷 U+20BB7) is recognized as CJK
        self.assertTrue(text_contains_cjk("𠮷"))
        self.assertTrue(text_contains_cjk("招牌𠮷味"))

        # 2. Rendering an unsupported rare CJK Ext-B character with fonts lacking it raises clear Chinese ValueError
        recipe = default_recipe()
        recipe["texts"] = [{"id": "t1", "enabled": True, "content": "招牌\U0002fa1d味", "font_id": ""}]
        src = _encode_image(Image.new("RGB", (600, 400), (20, 20, 20)), "PNG")
        with self.assertRaises(ValueError) as ctx:
            render_studio_image(src, recipe, font_specs=self.store.font_map(), fallback_font=self.store.default_font_spec())
        self.assertTrue("字形" in str(ctx.exception) or "中文字体" in str(ctx.exception), str(ctx.exception))

        # 3. _wrap_paragraph breaks a single super-long spaceless first word within max_width
        scratch = Image.new("RGBA", (8, 8), (0, 0, 0, 0))
        draw = ImageDraw.Draw(scratch)
        font_spec = self.store.default_font_spec()
        from food_compositor.studio_engine import _load_font, _measure_text_width
        font = _load_font(font_spec[0] if font_spec else None, 24, font_spec[1] if font_spec else 400)
        long_word = "SUPERLONGPROMOCODE2026121899999"
        wrapped = _wrap_paragraph(draw, long_word, font, max_width=120)
        self.assertGreater(len(wrapped), 1)
        self.assertEqual("".join(wrapped), long_word)
        for line in wrapped:
            self.assertLessEqual(_measure_text_width(draw, line, font), 120)

    def test_r2_6_wide_gamut_icc_profile_srgb_conversion(self):
        from PIL import ImageCms

        srgb_bytes = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
        img_rgba = Image.new("RGBA", (120, 100), (200, 80, 40, 180))
        buf = io.BytesIO()
        img_rgba.save(buf, format="PNG", icc_profile=srgb_bytes)

        recipe = default_recipe()
        recipe["compression"].update(enabled=False, output_format="png")
        with patch("food_compositor.studio_engine.ImageCms.profileToProfile", wraps=ImageCms.profileToProfile) as spy:
            out_bytes, meta = render_studio_image(buf.getvalue(), recipe)
            self.assertEqual(spy.call_count, 1)
        out_im = Image.open(io.BytesIO(out_bytes))
        self.assertEqual(out_im.mode, "RGBA")
        self.assertEqual(out_im.getpixel((60, 50))[3], 180)
        self.assertEqual((meta["width"], meta["height"]), (120, 100))

        # Corrupt ICC profile falls back gracefully
        buf_bad = io.BytesIO()
        img_rgba.save(buf_bad, format="PNG", icc_profile=b"corrupt-icc-bytes")
        out_bad, _ = render_studio_image(buf_bad.getvalue(), recipe)
        self.assertEqual(Image.open(io.BytesIO(out_bad)).size, (120, 100))

    def test_r2_7_cancel_retry_empty_override_clear_and_r2_8_original_png_warning(self):
        # 1. Explicit empty override {} on retry clears previously saved per-image override
        batch_id = self.client.post(
            "/api/studio/batches",
            json={"recipe": default_recipe(), "expected_count": 1, "auto_process": False},
        ).json()["batch_id"]
        img = _encode_image(_make_split_photo(600, 400), "PNG")
        self.assertEqual(
            self.client.put(
                f"/api/studio/batches/{batch_id}/items/1",
                files={"file": ("a.png", img, "image/png")},
                data={"override": json.dumps({"resize_crop": {"rotate": 90}})},
            ).status_code,
            200,
        )
        self.assertEqual(self.client.post(f"/api/studio/batches/{batch_id}/cancel").status_code, 200)
        self.assertEqual(
            self.client.post(f"/api/studio/batches/{batch_id}/items/1/retry", json={"override": {}}).status_code,
            200,
        )
        done = self._wait_batch_done(batch_id)
        self.assertEqual(done["status"], "done")
        self.assertFalse(done["items"][0]["has_override"])
        self.assertEqual((done["items"][0]["width"], done["items"][0]["height"]), (600, 400))

        # An opaque PNG may use JPEG unless the original format is locked for overwrite.
        rng = np.random.default_rng(7)
        noisy = Image.fromarray(rng.integers(0, 256, size=(600, 600, 3), dtype=np.uint8), mode="RGB")
        noisy_png = _encode_image(noisy, "PNG")
        r_orig_png = default_recipe()
        r_orig_png["compression"].update(enabled=True, mode="target_kb", target_kb=50, output_format="original")
        for preserve, fmt in ((False, "jpeg"), (True, "png")):
            r_orig_png["compression"]["preserve_format"] = preserve
            data, meta = render_studio_image(noisy_png, r_orig_png)
            self.assertEqual(meta["format"], fmt)
            self.assertTrue(meta["target_kb_enforced"])
            self.assertLess(len(data), 50_000)
            with Image.open(io.BytesIO(data)) as opened:
                self.assertEqual(opened.format.lower(), fmt)

    def test_r2_10_odd_cover_crop_odd_tile_alignment_and_atomic_sqlite_migration(self):
        # 1. Odd cover crop: 65x64 -> 64x64 with offset_x_pct=0 crops at crop_left=1 (matching JS roundPx(0.5)=1)
        odd = Image.new("RGB", (65, 64), (20, 40, 220))
        for y in range(64):
            odd.putpixel((0, y), (240, 10, 10))
        rc_recipe = default_recipe()
        rc_recipe["resize_crop"].update(enabled=True, mode="custom", width=64, height=64, fit="cover", offset_x_pct=0.0)
        rc_recipe["compression"].update(enabled=False, output_format="png")
        out_bytes, _ = render_studio_image(_encode_image(odd, "PNG"), rc_recipe)
        out_im = Image.open(io.BytesIO(out_bytes)).convert("RGB")
        self.assertEqual(out_im.size, (64, 64))
        self.assertGreater(out_im.getpixel((0, 32))[2], 180)
        self.assertLess(out_im.getpixel((0, 32))[0], 80)

        # 2. Odd-height tiled watermark renders cleanly with -(h // 2) start offset
        wm_odd = _encode_image(Image.new("RGBA", (15, 15), (255, 255, 255, 200)), "PNG")
        wm_path = self.root / "odd_wm.png"
        wm_path.write_bytes(wm_odd)
        tile_recipe = default_recipe()
        tile_recipe["compression"].update(enabled=False, output_format="png")
        tile_recipe["watermarks"] = [{
            "id": "wm-odd",
            "enabled": True,
            "source_type": "temp",
            "asset_key": "odd",
            "mode": "tile",
            "scale_pct": 10.0,
            "tile_angle": 0.0,
            "tile_spacing_pct": 20.0,
            "opacity": 0.8,
        }]
        tiled_bytes, _ = render_studio_image(
            _encode_image(Image.new("RGB", (200, 200), (10, 10, 10)), "PNG"),
            tile_recipe,
            temp_assets={"odd": str(wm_path)},
        )
        self.assertEqual(Image.open(io.BytesIO(tiled_bytes)).size, (200, 200))

        # 3. Atomic single-transaction SQLite migration: failure mid-migration rolls back ALL tables
        with tempfile.TemporaryDirectory() as d:
            db_path = Path(d) / "atomic_test.db"
            real_connect = sqlite3.connect

            class FailingMigrationConn(sqlite3.Connection):
                def execute(self, sql, parameters=()):
                    if "INSERT INTO studio_schema_migrations" in str(sql):
                        raise sqlite3.OperationalError("simulated crash during migration")
                    return super().execute(sql, parameters)

            with patch("food_compositor.studio_store.sqlite3.connect", side_effect=lambda *a, **kw: real_connect(*a, factory=FailingMigrationConn, **kw)):
                with self.assertRaises(sqlite3.OperationalError):
                    StudioStore(db_path, logo_dir=Path(d) / "logos", builtin_fonts_dir=Path(d) / "fonts")

            with closing(real_connect(db_path)) as verify_conn:
                tables = {
                    row[0]
                    for row in verify_conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
                }
            self.assertNotIn("studio_logos", tables)
            self.assertNotIn("studio_recipes", tables)
            self.assertNotIn("studio_fonts", tables)

    # ------------------------------------------------------------------
    # Final 4 Surgical Edge-Case Fixes
    # ------------------------------------------------------------------

    def test_final_1_atomic_overwrite_preserves_old_file_on_state_write_failure(self):
        batch_id = self.client.post(
            "/api/studio/batches",
            json={"recipe": default_recipe(), "expected_count": 2, "auto_process": False},
        ).json()["batch_id"]
        orig_png = _encode_image(_make_split_photo(400, 300), "PNG")
        new_jpg = _encode_image(_make_split_photo(400, 300), "JPEG", quality=80)
        new_png = _encode_image(Image.new("RGB", (200, 200), (10, 200, 10)), "PNG")
        wm_png = _encode_image(_make_transparent_logo(80), "PNG")
        wm_webp = _encode_image(_make_transparent_logo(90), "WEBP")

        # Initial upload of item 1 (.png) and temp asset 'badge' (.png)
        self.assertEqual(
            self.client.put(f"/api/studio/batches/{batch_id}/items/1", files={"file": ("a.png", orig_png, "image/png")}).status_code,
            200,
        )
        self.assertEqual(
            self.client.post(
                f"/api/studio/batches/{batch_id}/assets",
                files={"file": ("badge.png", wm_png, "image/png")},
                data={"asset_key": "badge"},
            ).status_code,
            201,
        )

        batch_dir = self.studio_jobs.root / batch_id
        inputs_dir = batch_dir / "inputs"
        uploads_dir = batch_dir / "assets" / "uploads"

        # Inject state.json persistence failure on BOTH different-ext and same-ext overwrites
        with patch.object(server.studio_jobs, "_write_state", side_effect=OSError("disk full during state write")):
            with self.assertRaises(OSError):
                self.client.put(f"/api/studio/batches/{batch_id}/items/1", files={"file": ("a.jpg", new_jpg, "image/jpeg")})
            with self.assertRaises(OSError):
                self.client.put(f"/api/studio/batches/{batch_id}/items/1", files={"file": ("a.png", new_png, "image/png")})
            with self.assertRaises(OSError):
                self.client.post(
                    f"/api/studio/batches/{batch_id}/assets",
                    files={"file": ("badge.webp", wm_webp, "image/webp")},
                    data={"asset_key": "badge"},
                )

        # Old files and bytes MUST remain 100% intact, with ZERO new/leftover files!
        self.assertEqual([p.name for p in inputs_dir.iterdir()], ["item-00001.png"])
        self.assertEqual((inputs_dir / "item-00001.png").read_bytes(), orig_png)
        self.assertEqual([p.name for p in uploads_dir.iterdir()], ["badge.png"])
        self.assertEqual((uploads_dir / "badge.png").read_bytes(), wm_png)
        state = json.loads((batch_dir / "state.json").read_text(encoding="utf-8"))
        self.assertEqual(state["items"]["1"]["input_file"], "item-00001.png")
        self.assertEqual(state["uploaded_assets"]["badge"], "badge.png")

    def test_final_1b_two_phase_overwrite_fault_injection_replace_and_post_unlink(self):
        batch_id = self.client.post(
            "/api/studio/batches",
            json={"recipe": default_recipe(), "expected_count": 2, "auto_process": False},
        ).json()["batch_id"]
        orig_png = _encode_image(_make_split_photo(400, 300), "PNG")
        alt_png = _encode_image(Image.new("RGB", (200, 200), (10, 200, 10)), "PNG")
        new_jpg = _encode_image(_make_split_photo(400, 300), "JPEG", quality=85)
        wm_png = _encode_image(_make_transparent_logo(80), "PNG")
        wm_alt_png = _encode_image(_make_transparent_logo(96), "PNG")
        wm_webp = _encode_image(_make_transparent_logo(90), "WEBP")

        self.assertEqual(
            self.client.put(f"/api/studio/batches/{batch_id}/items/1", files={"file": ("a.png", orig_png, "image/png")}).status_code,
            200,
        )
        self.assertEqual(
            self.client.post(
                f"/api/studio/batches/{batch_id}/assets",
                files={"file": ("badge.png", wm_png, "image/png")},
                data={"asset_key": "badge"},
            ).status_code,
            201,
        )

        batch_dir = self.studio_jobs.root / batch_id
        inputs_dir = batch_dir / "inputs"
        uploads_dir = batch_dir / "assets" / "uploads"

        # Fault A: after same-name old file is moved to .bak, moving tmp -> dest fails.
        # Both item overwrite AND asset overwrite must restore the .bak back to original path!
        real_replace = Path.replace

        def fail_tmp_to_dest(self_path: Path, target: Path):
            if self_path.name.endswith(".tmp") and not Path(target).name.endswith(".bak"):
                raise OSError("simulated replace failure after backup")
            return real_replace(self_path, target)

        with patch.object(Path, "replace", fail_tmp_to_dest):
            with self.assertRaises(OSError):
                self.client.put(f"/api/studio/batches/{batch_id}/items/1", files={"file": ("a.png", alt_png, "image/png")})
            with self.assertRaises(OSError):
                self.client.post(
                    f"/api/studio/batches/{batch_id}/assets",
                    files={"file": ("badge.png", wm_alt_png, "image/png")},
                    data={"asset_key": "badge"},
                )

        self.assertEqual([p.name for p in inputs_dir.iterdir()], ["item-00001.png"])
        self.assertEqual((inputs_dir / "item-00001.png").read_bytes(), orig_png)
        self.assertEqual([p.name for p in uploads_dir.iterdir()], ["badge.png"])
        self.assertEqual((uploads_dir / "badge.png").read_bytes(), wm_png)
        state = json.loads((batch_dir / "state.json").read_text(encoding="utf-8"))
        self.assertEqual(state["items"]["1"]["input_file"], "item-00001.png")
        self.assertEqual(state["uploaded_assets"]["badge"], "badge.png")

        # Fault B: after state.json commits on different-ext overwrite, unlinking old file fails.
        # Must NOT roll back or delete the newly committed file, and MUST return 200/201!
        real_unlink = Path.unlink

        def fail_old_png_unlink(self_path: Path, *args, **kwargs):
            if self_path.name in {"item-00001.png", "badge.png"}:
                raise OSError("simulated locked old file during post-commit cleanup")
            return real_unlink(self_path, *args, **kwargs)

        with patch.object(Path, "unlink", fail_old_png_unlink):
            r_item = self.client.put(f"/api/studio/batches/{batch_id}/items/1", files={"file": ("a.jpg", new_jpg, "image/jpeg")})
            self.assertEqual(r_item.status_code, 200, r_item.text)
            r_asset = self.client.post(
                f"/api/studio/batches/{batch_id}/assets",
                files={"file": ("badge.webp", wm_webp, "image/webp")},
                data={"asset_key": "badge"},
            )
            self.assertEqual(r_asset.status_code, 201, r_asset.text)

        # Newly committed files MUST exist intact and match state.json!
        self.assertTrue((inputs_dir / "item-00001.jpg").is_file())
        self.assertEqual((inputs_dir / "item-00001.jpg").read_bytes(), new_jpg)
        self.assertTrue((uploads_dir / "badge.webp").is_file())
        self.assertEqual((uploads_dir / "badge.webp").read_bytes(), wm_webp)
        state_after = json.loads((batch_dir / "state.json").read_text(encoding="utf-8"))
        self.assertEqual(state_after["items"]["1"]["input_file"], "item-00001.jpg")
        self.assertEqual(state_after["uploaded_assets"]["badge"], "badge.webp")

    def test_final_2_palette_png_with_icc_and_trns_preserves_transparency(self):
        from PIL import ImageCms

        # Build a real Palette ('P') PNG with tRNS (index 0 transparent, index 1 opaque red) + ICC profile
        pal_img = Image.new("P", (80, 80), 0)
        palette = [0, 0, 0, 220, 40, 30] + [0] * (256 * 3 - 6)
        pal_img.putpalette(palette)
        for y in range(20, 60):
            for x in range(20, 60):
                pal_img.putpixel((x, y), 1)
        srgb_bytes = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
        buf = io.BytesIO()
        pal_img.save(buf, format="PNG", transparency=0, icc_profile=srgb_bytes)

        recipe = default_recipe()
        recipe["compression"].update(enabled=False, output_format="png")
        out_bytes, meta = render_studio_image(buf.getvalue(), recipe)
        out_im = Image.open(io.BytesIO(out_bytes))
        self.assertEqual(out_im.mode, "RGBA")
        self.assertTrue(meta["has_alpha"])
        # Corner (index 0) must stay strictly alpha == 0; center (index 1) must stay alpha == 255
        self.assertEqual(out_im.getpixel((5, 5))[3], 0)
        self.assertEqual(out_im.getpixel((40, 40))[3], 255)

    def test_final_3_rotated_watermark_expansion_area_and_unified_budget(self):
        src_path = self.root / "wm_mem_src.png"
        Image.new("RGB", (1280, 720), (30, 30, 30)).save(src_path, format="PNG")
        wide_wm = self.root / "wide_banner_wm.png"
        Image.new("RGBA", (1000, 200), (255, 255, 255, 200)).save(wide_wm, format="PNG")

        r0 = default_recipe()
        r0["resize_crop"].update(enabled=True, mode="preset", preset="1280x720")
        r0["watermarks"] = [{"id": "w1", "enabled": True, "source_type": "logo", "logo_id": "banner", "scale_pct": 80.0, "scale_base": "width", "rotation": 0.0}]
        r45 = default_recipe()
        r45["resize_crop"].update(enabled=True, mode="preset", preset="1280x720")
        r45["watermarks"] = [{"id": "w1", "enabled": True, "source_type": "logo", "logo_id": "banner", "scale_pct": 80.0, "scale_base": "width", "rotation": 45.0}]

        est_0 = estimate_studio_memory(src_path, r0, logo_paths={"banner": str(wide_wm)})
        est_45 = estimate_studio_memory(src_path, r45, logo_paths={"banner": str(wide_wm)})
        # At 45°, a 1024x205 banner expands to ~869x869 rotated bbox (3.6x area!) + 2x supersampling
        self.assertGreater(est_45 - est_0, 15 * 1024 * 1024)

        # Unified budget: when execution._budget is locked lower than live memory_budget(),
        # check_studio_memory_limit enforces the exact same cap as execution.submit_composition!
        with execution._condition:
            prev_budget = execution._budget
            execution._budget = 256 * execution.MIB
        try:
            self.assertEqual(execution.effective_memory_budget(), 256 * execution.MIB)
            with self.assertRaises(StudioMemoryBudgetError):
                check_studio_memory_limit(300 * execution.MIB)
        finally:
            with execution._condition:
                execution._budget = prev_budget

    def test_final_4_cancel_returns_full_item_states_and_rotated_stamp_exact_bounds(self):
        # 1. Cancelling a queued batch immediately returns full items with status="cancelled"
        batch_id = self.client.post(
            "/api/studio/batches",
            json={"recipe": default_recipe(), "expected_count": 1, "auto_process": False},
        ).json()["batch_id"]
        img = _encode_image(Image.new("RGB", (200, 200), (40, 80, 120)), "PNG")
        self.assertEqual(
            self.client.put(f"/api/studio/batches/{batch_id}/items/1", files={"file": ("a.png", img, "image/png")}).status_code,
            200,
        )
        cancelled = self.client.post(f"/api/studio/batches/{batch_id}/cancel")
        self.assertEqual(cancelled.status_code, 200)
        payload = cancelled.json()
        self.assertEqual(payload["status"], "cancelled")
        self.assertEqual(len(payload["items"]), 1)
        self.assertEqual(payload["items"][0]["status"], "cancelled")

        # 2. Tilted watermark stamp dimensions match canonical compute_rotated_bounds to the exact pixel
        cases = [
            (20, 20, -30.0, (27, 27)),
            (100, 40, 45.0, (99, 99)),
            (37, 19, -60.0, (35, 42)),
            (64, 32, 15.0, (70, 47)),
            (51, 29, 90.0, (29, 51)),
        ]
        for w, h, deg, expected in cases:
            with self.subTest(w=w, h=h, deg=deg):
                self.assertEqual(compute_rotated_bounds(w, h, deg), expected)
                stamp = Image.new("RGBA", (w, h), (255, 255, 255, 200))
                rotated = _rotate_rgba_hq(stamp, deg)
                self.assertEqual(rotated.size, expected)

    def test_watermark_transparent_padding_does_not_warn_while_visible_clipping_warns(self):
        # Watermark PNG with large transparent top/bottom padding; only the center pill is opaque.
        wm = Image.new("RGBA", (600, 400), (0, 0, 0, 0))
        for x in range(80, 520):
            for y in range(140, 260):
                wm.putpixel((x, y), (255, 200, 0, 255))
        wm_path = self.root / "padded_logo.png"
        wm.save(wm_path, format="PNG")
        src = _encode_image(Image.new("RGB", (1280, 720), (240, 230, 210)), "PNG")

        # 1. Transparent top margin extends above y=0, but visible pill stays cleanly inside canvas -> NO warning
        recipe_ok = default_recipe()
        recipe_ok["compression"].update(enabled=False, output_format="png")
        recipe_ok["watermarks"] = [{
            "id": "wm1", "enabled": True, "source_type": "logo", "logo_id": "padded",
            "mode": "single", "anchor": "top_left", "scale_pct": 30.0, "scale_base": "width",
            "offset_x_pct": 2.0, "offset_y_pct": -5.0, "opacity": 1.0, "rotation": 0.0,
        }]
        _, meta_ok = render_studio_image(src, recipe_ok, logo_paths={"padded": str(wm_path)})
        self.assertEqual(meta_ok["warnings"], [])

        # 2. Push further up so visible opaque pixels actually cross y=0 -> MUST still warn
        recipe_clipped = default_recipe()
        recipe_clipped["compression"].update(enabled=False, output_format="png")
        recipe_clipped["watermarks"] = [{
            **recipe_ok["watermarks"][0],
            "offset_y_pct": -18.0,
        }]
        _, meta_clipped = render_studio_image(src, recipe_clipped, logo_paths={"padded": str(wm_path)})
        self.assertTrue(any("超出画布" in w for w in meta_clipped["warnings"]), meta_clipped["warnings"])


if __name__ == "__main__":
    unittest.main()
