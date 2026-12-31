"""Pixel and contract regression tests for shared Studio shapes.

The text library CRUD, migration and preflight tests live in test_studio_text_library.
"""
from __future__ import annotations

import ast
import io
import math
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from food_compositor import studio_engine as engine, studio_shapes

ROOT = Path(__file__).resolve().parents[1]
FONT = (str(ROOT / "food_compositor" / "assets" / "fonts" / "NotoSansSC-VF.ttf"), 400)
VARIANTS = {
    "shape": "rect rounded_rect pill circle triangle pentagon hexagon diamond star bubble",
    "line": "line_solid line_dashed line_dotted arrow_end arrow_both arrow_open",
    "callout": "dimension_bar dimension_arrow leader_line",
    "freehand": "brush_solid brush_marker brush_dashed brush_highlighter brush_dotted brush_arrow",
}


def source(size=(200, 120), color="#4A4B4C", fmt="PNG"):
    image = Image.new("RGB" if fmt == "JPEG" else "RGBA", size, color)
    output = io.BytesIO()
    image.save(output, fmt)
    return output.getvalue()


def render(shapes, *, data=None, compression=None, **options):
    recipe = {"shapes": shapes, "compression": compression or {"enabled": False, "output_format": "png"}}
    output, meta = engine.render_studio_image(data or source(), recipe, **options)
    with Image.open(io.BytesIO(output)) as image:
        return np.array(image.convert("RGBA")), meta


def shape(**patch):
    return {"id": "slot", "category": "shape", "variant": "rect", "width_pct": 50, "height_pct": 50, **patch}


def test_python39_shape_pipeline_and_legacy_recipes():
    for path in ("food_compositor/studio_engine.py", "food_compositor/studio_shapes.py", __file__):
        ast.parse((ROOT / path).read_text(encoding="utf-8"), feature_version=(3, 9))
    old = {"version": 1, "texts": [{"content": "before"}]}
    normalized = engine.validate_recipe(old)
    assert "shapes" not in old and normalized["shapes"] == []
    assert normalized == engine.validate_recipe(normalized)
    assert engine.default_recipe()["shapes"] == []


@pytest.mark.parametrize(("category", "variant"), [(c, v) for c, names in VARIANTS.items() for v in names.split()])
def test_all_presets_render_on_transparent_canvas(category, variant):
    layer = {"id": "s", "category": category, "variant": variant,
             "stroke_width_pct": 1.5, "rotation": -17, "flip_y": True}
    if category == "freehand":
        layer["points"] = [[0, 1], [0.25, 0.15], [0.7, 1], [1, 0]]
    normalized = engine.validate_recipe({"shapes": [layer]})
    assert normalized == engine.validate_recipe(normalized)
    with Image.new("RGBA", (480, 300)) as image:
        engine._apply_shapes(image, normalized["shapes"], {}, FONT)
        alpha = np.asarray(image.getchannel("A"))
    assert np.count_nonzero(alpha) > 20 and not alpha[0, 0]
    assert 0 < alpha.max() <= (115 if variant == "brush_highlighter" else 255)
    assert np.any((alpha > 0) & (alpha < 255))


@pytest.mark.parametrize("patch", [
    {"id": "../tmp"}, {"id": 1}, {"id": "x" * 65}, {"category": "text"}, {"variant": "unknown"},
    {"category": "line", "variant": "rect"}, {"fill_mode": "erase"}, {"fill_color": "#0f0"},
    {"fill_gradient": {"angle_deg": 361}}, {"fill_gradient": {"end_color": "red"}},
    {"width_pct": 0.999}, {"height_pct": 200.01}, {"rotation": -181}, {"opacity": True},
    {"opacity": 10**500}, {"opacity": None}, {"z_index": 0.3}, {"shadow_blur_pct": 6},
    {"corner_radii_pct": [1, 2]}, {"corner_radii_pct": [0, 0, 51, 0]}, {"locked": 1},
    {"stroke_width_pct": 0}, {"stroke_style": "wave"}, {"start_cap": "bad"}, {"anchor": "bad"},
    {"callout_font_id": "../font"}, {"callout_text": "标" * 81}, {"callout_font_size_pct": 16},
    {"points": [[0, 0]]}, {"points": [[1, 1]] * 257}, {"points": [[1], [0, 0]]},
    {"points": [[0, 0], [True, 1]]}, {"points": [[0, 0], [1.1, 1]]},
    {"points": [[0, 0], [math.inf, 1]]}, {"points": [[0, math.nan], [1, 1]]},
])
def test_invalid_shape_and_sparse_patch_are_rejected(patch):
    with pytest.raises(ValueError):
        engine.validate_recipe({"shapes": [shape(**patch)]})
    if "id" not in patch:
        with pytest.raises(ValueError):
            engine.validate_override({"shapes": {"s": patch}})


def test_curve_limits_and_shape_override_add_change_reset_delete():
    raw = {"category": "freehand", "variant": "brush_arrow", "points": [[0, 0], [1, 1]]}
    shared = {"shapes": [shape(corner_radii_pct=[1, 2, 3, 4]), {"id": "ink", **raw}]}
    patch = {"shapes": {
        "slot": {"corner_radii_pct": None, "fill_mode": "cutout"},
        "ink": {"points": [[0, 1], [1, 0]]},
        "new": {"added": True, "variant": "dimension_arrow", "callout_text": "9 元"},
    }}
    assert engine.validate_override(patch) == patch
    result = engine.merge_recipe_override(shared, patch)
    rect, curve, annotation = result["shapes"]
    assert rect["corner_radii_pct"] is None and engine.has_cutout(result)
    assert curve["points"] == [[0, 1], [1, 0]] and annotation["end_cap"] == "arrow"
    assert shared["shapes"][0]["corner_radii_pct"] == [1, 2, 3, 4] and raw["points"][0] == [0, 0]
    removed = engine.merge_recipe_override(result, {"shapes": {"slot": {"_deleted": True}}})
    assert not engine.has_cutout(removed) and len(removed["shapes"]) == 2
    with pytest.raises(ValueError):
        engine.validate_recipe({"shapes": [{"category": "freehand"}]})
    with pytest.raises(ValueError):
        engine.validate_recipe({"shapes": [shape(), shape()]})
    for kind in ("texts", "watermarks"):
        with pytest.raises(ValueError, match="重复"):
            engine.validate_recipe({kind: [{"id": "slot"}], "shapes": [shape()]})
    with pytest.raises(ValueError):
        engine.merge_recipe_override({"shapes": [{}] * 24}, {"shapes": {"added": {"added": True}}})
    with pytest.raises(ValueError):
        engine.validate_override({"shapes": {"abc": {"_deleted": 1}}})


def test_cutout_exact_alpha_coverage_and_format_protection():
    cut = shape(fill_mode="cutout")
    for fmt in ("JPEG", "WEBP", "PNG"):
        pixels, meta = render([cut], data=source(fmt=fmt), compression={
            "enabled": True, "output_format": "original", "preserve_format": True,
        })
        expected = np.full((120, 200), 255, dtype=np.uint8)
        expected[30:90, 50:150] = 0
        np.testing.assert_array_equal(pixels[:, :, 3], expected)
        assert meta["format"] == "png" and meta["has_alpha"] and meta["bytes"] < 300_000
    pixels, meta = render([cut], data=source(fmt="JPEG"), compression={"enabled": False})
    assert meta["format"] == "png" and not pixels[60, 100, 3]
    pixels, meta = render([], compression={"enabled": False}, override={
        "shapes": {"local": {"added": True, "fill_mode": "cutout"}},
    })
    assert meta["format"] == "png" and not pixels[60, 100, 3]
    pixels, meta = render([cut], compression={"enabled": False, "output_format": "jpeg"})
    assert meta["format"] == "jpeg" and not meta["has_alpha"]
    assert min(pixels[60, 100, :3]) > 245 and any("透明挖空" in msg for msg in meta["warnings"])
    pixels, _ = render([shape(fill_mode="cutout", opacity=0.5)], data=source(color=(11, 20, 30, 171)))
    assert pixels[60, 100, 3] == 86 and pixels[0, 0, 3] == 171


def test_cutout_rotated_antialias_border_and_z_index():
    hole = shape(fill_mode="cutout", variant="circle", stroke_enabled=True, stroke_width_pct=4,
                 stroke_color="#FFCC00", rotation=31, shadow_enabled=True)
    pixels, _ = render([hole], data=source(color="#113366"))
    assert not pixels[60, 100, 3]
    assert np.any((pixels[..., 3] > 0) & (pixels[..., 3] < 255))
    assert np.any(np.all(pixels == [255, 204, 0, 255], axis=2))
    mark = {"source_type": "temp", "asset_key": "test", "anchor": "center", "opacity": 1,
            "scale_pct": 30, "offset_x_pct": 0, "offset_y_pct": 0}
    data = source((10, 10), "#0011FF")
    caption = {"content": "X", "anchor": "center", "offset_y_pct": 0, "font_size_pct": 10, "color": "#FF0000"}
    for z, expected in ((-10, "watermark"), (500, "text"), (2000, "cutout")):
        recipe = {"watermarks": [mark], "texts": [caption], "shapes": [shape(fill_mode="cutout", z_index=z)],
                  "compression": {"enabled": False, "output_format": "png"}}
        encoded, _ = engine.render_studio_image(source(), recipe, temp_assets={"test": data})
        with Image.open(io.BytesIO(encoded)) as image:
            center = np.asarray(image.convert("RGBA"))[45:75, 85:115]
        assert bool(center[..., 3].max()) == (expected != "cutout")
        assert bool(np.any((center[..., 2] > 200) & (center[..., 3] > 128))) == (expected == "watermark")
        assert bool(np.any((center[..., 0] > 200) & (center[..., 3] > 128))) == (expected != "cutout")


def test_gradient_projection_flip_independent_corners_and_shadow():
    gradient = shape(fill_mode="gradient", fill_gradient={"start_color": "#FF0000", "end_color": "#0000FF",
                                                           "angle_deg": 0}, corner_radii_pct=[50, 0, 0, 0])
    blank = source(color=(0, 0, 0, 0))
    picture, _ = render([gradient], data=blank)
    assert picture[60, 53, 0] > 230 and picture[60, 146, 2] > 230
    assert picture[32, 52, 3] == 0 and picture[32, 147, 3] > 240
    flipped, _ = render([{**gradient, "flip_x": True}], data=blank)
    assert flipped[60, 53, 2] > 230 and flipped[60, 146, 0] > 230
    rotated, _ = render([{**gradient, "rotation": 90}], data=blank)
    assert rotated[14, 100, 0] > 230 and rotated[106, 100, 2] > 230
    shadow, _ = render([shape(shadow_enabled=True, shadow_blur_pct=0, shadow_opacity=0.5,
                              shadow_offset_x_pct=10, shadow_offset_y_pct=0)], data=blank)
    assert tuple(shadow[60, 158]) == (0, 0, 0, 128) and tuple(shadow[60, 100]) == (0, 255, 0, 255)


@pytest.mark.parametrize("angle", [0, 45, 90, 167, 270, 359])
def test_full_bleed_gradient_matches_pixel_center_projection(angle):
    w, h = 1200, 600
    ramp = shape(width_pct=100, height_pct=100, fill_mode="gradient", fill_gradient={
        "start_color": "#000000", "end_color": "#FFFFFF", "angle_deg": angle,
    })
    pixels, _ = render([ramp], data=source((w, h), (0, 0, 0, 0)))
    assert np.all(pixels[..., 3] == 255)
    u, v = math.cos(math.radians(angle)), math.sin(math.radians(angle))
    for x, y in ((0, 0), (w - 1, h - 1), (173, 458), (906, 112)):
        projection = ((x + 0.5 - w / 2) * u + (y + 0.5 - h / 2) * v) / (w * abs(u) + h * abs(v))
        assert abs(int(pixels[y, x, 0]) - round((0.5 + projection) * 255)) <= 1


@pytest.mark.parametrize("angle", [45, 89.95, 90, 135, 270])
def test_direct_gradient_bands_match_masked_projection_with_odd_size_and_flips(angle):
    size = (1121, 739)
    item = engine.validate_recipe({"shapes": [shape(width_pct=100, height_pct=100, flip_x=True,
        flip_y=True, fill_mode="gradient", fill_gradient={"angle_deg": angle, "start_color": "#01EF84",
                                                         "end_color": "#FD1025"})]})["shapes"][0]
    layout = engine._shape_geometry(item, size)
    expected = studio_shapes._gradient(layout, item["fill_gradient"], Image.new("L", size, 255))
    canvas = Image.new("RGBA", size, (63, 71, 89, 0))
    studio_shapes.draw_shape(canvas, item, layout, lambda _: None)
    assert canvas.tobytes() == expected.tobytes()


def test_large_shapes_use_clipped_masks_and_peak_memory_not_sum(tmp_path):
    src = tmp_path / "frame.png"
    src.write_bytes(source((2400, 1700)))
    original = engine.estimate_studio_memory(src, {})
    huge = shape(width_pct=200, height_pct=200, rotation=45)
    active = engine.estimate_studio_memory(src, {"shapes": [huge]})
    assert engine.estimate_studio_memory(src, {"shapes": [{**huge, "enabled": False}]}) == original
    assert engine.estimate_studio_memory(src, {"shapes": [shape(id=f"id{i}", width_pct=200, height_pct=200,
                                                               rotation=45) for i in range(24)]}) == active
    assert original < active <= original + 2400 * 1700 * 24
    with pytest.raises(engine.StudioMemoryBudgetError):
        engine.check_studio_memory_limit(active, budget_bytes=original)
    item = engine.validate_recipe({"shapes": [huge]})["shapes"][0]
    layout = engine._shape_geometry(item, (2400, 1700))
    assert layout.scale == 1 and layout.size == (2400, 1700)
    assert engine._shape_geometry(item, (200, 100)).scale == 2
    pixels, _ = render([shape(width_pct=100, height_pct=100, variant="circle", fill_mode="cutout")],
                       data=src.read_bytes())
    assert pixels[850, 1200, 3] == 0 and pixels[0, 0, 3] == 255
    assert np.any((pixels[..., 3] > 0) & (pixels[..., 3] < 255))


def test_callout_uses_the_same_cjk_guard_as_text():
    label = {"variant": "dimension_bar", "callout_text": "尺寸标注"}
    with pytest.raises(ValueError, match="中文字体"):
        render([label])
    pixels, _ = render([label], data=source(color=(0, 0, 0, 0)), fallback_font=FONT)
    assert pixels[48:72, 82:118, 3].max() > 0
