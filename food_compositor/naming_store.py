from __future__ import annotations

import json
import os
import re
import sqlite3
from contextlib import closing, contextmanager
from copy import deepcopy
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


def _legacy_to_blocks(data: dict) -> list[dict]:
    sep = data.get("separator", "-")
    blocks = [
        {"id": "prefix", "joiner": "", "kind": "fixed", "text": data["prefix"]},
        {"id": "product", "joiner": sep, "kind": "field", "label": "商品名称",
         "charset": "alnum_cn", "group_by": False},
    ]
    if data.get("mid_tag"):
        blocks.append({"id": "mid", "joiner": sep, "kind": "fixed", "text": data["mid_tag"]})
    blocks.extend([
        {"id": "creator", "joiner": sep, "kind": "creator"},
        {"id": "date", "joiner": sep, "kind": "date", "format": "YYYYMMDD"},
        {"id": "seq", "joiner": sep, "kind": "seq", "pad": data.get("seq_pad", 2)},
    ])
    if data.get("require_id", True):
        blocks.append({"id": "id", "joiner": data.get("id_separator", "+"), "kind": "field",
                       "label": "商品ID", "charset": "digits", "group_by": True})
    return blocks


BUILTIN_RULE["blocks"] = _legacy_to_blocks(BUILTIN_RULE)
_LEGACY_KEYS = {"prefix", "mid_tag", "separator", "id_separator", "seq_pad", "require_id"}


def _block_text(value, label: str, limit: int) -> str:
    if not isinstance(value, str) or not 1 <= len(value) <= limit:
        raise ValueError(f"{label}长度应为 1–{limit} 个字符")
    if value != value.strip() or _INVALID.search(value):
        raise ValueError(f"{label}不能包含首尾空格或非法文件名字符")
    return value


def _validate_blocks(blocks: list) -> list[dict]:
    if not isinstance(blocks, list) or not 1 <= len(blocks) <= 20:
        raise ValueError("规则应包含 1–20 个积木")
    seen = set()
    unique = set()
    fields = 0
    result = []
    for i, block in enumerate(blocks):
        if not isinstance(block, dict):
            raise ValueError("积木格式无效")
        key, kind, joiner = block.get("id"), block.get("kind"), block.get("joiner")
        if not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,32}", key) or key in seen:
            raise ValueError("积木 ID 无效或重复")
        seen.add(key)
        if joiner not in ("", "-", "_", "+") or (i == 0 and joiner != ""):
            raise ValueError("分隔符无效，首块不能有分隔符")
        item = {"id": key, "joiner": joiner, "kind": kind}
        if kind == "fixed":
            item["text"] = _block_text(block.get("text"), "固定文字", 60)
        elif kind == "field":
            fields += 1
            if fields > 6:
                raise ValueError("最多添加 6 个手动输入项")
            item["label"] = _block_text(block.get("label"), "字段名称", 24)
            if block.get("charset") not in ("alnum_cn", "digits", "alnum"):
                raise ValueError("字段字符规则无效")
            item["charset"] = block["charset"]
            if "group_by" in block:
                if not isinstance(block["group_by"], bool):
                    raise ValueError("分组依据必须为布尔值")
                item["group_by"] = block["group_by"]
        elif kind in ("creator", "date", "seq", "original"):
            if kind in unique:
                raise ValueError("创作者、日期、序号和原文件名各只能出现一次")
            unique.add(kind)
            if kind == "date":
                if block.get("format") not in ("YYYYMMDD", "YYMMDD", "MMDD", "YYYY-MM-DD"):
                    raise ValueError("日期格式无效")
                item["format"] = block["format"]
            elif kind == "seq":
                if type(block.get("pad")) is not int or block["pad"] not in (1, 2, 3, 4):
                    raise ValueError("序号位数只能为 1–4")
                item["pad"] = block["pad"]
        else:
            raise ValueError("积木类型无效")
        result.append(item)
    if all(b["kind"] == "fixed" for b in result):
        stem = "".join(b["joiner"] + b["text"] for b in result)
        if _is_reserved_win_name(stem):
            raise ValueError("不能使用保留文件名")
    return result


_RESERVED_WIN_NAME = re.compile(r"^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)", re.I)


def _is_reserved_win_name(value: str) -> bool:
    return value in (".", "..") or bool(_RESERVED_WIN_NAME.match(value)) or value.lower().endswith(".asar")


def _summary(blocks: list[dict]) -> dict:
    fixed = [b["text"] for b in blocks if b["kind"] == "fixed"]
    product_id = next((b for b in blocks if b["kind"] == "field" and b["id"] == "id"), None)
    return {
        "prefix": fixed[0] if fixed else "", "mid_tag": fixed[1] if len(fixed) > 1 else "",
        "separator": next((b["joiner"] for b in blocks if b["joiner"] in ("-", "_")), "-"),
        "id_separator": (product_id and product_id["joiner"]) or "+",
        "seq_pad": next((b["pad"] for b in blocks if b["kind"] == "seq"), 2),
        "require_id": product_id is not None,
    }


def _rule_fields(data: dict) -> dict:
    if data.get("id") == BUILTIN_RULE["id"] or data.get("builtin"):
        raise ValueError("内置规则受保护")
    name = _block_text(data.get("name"), "规则名称", 40)
    if name == BUILTIN_RULE["name"] or _is_reserved_win_name(name):
        raise ValueError("规则名称保留或与内置规则重名")
    if "blocks" in data:
        blocks = _validate_blocks(data["blocks"])
        fields = _summary(blocks)
    else:
        fields = _legacy_fields(data)
        blocks = _legacy_to_blocks(fields)
    return dict(fields, name=name, blocks_json=json.dumps(blocks, ensure_ascii=False))


def _legacy_fields(data: dict) -> dict:
    fields = {}
    for key, label, limit in (("prefix", "前缀", 60), ("mid_tag", "渠道标签", 60)):
        value = data.get(key, "")
        if not isinstance(value, str) or (not value and key != "mid_tag") or len(value) > limit:
            raise ValueError(f"{label}长度应为 {0 if key == 'mid_tag' else 1}–{limit} 个字符")
        if value.strip() != value or _INVALID.search(value) or value in {".", ".."}:
            raise ValueError(f"{label}不能包含首尾空格或非法文件名字符")
        fields[key] = value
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


def _rule(row: sqlite3.Row | dict) -> dict:
    data = dict(row, builtin=False, require_id=bool(row["require_id"]))
    encoded = data.pop("blocks_json")
    data["blocks"] = json.loads(encoded) if encoded else _legacy_to_blocks(data)
    return data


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
        # Serialize the check and migration across processes on first use.
        with db:
            db.execute("BEGIN IMMEDIATE")
            if "blocks_json" not in {r[1] for r in db.execute("PRAGMA table_info(naming_rules)")}:
                db.execute("ALTER TABLE naming_rules ADD COLUMN blocks_json TEXT")

    def list_rules(self) -> list[dict]:
        with self._connect() as db:
            rows = db.execute("SELECT * FROM naming_rules ORDER BY created_at, rowid")
            return [deepcopy(BUILTIN_RULE), *map(_rule, rows)]

    def create_rule(self, payload: dict, username: str) -> dict:
        fields = _rule_fields(payload)
        with self._connect(write=True) as db:
            if db.execute("SELECT count(*) FROM naming_rules").fetchone()[0] >= MAX_CUSTOM_RULES:
                raise ValueError(f"最多保存 {MAX_CUSTOM_RULES} 条自定义规则")
            now = _now()
            fields.update(id=uuid4().hex, created_by=username, created_at=now, updated_at=now)
            try:
                db.execute("""INSERT INTO naming_rules
                    (id, name, prefix, mid_tag, separator, id_separator, seq_pad, require_id, blocks_json, created_by, created_at, updated_at)
                    VALUES (:id, :name, :prefix, :mid_tag, :separator, :id_separator, :seq_pad, :require_id,
                            :blocks_json, :created_by, :created_at, :updated_at)""", fields)
            except sqlite3.IntegrityError:
                raise ValueError("规则名称已存在") from None
            return _rule(fields)

    def update_rule(self, rule_id: str, payload: dict, username: str) -> dict:
        if rule_id == BUILTIN_RULE["id"]:
            raise ValueError("内置规则不可修改")
        with self._connect(write=True) as db:
            row = db.execute("SELECT * FROM naming_rules WHERE id=?", (rule_id,)).fetchone()
            if row is None:
                raise KeyError(rule_id)
            current = dict(row)
            # A name-only edit must retain the complete chain. Explicit legacy
            # fields without blocks still use the old client's update semantics.
            if current["blocks_json"] and not _LEGACY_KEYS.intersection(payload) and "blocks" not in payload:
                current["blocks"] = json.loads(current["blocks_json"])
            fields = _rule_fields({**current, **payload})
            fields.update(id=rule_id, updated_at=_now())
            try:
                db.execute("""UPDATE naming_rules SET name=:name, prefix=:prefix, mid_tag=:mid_tag,
                    separator=:separator, id_separator=:id_separator, seq_pad=:seq_pad,
                    require_id=:require_id, blocks_json=:blocks_json, updated_at=:updated_at WHERE id=:id""", fields)
            except sqlite3.IntegrityError:
                raise ValueError("规则名称已存在") from None
            return _rule({**current, **fields})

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
