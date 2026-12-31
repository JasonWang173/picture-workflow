"""SQLite WAL management store for Template Studio (logos, recipes, fonts).

Designed with explicit versioned schema migrations (``studio_schema_migrations``)
so a future admin console can manage all tables cleanly without breaking state.
"""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import sqlite3
import uuid
from contextlib import closing, contextmanager, suppress
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path
from threading import Lock
from typing import Any, Callable

from PIL import Image, UnidentifiedImageError

from .storage_guard import ensure_space
from .studio_engine import (
    DISPLAY_FONTS, MAX_STUDIO_INPUT_PIXELS, _validate_canvas_dims, default_starter_recipes,
    font_supports_cjk, validate_recipe,
)


class RecipeConflictError(ValueError):
    """An editor submitted a stale snapshot of a team recipe."""


class LogoInUseError(ValueError):
    """A shared image is still used in a recipe or a poster preset."""

    def __init__(self, recipes: list[dict[str, str]], presets: list[str] | None = None):
        self.recipes = recipes
        self.presets = presets or []
        refs = []
        if self.presets:
            refs.append("海报预设「" + "、".join(self.presets) + "」")
        if recipes:
            refs.append("团队配方「" + "、".join(r["name"] for r in recipes) + "」")
        super().__init__("该图片正在被" + "和".join(refs) + "使用，请先调整或确认强制删除")


LOGGER = logging.getLogger(__name__)

BUILTIN_FONTS_DIR = Path(__file__).resolve().parent / "assets" / "fonts"
_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
_SAFE_SLUG_RE = re.compile(r"[^a-z0-9]+")

_FONT_EXTENSIONS = {
    ".ttf": ("font/ttf", "truetype"),
    ".otf": ("font/otf", "opentype"),
    ".woff2": ("font/woff2", "woff2"),
}

_LOGO_FORMATS = {
    "PNG": (".png", "image/png"),
    "WEBP": (".webp", "image/webp"),
    "JPEG": (".jpg", "image/jpeg"),
}

# Curated system/drop-in font specs: (lowercase filename stem/name match, font_key, display_name, weight)
# Only .ttf / .otf files are registered so browsers and Pillow load the exact same binary.
_CURATED_SYSTEM_FONTS: list[tuple[str, str, str, int]] = [
    ("notosanssc-vf.ttf", "noto-sans-sc-regular", "思源黑体 Regular", 400),
    ("notosanssc-vf.ttf", "noto-sans-sc-light", "思源黑体 Light", 300),
    ("notosanssc-vf.ttf", "noto-sans-sc-medium", "思源黑体 Medium", 500),
    ("notosanssc-vf.ttf", "noto-sans-sc-bold", "思源黑体 Bold", 700),
    ("notosanssc-vf.ttf", "noto-sans-sc-black", "思源黑体 Black", 900),
    *((filename.lower(), key, name, 400) for key, (filename, name, _) in DISPLAY_FONTS.items()),
    ("notosanssc-regular.ttf", "noto-sans-sc-regular", "思源黑体 Regular", 400),
    ("notosanssc-bold.ttf", "noto-sans-sc-bold", "思源黑体 Bold", 700),
    ("notosanssc-medium.ttf", "noto-sans-sc-medium", "思源黑体 Medium", 500),
    ("notosanscjksc-regular.otf", "noto-sans-sc-regular", "思源黑体 Regular", 400),
    ("notosanscjksc-bold.otf", "noto-sans-sc-bold", "思源黑体 Bold", 700),
    ("sourcehansanssc-regular.otf", "source-han-sans-regular", "思源黑体 Regular", 400),
    ("sourcehansanssc-bold.otf", "source-han-sans-bold", "思源黑体 Bold", 700),
    ("notoserifsc-vf.ttf", "noto-serif-sc-regular", "思源宋体 Regular", 400),
    ("notoserifsc-vf.ttf", "noto-serif-sc-bold", "思源宋体 Bold", 700),
    ("notoserifsc-regular.ttf", "noto-serif-sc-regular", "思源宋体 Regular", 400),
    ("notoserifsc-bold.ttf", "noto-serif-sc-bold", "思源宋体 Bold", 700),
    ("notoserifcjksc-regular.otf", "noto-serif-sc-regular", "思源宋体 Regular", 400),
    ("notoserifcjksc-bold.otf", "noto-serif-sc-bold", "思源宋体 Bold", 700),
    ("sourcehanserifsc-regular.otf", "source-han-serif-regular", "思源宋体 Regular", 400),
    ("sourcehanserifsc-bold.otf", "source-han-serif-bold", "思源宋体 Bold", 700),
    ("wqy-zenhei.ttf", "wqy-zenhei", "文泉驿正黑", 400),
    ("wqy-microhei.ttf", "wqy-microhei", "文泉驿微米黑", 400),
    ("deng.ttf", "dengxian-regular", "等线 Regular", 400),
    ("dengb.ttf", "dengxian-bold", "等线 Bold", 700),
    ("simhei.ttf", "simhei-regular", "黑体 SimHei", 400),
    ("dejavusans.ttf", "dejavu-sans-regular", "DejaVu Sans", 400),
    ("dejavusans-bold.ttf", "dejavu-sans-bold", "DejaVu Sans Bold", 700),
    ("arial.ttf", "arial-regular", "Arial Regular", 400),
    ("arialbd.ttf", "arial-bold", "Arial Bold", 700),
]


def default_studio_db_path() -> Path:
    default = Path(__file__).resolve().parent.parent / "runtime" / "studio.sqlite3"
    return Path(os.environ.get("STUDIO_DB_PATH", default))


def default_studio_logo_dir() -> Path:
    default = Path(__file__).resolve().parent.parent / "runtime" / "studio-logos"
    return Path(os.environ.get("STUDIO_LOGO_DIR", default))


def _validate_batch_slot(raw: Any) -> dict[str, Any] | None:
    if raw is None:
        return None
    if not isinstance(raw, dict) or raw.keys() - {"x_pct", "y_pct", "w_pct", "h_pct", "fit_mode"}:
        raise ValueError("替换槽位字段无效")
    mode = raw.get("fit_mode", "contain")
    if mode not in ("contain", "width"):
        raise ValueError("槽位适配方式必须为 contain 或 width")
    slot = {}
    for key, low, high in (("x_pct", 0, 95), ("y_pct", 0, 95), ("w_pct", 5, 100), ("h_pct", 5, 100)):
        value = raw.get(key)
        # This range check also rejects NaN and infinities. Do not coerce booleans or strings.
        if type(value) not in (int, float) or not low <= value <= high:
            raise ValueError(f"槽位 {key} 必须为 {low} 到 {high} 之间的数字")
        slot[key] = float(Decimal(str(value)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))
    for values in (raw, slot):
        if values["x_pct"] + values["w_pct"] > 100.001 or values["y_pct"] + values["h_pct"] > 100.001:
            raise ValueError("替换槽位不能超出画布")
    return {**slot, "fit_mode": mode}


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


_SNIPPET_STYLE_KEYS = (
    "font_id", "font_size_pct", "font_size_base", "color", "opacity", "align", "line_height",
    "stroke_enabled", "stroke_color", "stroke_size", "bg_enabled", "bg_color", "bg_opacity",
    "bg_padding_x_pct", "bg_padding_y_pct", "bg_radius_pct", "shadow_enabled", "shadow_color",
    "shadow_opacity", "shadow_offset_x_pct", "shadow_offset_y_pct", "shadow_blur_pct",
)
_SNIPPET_SEEDS = (
    ("促销主标", "免费领券\n立享优惠", "促销", {"font_size_pct": 12, "color": "#FFDD37", "stroke_size": 12}),
    ("平台规则", "具体活动规则详见美团/美团外卖APP，红包数量有限，先到先得", "活动规则",
     {"font_id": "noto-sans-sc-regular", "font_size_pct": 3.2, "stroke_size": 4}),
    ("促销角标", "限时特惠", "促销", {"font_size_pct": 6, "stroke_enabled": False, "bg_enabled": True,
                                "bg_color": "#E73749", "bg_radius_pct": 5, "bg_opacity": 1}),
    ("价格标签", "尝鲜价 ¥19.9", "价格", {"font_size_pct": 9, "color": "#FFF13B", "stroke_size": 10}),
    ("优惠利益点", "满28减13", "促销", {"font_size_pct": 10, "color": "#E73749", "stroke_color": "#FFFFFF"}),
    ("引流口号", "进店领大额神券", "引流", {"font_size_pct": 8}),
)


def _snippet_values(data: dict[str, Any]) -> tuple[str, str, str, str]:
    title, content, category = data.get("title"), data.get("content"), data.get("category", "常用文案")
    for field, label, limit in ((title, "标题", 80), (content, "文案", 500), (category, "分类", 32)):
        if not isinstance(field, str) or not field.strip() or len(field) > limit:
            raise ValueError(f"{label}不能为空且不能超过 {limit} 个字符")
        if re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff]", field):
            raise ValueError(f"{label}含有无效字符")
    style = data.get("style", {})
    if not isinstance(style, dict):
        raise ValueError("文字样式必须是对象")
    font_id = style.get("font_id", "")
    if not isinstance(font_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{0,64}", font_id):
        raise ValueError("字体标识无效")
    # No layer identity, placement, tiling, scope or lock state can cross into the library.
    visual = {key: style[key] for key in _SNIPPET_STYLE_KEYS if key in style}
    visual.setdefault("stroke_size", 5)
    try:
        layer = validate_recipe({"texts": [{**visual, "id": "snippet", "content": content}]})["texts"][0]
    except OverflowError:
        raise ValueError("文字样式数值超出范围") from None
    normalized = {key: layer[key] for key in _SNIPPET_STYLE_KEYS}
    return title.strip(), content, category.strip(), json.dumps(normalized, ensure_ascii=False)


def _next_version(previous: str) -> str:
    stamp = datetime.fromisoformat(previous.replace("Z", "+00:00"))
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=timezone.utc)
    return max(datetime.now(timezone.utc), stamp + timedelta(microseconds=1)).isoformat()


def _slugify(value: str) -> str:
    slug = _SAFE_SLUG_RE.sub("-", value.lower()).strip("-")
    return slug[:56] or "font"


def _guess_weight_from_name(name: str) -> int:
    low = name.lower()
    if any(tok in low for tok in ("heavy", "black", "900")):
        return 900
    if any(tok in low for tok in ("extrabold", "800")):
        return 800
    if any(tok in low for tok in ("bold", "700", "bd")):
        return 700
    if any(tok in low for tok in ("semibold", "demibold", "600")):
        return 600
    if any(tok in low for tok in ("medium", "500")):
        return 500
    if any(tok in low for tok in ("light", "300")):
        return 300
    return 400


def _system_font_roots() -> list[Path]:
    roots: list[Path] = []
    if os.name == "nt":
        win_dir = Path(os.environ.get("WINDIR", r"C:\Windows"))
        roots.append(win_dir / "Fonts")
        local_app = os.environ.get("LOCALAPPDATA")
        if local_app:
            roots.append(Path(local_app) / "Microsoft" / "Windows" / "Fonts")
    else:
        roots.extend([
            Path("/usr/share/fonts"),
            Path("/usr/local/share/fonts"),
            Path.home() / ".local" / "share" / "fonts",
            Path("/Library/Fonts"),
            Path("/System/Library/Fonts/Supplemental"),
        ])
    return [p for p in roots if p.is_dir()]


def _font_format_for_filename(file_name: str) -> tuple[str, str]:
    suffix = Path(file_name).suffix.lower()
    return _FONT_EXTENSIONS.get(suffix, ("application/octet-stream", "truetype"))


class StudioStore:
    """Thread-safe SQLite WAL store for studio logos, recipes, and fonts."""

    def __init__(
        self,
        db_path: Path | None = None,
        *,
        logo_dir: Path | None = None,
        builtin_fonts_dir: Path | None = None,
        custom_fonts_dir: Path | None = None,
        oss_provider: Callable[[], tuple[Any, Any, str] | None] | None = None,
        include_system_fonts: bool = True,
    ):
        self.db_path = Path(db_path) if db_path is not None else default_studio_db_path()
        self.logo_dir = Path(logo_dir) if logo_dir is not None else default_studio_logo_dir()
        self.builtin_fonts_dir = Path(builtin_fonts_dir) if builtin_fonts_dir is not None else BUILTIN_FONTS_DIR
        self.custom_fonts_dir = (
            Path(custom_fonts_dir)
            if custom_fonts_dir is not None
            else self.db_path.parent / "studio-fonts"
        )
        self._oss_provider = oss_provider
        self._include_system_fonts = include_system_fonts
        self._font_lock = Lock()
        self._font_paths: dict[str, Path] = {}
        self._font_cjk: dict[str, bool] = {}
        self.logo_dir.mkdir(parents=True, exist_ok=True)
        self._run_migrations()
        self.sync_fonts()
        self._seed_default_recipes_once()

    @contextmanager
    def _connect(self):
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.db_path, timeout=10.0)) as conn:
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA journal_mode = WAL")
            conn.execute("PRAGMA synchronous = NORMAL")
            conn.execute("PRAGMA foreign_keys = ON")
            conn.execute("PRAGMA busy_timeout = 5000")
            with conn:
                yield conn

    def _run_migrations(self) -> None:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        ddl_statements = (
            """
            CREATE TABLE IF NOT EXISTS studio_logos (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                category TEXT NOT NULL DEFAULT 'general',
                storage_key TEXT NOT NULL,
                mime_type TEXT NOT NULL,
                width INTEGER NOT NULL,
                height INTEGER NOT NULL,
                size_bytes INTEGER NOT NULL,
                created_by TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL
            )
            """,
            "CREATE INDEX IF NOT EXISTS idx_studio_logos_created ON studio_logos(created_at DESC)",
            "CREATE INDEX IF NOT EXISTS idx_studio_logos_category ON studio_logos(category)",
            """
            CREATE TABLE IF NOT EXISTS studio_recipes (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                recipe_json TEXT NOT NULL,
                business_tag TEXT NOT NULL DEFAULT 'general',
                created_by TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
            """,
            "CREATE INDEX IF NOT EXISTS idx_studio_recipes_updated ON studio_recipes(updated_at DESC)",
            "CREATE INDEX IF NOT EXISTS idx_studio_recipes_tag ON studio_recipes(business_tag)",
            """
            CREATE TABLE IF NOT EXISTS studio_fonts (
                id TEXT PRIMARY KEY,
                display_name TEXT NOT NULL,
                font_key TEXT NOT NULL UNIQUE,
                file_name TEXT NOT NULL,
                weight INTEGER NOT NULL DEFAULT 400,
                is_builtin INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            )
            """,
            "CREATE INDEX IF NOT EXISTS idx_studio_fonts_order ON studio_fonts(is_builtin DESC, display_name ASC)",
        )
        # Use isolation_level=None with explicit BEGIN IMMEDIATE / COMMIT / ROLLBACK and
        # per-statement conn.execute() so DDL + version insert execute in ONE atomic SQLite
        # transaction (unlike executescript(), which implicitly commits beforehand).
        with closing(sqlite3.connect(self.db_path, timeout=10.0, isolation_level=None)) as conn:
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA journal_mode = WAL")
            conn.execute("PRAGMA synchronous = NORMAL")
            conn.execute("PRAGMA foreign_keys = ON")
            conn.execute("PRAGMA busy_timeout = 5000")
            conn.execute("BEGIN IMMEDIATE")
            try:
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS studio_schema_migrations (
                        version INTEGER PRIMARY KEY,
                        name TEXT NOT NULL,
                        applied_at TEXT NOT NULL
                    )
                    """
                )
                already = conn.execute(
                    "SELECT 1 FROM studio_schema_migrations WHERE version = 1"
                ).fetchone()
                if not already:
                    for stmt in ddl_statements:
                        conn.execute(stmt)
                    conn.execute(
                        "INSERT INTO studio_schema_migrations(version, name, applied_at) VALUES (?, ?, ?)",
                        (1, "001_initial_studio_tables", _utc_now()),
                    )
                if not conn.execute("SELECT 1 FROM studio_schema_migrations WHERE version = 3").fetchone():
                    conn.execute("""
                        CREATE TABLE IF NOT EXISTS studio_poster_presets (
                            id TEXT PRIMARY KEY,
                            name TEXT NOT NULL,
                            description TEXT NOT NULL DEFAULT '',
                            width INTEGER NOT NULL,
                            height INTEGER NOT NULL,
                            background TEXT NOT NULL DEFAULT 'transparent',
                            watermarks_json TEXT NOT NULL DEFAULT '[]',
                            texts_json TEXT NOT NULL DEFAULT '[]',
                            created_by TEXT NOT NULL DEFAULT '',
                            created_at TEXT NOT NULL,
                            updated_at TEXT NOT NULL
                        )
                    """)
                    conn.execute("CREATE INDEX IF NOT EXISTS idx_studio_poster_presets_updated "
                                 "ON studio_poster_presets(updated_at DESC)")
                    conn.execute(
                        "INSERT INTO studio_schema_migrations(version, name, applied_at) VALUES (?, ?, ?)",
                        (3, "003_poster_presets", _utc_now()),
                    )
                columns = {row[1] for row in conn.execute("PRAGMA table_info(studio_poster_presets)")}
                if "batch_slot_json" not in columns:
                    conn.execute("ALTER TABLE studio_poster_presets ADD COLUMN batch_slot_json TEXT DEFAULT NULL")
                conn.execute(
                    "INSERT OR IGNORE INTO studio_schema_migrations(version, name, applied_at) VALUES (?, ?, ?)",
                    (4, "004_poster_preset_batch_slot", _utc_now()),
                )
                # Version 4 belongs to batch_slot_json in deployed databases.
                if "shapes_json" not in columns:
                    conn.execute("ALTER TABLE studio_poster_presets ADD COLUMN shapes_json TEXT NOT NULL DEFAULT '[]'")
                if not conn.execute("SELECT 1 FROM studio_schema_migrations WHERE version = 5").fetchone():
                    conn.execute("""
                        CREATE TABLE IF NOT EXISTS studio_text_snippets (
                            id TEXT PRIMARY KEY,
                            title TEXT NOT NULL,
                            content TEXT NOT NULL,
                            category TEXT NOT NULL DEFAULT '常用文案',
                            style_json TEXT NOT NULL,
                            usage_count INTEGER NOT NULL DEFAULT 0,
                            created_by TEXT NOT NULL,
                            created_at TEXT NOT NULL,
                            updated_at TEXT NOT NULL
                        )
                    """)
                    conn.execute("CREATE INDEX IF NOT EXISTS idx_studio_text_snippets_cat_updated "
                                 "ON studio_text_snippets(category, updated_at DESC)")
                    if not conn.execute("SELECT 1 FROM studio_text_snippets LIMIT 1").fetchone():
                        for title, content, category, style in _SNIPPET_SEEDS:
                            self._insert_snippet(conn, "system", {
                                "title": title, "content": content, "category": category,
                                "style": {"font_id": "noto-sans-sc-bold", "stroke_enabled": True,
                                          "stroke_size": 8, **style},
                            })
                    conn.execute(
                        "INSERT INTO studio_schema_migrations(version, name, applied_at) VALUES (?, ?, ?)",
                        (5, "005_text_snippets_and_poster_shapes", _utc_now()),
                    )
                conn.execute("COMMIT")
            except BaseException:
                conn.execute("ROLLBACK")
                raise

    def _seed_default_recipes_once(self) -> None:
        with self._connect() as conn:
            applied = conn.execute(
                "SELECT 1 FROM studio_schema_migrations WHERE version = 2"
            ).fetchone()
            if applied:
                return
            conn.execute("BEGIN IMMEDIATE")
            if conn.execute("SELECT 1 FROM studio_schema_migrations WHERE version = 2").fetchone():
                return
            existing_count = conn.execute("SELECT COUNT(*) FROM studio_recipes").fetchone()[0]
            if existing_count == 0:
                now = _utc_now()
                font_id = self.default_font_id()
                for item in default_starter_recipes(default_font_id=font_id):
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO studio_recipes
                            (id, name, description, recipe_json, business_tag, created_by, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            item["id"],
                            item["name"],
                            item["description"],
                            json.dumps(item["recipe"], ensure_ascii=False),
                            item["business_tag"],
                            "system",
                            now,
                            now,
                        ),
                    )
            conn.execute(
                "INSERT INTO studio_schema_migrations(version, name, applied_at) VALUES (?, ?, ?)",
                (2, "002_seed_default_recipes", _utc_now()),
            )

    def schema_versions(self) -> list[dict[str, Any]]:
        with self._connect() as conn:
            return [
                dict(row)
                for row in conn.execute(
                    "SELECT version, name, applied_at FROM studio_schema_migrations ORDER BY version ASC"
                )
            ]

    # ------------------------------------------------------------------
    # Fonts Registry & Discovery
    # ------------------------------------------------------------------

    def _discover_font_candidates(self) -> list[dict[str, Any]]:
        discovered: dict[str, dict[str, Any]] = {}

        def register_file(path: Path, *, is_builtin: bool) -> None:
            if not path.is_file() or path.suffix.lower() not in _FONT_EXTENSIONS:
                return
            low_name = path.name.lower()
            matched_curated = [spec for spec in _CURATED_SYSTEM_FONTS if spec[0] == low_name]
            if matched_curated:
                for _, font_key, display_name, weight in matched_curated:
                    if font_key not in discovered:
                        discovered[font_key] = {
                            "id": font_key,
                            "font_key": font_key,
                            "display_name": display_name,
                            "file_name": path.name,
                            "weight": weight,
                            "is_builtin": 1 if is_builtin else 0,
                            "path": path.resolve(),
                        }
                return

            # Custom/drop-in font file inside builtin or custom font directory
            stem = path.stem
            font_key = _slugify(stem)
            if font_key not in discovered:
                discovered[font_key] = {
                    "id": font_key,
                    "font_key": font_key,
                    "display_name": stem.replace("-", " ").replace("_", " "),
                    "file_name": path.name,
                    "weight": _guess_weight_from_name(stem),
                    "is_builtin": 1 if is_builtin else 0,
                    "path": path.resolve(),
                }

        # 1. Built-in repo assets/fonts directory
        if self.builtin_fonts_dir.is_dir():
            for entry in sorted(self.builtin_fonts_dir.iterdir()):
                register_file(entry, is_builtin=True)

        # 2. Optional env-configured fonts directory
        env_fonts = os.environ.get("STUDIO_FONTS_DIR", "").strip()
        if env_fonts:
            env_dir = Path(env_fonts)
            if env_dir.is_dir():
                for entry in sorted(env_dir.iterdir()):
                    register_file(entry, is_builtin=True)

        # 3. Runtime custom fonts directory
        if self.custom_fonts_dir.is_dir():
            for entry in sorted(self.custom_fonts_dir.iterdir()):
                register_file(entry, is_builtin=False)

        # 4. Curated system fonts (browser-compatible .ttf / .otf only)
        if self._include_system_fonts:
            curated_names = {spec[0] for spec in _CURATED_SYSTEM_FONTS}
            found_by_name: dict[str, Path] = {}
            for root in _system_font_roots():
                try:
                    for dirpath, _dirnames, filenames in os.walk(root):
                        for fname in filenames:
                            low = fname.lower()
                            if low in curated_names and low not in found_by_name:
                                found_by_name[low] = Path(dirpath) / fname
                except OSError:
                    continue
            for file_match, font_key, display_name, weight in _CURATED_SYSTEM_FONTS:
                if font_key in discovered:
                    continue
                path = found_by_name.get(file_match)
                if path is not None and path.is_file():
                    discovered[font_key] = {
                        "id": font_key,
                        "font_key": font_key,
                        "display_name": display_name,
                        "file_name": path.name,
                        "weight": weight,
                        "is_builtin": 1,
                        "path": path.resolve(),
                    }

        return list(discovered.values())

    def sync_fonts(self) -> list[dict[str, Any]]:
        """Discover available font files and synchronize ``studio_fonts``."""
        candidates = self._discover_font_candidates()
        now = _utc_now()
        new_path_map: dict[str, Path] = {}
        new_cjk_map: dict[str, bool] = {}
        active_keys: set[str] = set()

        with self._connect() as conn:
            for item in candidates:
                active_keys.add(item["font_key"])
                new_path_map[item["id"]] = item["path"]
                new_cjk_map[item["id"]] = font_supports_cjk(item["path"], int(item["weight"]))
                conn.execute(
                    """
                    INSERT INTO studio_fonts (id, display_name, font_key, file_name, weight, is_builtin, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(font_key) DO UPDATE SET
                        display_name = excluded.display_name,
                        file_name = excluded.file_name,
                        weight = excluded.weight,
                        is_builtin = excluded.is_builtin
                    """,
                    (
                        item["id"],
                        item["display_name"],
                        item["font_key"],
                        item["file_name"],
                        item["weight"],
                        item["is_builtin"],
                        now,
                    ),
                )
            existing_rows = conn.execute("SELECT id, font_key FROM studio_fonts").fetchall()
            for row in existing_rows:
                if row["font_key"] not in active_keys:
                    conn.execute("DELETE FROM studio_fonts WHERE id = ?", (row["id"],))

        with self._font_lock:
            self._font_paths = new_path_map
            self._font_cjk = new_cjk_map
        return self.list_fonts()

    def _format_font_row(self, row: sqlite3.Row) -> dict[str, Any]:
        mime_type, css_format = _font_format_for_filename(row["file_name"])
        with self._font_lock:
            supports_cjk = bool(self._font_cjk.get(row["id"], False))
        return {
            "id": row["id"],
            "display_name": row["display_name"],
            "font_key": row["font_key"],
            "file_name": row["file_name"],
            "weight": int(row["weight"]),
            "is_builtin": bool(row["is_builtin"]),
            "supports_cjk": supports_cjk,
            "created_at": row["created_at"],
            "mime_type": mime_type,
            "format": css_format,
            "category": DISPLAY_FONTS[row["id"]][2] if row["id"] in DISPLAY_FONTS else (
                "正文" if supports_cjk else "西文"
            ),
            "sample_url": f"/api/studio/fonts/{row['id']}/sample",
            "file_url": f"/api/studio/fonts/{row['id']}/file",
        }

    def list_fonts(self) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT id, display_name, font_key, file_name, weight, is_builtin, created_at
                FROM studio_fonts
                ORDER BY is_builtin DESC,
                         CASE WHEN font_key LIKE 'noto-sans-sc%' THEN 0
                              WHEN font_key LIKE 'source-han-sans%' THEN 1
                              WHEN font_key LIKE 'noto-serif-sc%' THEN 2
                              ELSE 3 END ASC,
                         CASE WHEN font_key = 'noto-sans-sc-regular' THEN 0 ELSE 1 END,
                         weight ASC,
                         display_name ASC
                """
            ).fetchall()
            items = [self._format_font_row(row) for row in rows]
        items.sort(key=lambda item: (0 if item["supports_cjk"] else 1))
        # Multiple weights of a variable font need just one URL in the browser's HTTP cache.
        urls: dict[Path, str] = {}
        with self._font_lock:
            for item in items:
                path = self._font_paths.get(item["id"])
                if path is not None:
                    item["file_url"] = urls.setdefault(path, item["file_url"])
        return items

    def has_cjk_fonts(self) -> bool:
        return any(f["supports_cjk"] for f in self.list_fonts())

    def get_font(self, font_id: str) -> dict[str, Any] | None:
        if not font_id or not _ID_RE.fullmatch(font_id):
            return None
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT id, display_name, font_key, file_name, weight, is_builtin, created_at
                FROM studio_fonts WHERE id = ?
                """,
                (font_id,),
            ).fetchone()
            return self._format_font_row(row) if row else None

    def resolve_font(self, font_id: str) -> tuple[Path, int] | None:
        row = self.get_font(font_id)
        if row is None:
            return None
        with self._font_lock:
            path = self._font_paths.get(font_id)
        if path is not None and path.is_file():
            return path, row["weight"]
        # Re-sync once if disk changed
        self.sync_fonts()
        with self._font_lock:
            path = self._font_paths.get(font_id)
        if path is not None and path.is_file():
            return path, row["weight"]
        return None

    def font_map(self) -> dict[str, tuple[str, int]]:
        """Return a pickleable ``{font_id: (abs_path_str, weight)}`` map for workers."""
        fonts = self.list_fonts()
        result: dict[str, tuple[str, int]] = {}
        with self._font_lock:
            paths = dict(self._font_paths)
        for item in fonts:
            p = paths.get(item["id"])
            if p is not None and p.is_file():
                result[item["id"]] = (str(p), int(item["weight"]))
        return result

    def default_font_id(self) -> str:
        fonts = self.list_fonts()
        if not fonts:
            return ""
        cjk_fonts = [f for f in fonts if f["supports_cjk"]]
        pool = cjk_fonts if cjk_fonts else fonts
        for preferred in ("noto-sans-sc-bold", "noto-sans-sc-regular", "dengxian-bold", "simhei-regular"):
            if any(f["id"] == preferred for f in pool):
                return preferred
        return pool[0]["id"]

    def default_font_spec(self) -> tuple[str, int] | None:
        fid = self.default_font_id()
        if not fid:
            return None
        resolved = self.resolve_font(fid)
        return (str(resolved[0]), resolved[1]) if resolved else None

    # ------------------------------------------------------------------
    # Public Logo Library (studio_logos)
    # ------------------------------------------------------------------

    def _oss_client(self) -> tuple[Any, Any, str] | None:
        if self._oss_provider is None:
            return None
        try:
            return self._oss_provider()
        except Exception:
            return None

    def _format_logo_row(self, row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "name": row["name"],
            "category": row["category"],
            "storage_key": row["storage_key"],
            "mime_type": row["mime_type"],
            "width": int(row["width"]),
            "height": int(row["height"]),
            "size_bytes": int(row["size_bytes"]),
            "created_by": row["created_by"],
            "created_at": row["created_at"],
            "file_url": f"/api/studio/logos/{row['id']}/file",
        }

    def list_logos(self, *, category: str | None = None) -> list[dict[str, Any]]:
        with self._connect() as conn:
            if category:
                rows = conn.execute(
                    "SELECT * FROM studio_logos WHERE category = ? ORDER BY created_at DESC",
                    (category.strip()[:32],),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM studio_logos ORDER BY created_at DESC"
                ).fetchall()
            return [self._format_logo_row(row) for row in rows]

    def get_logo(self, logo_id: str) -> dict[str, Any] | None:
        if not logo_id or not _ID_RE.fullmatch(logo_id):
            return None
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM studio_logos WHERE id = ?", (logo_id,)).fetchone()
            return self._format_logo_row(row) if row else None

    def create_logo(
        self,
        source_path: Path,
        *,
        name: str | None = None,
        category: str = "general",
        created_by: str = "",
        original_filename: str | None = None,
    ) -> dict[str, Any]:
        """Validate, persist, and register a team logo image."""
        try:
            with Image.open(source_path) as image:
                pixels = int(image.width) * int(image.height)
                if pixels <= 0 or pixels > MAX_STUDIO_INPUT_PIXELS:
                    raise ValueError(f"Logo 像素数不能超过 {MAX_STUDIO_INPUT_PIXELS // 10000} 万")
                fmt = (image.format or "").upper()
                if fmt not in _LOGO_FORMATS:
                    raise ValueError("Logo 仅支持 PNG、WebP 或 JPEG 格式，建议使用透明底 PNG")
                image.load()
                width, height = int(image.width), int(image.height)
        except ValueError:
            raise
        except (UnidentifiedImageError, OSError, Image.DecompressionBombError) as exc:
            raise ValueError("无法识别 Logo 图片，请上传有效的 PNG/WebP/JPEG 文件") from exc

        suffix, mime_type = _LOGO_FORMATS[fmt]
        size_bytes = source_path.stat().st_size
        if size_bytes <= 0:
            raise ValueError("Logo 文件不能为空")

        logo_id = uuid.uuid4().hex[:16]
        clean_name = (name or Path(original_filename or "未命名 Logo").stem).strip()[:80] or "未命名 Logo"
        clean_category = (category or "general").strip()[:32] or "general"
        clean_creator = (created_by or "").strip()[:64]

        self.logo_dir.mkdir(parents=True, exist_ok=True)
        ensure_space(self.logo_dir, size_bytes + 65536)
        local_name = f"{logo_id}{suffix}"
        local_dest = self.logo_dir / local_name
        shutil.copyfile(source_path, local_dest)

        storage_key = f"local:{local_name}"
        oss_info = self._oss_client()
        if oss_info is not None:
            bucket, _sdk, prefix = oss_info
            oss_key = f"{prefix.rstrip('/')}/{local_name}"
            try:
                bucket.put_object_from_file(oss_key, str(local_dest))
                storage_key = f"oss:{oss_key}"
            except Exception:
                LOGGER.warning("Logo 同步写入 OSS 失败，降级使用本地存储：%s", logo_id, exc_info=True)

        created_at = _utc_now()
        try:
            with self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO studio_logos
                        (id, name, category, storage_key, mime_type, width, height, size_bytes, created_by, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        logo_id,
                        clean_name,
                        clean_category,
                        storage_key,
                        mime_type,
                        width,
                        height,
                        size_bytes,
                        clean_creator,
                        created_at,
                    ),
                )
        except Exception:
            local_dest.unlink(missing_ok=True)
            raise

        record = self.get_logo(logo_id)
        assert record is not None
        return record

    def resolve_logo_path(self, logo_id: str) -> Path | None:
        record = self.get_logo(logo_id)
        if record is None:
            return None
        storage_key = str(record["storage_key"])
        if storage_key.startswith("local:"):
            candidate = (self.logo_dir / Path(storage_key[6:]).name).resolve()
            if candidate.parent == self.logo_dir.resolve() and candidate.is_file():
                return candidate
            return None
        if storage_key.startswith("oss:"):
            oss_key = storage_key[4:]
            local_cache = (self.logo_dir / Path(oss_key).name).resolve()
            if local_cache.parent == self.logo_dir.resolve() and local_cache.is_file():
                return local_cache
            oss_info = self._oss_client()
            if oss_info is not None:
                bucket, _sdk, _prefix = oss_info
                tmp = local_cache.with_name(f".{local_cache.name}.{uuid.uuid4().hex[:8]}.tmp")
                try:
                    self.logo_dir.mkdir(parents=True, exist_ok=True)
                    ensure_space(self.logo_dir, int(record["size_bytes"]) + 65536)
                    bucket.get_object_to_file(oss_key, str(tmp))
                    tmp.replace(local_cache)
                    return local_cache
                except Exception:
                    with suppress(OSError):
                        tmp.unlink(missing_ok=True)
                    LOGGER.warning("从 OSS 回源读取 Logo 失败：%s", logo_id, exc_info=True)
        return None

    @staticmethod
    def _recipes_referencing_logo_in_conn(conn: sqlite3.Connection, logo_id: str) -> list[dict[str, str]]:
        refs: list[dict[str, str]] = []
        for row in conn.execute("SELECT id, name, recipe_json FROM studio_recipes"):
            try:
                parsed = json.loads(row["recipe_json"])
            except ValueError:
                continue
            wms = parsed.get("watermarks", []) if isinstance(parsed, dict) else []
            if any(
                isinstance(wm, dict) and wm.get("source_type") == "logo" and wm.get("logo_id") == logo_id
                for wm in wms
            ):
                refs.append({"id": str(row["id"]), "name": str(row["name"])})
        return refs

    def find_recipes_referencing_logo(self, logo_id: str) -> list[dict[str, str]]:
        if not logo_id or not _ID_RE.fullmatch(logo_id):
            return []
        with self._connect() as conn:
            return self._recipes_referencing_logo_in_conn(conn, logo_id)

    def delete_logo(self, logo_id: str, *, force: bool = False) -> bool:
        if not logo_id or not _ID_RE.fullmatch(logo_id):
            return False
        with self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT * FROM studio_logos WHERE id = ?", (logo_id,)).fetchone()
            if row is None:
                return False
            if not force:
                refs = self._recipes_referencing_logo_in_conn(conn, logo_id)
                presets = [
                    preset["name"] for preset in conn.execute("SELECT name, watermarks_json FROM studio_poster_presets")
                    if any(wm["logo_id"] == logo_id for wm in json.loads(preset["watermarks_json"]))
                ]
                if refs or presets:
                    raise LogoInUseError(refs, presets)
            storage_key = str(row["storage_key"])
            conn.execute("DELETE FROM studio_logos WHERE id = ?", (logo_id,))
        if storage_key.startswith("local:"):
            path = (self.logo_dir / Path(storage_key[6:]).name).resolve()
            if path.parent == self.logo_dir.resolve():
                path.unlink(missing_ok=True)
        elif storage_key.startswith("oss:"):
            oss_key = storage_key[4:]
            local_cache = (self.logo_dir / Path(oss_key).name).resolve()
            if local_cache.parent == self.logo_dir.resolve():
                local_cache.unlink(missing_ok=True)
            oss_info = self._oss_client()
            if oss_info is not None:
                bucket, _sdk, _prefix = oss_info
                try:
                    bucket.delete_object(oss_key)
                except Exception:
                    LOGGER.warning("删除 OSS Logo 失败：%s", oss_key, exc_info=True)
        return True

    # Team text library. All writers acquire the lock before checking capacity or version.
    @staticmethod
    def _snippet_record(row: sqlite3.Row) -> dict[str, Any]:
        record = dict(row)
        record["style"] = json.loads(record.pop("style_json"))
        return record

    @staticmethod
    def _insert_snippet(conn: sqlite3.Connection, created_by: str, fields: dict[str, Any]) -> str:
        snippet_id, now = uuid.uuid4().hex[:16], _utc_now()
        conn.execute("""
            INSERT INTO studio_text_snippets
                (id, title, content, category, style_json, created_by, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """, (snippet_id, *_snippet_values(fields), created_by.strip()[:64], now, now))
        return snippet_id

    def list_text_snippets(self, category: str | None = None, query: str | None = None) -> list[dict[str, Any]]:
        category, query = (category or "").strip(), (query or "").strip()
        with self._connect() as conn:
            rows = conn.execute("""
                SELECT * FROM studio_text_snippets
                WHERE (? = '' OR category = ?)
                  AND (? = '' OR instr(lower(title || ' ' || content || ' ' || category), lower(?)) > 0)
                ORDER BY updated_at DESC, rowid DESC
            """, (category, category, query, query))
            return [self._snippet_record(row) for row in rows]

    def create_text_snippet(self, *, created_by: str = "", **fields: Any) -> dict[str, Any]:
        with self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            if conn.execute("SELECT COUNT(*) FROM studio_text_snippets").fetchone()[0] >= 500:
                raise ValueError("团队文字库最多保存 500 条，请先删除不常用的文案")
            snippet_id = self._insert_snippet(conn, created_by, fields)
            row = conn.execute("SELECT * FROM studio_text_snippets WHERE id = ?", (snippet_id,)).fetchone()
            return self._snippet_record(row)

    def update_text_snippet(self, snippet_id: str, *, expected_updated_at: str,
                            **fields: Any) -> dict[str, Any] | None:
        if not isinstance(expected_updated_at, str) or not expected_updated_at.strip():
            raise ValueError("请提供文字库版本 expected_updated_at")
        with self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT * FROM studio_text_snippets WHERE id = ?", (snippet_id,)).fetchone()
            if not row:
                return None
            if row["updated_at"] != expected_updated_at:
                raise RecipeConflictError("这条文案已被其他人修改，请刷新后重试")
            values = _snippet_values({**self._snippet_record(row), **fields})
            conn.execute("""
                UPDATE studio_text_snippets SET title = ?, content = ?, category = ?, style_json = ?, updated_at = ?
                WHERE id = ?
            """, (*values, _next_version(row["updated_at"]), snippet_id))
            updated = conn.execute("SELECT * FROM studio_text_snippets WHERE id = ?", (snippet_id,)).fetchone()
            return self._snippet_record(updated)

    def delete_text_snippet(self, snippet_id: str, *, expected_updated_at: str | None = None) -> bool:
        with self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            if expected_updated_at is not None:
                row = conn.execute("SELECT updated_at FROM studio_text_snippets WHERE id = ?", (snippet_id,)).fetchone()
                if row and row["updated_at"] != expected_updated_at:
                    raise RecipeConflictError("这条文案已被其他人修改，请刷新后重新确认删除")
            return conn.execute("DELETE FROM studio_text_snippets WHERE id = ?", (snippet_id,)).rowcount > 0

    def increment_text_snippet_usage(self, snippet_id: str) -> bool:
        with self._connect() as conn:
            return conn.execute(
                "UPDATE studio_text_snippets SET usage_count = usage_count + 1 WHERE id = ?", (snippet_id,)
            ).rowcount > 0

    # Poster presets store editable layers, never browser-local files or preview images.
    @staticmethod
    def _poster_record(row: sqlite3.Row) -> dict[str, Any]:
        record = dict(row)
        slot_json = record.pop("batch_slot_json")
        record["batch_slot"] = json.loads(slot_json) if slot_json else None
        for key in ("watermarks", "texts", "shapes"):
            record[key] = json.loads(record.pop(key + "_json"))
        return record

    @staticmethod
    def _poster_values(conn: sqlite3.Connection, data: dict[str, Any]) -> tuple:
        name = data.get("name")
        description = data.get("description", "")
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 80:
            raise ValueError("预设名称不能为空且不能超过 80 个字符")
        if not isinstance(description, str) or len(description) > 300:
            raise ValueError("预设说明须为不超过 300 个字符的文本")
        width, height = data.get("width"), data.get("height")
        if type(width) is not int or type(height) is not int:
            raise ValueError("画布宽高必须为整数")
        _validate_canvas_dims(width, height)
        background = data.get("background", "transparent")
        if background != "transparent":
            if not isinstance(background, str) or not re.fullmatch(r"#[0-9a-fA-F]{6}", background):
                raise ValueError("画布背景必须是透明底或六位十六进制颜色")
            background = background.upper()
        layers = {key: data.get(key, []) for key in ("watermarks", "texts", "shapes")}
        if not all(isinstance(items, list) for items in layers.values()):
            raise ValueError("图片、文字与图形图层必须是数组")
        recipe = validate_recipe(layers)
        ids = set()
        for wm in recipe["watermarks"]:
            if wm["source_type"] != "logo" or not wm["logo_id"]:
                raise ValueError("海报预设只能使用图片库或水印库中已保存的图片，请先入库")
            wm["asset_key"] = ""
            ids.add(wm["logo_id"])
        for logo_id in ids:
            if not conn.execute("SELECT 1 FROM studio_logos WHERE id = ?", (logo_id,)).fetchone():
                raise ValueError("预设引用的图片已不存在，请重新选择图片")
        slot = _validate_batch_slot(data.get("batch_slot"))
        return (name.strip(), description.strip(), width, height, background,
                json.dumps(recipe["watermarks"], ensure_ascii=False),
                json.dumps(recipe["texts"], ensure_ascii=False),
                json.dumps(recipe["shapes"], ensure_ascii=False),
                json.dumps(slot) if slot is not None else None)

    def list_poster_presets(self) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute("SELECT * FROM studio_poster_presets ORDER BY updated_at DESC, rowid DESC")
            return [self._poster_record(row) for row in rows]

    def get_poster_preset(self, preset_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM studio_poster_presets WHERE id = ?", (preset_id,)).fetchone()
            return self._poster_record(row) if row else None

    def create_poster_preset(self, *, created_by: str = "", **fields: Any) -> dict[str, Any]:
        with self._connect() as conn:
            # Serialize reference validation and persistence with delete_logo.
            conn.execute("BEGIN IMMEDIATE")
            values = self._poster_values(conn, fields)
            preset_id, now = uuid.uuid4().hex[:16], _utc_now()
            conn.execute("""
                INSERT INTO studio_poster_presets
                    (id, name, description, width, height, background, watermarks_json, texts_json, shapes_json,
                     batch_slot_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """, (preset_id, *values, created_by.strip()[:64], now, now))
            row = conn.execute("SELECT * FROM studio_poster_presets WHERE id = ?", (preset_id,)).fetchone()
            return self._poster_record(row)

    def update_poster_preset(self, preset_id: str, *, expected_updated_at: str | None = None,
                             **fields: Any) -> dict[str, Any] | None:
        with self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT * FROM studio_poster_presets WHERE id = ?", (preset_id,)).fetchone()
            if not row:
                return None
            if expected_updated_at is not None and expected_updated_at != row["updated_at"]:
                raise RecipeConflictError("预设已被其他人修改，请刷新后重新套用或另存为新预设")
            values = self._poster_values(conn, {**self._poster_record(row), **fields})
            conn.execute("""
                UPDATE studio_poster_presets SET name = ?, description = ?, width = ?, height = ?, background = ?,
                    watermarks_json = ?, texts_json = ?, shapes_json = ?, batch_slot_json = ?, updated_at = ? WHERE id = ?
            """, (*values, _next_version(row["updated_at"]), preset_id))
            updated = conn.execute("SELECT * FROM studio_poster_presets WHERE id = ?", (preset_id,)).fetchone()
            return self._poster_record(updated)

    def delete_poster_preset(self, preset_id: str) -> bool:
        with self._connect() as conn:
            return conn.execute("DELETE FROM studio_poster_presets WHERE id = ?", (preset_id,)).rowcount > 0

    # ------------------------------------------------------------------
    # Team Recipe Library (studio_recipes)
    # ------------------------------------------------------------------

    def _format_recipe_row(self, row: sqlite3.Row) -> dict[str, Any]:
        raw_json = row["recipe_json"]
        try:
            parsed = json.loads(raw_json)
        except ValueError:
            parsed = {}
        return {
            "id": row["id"],
            "name": row["name"],
            "description": row["description"],
            "recipe": parsed,
            "recipe_json": raw_json,
            "business_tag": row["business_tag"],
            "created_by": row["created_by"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    def list_recipes(self, *, business_tag: str | None = None) -> list[dict[str, Any]]:
        with self._connect() as conn:
            if business_tag:
                rows = conn.execute(
                    "SELECT * FROM studio_recipes WHERE business_tag = ? ORDER BY updated_at DESC",
                    (business_tag.strip()[:32],),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM studio_recipes ORDER BY updated_at DESC"
                ).fetchall()
            return [self._format_recipe_row(row) for row in rows]

    def get_recipe(self, recipe_id: str) -> dict[str, Any] | None:
        if not recipe_id or not _ID_RE.fullmatch(recipe_id):
            return None
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM studio_recipes WHERE id = ?", (recipe_id,)).fetchone()
            return self._format_recipe_row(row) if row else None

    def create_recipe(
        self,
        *,
        name: str,
        recipe: dict[str, Any],
        description: str = "",
        business_tag: str = "general",
        created_by: str = "",
    ) -> dict[str, Any]:
        clean_name = (name or "").strip()
        if not clean_name or len(clean_name) > 80:
            raise ValueError("配方名称不能为空且不能超过 80 个字符")
        clean_desc = (description or "").strip()[:300]
        clean_tag = (business_tag or "general").strip()[:32] or "general"
        clean_creator = (created_by or "").strip()[:64]
        validated = validate_recipe(recipe)
        recipe_json = json.dumps(validated, ensure_ascii=False)
        recipe_id = uuid.uuid4().hex[:16]
        now = _utc_now()
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO studio_recipes
                    (id, name, description, recipe_json, business_tag, created_by, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (recipe_id, clean_name, clean_desc, recipe_json, clean_tag, clean_creator, now, now),
            )
        record = self.get_recipe(recipe_id)
        assert record is not None
        return record

    def update_recipe(
        self,
        recipe_id: str,
        *,
        name: str | None = None,
        description: str | None = None,
        recipe: dict[str, Any] | None = None,
        business_tag: str | None = None,
        expected_updated_at: str | None = None,
    ) -> dict[str, Any] | None:
        if not recipe_id or not _ID_RE.fullmatch(recipe_id):
            return None
        validated_json: str | None = None
        if recipe is not None:
            validated_json = json.dumps(validate_recipe(recipe), ensure_ascii=False)
        with self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT * FROM studio_recipes WHERE id = ?", (recipe_id,)).fetchone()
            if row is None:
                return None
            if expected_updated_at is not None and expected_updated_at != row["updated_at"]:
                raise RecipeConflictError("配方已被其他人修改。请另存为新配方，或刷新后重新套用。")
            new_name = str(row["name"]) if name is None else name.strip()
            if not new_name or len(new_name) > 80:
                raise ValueError("配方名称不能为空且不能超过 80 个字符")
            new_desc = str(row["description"]) if description is None else description.strip()[:300]
            new_tag = str(row["business_tag"]) if business_tag is None else (business_tag.strip()[:32] or "general")
            new_json = str(row["recipe_json"]) if validated_json is None else validated_json
            now = _utc_now()
            conn.execute(
                """
                UPDATE studio_recipes
                SET name = ?, description = ?, recipe_json = ?, business_tag = ?, updated_at = ?
                WHERE id = ?
                """,
                (new_name, new_desc, new_json, new_tag, now, recipe_id),
            )
            updated = conn.execute("SELECT * FROM studio_recipes WHERE id = ?", (recipe_id,)).fetchone()
            return self._format_recipe_row(updated) if updated else None

    def delete_recipe(self, recipe_id: str) -> bool:
        if not recipe_id or not _ID_RE.fullmatch(recipe_id):
            return False
        with self._connect() as conn:
            changed = conn.execute("DELETE FROM studio_recipes WHERE id = ?", (recipe_id,))
            return changed.rowcount > 0
