"""High-quality Template Studio rendering pipeline and Recipe JSON contract.

All geometry, compositing, typography, and compression rules live here as pure
functions so both single-image precision previews and bounded ProcessPoolExecutor
batch workers run the exact same deterministic pipeline.
"""
from __future__ import annotations

import copy
import gc
import io
import math
import re
from functools import lru_cache
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageCms, ImageDraw, ImageFilter, ImageFont, ImageOps, UnidentifiedImageError

from .cancellation import check_cancelled
from .core import MAX_INPUT_PIXELS
from .studio_compression import (
    DEFAULT_TARGET_KB, EXTENSIONS, Encoded, check_output_size, encode_limited, parse_target_kb, target_kb,
)
from .execution import effective_memory_budget as execution_memory_budget
from .image_conversion import capabilities as image_capabilities
from .studio_shapes import ShapeLayout, draw_shape, shape_layout

RECIPE_VERSION = 1
MAX_STUDIO_INPUT_PIXELS = MAX_INPUT_PIXELS  # 24,000,000 pixels (safe for 2C/3.5GB hosts)
MAX_OUTPUT_EDGE = 4096
MIN_OUTPUT_EDGE = 64
MAX_OUTPUT_PIXELS = 8_000_000
MAX_WATERMARKS = 16
MAX_TEXTS = 24
MAX_SHAPES = 24
MAX_FREEHAND_POINTS = 256
DEFAULT_UNCOMPRESSED_JPEG_QUALITY = 94
TEXT_SUPERSAMPLE = 2
MAX_TEXT_SS_PIXELS = 4_000_000  # Cap 2x supersampled RGBA text buffer (~16 MiB/layer)
_ASSET_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
# Cover CJK Radicals, Symbols/Punctuation, Extension A, Unified Ideographs, Compatibility,
# Fullwidth forms, and Supplementary Ideographs Extensions B-G (including U+20BB7 '𠮷').
_CJK_RE = re.compile(
    r"[\u2e80-\u2eff\u2f00-\u2fdf\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff"
    r"\uf900-\ufaff\uff00-\uffef\U00020000-\U0002fa1f\U00030000-\U000323af]"
)
_SRGB_PROFILE = ImageCms.createProfile("sRGB")

# Stable recipe ids, original font files, localized names and gallery filters.
DISPLAY_FONTS = {
    "smiley-sans-oblique": ("SmileySans-Oblique.ttf", "得意黑", "标题"),
    "zcool-kuaile": ("ZCOOLKuaiLe-Regular.ttf", "站酷快乐体", "标题"),
    "zcool-qingke-huangyou": ("ZCOOLQingKeHuangYou-Regular.ttf", "站酷庆科黄油体", "标题"),
    "zcool-xiaowei": ("ZCOOLXiaoWei-Regular.ttf", "站酷小薇体", "标题"),
    "ma-shan-zheng": ("MaShanZheng-Regular.ttf", "马善政楷书", "手写"),
    "long-cang": ("LongCang-Regular.ttf", "龙藏体", "手写"),
    "liu-jian-mao-cao": ("LiuJianMaoCao-Regular.ttf", "流江毛笔草体", "手写"),
}


class StudioMemoryBudgetError(ValueError):
    """Raised when a single studio render exceeds the host safe RAM budget."""


def _round_px(value: float) -> int:
    """Round half toward +infinity so Python and JS ``Math.floor(x + 0.5)`` match 1:1."""
    return int(math.floor(float(value) + 0.5))


def text_contains_cjk(text: str) -> bool:
    """Return True if ``text`` includes Chinese/CJK characters (including Ext B-G) or fullwidth punctuation."""
    return bool(text and _CJK_RE.search(text))


def _render_probe_glyph(font: Any, ch: str) -> bytes | None:
    img = Image.new("L", (40, 40), 0)
    draw = ImageDraw.Draw(img)
    bbox = draw.textbbox((4, 4), ch, font=font)
    if bbox[2] <= bbox[0] or bbox[3] <= bbox[1]:
        return None
    draw.text((4, 4), ch, font=font, fill=255)
    arr = np.asarray(img, dtype=np.uint8)
    if int(arr.max()) < 64:
        return None
    return arr.tobytes()


@lru_cache(maxsize=64)
def _probe_font_cjk_cached(path_str: str, mtime_ns: int, size_bytes: int, weight: int) -> bool:
    del mtime_ns, size_bytes
    try:
        font = _load_font(path_str, 24, weight, allow_default=False)
    except OSError:
        return False
    probe_chars = ("中", "满", "减", "鲜")
    sentinels = {
        bmp for bmp in (_render_probe_glyph(font, "\ue000"), _render_probe_glyph(font, "\U000ffffd"))
        if bmp is not None
    }
    rendered: list[bytes] = []
    for ch in probe_chars:
        bmp = _render_probe_glyph(font, ch)
        if bmp is None or bmp in sentinels:
            return False
        rendered.append(bmp)
    # All 4 CJK probe characters must render to distinct glyphs (not identical tofu boxes).
    return len(set(rendered)) == len(probe_chars)


def font_supports_text_chars(font_path: str | Path | None, weight: int, text: str) -> tuple[bool, list[str]]:
    """Verify every unique non-whitespace non-ASCII character in ``text`` renders a real glyph.

    Returns ``(ok, missing_chars)`` so fonts missing CJK or Extension B-F glyphs (e.g. ``𠮷``)
    never silently output ``.notdef`` tofu boxes.
    """
    unique_chars: list[str] = []
    seen: set[str] = set()
    for ch in text:
        if ord(ch) < 128 or ch.isspace() or ch in seen:
            continue
        seen.add(ch)
        unique_chars.append(ch)
    if not unique_chars:
        return True, []
    if not font_path:
        return False, unique_chars
    path = Path(font_path)
    if not path.is_file():
        return False, unique_chars
    try:
        font = _load_font(str(path), 24, weight, allow_default=False)
    except OSError:
        return False, unique_chars

    sentinels = {
        bmp for bmp in (_render_probe_glyph(font, "\ue000"), _render_probe_glyph(font, "\U000ffffd"))
        if bmp is not None
    }
    missing: list[str] = []
    for ch in unique_chars:
        bmp = _render_probe_glyph(font, ch)
        if bmp is None or bmp in sentinels:
            missing.append(ch)
    return (len(missing) == 0), missing


def font_supports_cjk(font_path: str | Path | None, weight: int = 400) -> bool:
    """Verify via raster glyph probing that a font genuinely renders CJK characters."""
    if not font_path:
        return False
    path = Path(font_path)
    try:
        stat = path.stat()
    except OSError:
        return False
    return _probe_font_cjk_cached(str(path.resolve()), stat.st_mtime_ns, stat.st_size, int(weight))

PRESET_SIZES: dict[str, tuple[int, int]] = {
    "1280x720": (1280, 720),
    "1080x1920": (1080, 1920),
    "1080x1080": (1080, 1080),
    "800x800": (800, 800),
    "1200x900": (1200, 900),
    "750x1000": (750, 1000),
    "1920x1080": (1920, 1080),
}

ANCHOR_COORDS: dict[str, tuple[float, float]] = {
    "top_left": (0.0, 0.0),
    "top_center": (0.5, 0.0),
    "top_right": (1.0, 0.0),
    "middle_left": (0.0, 0.5),
    "center": (0.5, 0.5),
    "middle_right": (1.0, 0.5),
    "bottom_left": (0.0, 1.0),
    "bottom_center": (0.5, 1.0),
    "bottom_right": (1.0, 1.0),
}

_HEX_COLOR_RE = re.compile(r"^#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$")
_LAYER_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_SIZE_STR_RE = re.compile(r"^(\d{2,4})x(\d{2,4})$")


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def _as_bool(value: Any, default: bool) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    raise ValueError("布尔字段格式不正确")


def _as_float(value: Any, default: float, low: float, high: float, label: str) -> float:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
        raise ValueError(f"{label} 必须是有效数字")
    val = float(value)
    if val < low or val > high:
        raise ValueError(f"{label} 必须在 {low} 至 {high} 之间")
    return val


def _as_int(value: Any, default: int, low: int, high: int, label: str) -> int:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
        raise ValueError(f"{label} 必须是有效整数")
    val = int(round(float(value)))
    if val < low or val > high:
        raise ValueError(f"{label} 必须在 {low} 至 {high} 之间")
    return val


def _normalize_color(value: Any, default: str, *, allow_transparent: bool = False) -> str:
    if value is None:
        return default
    if not isinstance(value, str):
        raise ValueError("颜色格式不正确，应为 #RRGGBB")
    cleaned = value.strip()
    if allow_transparent and cleaned.lower() == "transparent":
        return "transparent"
    match = _HEX_COLOR_RE.fullmatch(cleaned)
    if not match:
        raise ValueError(f"颜色格式不正确：{cleaned}，应为 #RRGGBB")
    raw = match.group(1)
    if len(raw) == 3:
        raw = "".join(ch * 2 for ch in raw)
    return f"#{raw.upper()}"


def _hex_to_rgb(color: str) -> tuple[int, int, int]:
    cleaned = color.lstrip("#")
    return int(cleaned[0:2], 16), int(cleaned[2:4], 16), int(cleaned[4:6], 16)


CROP_RATIOS = {"1:1", "4:3", "3:4", "3:2", "2:3", "16:9", "9:16", "4:5", "5:4"}


def _ratio_dimensions(width: int, height: int, ratio: str) -> tuple[int, int]:
    # Bound the size before rounding, including for very large or panoramic originals.
    rw, rh = map(int, ratio.split(":"))
    unit = max(MIN_OUTPUT_EDGE / min(rw, rh), min(
        width / rw, height / rh, MAX_OUTPUT_EDGE / max(rw, rh),
        math.sqrt(MAX_OUTPUT_PIXELS / (rw * rh)),
    ))
    w, h = _round_px(unit * rw), _round_px(unit * rh)
    if w * h > MAX_OUTPUT_PIXELS:
        w, h = math.floor(unit * rw), math.floor(unit * rh)
    return w, h


def _parse_preset_size(preset: str) -> tuple[int, int]:
    key = preset.strip().lower().replace(" ", "")
    if key in PRESET_SIZES:
        return PRESET_SIZES[key]
    match = _SIZE_STR_RE.fullmatch(key)
    if not match:
        raise ValueError(f"预设尺寸格式无效：{preset}")
    w, h = int(match.group(1)), int(match.group(2))
    _validate_canvas_dims(w, h)
    return w, h


def _validate_canvas_dims(width: int, height: int) -> None:
    if width < MIN_OUTPUT_EDGE or height < MIN_OUTPUT_EDGE:
        raise ValueError(f"输出宽高不能小于 {MIN_OUTPUT_EDGE} 像素")
    if width > MAX_OUTPUT_EDGE or height > MAX_OUTPUT_EDGE or width * height > MAX_OUTPUT_PIXELS:
        raise ValueError(f"输出尺寸无效，最长边须在 {MAX_OUTPUT_EDGE} 像素内，总像素不超过 {MAX_OUTPUT_PIXELS // 10000} 万")


_SHAPE_VARIANTS = {
    "shape": ("rect", "rounded_rect", "pill", "circle", "triangle", "pentagon", "hexagon", "diamond", "star", "bubble"),
    "line": ("line_solid", "line_dashed", "line_dotted", "arrow_end", "arrow_both", "arrow_open"),
    "callout": ("dimension_bar", "dimension_arrow", "leader_line"),
    "freehand": ("brush_solid", "brush_marker", "brush_dashed", "brush_highlighter", "brush_dotted", "brush_arrow"),
}
_LINE_CAPS = ("none", "arrow", "open_arrow", "dot", "bar")
_SHAPE_COLOR = re.compile(r"#[A-Fa-f0-9]{6}")


def _validate_shape(item: dict[str, Any], layer_id: str, *, partial: bool = False) -> dict[str, Any]:
    """Validate full and sparse layers with the same rules, even before a base recipe is known."""
    def number(value: Any, low: float, high: float, label: str) -> float:
        if type(value) not in (int, float) or not low <= value <= high:
            raise ValueError(f"图形 {label} 必须在 {low} 至 {high} 之间")
        return float(value)

    def boolean(key: str, default: bool = False) -> bool:
        value = item.get(key, default)
        if type(value) is not bool:
            raise ValueError(f"图形 {key} 必须是布尔值")
        return value

    def color(value: Any) -> str:
        if not isinstance(value, str) or not _SHAPE_COLOR.fullmatch(value):
            raise ValueError("图形颜色必须是 #RRGGBB")
        return value.upper()

    def enum(key: str, default: str, choices: tuple[str, ...]) -> str:
        value = item.get(key, default)
        if not isinstance(value, str) or value not in choices:
            raise ValueError(f"图形 {key} 无效")
        return value

    inferred = next((key for key, variants in _SHAPE_VARIANTS.items() if item.get("variant") in variants), "shape")
    category = enum("category", inferred, tuple(_SHAPE_VARIANTS))
    variants = _SHAPE_VARIANTS[category]
    variant = enum("variant", variants[0], variants)
    closed = category == "shape"
    highlighter = variant == "brush_highlighter"
    gradient = item.get("fill_gradient", {})
    if not isinstance(gradient, dict):
        raise ValueError("渐变配置必须是对象")
    radii = item.get("corner_radii_pct")
    if radii is not None:
        if not isinstance(radii, list) or len(radii) != 4:
            raise ValueError("独立圆角需要四个数值")
        radii = [number(n, 0, 50, "圆角") for n in radii]
    start = {"arrow_both": "arrow", "dimension_arrow": "arrow", "dimension_bar": "bar", "leader_line": "dot"}
    end = {"arrow_end": "arrow", "arrow_both": "arrow", "arrow_open": "open_arrow", "brush_arrow": "arrow",
           "dimension_arrow": "arrow", "dimension_bar": "bar"}
    style = "dashed" if variant.endswith("_dashed") else "dotted" if variant.endswith("_dotted") else "solid"
    stroke = boolean("stroke_enabled", not closed)
    z = number(item.get("z_index", 500), -1000000, 1000000, "层级")
    if not z.is_integer():
        raise ValueError("图形层级必须是整数")
    layer: dict[str, Any] = {
        "id": layer_id, "z_index": int(z), "locked": boolean("locked"), "enabled": boolean("enabled", True),
        "category": category, "variant": variant, "anchor": enum("anchor", "center", tuple(ANCHOR_COORDS)),
        "lock_aspect": boolean("lock_aspect"), "flip_x": boolean("flip_x"), "flip_y": boolean("flip_y"),
        "fill_mode": enum("fill_mode", "solid" if closed else "none", ("solid", "gradient", "none", "cutout")),
        "fill_color": color(item.get("fill_color", "#00FF00")),
        "fill_gradient": {
            "start_color": color(gradient.get("start_color", "#FFE773")),
            "end_color": color(gradient.get("end_color", "#FF6038")),
            "angle_deg": number(gradient.get("angle_deg", 45), 0, 360, "渐变角度"),
        },
        "corner_radii_pct": radii,
        "stroke_enabled": stroke or not closed,
        "stroke_color": color(item.get("stroke_color", "#FFE238" if highlighter else "#21283B")),
        "stroke_style": enum("stroke_style", style, ("solid", "dashed", "dotted")),
        "start_cap": enum("start_cap", start.get(variant, "none"), _LINE_CAPS),
        "end_cap": enum("end_cap", end.get(variant, "none"), _LINE_CAPS),
        "shadow_enabled": boolean("shadow_enabled"), "shadow_color": color(item.get("shadow_color", "#000000")),
    }
    for key, default, low, high in (
        ("offset_x_pct", 0, -100, 100), ("offset_y_pct", 0, -100, 100),
        ("width_pct", 36, 1, 200), ("height_pct", 25, 1, 200), ("rotation", 0, -180, 180),
        ("opacity", 0.45 if highlighter else 1, 0, 1),
        ("corner_radius_pct", 18 if variant == "rounded_rect" else 0, 0, 50),
        ("stroke_width_pct", 3 if highlighter else 2 if variant == "brush_marker" else 0.6, 0.1, 20),
        ("shadow_opacity", 0.35, 0, 1), ("shadow_blur_pct", 1, 0, 5),
        ("shadow_offset_x_pct", 0, -10, 10), ("shadow_offset_y_pct", 1, -10, 10),
    ):
        layer[key] = number(item.get(key, default), low, high, key)
    if not closed and layer["fill_mode"] != "none":
        raise ValueError("直线、标注和自由曲线仅支持描边")
    if category == "callout" or any(key.startswith("callout_") for key in item):
        text = item.get("callout_text", "标注说明" if variant == "leader_line" else "50 cm")
        font_id = item.get("callout_font_id", "")
        if not isinstance(text, str) or len(text) > 80 or any(0xD800 <= ord(ch) <= 0xDFFF for ch in text):
            raise ValueError("标注文字须为不超过 80 个字符的字符串")
        if not isinstance(font_id, str) or (font_id and not _LAYER_ID_RE.fullmatch(font_id)):
            raise ValueError("标注字体 ID 无效")
        layer.update(
            callout_text=text, callout_font_id=font_id,
            callout_font_size_pct=number(item.get("callout_font_size_pct", 4), 1, 15, "标注字号"),
            callout_text_color=color(item.get("callout_text_color", "#21283B")),
        )
    if "points" in item or (category == "freehand" and not partial):
        points = item.get("points")
        if not isinstance(points, list) or not 2 <= len(points) <= MAX_FREEHAND_POINTS:
            raise ValueError(f"自由曲线需要 2 至 {MAX_FREEHAND_POINTS} 个点")
        for pt in points:
            if not isinstance(pt, list) or len(pt) != 2:
                raise ValueError("自由曲线点必须是 [x, y]")
        layer["points"] = [[number(n, 0, 1, "曲线坐标") for n in pt] for pt in points]
    return layer


def _validate_shapes(raw_shapes: Any) -> list[dict[str, Any]]:
    if not isinstance(raw_shapes, list) or len(raw_shapes) > MAX_SHAPES:
        raise ValueError(f"图形必须是数组，最多支持 {MAX_SHAPES} 个图层")
    shapes = []
    seen: set[str] = set()
    for index, item in enumerate(raw_shapes, start=1):
        if not isinstance(item, dict):
            raise ValueError(f"第 {index} 个图形必须是对象")
        layer_id = item.get("id", f"shape-{index}")
        if not isinstance(layer_id, str) or not _ASSET_ID_RE.fullmatch(layer_id) or layer_id in seen:
            raise ValueError("图形 ID 无效或重复")
        seen.add(layer_id)
        shapes.append(_validate_shape(item, layer_id))
    return shapes


def has_cutout(recipe: dict[str, Any]) -> bool:
    """Does this effective recipe require alpha even on an opaque input?"""
    return any(layer.get("enabled", True) and layer.get("opacity", 1.0) > 0
               and layer.get("category", "shape") == "shape" and layer.get("fill_mode") == "cutout"
               for layer in recipe.get("shapes", []))


def default_recipe() -> dict[str, Any]:
    """Return a clean canonical baseline Recipe JSON object."""
    return {
        "version": RECIPE_VERSION,
        "resize_crop": {
            "enabled": False,
            "mode": "original",
            "preset": "1280x720",
            "width": 1280,
            "height": 720,
            "percent": 100.0,
            "ratio": "1:1",
            "zoom_pct": 100.0,
            "image_pct": 100.0,
            "fit": "cover",
            "offset_x_pct": 0.0,
            "offset_y_pct": 0.0,
            "background_color": "#FFFFFF",
            "rotate": 0,
            "flip_horizontal": False,
            "flip_vertical": False,
        },
        "watermarks": [],
        "shapes": [],
        "texts": [],
        "compression": {
            "enabled": True,
            "mode": "target_kb",
            "strategy": "clarity",
            "target_kb": DEFAULT_TARGET_KB,
            "quality": 92,
            "output_format": "original",
        },
    }


def validate_recipe(raw: Any) -> dict[str, Any]:
    """Validate and normalize a Recipe JSON dict into canonical form."""
    if not isinstance(raw, dict):
        raise ValueError("配方必须是 JSON 对象")

    version = _as_int(raw.get("version"), RECIPE_VERSION, 1, 1, "配方版本")

    # 1. resize_crop
    rc_raw = raw.get("resize_crop")
    if rc_raw is None:
        rc_raw = {}
    if not isinstance(rc_raw, dict):
        raise ValueError("resize_crop 必须是对象")

    rc_enabled = _as_bool(rc_raw.get("enabled"), False)
    rc_mode = str(rc_raw.get("mode", "original")).strip().lower()
    if rc_mode not in {"preset", "custom", "ratio", "percent", "original"}:
        raise ValueError("resize_crop.mode 必须是 preset、custom、ratio、percent 或 original")
    preset = str(rc_raw.get("preset", "1280x720")).strip().lower()
    preset_w, preset_h = _parse_preset_size(preset)
    width = _as_int(rc_raw.get("width"), preset_w, MIN_OUTPUT_EDGE, MAX_OUTPUT_EDGE, "输出宽度")
    height = _as_int(rc_raw.get("height"), preset_h, MIN_OUTPUT_EDGE, MAX_OUTPUT_EDGE, "输出高度")
    if rc_enabled and rc_mode == "custom":
        _validate_canvas_dims(width, height)
    percent = _as_float(rc_raw.get("percent"), 100.0, 5.0, 400.0, "缩放百分比")
    fit = str(rc_raw.get("fit", "cover")).strip().lower()
    ratio = str(rc_raw.get("ratio", "1:1")).strip()
    if ratio not in CROP_RATIOS:
        raise ValueError("不支持的裁剪比例")
    if fit not in {"cover", "contain", "stretch"}:
        raise ValueError("resize_crop.fit 必须是 cover、contain 或 stretch")
    offset_x_pct = _as_float(rc_raw.get("offset_x_pct"), 0.0, -100.0, 100.0, "水平偏移")
    offset_y_pct = _as_float(rc_raw.get("offset_y_pct"), 0.0, -100.0, 100.0, "垂直偏移")
    background_color = _normalize_color(rc_raw.get("background_color"), "#FFFFFF", allow_transparent=True)
    rotate = _as_int(rc_raw.get("rotate"), 0, 0, 270, "旋转角度")
    if rotate not in {0, 90, 180, 270}:
        raise ValueError("rotate 仅支持 0、90、180 或 270 度")
    flip_h = _as_bool(rc_raw.get("flip_horizontal"), False)
    flip_v = _as_bool(rc_raw.get("flip_vertical"), False)

    resize_crop = {
        "enabled": rc_enabled,
        "mode": rc_mode,
        "preset": f"{preset_w}x{preset_h}",
        "width": width,
        "height": height,
        "percent": percent,
        "ratio": ratio,
        "zoom_pct": _as_float(rc_raw.get("zoom_pct"), 100.0, 100.0, 400.0, "裁剪放大"),
        "image_pct": _as_float(rc_raw.get("image_pct"), 100.0, 10.0, 100.0, "图片占比"),
        "fit": fit,
        "offset_x_pct": offset_x_pct,
        "offset_y_pct": offset_y_pct,
        "background_color": background_color,
        "composite_background": _as_bool(rc_raw.get("composite_background"), False),
        "rotate": rotate,
        "flip_horizontal": flip_h,
        "flip_vertical": flip_v,
    }

    # 2. watermarks
    wm_raw = raw.get("watermarks")
    if wm_raw is None:
        wm_raw = []
    if not isinstance(wm_raw, list):
        raise ValueError("watermarks 必须是数组")
    if len(wm_raw) > MAX_WATERMARKS:
        raise ValueError(f"水印图层最多支持 {MAX_WATERMARKS} 个")

    watermarks: list[dict[str, Any]] = []
    seen_wm_ids: set[str] = set()
    for idx, item in enumerate(wm_raw, start=1):
        if not isinstance(item, dict):
            raise ValueError(f"第 {idx} 个水印配置必须是对象")
        layer_id = str(item.get("id") or f"wm-{idx}").strip()
        if not _LAYER_ID_RE.fullmatch(layer_id) or layer_id in seen_wm_ids:
            raise ValueError(f"水印图层 ID 无效或重复：{layer_id}")
        seen_wm_ids.add(layer_id)
        source_type = str(item.get("source_type", "logo")).strip().lower()
        if source_type not in {"logo", "temp"}:
            raise ValueError("水印 source_type 必须是 logo 或 temp")
        logo_id = str(item.get("logo_id") or "").strip()
        asset_key = str(item.get("asset_key") or "").strip()
        if logo_id and not _ASSET_ID_RE.fullmatch(logo_id):
            raise ValueError(f"水印 logo_id 格式无效：{logo_id}")
        if asset_key and not _ASSET_ID_RE.fullmatch(asset_key):
            raise ValueError(f"水印 asset_key 格式无效：{asset_key}")
        mode = str(item.get("mode", "single")).strip().lower()
        if mode not in {"single", "tile"}:
            raise ValueError("水印 mode 必须是 single 或 tile")
        anchor = str(item.get("anchor", "bottom_right")).strip().lower()
        if anchor not in ANCHOR_COORDS:
            raise ValueError(f"水印锚点无效：{anchor}")
        scale_base = str(item.get("scale_base", "short_edge")).strip().lower()
        if scale_base not in {"short_edge", "width"}:
            raise ValueError("水印 scale_base 必须是 short_edge 或 width")
        watermarks.append({
            "id": layer_id,
            "z_index": _as_int(item.get("z_index"), 0, -1000000, 1000000, "水印层级"),
            "locked": _as_bool(item.get("locked"), False),
            "enabled": _as_bool(item.get("enabled"), True),
            "source_type": source_type,
            "logo_id": logo_id,
            "asset_key": asset_key,
            "mode": mode,
            "anchor": anchor,
            "offset_x_pct": _as_float(item.get("offset_x_pct"), -3.0, -100.0, 100.0, "水印水平偏移"),
            "offset_y_pct": _as_float(item.get("offset_y_pct"), -3.0, -100.0, 100.0, "水印垂直偏移"),
            "scale_pct": _as_float(item.get("scale_pct"), 18.0, 1.0, 200.0, "水印缩放比例"),
            **({"scale_y_pct": None if item["scale_y_pct"] is None else
                _as_float(item["scale_y_pct"], 18.0, 1.0, 200.0, "水印高度比例")}
               if "scale_y_pct" in item else {}),
            "scale_base": scale_base,
            "opacity": _as_float(item.get("opacity"), 0.85, 0.0, 1.0, "水印透明度"),
            "rotation": _as_float(item.get("rotation"), 0.0, -360.0, 360.0, "水印旋转角度"),
            "tile_stagger_pct": _as_float(item.get("tile_stagger_pct"), 50.0, 0.0, 100.0, "交错比例"),
            "tile_angle": _as_float(item.get("tile_angle"), -30.0, -180.0, 180.0, "平铺角度"),
            "tile_spacing_pct": _as_float(item.get("tile_spacing_pct"), 22.0, 2.0, 100.0, "平铺间距"),
        })

    # 3. texts
    txt_raw = raw.get("texts")
    if txt_raw is None:
        txt_raw = []
    if not isinstance(txt_raw, list):
        raise ValueError("texts 必须是数组")
    if len(txt_raw) > MAX_TEXTS:
        raise ValueError(f"文字图层最多支持 {MAX_TEXTS} 个")

    texts: list[dict[str, Any]] = []
    seen_txt_ids: set[str] = set()
    for idx, item in enumerate(txt_raw, start=1):
        if not isinstance(item, dict):
            raise ValueError(f"第 {idx} 个文字配置必须是对象")
        layer_id = str(item.get("id") or f"txt-{idx}").strip()
        if not _LAYER_ID_RE.fullmatch(layer_id) or layer_id in seen_txt_ids:
            raise ValueError(f"文字图层 ID 无效或重复：{layer_id}")
        seen_txt_ids.add(layer_id)
        content = item.get("content", "")
        if not isinstance(content, str) or len(content) > 500:
            raise ValueError("文字内容须为不超过 500 字符的字符串")
        font_id = str(item.get("font_id") or "").strip()
        font_size_base = str(item.get("font_size_base", "short_edge")).strip().lower()
        if font_size_base not in {"short_edge", "width"}:
            raise ValueError("文字 font_size_base 必须是 short_edge 或 width")
        align = str(item.get("align", "center")).strip().lower()
        if align not in {"left", "center", "right"}:
            raise ValueError("文字对齐方式必须是 left、center 或 right")
        anchor = str(item.get("anchor", "bottom_center")).strip().lower()
        if anchor not in ANCHOR_COORDS:
            raise ValueError(f"文字锚点无效：{anchor}")
        overflow_mode = str(item.get("overflow_mode", "wrap")).strip().lower()
        if overflow_mode not in {"wrap", "shrink"}:
            raise ValueError("文字 overflow_mode 必须是 wrap 或 shrink")
        texts.append({
            "id": layer_id,
            "z_index": _as_int(item.get("z_index"), 1000, -1000000, 1000000, "文字层级"),
            "locked": _as_bool(item.get("locked"), False),
            "enabled": _as_bool(item.get("enabled"), True),
            "content": content,
            "font_id": font_id,
            "font_size_pct": _as_float(item.get("font_size_pct"), 4.2, 0.8, 30.0, "字号比例"),
            "font_size_base": font_size_base,
            "color": _normalize_color(item.get("color"), "#FFFFFF"),
            "opacity": _as_float(item.get("opacity"), 1.0, 0.0, 1.0, "文字透明度"),
            "rotation": _as_float(item.get("rotation"), 0.0, -180.0, 180.0, "文字旋转角度"),
            "stroke_enabled": _as_bool(item.get("stroke_enabled"), False),
            "stroke_color": _normalize_color(item.get("stroke_color"), "#000000"),
            "stroke_width_pct": _as_float(item.get("stroke_width_pct"), 0.25, 0.0, 3.0, "描边宽度"),
            "shadow_enabled": _as_bool(item.get("shadow_enabled"), False),
            "shadow_color": _normalize_color(item.get("shadow_color"), "#000000"),
            "shadow_opacity": _as_float(item.get("shadow_opacity"), 0.45, 0.0, 1.0, "阴影透明度"),
            "shadow_offset_x_pct": _as_float(item.get("shadow_offset_x_pct"), 0.2, -5.0, 5.0, "阴影水平偏移"),
            "shadow_offset_y_pct": _as_float(item.get("shadow_offset_y_pct"), 0.25, -5.0, 5.0, "阴影垂直偏移"),
            "shadow_blur_pct": _as_float(item.get("shadow_blur_pct"), 0.3, 0.0, 3.0, "阴影模糊半径"),
            "bg_enabled": _as_bool(item.get("bg_enabled"), False),
            "bg_color": _normalize_color(item.get("bg_color"), "#000000"),
            "bg_opacity": _as_float(item.get("bg_opacity"), 0.55, 0.0, 1.0, "背景框透明度"),
            "bg_padding_x_pct": _as_float(item.get("bg_padding_x_pct"), 1.8, 0.0, 15.0, "背景框水平内边距"),
            "bg_padding_y_pct": _as_float(item.get("bg_padding_y_pct"), 0.9, 0.0, 15.0, "背景框垂直内边距"),
            "bg_radius_pct": _as_float(item.get("bg_radius_pct"), 1.0, 0.0, 15.0, "背景框圆角"),
            "align": align,
            "anchor": anchor,
            "offset_x_pct": _as_float(item.get("offset_x_pct"), 0.0, -100.0, 100.0, "文字水平偏移"),
            "offset_y_pct": _as_float(item.get("offset_y_pct"), -5.0, -100.0, 100.0, "文字垂直偏移"),
            "max_width_pct": _as_float(item.get("max_width_pct"), 84.0, 10.0, 100.0, "最大宽度比例"),
            "overflow_mode": overflow_mode,
            "tile_enabled": _as_bool(item.get("tile_enabled"), False),
            "tile_spacing_pct": _as_float(item.get("tile_spacing_pct"), 12.0, 2.0, 100.0, "平铺间距"),
            "tile_stagger_pct": _as_float(item.get("tile_stagger_pct"), 50.0, 0.0, 100.0, "交错比例"),
            "line_height": _as_float(item.get("line_height"), 1.3, 1.0, 2.5, "行高倍数"),
        })

        for key, label in (("stretch_x", "横向拉伸"), ("stretch_y", "纵向拉伸")):
            if key in item:
                if item[key] is None:
                    raise ValueError(f"{label} 必须是有效数字")
                texts[-1][key] = _as_float(item[key], 1.0, 0.4, 2.5, label)

        # Existing recipes use a percentage of the short edge. New strokes scale
        # with the font, with an outer radius of 0.4% em per slider step.
        if "stroke_size" in item:
            texts[-1]["stroke_size"] = _as_float(item["stroke_size"], 5.0, 0, 100, "描边粗细")

    shapes = _validate_shapes(raw.get("shapes", []))
    if any(s["id"] in seen_txt_ids or s["id"] in seen_wm_ids for s in shapes):
        raise ValueError("图形 ID 与现有文字或水印图层重复")
    # 4. compression
    comp_raw = raw.get("compression")
    if comp_raw is None:
        comp_raw = {}
    if not isinstance(comp_raw, dict):
        raise ValueError("compression 必须是对象")
    comp_mode = str(comp_raw.get("mode", "target_kb")).strip().lower()
    if comp_mode not in {"target_kb", "quality"}:
        raise ValueError("compression.mode 必须是 target_kb 或 quality")
    enabled = _as_bool(comp_raw.get("enabled"), True)
    auto_format = enabled or has_cutout({"shapes": shapes})
    output_format = str(comp_raw.get("output_format", "original" if auto_format else "jpeg")).strip().lower()
    if output_format == "jpg":
        output_format = "jpeg"
    if output_format != "original" and output_format not in EXTENSIONS:
        raise ValueError("compression.output_format 必须是 jpeg、png、webp 或 original")
    # v1 quality is a quality ceiling, never an exemption from the byte limit.
    quality = _as_int(comp_raw.get("quality"), 92, 50, 100, "压缩质量")
    legacy = "compact" if comp_mode == "quality" and quality <= 80 else "clarity"
    strategy = comp_raw.get("strategy", legacy)
    if strategy not in ("clarity", "compact"):
        raise ValueError("compression.strategy 必须是 clarity 或 compact")
    compression = {
        "enabled": enabled,
        "mode": comp_mode,
        "strategy": strategy,
        "preserve_format": _as_bool(comp_raw.get("preserve_format"), False),
        "target_kb": parse_target_kb(comp_raw),
        "quality": quality,
        "output_format": output_format,
    }

    return {
        "version": version,
        "resize_crop": resize_crop,
        "watermarks": watermarks,
        "shapes": shapes,
        "texts": texts,
        "compression": compression,
    }


def validate_override(raw: Any) -> dict[str, Any]:
    """Validate sparse per-image output, transform and layer settings."""
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValueError("单图覆盖参数必须是 JSON 对象")

    result: dict[str, Any] = {}

    comp = raw.get("compression")
    if comp is not None:
        normalized = validate_recipe({"compression": comp})["compression"]
        fields = {k: normalized[k] for k in comp if k in normalized}
        if "target_mb" in comp:
            fields["target_kb"] = normalized["target_kb"]
        if fields:
            result["compression"] = fields

    rc = raw.get("resize_crop")
    if rc is not None:
        if not isinstance(rc, dict):
            raise ValueError("覆盖参数 resize_crop 必须是对象")
        normalized = validate_recipe({"resize_crop": rc})["resize_crop"]
        allowed_rc = {k: normalized[k] for k in rc if k in normalized}
        if allowed_rc:
            result["resize_crop"] = allowed_rc

    # New layers local to one image live only in its override. Keep patches
    # sparse, and use the same limits and asset ID checks as the shared recipe.
    for kind, limit, label in (("watermarks", MAX_WATERMARKS, "水印"), ("shapes", MAX_SHAPES, "图形"),
                               ("texts", MAX_TEXTS, "文字")):
        items = raw.get(kind)
        if items is None:
            continue
        if not isinstance(items, dict) or len(items) > limit:
            raise ValueError(f"覆盖参数 {kind} 必须是以图层 ID 为键的对象，最多 {limit} 项")
        cleaned = {}
        for layer_id, patch in items.items():
            id_pattern = _ASSET_ID_RE if kind == "shapes" else _LAYER_ID_RE
            if not isinstance(layer_id, str) or not id_pattern.fullmatch(layer_id) or not isinstance(patch, dict):
                raise ValueError(f"{label}覆盖项格式不正确")
            if kind == "shapes":
                if any(type(patch.get(k, False)) is not bool for k in ("added", "_deleted")):
                    raise ValueError("图形新增与删除标记必须是布尔值")
                layer = _validate_shape(patch, layer_id, partial=not patch.get("added"))
            else:
                layer = validate_recipe({kind: [{**patch, "id": layer_id}]})[kind][0]
            fields = {k: layer[k] for k in patch if k != "id" and k in layer}
            if patch.get("added") is True:
                fields["added"] = True
            if kind == "shapes" and patch.get("_deleted"):
                fields["_deleted"] = True
            if fields:
                cleaned[layer_id] = fields
        if cleaned:
            result[kind] = cleaned
    return result


def merge_recipe_override(recipe: dict[str, Any], override: dict[str, Any] | None) -> dict[str, Any]:
    """Return a deep-merged canonical recipe applying a per-image override."""
    merged = copy.deepcopy(validate_recipe(recipe))
    if not override:
        return merged
    clean_override = validate_override(override)
    if "compression" in clean_override:
        merged["compression"].update(clean_override["compression"])
    if "resize_crop" in clean_override:
        merged["resize_crop"].update(clean_override["resize_crop"])
    for kind in ("watermarks", "shapes", "texts"):
        patches = clean_override.get(kind, {})
        if kind == "shapes":
            merged[kind] = [layer for layer in merged[kind] if not patches.get(layer["id"], {}).get("_deleted")]
        for layer in merged[kind]:
            if layer["id"] in patches:
                layer.update(patches[layer["id"]])
        for layer_id, patch in patches.items():
            if patch.get("added") and not patch.get("_deleted"):
                merged[kind].append({**patch, "id": layer_id})
    # A sparse local cutout can be the first layer requiring alpha. Do not
    # mistake the legacy uncompressed default for an explicit JPEG request.
    if ("output_format" not in (recipe.get("compression") or {})
            and "output_format" not in clean_override.get("compression", {}) and has_cutout(merged)):
        merged["compression"]["output_format"] = "original"
    # Extra layers and changes to size mode must satisfy the combined limits.
    return validate_recipe(merged)


def _convert_to_srgb_rgba(image: Image.Image, icc_profile: bytes | None) -> Image.Image:
    """Normalize wide-gamut ICC images (e.g. Display P3 / Adobe RGB / CMYK) into sRGB RGBA.

    Preserves transparency for RGBA, LA, PA, and palette ``P`` images with ``tRNS`` chunks.
    """
    if not icc_profile:
        return image.convert("RGBA")
    try:
        src_profile = ImageCms.ImageCmsProfile(io.BytesIO(icc_profile))
        has_alpha = (
            "A" in image.getbands()
            or image.mode in {"RGBA", "LA", "PA"}
            or "transparency" in image.info
        )
        if has_alpha:
            rgba_src = image.convert("RGBA")
            alpha = rgba_src.getchannel("A")
            rgb_srgb = ImageCms.profileToProfile(
                rgba_src.convert("RGB"), src_profile, _SRGB_PROFILE, outputMode="RGB"
            )
            out = rgb_srgb.convert("RGBA")
            out.putalpha(alpha)
            return out
        work = image if image.mode in {"RGB", "CMYK", "LAB"} else image.convert("RGB")
        rgb_srgb = ImageCms.profileToProfile(work, src_profile, _SRGB_PROFILE, outputMode="RGB")
        return rgb_srgb.convert("RGBA")
    except Exception:
        return image.convert("RGBA")


def _open_studio_source(source: str | Path | bytes) -> tuple[Image.Image, str, bool, bool]:
    """Open an image safely with anti-bomb checks, EXIF orientation fix, and ICC->sRGB normalization."""
    # Ensure HEIF / AVIF openers are registered once per process.
    image_capabilities()
    stream: Any = io.BytesIO(source) if isinstance(source, (bytes, bytearray)) else Path(source)
    try:
        with Image.open(stream) as opened:
            pixels = int(opened.width) * int(opened.height)
            if pixels <= 0 or pixels > MAX_STUDIO_INPUT_PIXELS:
                raise ValueError(f"输入图片像素数不能超过 {MAX_STUDIO_INPUT_PIXELS // 10000} 万")
            source_format = (opened.format or "JPEG").upper()
            had_alpha = "A" in opened.getbands() or "transparency" in opened.info
            icc_profile = opened.info.get("icc_profile")
            transposed = ImageOps.exif_transpose(opened)
            if transposed is None:
                transposed = opened.copy()
            if not icc_profile:
                icc_profile = transposed.info.get("icc_profile")
            # Re-verify pixel budget after transpose (defensive).
            if transposed.width * transposed.height > MAX_STUDIO_INPUT_PIXELS:
                raise ValueError(f"输入图片像素数不能超过 {MAX_STUDIO_INPUT_PIXELS // 10000} 万")
            rgba = _convert_to_srgb_rgba(transposed, icc_profile)
            if transposed is not opened:
                transposed.close()
            can_reuse = (not icc_profile and not getattr(opened, "is_animated", False)
                         and opened.getexif().get(274, 1) == 1)
            return rgba, source_format, had_alpha, can_reuse
    except ValueError:
        raise
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError) as exc:
        raise ValueError("无法解码输入图片，文件可能已损坏或格式不受支持") from exc


def _has_transparency(image: Image.Image) -> bool:
    if "A" not in image.getbands():
        return False
    return image.getchannel("A").getextrema()[0] < 255


def _apply_geometry(image: Image.Image, rc: dict[str, Any]) -> Image.Image:
    """Apply flip, 90-degree clockwise rotation, and high-quality LANCZOS resize/crop."""
    working = image
    if rc["flip_horizontal"]:
        working = working.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
    if rc["flip_vertical"]:
        working = working.transpose(Image.Transpose.FLIP_TOP_BOTTOM)
    rot = int(rc["rotate"]) % 360
    if rot == 90:
        working = working.transpose(Image.Transpose.ROTATE_270)
    elif rot == 180:
        working = working.transpose(Image.Transpose.ROTATE_180)
    elif rot == 270:
        working = working.transpose(Image.Transpose.ROTATE_90)

    if not rc["enabled"] or rc["mode"] == "original":
        return working

    src_w, src_h = working.size
    mode = rc["mode"]
    if mode == "preset":
        target_w, target_h = _parse_preset_size(rc["preset"])
    elif mode == "custom":
        target_w, target_h = int(rc["width"]), int(rc["height"])
    elif mode == "ratio":
        target_w, target_h = _ratio_dimensions(src_w, src_h, rc["ratio"])
    else:  # percent
        factor = float(rc["percent"]) / 100.0
        target_w = max(MIN_OUTPUT_EDGE, _round_px(src_w * factor))
        target_h = max(MIN_OUTPUT_EDGE, _round_px(src_h * factor))
    _validate_canvas_dims(target_w, target_h)

    zoom = float(rc.get("zoom_pct", 100)) / 100 if mode != "percent" else 1.0
    image_fraction = float(rc.get("image_pct", 100)) / 100 if mode != "percent" else 1.0
    fit = rc["fit"]
    if working.size == (target_w, target_h) and (mode == "percent" or (fit == "cover" and zoom == 1)):
        return working
    if fit == "stretch":
        return working.resize((target_w, target_h), Image.Resampling.LANCZOS)

    has_alpha = _has_transparency(working)
    if fit == "cover":
        # Crop in source coordinates directly via Pillow's subpixel ``box`` parameter so
        # we never allocate an oversized intermediate scaled buffer before cropping, while
        # aligning integer crop offsets 1:1 with frontend `computeImagePlacement` (e.g. 65x64 -> 64x64).
        scale = max(target_w / src_w, target_h / src_h) * zoom
        scaled_w = max(target_w, _round_px(src_w * scale))
        scaled_h = max(target_h, _round_px(src_h * scale))
        max_crop_x = max(0, scaled_w - target_w)
        max_crop_y = max(0, scaled_h - target_h)
        focal_x = 0.5 + _clamp(float(rc["offset_x_pct"]), -100.0, 100.0) / 200.0
        focal_y = 0.5 + _clamp(float(rc["offset_y_pct"]), -100.0, 100.0) / 200.0
        crop_left = max(0, min(max_crop_x, _round_px(max_crop_x * focal_x)))
        crop_top = max(0, min(max_crop_y, _round_px(max_crop_y * focal_y)))
        src_x0 = _clamp(crop_left / scale, 0.0, float(src_w))
        src_y0 = _clamp(crop_top / scale, 0.0, float(src_h))
        src_x1 = _clamp((crop_left + target_w) / scale, src_x0 + 1e-3, float(src_w))
        src_y1 = _clamp((crop_top + target_h) / scale, src_y0 + 1e-3, float(src_h))
        crop_box = (src_x0, src_y0, src_x1, src_y1)
        resized = working.resize((target_w, target_h), Image.Resampling.LANCZOS, box=crop_box)
        if scale < 0.98 and not has_alpha:
            rgb_sharp = resized.convert("RGB").filter(ImageFilter.UnsharpMask(radius=0.45, percent=105, threshold=3))
            resized = rgb_sharp.convert("RGBA")
        if rc.get("composite_background") and rc["background_color"] != "transparent":
            bg_canvas = Image.new("RGBA", (target_w, target_h), (*_hex_to_rgb(rc["background_color"]), 255))
            bg_canvas.alpha_composite(resized)
            return bg_canvas
        return resized

    # fit == "contain"
    scale = min(target_w / src_w, target_h / src_h) * image_fraction
    scaled_w = max(1, _round_px(src_w * scale))
    scaled_h = max(1, _round_px(src_h * scale))
    resized = working.resize((scaled_w, scaled_h), Image.Resampling.LANCZOS)
    if scale < 0.98 and not has_alpha:
        rgb_sharp = resized.convert("RGB").filter(ImageFilter.UnsharpMask(radius=0.45, percent=105, threshold=3))
        resized = rgb_sharp.convert("RGBA")

    bg_color = rc["background_color"]
    if bg_color == "transparent":
        fill = (0, 0, 0, 0)
    else:
        fill = (*_hex_to_rgb(bg_color), 255)
    canvas = Image.new("RGBA", (target_w, target_h), fill)
    slack_x = target_w - scaled_w
    slack_y = target_h - scaled_h
    left = _round_px(slack_x * (0.5 + _clamp(float(rc["offset_x_pct"]), -100.0, 100.0) / 200.0))
    top = _round_px(slack_y * (0.5 + _clamp(float(rc["offset_y_pct"]), -100.0, 100.0) / 200.0))
    left = max(0, min(slack_x, left))
    top = max(0, min(slack_y, top))
    canvas.alpha_composite(resized, (left, top))
    return canvas


def compute_rotated_bounds(w: int, h: int, clockwise_degrees: float) -> tuple[int, int]:
    """Canonical rotated bounding box formula shared 1:1 with frontend `computeRotatedBounds`."""
    angle = float(clockwise_degrees) % 360.0
    if abs(angle) < 1e-3 or abs(angle - 360.0) < 1e-3 or abs(angle - 180.0) < 1e-3:
        return max(1, int(w)), max(1, int(h))
    if abs(angle - 90.0) < 1e-3 or abs(angle - 270.0) < 1e-3:
        return max(1, int(h)), max(1, int(w))
    rad = math.radians(angle)
    c = abs(math.cos(rad))
    s = abs(math.sin(rad))
    return max(1, _round_px(w * c + h * s)), max(1, _round_px(w * s + h * c))


def _fit_centered_rgba(image: Image.Image, target_w: int, target_h: int) -> Image.Image:
    """Center-crop or center-pad an RGBA stamp to exact ``(target_w, target_h)`` without scaling."""
    if image.size == (target_w, target_h):
        return image
    out = Image.new("RGBA", (target_w, target_h), (0, 0, 0, 0))
    src_x = max(0, (image.width - target_w) // 2)
    src_y = max(0, (image.height - target_h) // 2)
    dst_x = max(0, (target_w - image.width) // 2)
    dst_y = max(0, (target_h - image.height) // 2)
    copy_w = min(image.width - src_x, target_w - dst_x)
    copy_h = min(image.height - src_y, target_h - dst_y)
    if copy_w > 0 and copy_h > 0:
        region = image.crop((src_x, src_y, src_x + copy_w, src_y + copy_h))
        out.paste(region, (dst_x, dst_y))
    return out


def _rotate_rgba_hq(
    image: Image.Image, clockwise_degrees: float, target_size: tuple[int, int] | None = None,
) -> Image.Image:
    """High-quality RGBA rotation without dark fringes.

    Exact multiples of 90 degrees use lossless transpose; arbitrary angles use
    2x LANCZOS supersampling + BICUBIC expand rotation + LANCZOS downscale and
    exact centered fitting to ``compute_rotated_bounds`` so backend and frontend
    tiling step sizes match to the exact pixel.
    """
    angle = float(clockwise_degrees) % 360.0
    w, h = target_size or image.size
    if min(angle % 90, 90 - angle % 90) < 1e-3 and (w, h) != image.size:
        image = image.resize((w, h), Image.Resampling.LANCZOS)
    if abs(angle) < 1e-3 or abs(angle - 360.0) < 1e-3:
        return image
    if abs(angle - 90.0) < 1e-3:
        return image.transpose(Image.Transpose.ROTATE_270)
    if abs(angle - 180.0) < 1e-3:
        return image.transpose(Image.Transpose.ROTATE_180)
    if abs(angle - 270.0) < 1e-3:
        return image.transpose(Image.Transpose.ROTATE_90)

    expected_w, expected_h = compute_rotated_bounds(w, h, angle)
    # Cap supersampling on very large stamps to protect RAM.
    ss = 2 if max(w, h) <= 1200 else 1
    # Go directly from the original to the rotation buffer to preserve thin strokes.
    size = (w * ss, h * ss)
    working = image.resize(size, Image.Resampling.LANCZOS) if image.size != size else image
    rotated = working.rotate(-angle, resample=Image.Resampling.BICUBIC, expand=True)
    if ss > 1:
        out_w = max(1, _round_px(rotated.width / ss))
        out_h = max(1, _round_px(rotated.height / ss))
        rotated = rotated.resize((out_w, out_h), Image.Resampling.LANCZOS)
    return _fit_centered_rgba(rotated, expected_w, expected_h)


def _scale_alpha(image: Image.Image, opacity: float, maximum: int = 255) -> Image.Image:
    opacity = _clamp(float(opacity), 0.0, 1.0)
    if opacity == 1.0 and maximum == 255:
        return image
    result = image.copy()
    alpha = result.getchannel("A").point(lambda a: _round_px(min(a, maximum) * opacity))
    result.putalpha(alpha)
    return result


def compute_anchor_position(
    canvas_w: int,
    canvas_h: int,
    elem_w: int,
    elem_h: int,
    anchor: str,
    offset_x_pct: float,
    offset_y_pct: float,
) -> tuple[int, int]:
    """Nine-grid anchor formula shared 1:1 with the frontend canvas preview."""
    ax, ay = ANCHOR_COORDS[anchor]
    x = _round_px(ax * (canvas_w - elem_w) + (float(offset_x_pct) / 100.0) * canvas_w)
    y = _round_px(ay * (canvas_h - elem_h) + (float(offset_y_pct) / 100.0) * canvas_h)
    return x, y


def _composite_clipped(canvas: Image.Image, layer: Image.Image, x: int, y: int) -> None:
    """Alpha-composite ``layer`` onto ``canvas`` at ``(x, y)``, safely clipping edges."""
    cw, ch = canvas.size
    lw, lh = layer.size
    src_left = max(0, -x)
    src_top = max(0, -y)
    dst_left = max(0, x)
    dst_top = max(0, y)
    vis_w = min(lw - src_left, cw - dst_left)
    vis_h = min(lh - src_top, ch - dst_top)
    if vis_w <= 0 or vis_h <= 0:
        return
    if src_left == 0 and src_top == 0 and vis_w == lw and vis_h == lh:
        canvas.alpha_composite(layer, (dst_left, dst_top))
    else:
        cropped = layer.crop((src_left, src_top, src_left + vis_w, src_top + vis_h))
        canvas.alpha_composite(cropped, (dst_left, dst_top))


def _tile_stamp(canvas: Image.Image, stamp: Image.Image, layer: dict[str, Any]) -> None:
    # Stamps never overlap. Composite directly, without another full-size canvas.
    gap = max(8, _round_px(min(canvas.size) * float(layer["tile_spacing_pct"]) / 100))
    step_x, step_y = stamp.width + gap, stamp.height + gap
    shift = math.floor(step_x * float(layer.get("tile_stagger_pct", 50)) / 100)
    for row, y in enumerate(range(-(stamp.height // 2), canvas.height, step_y)):
        start = -(stamp.width // 2) - (shift if row % 2 else 0)
        for x in range(start, canvas.width, step_x):
            _composite_clipped(canvas, stamp, x, y)


def _check_layer_bounds(
    name: str, x: int, y: int, width: int, height: int,
    canvas: Image.Image, warnings: list[str] | None,
) -> None:
    """Allow deliberate bleed, but never silently omit a single layer."""
    if x >= canvas.width or y >= canvas.height or x + width <= 0 or y + height <= 0:
        raise ValueError(f"{name}位于画布外，请调整位置或隐藏该图层")
    if warnings is not None and (x < 0 or y < 0 or x + width > canvas.width or y + height > canvas.height):
        message = f"{name}部分超出画布，边缘可能被裁切，请检查位置。"
        if message not in warnings:
            warnings.append(message)


def _watermark_size(base_len: int, width: int, height: int, wm: dict[str, Any]) -> tuple[int, int]:
    """Use the same capped footprint for admission and the actual RGBA resize."""
    target_w = max(4, _round_px(base_len * float(wm.get("scale_pct", 18.0)) / 100.0))
    scale_y = wm.get("scale_y_pct")
    target_h = max(4, _round_px(height * (target_w / max(1, width)) if scale_y is None
                                else base_len * float(scale_y) / 100.0))
    if max(target_w, target_h) > MAX_OUTPUT_EDGE:
        ratio = MAX_OUTPUT_EDGE / max(target_w, target_h)
        target_w = max(4, _round_px(target_w * ratio))
        target_h = max(4, _round_px(target_h * ratio))
    return target_w, target_h


def _apply_watermarks(
    canvas: Image.Image,
    watermarks: list[dict[str, Any]],
    logo_paths: dict[str, str],
    temp_assets: dict[str, str],
    warnings: list[str] | None = None,
) -> bool:
    enlarged = False
    cw, ch = canvas.size
    short_edge = min(cw, ch)
    for wm in watermarks:
        check_cancelled()
        if not wm.get("enabled", True) or float(wm.get("opacity", 1.0)) <= 0.001:
            continue
        if wm["source_type"] == "logo":
            path_str = logo_paths.get(wm["logo_id"])
            if not path_str:
                raise ValueError(f"水印 Logo 不存在或已被删除：{wm['logo_id']}")
        else:
            path_str = temp_assets.get(wm["asset_key"])
            if not path_str:
                raise ValueError(f"临时水印图片不存在：{wm['asset_key']}")

        logo, _, _, _ = _open_studio_source(path_str)
        base_len = short_edge if wm["scale_base"] == "short_edge" else cw
        target_w, target_h = _watermark_size(base_len, logo.width, logo.height, wm)
        enlarged |= target_w > logo.width * 1.2 or target_h > logo.height * 1.2
        angle = float(wm["rotation"] if wm["mode"] == "single" else wm["tile_angle"])
        maximum = logo.getextrema()[3][1]
        stamp = _rotate_rgba_hq(logo, angle, (target_w, target_h))
        # Apply opacity once after filtering, which can overshoot at edges.
        stamp = _scale_alpha(stamp, float(wm["opacity"]), maximum)

        if wm["mode"] == "single":
            x, y = compute_anchor_position(
                cw, ch, stamp.width, stamp.height,
                wm["anchor"], float(wm["offset_x_pct"]), float(wm["offset_y_pct"]),
            )
            visible_bbox = stamp.getchannel("A").getbbox()
            if visible_bbox is not None:
                bx0, by0, bx1, by1 = visible_bbox
                _check_layer_bounds("图片水印", x + bx0, y + by0, bx1 - bx0, by1 - by0, canvas, warnings)
            else:
                _check_layer_bounds("图片水印", x, y, stamp.width, stamp.height, canvas, warnings)
            _composite_clipped(canvas, stamp, x, y)
        else:
            _tile_stamp(canvas, stamp, wm)
        del stamp, logo
    return enlarged


def _load_font(
    font_path: str | None,
    size_px: int,
    weight: int = 400,
    *,
    allow_default: bool = True,
) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    size_px = max(6, int(_round_px(size_px)))
    if font_path and Path(font_path).is_file():
        try:
            font = ImageFont.truetype(str(font_path), size=size_px)
            try:
                axes = font.get_variation_axes()
                if axes:
                    coords: list[float] = []
                    for axis in axes:
                        axis_name = axis.get("name", b"")
                        if isinstance(axis_name, bytes):
                            axis_name = axis_name.decode("ascii", errors="ignore")
                        if axis_name.lower() == "weight":
                            coords.append(_clamp(float(weight), float(axis["minimum"]), float(axis["maximum"])))
                        else:
                            coords.append(float(axis["default"]))
                    font.set_variation_by_axes(coords)
            except Exception:
                # Static fonts raise OSError/ValueError on get_variation_axes.
                pass
            return font
        except OSError:
            if not allow_default:
                raise
    elif not allow_default:
        raise OSError("Font file not found")
    try:
        return ImageFont.load_default(size=size_px)
    except TypeError:
        return ImageFont.load_default()


def _measure_text_width(draw: ImageDraw.ImageDraw, text: str, font: Any, stroke_width: int = 0) -> int:
    if not text:
        return 0
    bbox = draw.textbbox((0, 0), text, font=font, stroke_width=stroke_width)
    return max(0, int(math.ceil(bbox[2] - bbox[0])))


def _wrap_paragraph(
    draw: ImageDraw.ImageDraw,
    paragraph: str,
    font: Any,
    max_width: int,
    stroke_width: int = 0,
) -> list[str]:
    """CJK-aware and word-aware wrapping so lines fit cleanly inside ``max_width``."""
    if not paragraph:
        return [""]
    if _measure_text_width(draw, paragraph, font, stroke_width) <= max_width:
        return [paragraph]

    # Tokenize into ASCII words/spaces and individual CJK/punctuation characters.
    tokens = re.findall(r"[A-Za-z0-9_@#%¥$.,:;!?+-]+|\s+|.", paragraph)
    lines: list[str] = []
    current = ""
    for token in tokens:
        candidate = current + token
        if _measure_text_width(draw, candidate.rstrip(), font, stroke_width) <= max_width:
            current = candidate
            continue
        if current.strip():
            lines.append(current.rstrip())
        token_clean = token.lstrip() if current else token
        if not token_clean:
            current = ""
            continue
        if _measure_text_width(draw, token_clean, font, stroke_width) <= max_width:
            current = token_clean
        else:
            # Break a single overly long token (even as the first word on a line) character-by-character.
            piece = ""
            for ch in token_clean:
                if piece and _measure_text_width(draw, piece + ch, font, stroke_width) > max_width:
                    lines.append(piece)
                    piece = ch
                else:
                    piece += ch
            current = piece
    if current or not lines:
        lines.append(current.rstrip())
    return lines


def _layout_text_lines(
    content: str,
    font_path: str | None,
    font_weight: int,
    base_font_px: int,
    inner_max_w: int,
    overflow_mode: str,
    stroke_px: float,
    ss: int,
) -> tuple[Any, list[str], int, int]:
    """Resolve final font, wrapped/shrunk lines, scaled font size, and stroke width."""
    scratch = Image.new("RGBA", (8, 8), (0, 0, 0, 0))
    draw = ImageDraw.Draw(scratch)
    paragraphs = content.split("\n")
    min_px = max(10, _round_px(base_font_px * 0.35))

    def stroke_for(size: int) -> int:
        return max(1, _round_px(stroke_px * ss * size / base_font_px)) if stroke_px > 0 else 0

    if overflow_mode == "shrink":
        font_px = base_font_px
        while True:
            s_stroke = stroke_for(font_px)
            font = _load_font(font_path, font_px * ss, font_weight)
            widest = max((_measure_text_width(draw, line, font, s_stroke) for line in paragraphs), default=0)
            if widest <= inner_max_w * ss:
                return font, paragraphs, font_px, s_stroke
            if font_px <= min_px:
                # Pillow allocates a glyph mask for the entire line, even when clipped.
                lines = [ln for para in paragraphs for ln in _wrap_paragraph(
                    draw, para, font, inner_max_w * ss, s_stroke
                )]
                return font, lines, font_px, s_stroke
            ratio = (inner_max_w * ss) / max(1, widest)
            next_px = max(min_px, min(font_px - 1, math.floor(font_px * ratio)))
            font_px = next_px

    # overflow_mode == "wrap"
    font_px = base_font_px
    while True:
        s_stroke = stroke_for(font_px)
        font = _load_font(font_path, font_px * ss, font_weight)
        lines: list[str] = []
        for para in paragraphs:
            lines.extend(_wrap_paragraph(draw, para, font, inner_max_w * ss, s_stroke))
        widest = max((_measure_text_width(draw, line, font, s_stroke) for line in lines), default=0)
        if widest <= inner_max_w * ss or font_px <= min_px:
            return font, lines, font_px, s_stroke
        font_px = max(min_px, font_px - max(1, _round_px(font_px * 0.1)))


@lru_cache(maxsize=64)
def render_font_sample(path: str, weight: int, supports_cjk: bool, revision: str) -> bytes:
    """Cache only small, fixed exemplars. A changed file revision invalidates the cache."""
    text = "新品上市" if supports_cjk else "Aa 123"
    font = _load_font(path, 58, weight, allow_default=False)
    with Image.new("RGBA", (268, 80)) as sample:
        draw = ImageDraw.Draw(sample)
        left, top, right, bottom = draw.textbbox((0, 0), text, font=font)
        xy = ((sample.width - left - right) // 2, (sample.height - top - bottom) // 2)
        draw.text(xy, text, font=font, fill="#1b2337")
        buf = io.BytesIO()
        sample.save(buf, format="PNG")
        return buf.getvalue()


def _resolve_render_font(
    content: str,
    font_id: str,
    font_specs: dict[str, tuple[str, int]],
    fallback_font: tuple[str, int] | None,
) -> tuple[str | None, int]:
    """Select a font path/weight and strictly guard against silent CJK / missing-glyph tofu boxes."""
    needs_cjk = text_contains_cjk(content)
    has_non_ascii = any(ord(ch) >= 128 and not ch.isspace() for ch in content)
    candidates: list[tuple[str, int]] = []
    # Existing recipes retain their fallback policy. An expressly chosen display
    # face must never silently turn into an unrelated face for the entire layer.
    if font_id in DISPLAY_FONTS:
        name = DISPLAY_FONTS[font_id][1]
        spec = font_specs.get(font_id)
        if not spec or not Path(spec[0]).is_file():
            raise ValueError(f"未找到字体「{name}」，请更换字体或补齐字体文件")
        ok, missing = font_supports_text_chars(*spec, content)
        if not ok:
            chars = "".join(missing[:8])
            raise ValueError(f"「{name}」缺少字符「{chars}」，请修改文字或改用思源黑体")
        return spec
    if font_id and font_id in font_specs:
        candidates.append(font_specs[font_id])
    if fallback_font and fallback_font not in candidates:
        candidates.append(fallback_font)
    for spec in font_specs.values():
        if spec not in candidates:
            candidates.append(spec)

    if needs_cjk or has_non_ascii:
        best_missing: list[str] | None = None
        any_cjk_font = False
        for path_str, weight in candidates:
            if not Path(path_str).is_file():
                continue
            if needs_cjk and font_supports_cjk(path_str, weight):
                any_cjk_font = True
            ok, missing = font_supports_text_chars(path_str, weight, content)
            if ok:
                return path_str, weight
            if best_missing is None or len(missing) < len(best_missing):
                best_missing = missing
        if needs_cjk and not any_cjk_font:
            raise ValueError(
                "当前服务器未安装可用的中文字体，无法渲染中文文案；"
                "请在 food_compositor/assets/fonts/ 放入开源中文字体（如 NotoSansSC-VF.ttf）或安装系统字体包 fonts-noto-cjk 后重启服务"
            )
        sample_missing = "".join((best_missing or [])[:8])
        if sample_missing:
            raise ValueError(
                f"当前可用字体缺少以下字符的字形（{sample_missing}），无法避免缺字/豆腐块显示；"
                "请更换支持该字符的字体或在 food_compositor/assets/fonts/ 部署更完整的开源中文字体"
            )
        raise ValueError("当前服务器缺少可用字体，无法渲染该文案")

    for path_str, weight in candidates:
        if Path(path_str).is_file():
            return path_str, weight
    return None, 400


def _tile_text_margin(layer: dict[str, Any], short_edge: int) -> int:
    if not layer["shadow_enabled"] or layer["shadow_opacity"] <= 0:
        return 2
    offset = max(abs(layer["shadow_offset_x_pct"]), abs(layer["shadow_offset_y_pct"]))
    return 2 + math.ceil(short_edge * (3 * layer["shadow_blur_pct"] + offset) / 100)


def _apply_texts(
    canvas: Image.Image,
    texts: list[dict[str, Any]],
    font_specs: dict[str, tuple[str, int]],
    fallback_font: tuple[str, int] | None,
    warnings: list[str] | None = None,
) -> None:
    cw, ch = canvas.size
    short_edge = min(cw, ch)

    for layer in texts:
        check_cancelled()
        content = layer.get("content", "")
        if not layer.get("enabled", True) or not content.strip() or float(layer.get("opacity", 1.0)) <= 0.001:
            continue

        font_path, font_weight = _resolve_render_font(
            content, str(layer.get("font_id", "")), font_specs, fallback_font
        )

        base_len = short_edge if layer["font_size_base"] == "short_edge" else cw
        font_px = max(10, _round_px(base_len * float(layer["font_size_pct"]) / 100.0))
        stroke_px = 0.0
        if layer["stroke_enabled"]:
            if "stroke_size" in layer:
                stroke_px = font_px * layer["stroke_size"] / 250.0
            else:
                stroke_px = _round_px(short_edge * layer["stroke_width_pct"] / 100.0)
        pad_x = _round_px(short_edge * float(layer["bg_padding_x_pct"]) / 100.0) if layer["bg_enabled"] else 0
        pad_y = _round_px(short_edge * float(layer["bg_padding_y_pct"]) / 100.0) if layer["bg_enabled"] else 0
        radius_px = _round_px(short_edge * float(layer["bg_radius_pct"]) / 100.0) if layer["bg_enabled"] else 0
        max_box_w = max(32, _round_px(cw * float(layer["max_width_pct"]) / 100.0))
        inner_max_w = max(16, max_box_w - 2 * pad_x)

        shadow_enabled = bool(layer["shadow_enabled"])
        scratch = Image.new("RGBA", (8, 8), (0, 0, 0, 0))
        sdraw = ImageDraw.Draw(scratch)

        def measure_for_scale(scale_factor: int):
            font_obj, line_list, fin_px, sc_stroke = _layout_text_lines(
                content, font_path, font_weight, font_px, inner_max_w,
                layer["overflow_mode"], stroke_px, scale_factor,
            )
            l_step = max(fin_px * scale_factor, _round_px(fin_px * scale_factor * float(layer["line_height"])))
            metrics: list[tuple[str, tuple[int, int, int, int], int, int]] = []
            max_lw = 0
            for ln in line_list:
                sample = ln if ln else " "
                bbox = sdraw.textbbox((0, 0), sample, font=font_obj, stroke_width=sc_stroke)
                lw = max(0, int(math.ceil(bbox[2] - bbox[0]))) if ln else 0
                lh = max(fin_px * scale_factor, int(math.ceil(bbox[3] - bbox[1])))
                metrics.append((ln, bbox, lw, lh))
                max_lw = max(max_lw, lw)
            b_w = max_lw
            b_h = metrics[0][3] if len(metrics) == 1 else (len(metrics) - 1) * l_step + metrics[-1][3]
            bw_ss = b_w + 2 * pad_x * scale_factor
            bh_ss = b_h + 2 * pad_y * scale_factor
            dx_ss = _round_px(short_edge * float(layer["shadow_offset_x_pct"]) / 100.0 * scale_factor) if shadow_enabled else 0
            dy_ss = _round_px(short_edge * float(layer["shadow_offset_y_pct"]) / 100.0 * scale_factor) if shadow_enabled else 0
            bl_ss = max(0.0, short_edge * float(layer["shadow_blur_pct"]) / 100.0 * scale_factor) if shadow_enabled else 0.0
            b_pad = int(math.ceil(bl_ss * 3.0)) if shadow_enabled else 0
            ml = max(0, b_pad - dx_ss) + sc_stroke + 4
            mr = max(0, b_pad + dx_ss) + sc_stroke + 4
            mt = max(0, b_pad - dy_ss) + sc_stroke + 4
            mb = max(0, b_pad + dy_ss) + sc_stroke + 4
            return (
                font_obj, metrics, l_step, sc_stroke,
                b_w, bw_ss, bh_ss, dx_ss, dy_ss, bl_ss, ml, mr, mt, mb,
            )

        ss = TEXT_SUPERSAMPLE
        (
            font, line_metrics, line_step, s_stroke,
            block_w, box_w_ss, box_h_ss, sh_dx_ss, sh_dy_ss, sh_blur_ss,
            margin_l, margin_r, margin_t, margin_b,
        ) = measure_for_scale(ss)

        if block_w <= 0:
            continue

        layer_w_ss = box_w_ss + margin_l + margin_r
        layer_h_ss = box_h_ss + margin_t + margin_b

        # Bound local supersampled RGBA text buffer strictly to protect 3.5GB hosts.
        if layer_w_ss * layer_h_ss > MAX_TEXT_SS_PIXELS:
            ss = 1
            (
                font, line_metrics, line_step, s_stroke,
                block_w, box_w_ss, box_h_ss, sh_dx_ss, sh_dy_ss, sh_blur_ss,
                margin_l, margin_r, margin_t, margin_b,
            ) = measure_for_scale(ss)
            layer_w_ss = box_w_ss + margin_l + margin_r
            layer_h_ss = box_h_ss + margin_t + margin_b

        # Original-size inputs can be wider than MAX_OUTPUT_EDGE. Bound the
        # actual allocation by area, never cut through characters at that edge.
        if box_w_ss > cw * ss or box_h_ss > ch * ss:
            raise ValueError("文字排版超出画布，请减小字号、缩短文案或调整行距和最大宽度")
        if layer_w_ss * layer_h_ss > MAX_TEXT_SS_PIXELS:
            raise ValueError("文字图层面积过大，请减小字号或拆分成多个文字图层")

        logical_w = max(1, _round_px(box_w_ss / ss))
        logical_h = max(1, _round_px(box_h_ss / ss))
        sx, sy = layer.get("stretch_x", 1.0), layer.get("stretch_y", 1.0)
        stretched = sx != 1 or sy != 1
        if stretched:
            logical_w = max(4, _round_px(logical_w * sx))
            logical_h = max(4, _round_px(logical_h * sy))
            if logical_w > cw or logical_h > ch:
                raise ValueError("拉伸后的文字超出画布，请减小拉伸比例或字号")
            left_pad, right_pad = _round_px(margin_l * sx / ss), _round_px(margin_r * sx / ss)
            top_pad, bottom_pad = _round_px(margin_t * sy / ss), _round_px(margin_b * sy / ss)
            final_size = (logical_w + left_pad + right_pad, logical_h + top_pad + bottom_pad)
            if final_size[0] * final_size[1] > MAX_TEXT_SS_PIXELS:
                raise ValueError("拉伸后的文字图层面积过大，请减小拉伸比例或拆分文字")

        composed_ss = Image.new("RGBA", (layer_w_ss, layer_h_ss), (0, 0, 0, 0))

        # 1. Rounded semi-transparent background pill drawn directly onto composed_ss (no extra full buffer).
        if layer["bg_enabled"]:
            bg_rgb = _hex_to_rgb(layer["bg_color"])
            bg_alpha = _round_px(layer["bg_opacity"] * 255)
            if bg_alpha > 0:
                r = min(radius_px * ss, box_w_ss // 2, box_h_ss // 2)
                ImageDraw.Draw(composed_ss).rounded_rectangle(
                    (margin_l, margin_t, margin_l + box_w_ss - 1, margin_t + box_h_ss - 1),
                    radius=r,
                    fill=(*bg_rgb, bg_alpha),
                )

        # Precompute aligned (x, y) draw positions for every visible line inside the box.
        text_origin_x = margin_l + pad_x * ss
        text_origin_y = margin_t + pad_y * ss
        align = layer["align"]
        draw_calls: list[tuple[int, int, str]] = []
        for idx_line, (line, bbox, lw, _lh) in enumerate(line_metrics):
            if not line:
                continue
            line_y = text_origin_y + idx_line * line_step - int(bbox[1])
            if line_y > layer_h_ss:
                break
            if align == "center":
                line_x = text_origin_x + (block_w - lw) // 2 - int(bbox[0])
            elif align == "right":
                line_x = text_origin_x + (block_w - lw) - int(bbox[0])
            else:
                line_x = text_origin_x - int(bbox[0])
            draw_calls.append((line_x, line_y, line))

        # 2. Drop shadow layer (released immediately after compositing).
        if shadow_enabled:
            sh_rgb = _hex_to_rgb(layer["shadow_color"])
            sh_alpha = _round_px(layer["shadow_opacity"] * 255)
            if sh_alpha > 0:
                shadow_layer = Image.new("RGBA", (layer_w_ss, layer_h_ss), (0, 0, 0, 0))
                sh_draw = ImageDraw.Draw(shadow_layer)
                for lx, ly, line in draw_calls:
                    sh_draw.text(
                        (lx + sh_dx_ss, ly + sh_dy_ss),
                        line,
                        font=font,
                        fill=(*sh_rgb, sh_alpha),
                        stroke_width=s_stroke,
                        stroke_fill=(*sh_rgb, sh_alpha) if s_stroke > 0 else None,
                    )
                if sh_blur_ss > 0.2:
                    shadow_layer = shadow_layer.filter(ImageFilter.GaussianBlur(radius=sh_blur_ss))
                composed_ss.alpha_composite(shadow_layer)
                shadow_layer.close()
                del shadow_layer

        # 3. Foreground text + clean stroke on its own layer so opacity scales uniformly.
        fg_layer = Image.new("RGBA", (layer_w_ss, layer_h_ss), (0, 0, 0, 0))
        fg_draw = ImageDraw.Draw(fg_layer)
        text_rgb = _hex_to_rgb(layer["color"])
        stroke_rgb = _hex_to_rgb(layer["stroke_color"])
        for lx, ly, line in draw_calls:
            fg_draw.text(
                (lx, ly),
                line,
                font=font,
                fill=(*text_rgb, 255),
                stroke_width=s_stroke,
                stroke_fill=(*stroke_rgb, 255) if s_stroke > 0 else None,
            )
        composed_ss.alpha_composite(fg_layer)
        fg_layer.close()
        del fg_layer

        # Resample the whole group once. Keep the old path byte-identical at 100%.
        if stretched:
            # Pillow resizes horizontally first. Shrink height first if that
            # intermediate surface would exceed the same local buffer limit.
            if final_size[0] * layer_h_ss > MAX_TEXT_SS_PIXELS:
                reduced = composed_ss.resize((layer_w_ss, final_size[1]), Image.Resampling.LANCZOS)
                composed_ss.close()
                composed_ss = reduced
            rendered = composed_ss.resize(final_size, Image.Resampling.LANCZOS)
            composed_ss.close()
            ss = 1
            margin_l, margin_r, margin_t, margin_b = left_pad, right_pad, top_pad, bottom_pad
        elif ss > 1:
            out_layer_w = max(1, _round_px(layer_w_ss / ss))
            out_layer_h = max(1, _round_px(layer_h_ss / ss))
            rendered = composed_ss.resize((out_layer_w, out_layer_h), Image.Resampling.LANCZOS)
            composed_ss.close()
        else:
            rendered = composed_ss

        # Anchor using the logical box size (excluding shadow margin), then shift back by margin.
        if layer.get("tile_enabled"):
            # Render the letters once, including the shadow. Bound the extra
            # rotated allocation independently of the number of repetitions.
            pad = _tile_text_margin(layer, short_edge)
            pad_x, pad_y = (_round_px(pad * sx), _round_px(pad * sy)) if stretched else (pad, pad)
            tw, th = compute_rotated_bounds(logical_w + 2 * pad_x, logical_h + 2 * pad_y, layer["rotation"])
            if tw * th > min(4_000_000, 4 * cw * ch):
                raise ValueError("文字水印过大，请缩小字号、投影或旋转角度")
            angle = math.radians(layer["rotation"])
            cos, sin = math.cos(angle), math.sin(angle)
            matrix = (
                cos, sin, _round_px(margin_l / ss) + (logical_w - cos * tw - sin * th) / 2,
                -sin, cos, _round_px(margin_t / ss) + (logical_h + sin * tw - cos * th) / 2,
            )
            with rendered.transform((tw, th), Image.Transform.AFFINE, matrix, Image.Resampling.BICUBIC) as stamp:
                if layer["opacity"] < 1:
                    stamp.putalpha(stamp.getchannel("A").point(lambda a: _round_px(a * layer["opacity"])))
                _tile_stamp(canvas, stamp, layer)
            rendered.close()
            del rendered, composed_ss
            continue
        # Position the rotated footprint, then recover the unrotated drawing origin.
        bound_w, bound_h = compute_rotated_bounds(logical_w, logical_h, layer["rotation"])
        box_x, box_y = compute_anchor_position(
            cw, ch, bound_w, bound_h,
            layer["anchor"], float(layer["offset_x_pct"]), float(layer["offset_y_pct"]),
        )
        _check_layer_bounds("文字", box_x, box_y, bound_w, bound_h, canvas, warnings)
        box_x += _round_px((bound_w - logical_w) / 2)
        box_y += _round_px((bound_h - logical_h) / 2)
        paste_x = box_x - _round_px(margin_l / ss)
        paste_y = box_y - _round_px(margin_t / ss)

        def composite_text(image: Image.Image, x: int, y: int) -> None:
            # Apply opacity once after resampling: ringing must never exceed
            # the selected opacity or make the outline show through the fill.
            opacity = layer["opacity"]
            if opacity < 1:
                image.putalpha(image.getchannel("A").point(lambda a: _round_px(a * opacity)))
            _composite_clipped(canvas, image, x, y)

        if layer["rotation"]:
            # Rotate about the text box, independent of asymmetric shadow padding.
            # Only allocate the intersection with the output, even for long text.
            center_x = box_x + logical_w / 2
            center_y = box_y + logical_h / 2
            angle = math.radians(layer["rotation"])
            cos, sin = math.cos(angle), math.sin(angle)
            radius_x = logical_w / 2 + max(margin_l, margin_r) / ss + 2
            radius_y = logical_h / 2 + max(margin_t, margin_b) / ss + 2
            span_x = abs(cos) * radius_x + abs(sin) * radius_y
            span_y = abs(sin) * radius_x + abs(cos) * radius_y
            left = max(0, math.floor(center_x - span_x))
            top = max(0, math.floor(center_y - span_y))
            right = min(cw, math.ceil(center_x + span_x))
            bottom = min(ch, math.ceil(center_y + span_y))
            if right > left and bottom > top:
                dx, dy = left - center_x, top - center_y
                matrix = (
                    cos, sin, center_x - paste_x + cos * dx + sin * dy,
                    -sin, cos, center_y - paste_y - sin * dx + cos * dy,
                )
                with rendered.transform(
                    (right - left, bottom - top), Image.Transform.AFFINE, matrix, Image.Resampling.BICUBIC,
                ) as rotated:
                    composite_text(rotated, left, top)
        else:
            composite_text(rendered, paste_x, paste_y)
        rendered.close()
        del rendered, composed_ss


def _shape_geometry(
    shape: dict[str, Any], size: tuple[int, int],
) -> ShapeLayout:
    width, height = size
    w = max(1, _round_px(width * shape["width_pct"] / 100))
    h = max(1, _round_px(height * shape["height_pct"] / 100))
    x, y = compute_anchor_position(width, height, w, h, shape["anchor"],
                                   shape["offset_x_pct"], shape["offset_y_pct"])
    return shape_layout(shape, size, (x, y, w, h))


def _apply_shapes(
    canvas: Image.Image,
    shapes: list[dict[str, Any]],
    font_specs: dict[str, tuple[str, int]],
    fallback_font: tuple[str, int] | None,
    warnings: list[str] | None = None,
) -> None:
    for shape in shapes:
        if not shape["enabled"] or shape["opacity"] <= 0:
            continue
        check_cancelled()
        layout = _shape_geometry(shape, canvas.size)
        w, h = compute_rotated_bounds(layout.width, layout.height, shape["rotation"])
        x = _round_px(layout.origin[0] + layout.center[0] - w / 2)
        y = _round_px(layout.origin[1] + layout.center[1] - h / 2)
        _check_layer_bounds("图形", x, y, w, h, canvas, warnings)
        path, weight = None, 400
        if shape["category"] == "callout" and shape["callout_text"].strip():
            path, weight = _resolve_render_font(
                shape["callout_text"], shape["callout_font_id"], font_specs, fallback_font,
            )
        draw_shape(canvas, shape, layout, lambda px: _load_font(path, px, weight))


def _encode_output(
    canvas: Image.Image,
    recipe: dict[str, Any],
    source_format: str,
    source_had_alpha: bool,
    unchanged_source: str | Path | bytes | None,
) -> tuple[bytes, dict[str, Any]]:
    comp = recipe["compression"]
    rc = recipe["resize_crop"]
    flexible = not rc["enabled"] or rc["mode"] == "original"
    padded = not flexible and rc["fit"] == "contain" and rc["background_color"] == "transparent"
    cutout = has_cutout(recipe)
    alpha = cutout or _has_transparency(canvas)
    kb = target_kb(recipe)
    fmt = comp["output_format"]
    if fmt == "original":
        # A cutout is an explicit alpha request. Keep the old strict original
        # policy for all recipes that do not contain an active cutout.
        if cutout:
            fmt = "png"
        elif comp["preserve_format"] and source_format.lower() in EXTENSIONS:
            fmt = source_format.lower()
        elif kb and source_format == "WEBP" and not padded:
            fmt = "webp"
        elif padded or alpha or source_had_alpha or source_format == "PNG":
            fmt = "png"
        else:
            fmt = "jpeg"

    warnings: list[str] = []
    size = canvas.size
    result = None
    if (kb and unchanged_source is not None and comp["mode"] != "quality"
            and source_format.lower() == fmt):
        if isinstance(unchanged_source, (bytes, bytearray)):
            raw = unchanged_source
        else:
            path = Path(unchanged_source)
            raw = path.read_bytes() if path.stat().st_size < kb * 1000 else b""
        if raw and len(raw) < kb * 1000:
            result = Encoded(raw, 100 if fmt == "png" else None)

    if result is None:
        if (kb and fmt == "png" and comp["output_format"] == "original" and not comp["preserve_format"]
                and not alpha and not padded):
            fmt = "jpeg"
            warnings.append("画面不透明，已使用 JPG 控制体积。")
        if fmt == "jpeg" and alpha:
            bg_color = rc["background_color"]
            bg_rgb = (255, 255, 255) if bg_color == "transparent" else _hex_to_rgb(bg_color)
            if cutout:
                warnings.append("包含「透明挖空」图形，JPG 不支持透明底，已填充底色；保留透明槽位请导出 PNG。")
            else:
                warnings.append(f"JPG 不支持透明，透明区域已填充为 #{bg_rgb[0]:02X}{bg_rgb[1]:02X}{bg_rgb[2]:02X}。保留透明请导出 PNG。")
            export = Image.new("RGB", canvas.size, bg_rgb)
            export.paste(canvas, mask=canvas.getchannel("A"))
        else:
            export = canvas if alpha else canvas.convert("RGB")
        try:
            if kb:
                result, size = encode_limited(export, fmt, comp, flexible)
                if fmt == "png" and result.quality is None:
                    warnings.append("PNG 已量化颜色以减小体积，渐变可能出现色阶。")
                if size != canvas.size:
                    warnings.append(f"为满足体积上限，已按比例缩小至 {size[0]} × {size[1]} px。")
            else:
                buf = io.BytesIO()
                if fmt == "jpeg":
                    export.save(buf, "JPEG", quality=DEFAULT_UNCOMPRESSED_JPEG_QUALITY,
                                subsampling=0, optimize=True, progressive=True)
                    result = Encoded(buf.getvalue(), DEFAULT_UNCOMPRESSED_JPEG_QUALITY, 0)
                else:
                    if fmt == "png":
                        export.save(buf, "PNG", compress_level=2)
                    else:
                        export.save(buf, "WEBP", lossless=True)
                    result = Encoded(buf.getvalue(), 100)
        finally:
            if export is not canvas:
                export.close()

    check_output_size(len(result.data), kb)
    return result.data, {
        "format": fmt,
        "mime_type": f"image/{fmt}",
        "width": size[0],
        "height": size[1],
        "bytes": len(result.data),
        "quality": result.quality,
        "subsampling": result.subsampling,
        "luma_priority": result.chroma_scale is not None,
        "chroma_scale": result.chroma_scale,
        "has_alpha": fmt != "jpeg" and alpha,
        "target_kb_enforced": kb is not None,
        "target_kb": kb,
        "warnings": warnings,
    }


def render_studio_image(
    source: str | Path | bytes,
    recipe: dict[str, Any],
    *,
    override: dict[str, Any] | None = None,
    logo_paths: dict[str, str] | None = None,
    temp_assets: dict[str, str] | None = None,
    font_specs: dict[str, tuple[str, int]] | None = None,
    fallback_font: tuple[str, int] | None = None,
) -> tuple[bytes, dict[str, Any]]:
    """Render one studio image end-to-end and return ``(output_bytes, metadata)``.

    Pure function suitable for both direct calls and ProcessPoolExecutor workers.
    """
    check_cancelled()
    effective = merge_recipe_override(recipe, override)
    canvas: Image.Image | None = None
    try:
        rgba, source_format, source_had_alpha, can_reuse = _open_studio_source(source)
        orig_w, orig_h = rgba.size
        check_cancelled()
        canvas = _apply_geometry(rgba, effective["resize_crop"])
        if canvas is not rgba:
            can_reuse = False
            rgba.close()
        del rgba
        check_cancelled()
        # Stable ties preserve the v1 stacking order, including local additions.
        enlarged_logo = False
        layer_warnings: list[str] = []
        layers = [(layer, kind) for kind in ("watermarks", "shapes", "texts") for layer in effective[kind]]
        for layer, kind in sorted(layers, key=lambda entry: entry[0]["z_index"]):
            if kind == "watermarks":
                enlarged_logo |= _apply_watermarks(canvas, [layer], logo_paths or {}, temp_assets or {}, layer_warnings)
            elif kind == "shapes":
                _apply_shapes(canvas, [layer], font_specs or {}, fallback_font, layer_warnings)
            else:
                _apply_texts(canvas, [layer], font_specs or {}, fallback_font, layer_warnings)
        check_cancelled()
        edited = any(layer["enabled"] and layer["opacity"] > 0 and
                     (kind != "texts" or layer["content"].strip()) for layer, kind in layers)
        output_bytes, meta = _encode_output(canvas, effective, source_format, source_had_alpha,
                                            source if can_reuse and not edited else None)
        meta["warnings"].extend(layer_warnings)
        if enlarged_logo:
            meta["warnings"].append("水印放大超过原尺寸的 120%，小字可能变软。建议使用更大的原始 Logo 或缩小水印。")
        if meta["format"] == "jpeg" and meta["quality"] is not None and meta["quality"] < 80:
            meta["warnings"].append(f"当前 JPG 质量为 Q{meta['quality']}，细小文字和 Logo 可能失真。建议提高体积上限或改用 PNG。")
        meta["original_width"] = orig_w
        meta["original_height"] = orig_h
        meta["source_format"] = source_format
        return output_bytes, meta
    finally:
        if canvas is not None:
            canvas.close()
        gc.collect()


def estimate_studio_memory(
    source_path: str | Path,
    recipe: dict[str, Any],
    *,
    override: dict[str, Any] | None = None,
    logo_paths: dict[str, str] | None = None,
    temp_assets: dict[str, str] | None = None,
) -> int:
    """Estimate peak RAM bytes for bounded ProcessPoolExecutor scheduling.

    Accounts for decoded source RGBA + transpose, true output RGBA canvas (including
    >8MP ``original`` mode outputs) + JPEG encode buffer, optional tiled watermark
    overlay, dynamic per-watermark stamp/rotation buffers, bounded 2x local text
    supersampling buffers, and the peak clipped shape surface.
    """
    mib = 1024 * 1024
    try:
        effective = merge_recipe_override(recipe, override) if isinstance(recipe, dict) else default_recipe()
    except ValueError:
        # Shape geometry requires normalized layers. If admission is called on
        # an invalid one, return a validation error, not a worker KeyError.
        if isinstance(recipe, dict) and recipe.get("shapes"):
            raise
        effective = recipe if isinstance(recipe, dict) else default_recipe()

    src_w, src_h = 1920, 1080
    try:
        image_capabilities()
        with Image.open(source_path) as image:
            src_w, src_h = int(image.width), int(image.height)
            # PNG getexif() otherwise decodes the whole bitmap before admission.
            if "exif" in image.info and image.getexif().get(274) in (5, 6, 7, 8):
                src_w, src_h = src_h, src_w
    except (OSError, ValueError, Image.DecompressionBombError):
        pass
    src_pixels = min(MAX_STUDIO_INPUT_PIXELS, max(1, src_w * src_h))

    rc = effective.get("resize_crop", {}) if isinstance(effective, dict) else {}
    rot = int(rc.get("rotate", 0)) % 360
    tw, th = (src_h, src_w) if rot in {90, 270} else (src_w, src_h)

    is_original_size = (not rc.get("enabled")) or rc.get("mode") == "original"
    if rc.get("enabled") and rc.get("mode") == "custom":
        out_w, out_h = int(rc.get("width", 1280)), int(rc.get("height", 720))
    elif rc.get("enabled") and rc.get("mode") == "preset":
        try:
            out_w, out_h = _parse_preset_size(str(rc.get("preset", "1280x720")))
        except ValueError:
            out_w, out_h = 1280, 720
    elif rc.get("enabled") and rc.get("mode") == "ratio":
        out_w, out_h = _ratio_dimensions(tw, th, rc.get("ratio", "1:1"))
    elif rc.get("enabled") and rc.get("mode") == "percent":
        factor = _clamp(float(rc.get("percent", 100.0)), 5.0, 400.0) / 100.0
        out_w = max(MIN_OUTPUT_EDGE, min(MAX_OUTPUT_EDGE, _round_px(tw * factor)))
        out_h = max(MIN_OUTPUT_EDGE, min(MAX_OUTPUT_EDGE, _round_px(th * factor)))
    else:
        out_w, out_h = tw, th

    # Never under-estimate ``original`` mode when the input exceeds 8MP (up to 24MP).
    max_out_cap = MAX_STUDIO_INPUT_PIXELS if is_original_size else MAX_OUTPUT_PIXELS
    out_pixels = min(max_out_cap, max(1, out_w * out_h))

    wms = [w for w in effective.get("watermarks", []) if isinstance(w, dict) and w.get("enabled", True)]
    txts = [t for t in effective.get("texts", []) if isinstance(t, dict) and t.get("enabled", True) and str(t.get("content", "")).strip()]

    short_edge = min(out_w, out_h)
    watermark_peak = 0
    for wm in wms:
        wm_src_w, wm_src_h = 512, 512
        wm_path = None
        if wm.get("source_type") == "logo" and logo_paths:
            wm_path = logo_paths.get(str(wm.get("logo_id", "")))
        elif wm.get("source_type") == "temp" and temp_assets:
            wm_path = temp_assets.get(str(wm.get("asset_key", "")))
        if wm_path:
            try:
                with Image.open(wm_path) as wm_img:
                    wm_src_w, wm_src_h = max(1, int(wm_img.width)), max(1, int(wm_img.height))
                    if "exif" in wm_img.info and wm_img.getexif().get(274) in (5, 6, 7, 8):
                        wm_src_w, wm_src_h = wm_src_h, wm_src_w
            except (OSError, ValueError, Image.DecompressionBombError):
                pass
        wm_src_pixels = min(MAX_STUDIO_INPUT_PIXELS, wm_src_w * wm_src_h)
        base_len = short_edge if wm.get("scale_base", "short_edge") == "short_edge" else out_w
        t_w, t_h = _watermark_size(base_len, wm_src_w, wm_src_h, wm)
        raw_angle = float(wm.get("tile_angle", -30.0) if wm.get("mode") == "tile" else wm.get("rotation", 0.0))
        non_90_angle = (abs(raw_angle % 90.0) > 1e-3) and (abs(90.0 - (raw_angle % 90.0)) > 1e-3)
        rot_w, rot_h = compute_rotated_bounds(t_w, t_h, raw_angle)
        ss = 2 if (non_90_angle and max(t_w, t_h) <= 1200) else 1
        ss_area_mult = ss * ss
        # Peak inside _rotate_rgba_hq:
        # decoded logo RGBA + resized stamp + ss upscaled stamp + ss expanded rotated bbox + downsampled stamp.
        wm_layer_bytes = (
            wm_src_pixels * 8
            + (t_w * t_h) * (4 + 4 * ss_area_mult)
            + (rot_w * rot_h) * (4 * ss_area_mult + (4 if ss > 1 else 0))
        )
        watermark_peak = max(watermark_peak, wm_layer_bytes)

    # Peak working buffers:
    # - Base Python/Pillow/FreeType worker overhead: 192 MiB
    # - Source decoded RGBA + EXIF transpose/flip/rotate copy: src_pixels * 16 bytes
    # - Output RGBA canvas + RGB encode + clipped alpha compositing (no full-size tile overlay)
    # - Dynamic watermark peak + small per-layer overhead
    # - Local 2x text supersampling peak (composed_ss + shadow/fg): bounded by MAX_TEXT_SS_PIXELS * 12 bytes
    source_bytes = src_pixels * 16
    # Sequential probes retain one best candidate. Include the LANCZOS scratch
    # canvas and palette/alpha buffers in the shared process pool reservation.
    canvas_bytes = out_pixels * (28 if effective.get("compression", {}).get("enabled") else 20)
    watermark_bytes = watermark_peak + len(wms) * (2 * mib)
    text_bytes = min(out_pixels * 16, MAX_TEXT_SS_PIXELS * 12) if txts else 0
    if any(t.get("stretch_x", 1) != 1 or t.get("stretch_y", 1) != 1 for t in txts):
        # Source, premultiplied RGBA intermediates and destination during LANCZOS.
        text_bytes = max(text_bytes, MAX_TEXT_SS_PIXELS * 16)
    if any(t.get("tile_enabled") for t in txts):
        text_bytes += min(4_000_000, 4 * out_pixels) * 12
    if any(t.get("rotation") for t in txts):
        text_bytes += out_pixels * 12  # bounded RGBA transform and alpha compositing
    shape_bytes = max((
        _shape_geometry(shape, (out_w, out_h)).memory_bytes
        for shape in effective.get("shapes", []) if shape["enabled"] and shape["opacity"] > 0
    ), default=0)
    return 192 * mib + source_bytes + canvas_bytes + watermark_bytes + text_bytes + shape_bytes


def check_studio_memory_limit(estimated_bytes: int, *, budget_bytes: int | None = None) -> None:
    """Reject single renders whose peak memory exceeds the host's safe RAM budget (HTTP 422)."""
    budget = execution_memory_budget() if budget_bytes is None else int(budget_bytes)
    if estimated_bytes > budget:
        mib = 1024 * 1024
        raise StudioMemoryBudgetError(
            f"单张图片处理预计需要 {max(1, estimated_bytes // mib)} MiB 内存，"
            f"超出当前服务器安全上限（{max(1, budget // mib)} MiB）；"
            "请缩小目标尺寸、关闭平铺水印或降低原图分辨率后重试"
        )


def default_starter_recipes(default_font_id: str = "") -> list[dict[str, Any]]:
    """Built-in starter recipes seeded once into a fresh studio database."""
    meituan = default_recipe()
    meituan["resize_crop"].update(enabled=True, mode="preset", preset="1280x720", width=1280, height=720, fit="cover")
    meituan["compression"].update(enabled=True, mode="target_kb", target_kb=300, output_format="jpeg")

    poster = default_recipe()
    poster["resize_crop"].update(enabled=True, mode="preset", preset="1080x1920", width=1080, height=1920, fit="cover")
    poster["compression"].update(enabled=True, mode="target_kb", target_kb=300, output_format="jpeg")

    square = default_recipe()
    square["resize_crop"].update(enabled=True, mode="preset", preset="1080x1080", width=1080, height=1080, fit="cover")
    square["texts"] = [
        {
            "id": "txt-1",
            "enabled": True,
            "content": "每日现做 · 品质保障",
            "font_id": default_font_id,
            "font_size_pct": 4.0,
            "font_size_base": "short_edge",
            "color": "#FFFFFF",
            "opacity": 1.0,
            "stroke_enabled": True,
            "stroke_color": "#000000",
            "stroke_size": 5,
            "shadow_enabled": False,
            "shadow_color": "#000000",
            "shadow_opacity": 0.45,
            "shadow_offset_x_pct": 0.2,
            "shadow_offset_y_pct": 0.25,
            "shadow_blur_pct": 0.3,
            "bg_enabled": False,
            "bg_color": "#000000",
            "bg_opacity": 0.55,
            "bg_padding_x_pct": 1.8,
            "bg_padding_y_pct": 0.9,
            "bg_radius_pct": 1.0,
            "align": "center",
            "anchor": "bottom_center",
            "offset_x_pct": 0.0,
            "offset_y_pct": -5.0,
            "max_width_pct": 84.0,
            "overflow_mode": "wrap",
            "line_height": 1.3,
        }
    ]
    square["compression"].update(enabled=True, mode="target_kb", target_kb=300, output_format="jpeg")

    return [
        {
            "id": "starter-meituan-1280x720",
            "name": "美团横版主图（1280×720 · 300KB保真）",
            "description": "居中裁切至 1280×720 并自动亮度优先保真压缩至 300KB 以内",
            "business_tag": "meituan",
            "recipe": validate_recipe(meituan),
        },
        {
            "id": "starter-poster-1080x1920",
            "name": "竖版海报底图（1080×1920 · 300KB保真）",
            "description": "一键整理竖版海报尺寸，可直接存入共享模板库供主工作台批量合成",
            "business_tag": "poster",
            "recipe": validate_recipe(poster),
        },
        {
            "id": "starter-square-1080x1080",
            "name": "方图商品角标模板（1080×1080 · 含示例文字）",
            "description": "1080×1080 方图裁切 + 底部白字黑描边示例配方",
            "business_tag": "square",
            "recipe": validate_recipe(square),
        },
    ]
