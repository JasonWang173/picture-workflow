from __future__ import annotations

import os
import re
import sqlite3
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from pathlib import Path
from threading import Lock
from uuid import uuid4

MAX_CUSTOM_RULES = 50
MAX_NAMING_PRODUCTS = 500
BUILTIN_RULE = {
    "id": "guangyi", "name": "广义新视频", "builtin": True,
    "prefix": "信息流-初心", "mid_tag": "福利价-AN", "separator": "-",
    "id_separator": "+", "seq_pad": 2, "require_id": True,
}
_INVALID = re.compile(r'[<>:"/\\|?*\x00-\x1f\x7f-\x9f\ud800-\udfff\u202a-\u202e\u2066-\u2069]')


class ProductConflict(ValueError):
    pass


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def _rule_fields(data: dict) -> dict:
    if data.get("id") == BUILTIN_RULE["id"] or data.get("builtin"):
        raise ValueError("内置规则受保护")
    fields = {}
    for key, label, limit in (("name", "规则名称", 40), ("prefix", "前缀", 60), ("mid_tag", "渠道标签", 60)):
        value = data.get(key, "")
        if not isinstance(value, str) or (not value and key != "mid_tag") or len(value) > limit:
            raise ValueError(f"{label}长度应为 {0 if key == 'mid_tag' else 1}–{limit} 个字符")
        if value.strip() != value or _INVALID.search(value) or value in {".", ".."}:
            raise ValueError(f"{label}不能包含首尾空格或非法文件名字符")
        fields[key] = value
    if fields["name"] == BUILTIN_RULE["name"]:
        raise ValueError("不能与内置规则重名")
    fields["separator"] = data.get("separator", "-")
    fields["id_separator"] = data.get("id_separator", "+")
    fields["seq_pad"] = data.get("seq_pad", 2)
    fields["require_id"] = data.get("require_id", True)
    if fields["separator"] not in ("-", "_") or fields["id_separator"] not in ("+", "-", "_"):
        raise ValueError("分隔符无效")
    if type(fields["seq_pad"]) is not int or fields["seq_pad"] not in (2, 3, 4):
        raise ValueError("序号位数只能为 2、3 或 4")
    if not isinstance(fields["require_id"], int) or fields["require_id"] not in (0, 1):
        raise ValueError("是否需要商品 ID 必须为布尔值")
    fields["require_id"] = bool(fields["require_id"])
    return fields


def _rule(row: sqlite3.Row) -> dict:
    return dict(row, builtin=False, require_id=bool(row["require_id"]))


class NamingStore:
    def __init__(self, path: Path | None = None):
        default = Path(__file__).resolve().parent.parent / "runtime" / "naming.sqlite3"
        self.path = Path(path or os.environ.get("NAMING_DB_PATH", default))
        self._init_lock = Lock()
        self._schema_key = None

    def _key(self, db):
        stat = self.path.stat()
        return stat.st_dev, stat.st_ino, db.execute("PRAGMA schema_version").fetchone()[0]

    @contextmanager
    def _connect(self, *, write=False):
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path)) as db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA busy_timeout = 5000")
            db.execute("PRAGMA synchronous = NORMAL")
            if self._schema_key != self._key(db):
                with self._init_lock:
                    if self._schema_key != self._key(db):
                        self._initialize(db)
                        self._schema_key = self._key(db)
            with db:
                # Reserve a writer before checking capacity and one-to-one mappings.
                if write:
                    db.execute("BEGIN IMMEDIATE")
                yield db

    @staticmethod
    def _initialize(db):
        db.execute("PRAGMA journal_mode = WAL")
        db.executescript("""
            CREATE TABLE IF NOT EXISTS naming_rules (
                id TEXT PRIMARY KEY CHECK (id <> 'guangyi'),
                name TEXT NOT NULL UNIQUE CHECK (name <> '广义新视频'),
                prefix TEXT NOT NULL, mid_tag TEXT NOT NULL,
                separator TEXT NOT NULL DEFAULT '-', id_separator TEXT NOT NULL DEFAULT '+',
                seq_pad INTEGER NOT NULL DEFAULT 2, require_id INTEGER NOT NULL DEFAULT 1,
                created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS naming_products (
                id TEXT PRIMARY KEY, product TEXT NOT NULL, product_id TEXT NOT NULL,
                created_by TEXT NOT NULL, use_count INTEGER NOT NULL DEFAULT 1,
                last_used_at TEXT NOT NULL, created_at TEXT NOT NULL,
                UNIQUE(product COLLATE NOCASE, product_id)
            );
        """)

    def list_rules(self) -> list[dict]:
        with self._connect() as db:
            rows = db.execute("SELECT * FROM naming_rules ORDER BY created_at, rowid")
            return [BUILTIN_RULE.copy(), *map(_rule, rows)]

    def create_rule(self, payload: dict, username: str) -> dict:
        fields = _rule_fields(payload)
        with self._connect(write=True) as db:
            if db.execute("SELECT count(*) FROM naming_rules").fetchone()[0] >= MAX_CUSTOM_RULES:
                raise ValueError(f"最多保存 {MAX_CUSTOM_RULES} 条自定义规则")
            now = _now()
            fields.update(id=uuid4().hex, created_by=username, created_at=now, updated_at=now)
            try:
                db.execute("""INSERT INTO naming_rules
                    (id, name, prefix, mid_tag, separator, id_separator, seq_pad, require_id, created_by, created_at, updated_at)
                    VALUES (:id, :name, :prefix, :mid_tag, :separator, :id_separator, :seq_pad, :require_id,
                            :created_by, :created_at, :updated_at)""", fields)
            except sqlite3.IntegrityError:
                raise ValueError("规则名称已存在") from None
            return dict(fields, builtin=False)

    def update_rule(self, rule_id: str, payload: dict, username: str) -> dict:
        if rule_id == BUILTIN_RULE["id"]:
            raise ValueError("内置规则不可修改")
        with self._connect(write=True) as db:
            row = db.execute("SELECT * FROM naming_rules WHERE id=?", (rule_id,)).fetchone()
            if row is None:
                raise KeyError(rule_id)
            fields = _rule_fields({**_rule(row), **payload})
            fields.update(id=rule_id, updated_at=_now())
            try:
                db.execute("""UPDATE naming_rules SET name=:name, prefix=:prefix, mid_tag=:mid_tag,
                    separator=:separator, id_separator=:id_separator, seq_pad=:seq_pad,
                    require_id=:require_id, updated_at=:updated_at WHERE id=:id""", fields)
            except sqlite3.IntegrityError:
                raise ValueError("规则名称已存在") from None
            return {**_rule(row), **fields}

    def delete_rule(self, rule_id: str) -> bool:
        if rule_id == BUILTIN_RULE["id"]:
            raise ValueError("内置规则不可删除")
        with self._connect(write=True) as db:
            return bool(db.execute("DELETE FROM naming_rules WHERE id=?", (rule_id,)).rowcount)

    def list_products(self, limit: int = 100) -> list[dict]:
        with self._connect() as db:
            rows = db.execute("SELECT * FROM naming_products ORDER BY last_used_at DESC, use_count DESC LIMIT ?",
                              (max(0, min(limit, MAX_NAMING_PRODUCTS)),))
            return list(map(dict, rows))

    def upsert_product(self, product: str, product_id: str, username: str, *, replace: bool = False) -> dict:
        if not isinstance(product, str) or not re.fullmatch(r"[\u4e00-\u9fff〇A-Za-z0-9]+", product):
            raise ValueError("商品名称仅支持汉字、英文字母和半角数字")
        if not isinstance(product_id, str) or not re.fullmatch(r"[0-9]{1,64}", product_id):
            raise ValueError("商品 ID 应为 1–64 位半角数字")
        if not isinstance(replace, bool):
            raise ValueError("替换标志无效")
        with self._connect(write=True) as db:
            matches = db.execute("""SELECT * FROM naming_products
                WHERE product=? COLLATE NOCASE OR product_id=?""", (product, product_id)).fetchall()
            now = _now()
            if matches:
                row = matches[0]
                same = row["product"].lower() == product.lower() and row["product_id"] == product_id
                if len(matches) > 1:
                    raise ProductConflict("商品名称和 ID 分别关联两条档案，请先核对并移除错误档案")
                if not same and not replace:
                    raise ProductConflict(f"与常用商品「{row['product']} · {row['product_id']}」冲突，请核对名称和 ID")
                record_id = row["id"]
                db.execute("""UPDATE naming_products SET product=?, product_id=?, use_count=use_count+1,
                    last_used_at=? WHERE id=?""", (row["product"] if same else product, product_id, now, record_id))
            else:
                if db.execute("SELECT count(*) FROM naming_products").fetchone()[0] >= MAX_NAMING_PRODUCTS:
                    raise ValueError(f"最多收藏 {MAX_NAMING_PRODUCTS} 个商品")
                record_id = uuid4().hex
                db.execute("""INSERT INTO naming_products (id, product, product_id, created_by, last_used_at, created_at)
                    VALUES (?,?,?,?,?,?)""", (record_id, product, product_id, username, now, now))
            return dict(db.execute("SELECT * FROM naming_products WHERE id=?", (record_id,)).fetchone())

    def delete_product(self, record_id: str) -> bool:
        with self._connect(write=True) as db:
            return bool(db.execute("DELETE FROM naming_products WHERE id=?", (record_id,)).rowcount)
