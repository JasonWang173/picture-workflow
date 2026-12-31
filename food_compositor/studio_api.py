"""Template Studio REST API & streaming batch orchestration.

Mounted into ``server.py`` under ``/api/studio``. Reuses the shared bounded
``ProcessPoolExecutor`` (``execution.py``), disk space guard (``storage_guard.py``),
cooperative cancellation (``cancellation.py``), and foreground activity signal
(``activity.py``) so 2-core / 3.5GB hosts stay safe under load.
"""
from __future__ import annotations

import asyncio
import hashlib
import io
import json
import logging
import os
import re
import shutil
import tempfile
import time
import uuid
import zipfile
from concurrent.futures import FIRST_COMPLETED, Future, wait
from concurrent.futures.process import BrokenProcessPool
from datetime import datetime, timedelta, timezone
from pathlib import Path
from threading import Lock
from typing import Annotated, Any, Callable, Optional
from urllib.parse import quote, unquote

from fastapi import APIRouter, BackgroundTasks, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response
from PIL import Image, UnidentifiedImageError
from starlette.concurrency import run_in_threadpool

from .activity import foreground_work
from .cancellation import CompositionCancelled, cancellation_scope
from .execution import composition_result, submit_composition, worker_count
from .image_conversion import capabilities as image_capabilities
from .lifecycle import ServiceShuttingDown, lifecycle
from .storage_guard import StorageFull, ensure_space
from .studio_compression import EXTENSIONS, check_output_size, target_kb
from .studio_progress import load_items, stage_items
from .studio_engine import (
    DISPLAY_FONTS,
    MAX_STUDIO_INPUT_PIXELS,
    StudioMemoryBudgetError,
    check_studio_memory_limit,
    estimate_studio_memory,
    font_supports_text_chars,
    has_cutout,
    merge_recipe_override,
    render_font_sample,
    render_studio_image,
    validate_override,
    validate_recipe,
)
from .studio_store import LogoInUseError, RecipeConflictError, StudioStore

LOGGER = logging.getLogger(__name__)
_POOL_INTERRUPTED = "服务端图片渲染进程意外中断，请重试"

_BATCH_ID_RE = re.compile(r"^[0-9a-f]{16}$")
_ASSET_KEY_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_SAFE_FILENAME_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f\x7f]+')
_FINISHED_STATUSES = {"done", "failed", "cancelled"}
_MAX_LOGO_BYTES = 20 * 1024 * 1024
_MAX_JSON_BODY_BYTES = 2 * 1024 * 1024
_DEFAULT_RETENTION_HOURS = int(os.environ.get("STUDIO_BATCH_RETENTION_HOURS", "24"))


def _safe_child_path(allowed_dir: Path, filename: str) -> Path:
    """Resolve ``filename`` inside ``allowed_dir`` and strictly reject path escape."""
    clean = Path(filename or "").name
    if not clean or clean in {".", ".."} or clean != filename:
        raise HTTPException(status_code=400, detail="非法文件路径")
    allowed_resolved = allowed_dir.resolve()
    target = (allowed_resolved / clean).resolve()
    if not target.is_relative_to(allowed_resolved) or target == allowed_resolved:
        raise HTTPException(status_code=400, detail="非法文件路径")
    return target


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _repair_utf8(value: str | None) -> str | None:
    if not value:
        return value
    try:
        return value.encode("latin-1").decode("utf-8")
    except (UnicodeEncodeError, UnicodeDecodeError):
        return value


def _sanitize_stem(filename: str | None, fallback: str = "image") -> str:
    name = (_repair_utf8(filename) or "").replace("\\", "/").rsplit("/", 1)[-1]
    stem = Path(name).stem
    cleaned = _SAFE_FILENAME_RE.sub("_", stem).strip(" ._")[:60].rstrip(" ._")
    return cleaned or fallback


def _safe_input_suffix(filename: str | None) -> str:
    suffix = Path(filename or "").suffix.lower()
    if suffix in {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tif", ".tiff", ".gif", ".heic", ".heif", ".avif"}:
        return suffix
    return ".img"


def _file_etag(path: Path) -> str:
    stat = path.stat()
    raw = f"{stat.st_ino}-{stat.st_mtime_ns}-{stat.st_size}".encode("ascii")
    return f'"{hashlib.sha256(raw).hexdigest()[:24]}"'


def _build_output_filename(
    index: int,
    original_name: str,
    name_prefix: str,
    naming_mode: str,
    output_format: str,
    total_hint: int,
    sequence_start: int = 1,
) -> str:
    ext = EXTENSIONS[output_format]
    seq_width = max(3, len(str(sequence_start + max(1, total_hint) - 1)))
    seq = f"{sequence_start + index - 1:0{seq_width}d}"
    stem = _sanitize_stem(original_name, fallback=f"img_{seq}")
    clean_prefix = _SAFE_FILENAME_RE.sub("_", (name_prefix or "").strip()).strip(" ._")[:40]
    if naming_mode == "sequence":
        return f"{clean_prefix}_{seq}{ext}" if clean_prefix else f"{seq}{ext}"
    if clean_prefix:
        return f"{clean_prefix}_{seq}_{stem}{ext}"
    return f"{seq}_{stem}{ext}"


def _render_studio_preview_worker(
    source_path: str,
    recipe: dict[str, Any],
    override: dict[str, Any] | None,
    logo_paths: dict[str, str],
    temp_assets: dict[str, str],
    font_specs: dict[str, tuple[str, int]],
    fallback_font: tuple[str, int] | None,
) -> tuple[bytes, dict[str, Any]]:
    """Top-level pickleable worker for single-image precision previews."""
    return render_studio_image(
        source_path,
        recipe,
        override=override,
        logo_paths=logo_paths,
        temp_assets=temp_assets,
        font_specs=font_specs,
        fallback_font=fallback_font,
    )


def _result_thumbnail(data: bytes, dest: Path) -> bool:
    """Build once in the bounded worker from the final pixels, never on a GET."""
    tmp = dest.with_name(f".{dest.name}.{uuid.uuid4().hex[:8]}.tmp")
    try:
        # A two-column review shows up to 444 x 250 pixels for a landscape card.
        bounds = (512, 320)
        ensure_space(dest.parent, bounds[0] * bounds[1] * 4 + 65536)
        with Image.open(io.BytesIO(data)) as image:
            image.draft("RGB", bounds)
            image.thumbnail(bounds, Image.Resampling.LANCZOS)
            image.save(tmp, "PNG", compress_level=2)
        tmp.replace(dest)
        return True
    except (OSError, ValueError, MemoryError, Image.DecompressionBombError):
        # A missing thumbnail must not invalidate a successfully written deliverable.
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass  # The batch cleanup also covers orphaned thumbnail files.
        return False


def _item_target_kb(recipe: dict[str, Any], override: dict[str, Any] | None) -> int | None:
    """Use the same validated sparse output patch as the renderer, including retries."""
    compression = (override or {}).get("compression")
    if compression:
        return target_kb({"compression": {**recipe.get("compression", {}), **compression}})
    return target_kb(recipe)


def _render_studio_item_worker(
    source_path: str,
    output_dir: str,
    output_stem: str,
    recipe: dict[str, Any],
    override: dict[str, Any] | None,
    logo_paths: dict[str, str],
    temp_assets: dict[str, str],
    font_specs: dict[str, tuple[str, int]],
    fallback_font: tuple[str, int] | None,
    cancel_marker: str | None = None,
) -> dict[str, Any]:
    """Top-level pickleable worker for batch items running inside ProcessPoolExecutor."""
    def execute() -> dict[str, Any]:
        data, meta = render_studio_image(
            source_path,
            recipe,
            override=override,
            logo_paths=logo_paths,
            temp_assets=temp_assets,
            font_specs=font_specs,
            fallback_font=fallback_font,
        )
        ext = EXTENSIONS[meta["format"]]
        dest_dir = Path(output_dir)
        dest_dir.mkdir(parents=True, exist_ok=True)
        ensure_space(dest_dir, len(data) + 65536)
        final_name = f"{output_stem}{ext}"
        dest = dest_dir / final_name
        tmp = dest_dir / f".{final_name}.{uuid.uuid4().hex[:8]}.tmp"
        try:
            tmp.write_bytes(data)
            written = tmp.stat().st_size
            check_output_size(written, _item_target_kb(recipe, override), len(data))
            tmp.replace(dest)
        except BaseException:
            tmp.unlink(missing_ok=True)
            raise
        has_thumb = _result_thumbnail(data, dest.with_suffix(".thumb.png"))
        return {**meta, "bytes": written, "output_file": final_name, "has_thumbnail": has_thumb}

    if cancel_marker:
        with cancellation_scope(cancel_marker):
            return execute()
    return execute()


async def _read_json_body(request: Request, *, max_bytes: int = _MAX_JSON_BODY_BYTES, allow_empty: bool = False) -> dict[str, Any]:
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > max_bytes:
            raise HTTPException(status_code=413, detail="请求体过大")
    if not body.strip():
        if allow_empty:
            return {}
        raise HTTPException(status_code=400, detail="请求体不能为空")
    try:
        parsed = json.loads(body.decode("utf-8"))
    except (ValueError, UnicodeDecodeError, RecursionError):
        raise HTTPException(status_code=400, detail="JSON 请求格式不正确") from None
    if not isinstance(parsed, dict):
        raise HTTPException(status_code=400, detail="请求体必须是 JSON 对象")
    return parsed


def _verified_size(path: Path, item: dict[str, Any]) -> int:
    """Never serve a changed master, even from a pre-upgrade batch."""
    size = path.stat().st_size
    try:
        check_output_size(size, item.get("target_kb"), item.get("output_bytes"))
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None
    return size


class StudioJobs:
    """Controller for Template Studio assets, recipes, previews, and streaming batches."""

    def __init__(
        self,
        root: str | Path,
        store: StudioStore,
        get_owner: Callable[[Request, Response | None], str | None],
        save_upload: Callable[..., Any],
        *,
        get_username: Callable[[Request], str | None] | None = None,
        save_to_template_library: Callable[..., dict[str, Any]] | None = None,
        max_files: int = 1000,
        max_file_mb: int = 200,
        max_batch_bytes: int = 8192 * 1024 * 1024,
    ):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self.store = store
        self.get_owner = get_owner
        self.save_upload = save_upload
        self.get_username = get_username
        self.save_to_template_library = save_to_template_library
        self.max_files = max_files
        self.max_file_mb = max_file_mb
        self.max_file_bytes = max_file_mb * 1024 * 1024
        self.max_batch_bytes = max_batch_bytes
        self._glyph_lock = Lock()
        self._saving_batches: set[str] = set()
        self._save_lock = Lock()
        self._zip_lock = Lock()
        self._locks = [Lock() for _ in range(64)]
        self._runner_lock = Lock()
        self._running: dict[str, str] = {}
        self._bg_tasks: set[asyncio.Task[Any]] = set()
        self._shutting_down = False
        self.router = self._build_router()

    def startup(self) -> None:
        """Reset shutdown flag on app lifespan startup (supports repeated TestClient lifespans)."""
        with self._runner_lock:
            self._shutting_down = False

    def active_count(self) -> int:
        with self._runner_lock:
            return len(self._bg_tasks)

    def begin_shutdown(self) -> None:
        with self._runner_lock:
            self._shutting_down = True

    async def shutdown(self, timeout: float = 12.0) -> None:
        self.begin_shutdown()
        with self._runner_lock:
            tasks = list(self._bg_tasks)
        if tasks:
            _, pending = await asyncio.wait(tasks, timeout=timeout)
            if pending:
                LOGGER.warning("仍有 %d 个模板工坊批次尚未退出", len(pending))

    @property
    def tmp_root(self) -> Path:
        path = self.root / "_tmp"
        path.mkdir(parents=True, exist_ok=True)
        return path

    def _make_temp_dir(self, prefix: str) -> Path:
        return Path(tempfile.mkdtemp(prefix=prefix, dir=str(self.tmp_root)))

    def lock(self, batch_id: str) -> Lock:
        return self._locks[hash(batch_id) % len(self._locks)]

    def _batch_dir(self, batch_id: str) -> Path:
        if not _BATCH_ID_RE.fullmatch(batch_id or ""):
            raise HTTPException(status_code=404, detail="模板工坊批次不存在")
        path = (self.root / batch_id).resolve()
        if path.parent != self.root.resolve() or not path.is_dir():
            raise HTTPException(status_code=404, detail="模板工坊批次不存在或已过期")
        return path

    def _state_path(self, batch_dir: Path) -> Path:
        return batch_dir / "state.json"

    def _read_state(self, batch_dir: Path) -> dict[str, Any]:
        path = self._state_path(batch_dir)
        for attempt in range(8):
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                if not isinstance(data, dict):
                    raise HTTPException(status_code=404, detail="模板工坊批次不存在或已过期")
                state = load_items(batch_dir, data)
                # v1 quality jobs omitted the target, and PNG jobs could report
                # oversized files as successful. Reconcile without rewriting on GET.
                for item in state.get("items", {}).values():
                    if item.get("status") != "done":
                        continue
                    if item.get("target_kb") is None and "recipe" in state:
                        current = state.get("retry_recipes", {}).get(item.get("retry_key"), state["recipe"])
                        item["target_kb"] = _item_target_kb(current, item.get("override"))
                    if item.get("output_bytes") is not None:
                        try:
                            check_output_size(item["output_bytes"], item.get("target_kb"))
                        except ValueError as exc:
                            item.update(status="failed", error=str(exc), output_file=None, output_name=None,
                                        output_bytes=None, has_thumbnail=False)
                return state
            except FileNotFoundError:
                raise HTTPException(status_code=404, detail="模板工坊批次不存在或已过期") from None
            except (PermissionError, json.JSONDecodeError):
                if attempt == 7:
                    raise
                time.sleep(0.02)
        raise HTTPException(status_code=404, detail="模板工坊批次不存在或已过期")

    def _write_state(self, batch_dir: Path, state: dict[str, Any]) -> None:
        revision = state["revision"] = state.get("revision", 0) + 1
        # Replacement uploads create fresh rows. Every other public row mutation
        # accompanies a status transition, including retries and cancellation.
        for item in state.get("items", {}).values():
            if item.get("_last_status") != item.get("status"):
                item["_revision"] = revision
                item["_last_status"] = item.get("status")
        path = self._state_path(batch_dir)
        tmp = path.with_name(f"state.{uuid.uuid4().hex[:8]}.tmp")
        with stage_items(batch_dir, state, state.get("status") in _FINISHED_STATUSES) as snapshot:
            try:
                tmp.write_text(json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
                for attempt in range(10):
                    try:
                        tmp.replace(path)
                        break
                    except OSError:
                        if attempt == 9:
                            raise
                        time.sleep(0.02)
            except BaseException:
                tmp.unlink(missing_ok=True)
                raise

    def _owned_state(self, batch_id: str, request: Request) -> tuple[Path, dict[str, Any]]:
        batch_dir = self._batch_dir(batch_id)
        with self.lock(batch_id):
            state = self._read_state(batch_dir)
        owner = state.get("owner")
        if not owner or owner != self.get_owner(request, None):
            raise HTTPException(status_code=404, detail="模板工坊批次不存在或已过期")
        if self.get_username and state.get("username") != self.get_username(request):
            raise HTTPException(status_code=404, detail="模板工坊批次不存在或已过期")
        return batch_dir, state

    def _snapshot_batch_logos(
        self,
        batch_dir: Path,
        recipe: dict[str, Any],
        logo_snapshots: dict[str, str],
        override: dict[str, Any] | None = None,
    ) -> None:
        """Snapshot every public logo referenced by ``recipe`` (including disabled layers
        that a per-image override might later enable) into ``batch_dir/assets/logos/`` and
        record the exact filename in ``logo_snapshots`` so deleting a public logo never
        breaks an in-flight batch or item retry and no wildcard glob is ever used."""
        logos_dir = batch_dir / "assets" / "logos"
        logos_dir.mkdir(parents=True, exist_ok=True)
        try:
            effective = merge_recipe_override(recipe, override) if override else recipe
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        logo_ids: set[str] = set()
        for src_recipe in (recipe, effective):
            for wm in src_recipe.get("watermarks", []):
                if wm.get("source_type") == "logo" and wm.get("logo_id"):
                    lid = str(wm["logo_id"]).strip()
                    if not _ASSET_KEY_RE.fullmatch(lid):
                        raise HTTPException(status_code=400, detail=f"水印 logo_id 格式无效：{lid}")
                    logo_ids.add(lid)
        for lid in logo_ids:
            existing_name = logo_snapshots.get(lid)
            if existing_name:
                existing_path = _safe_child_path(logos_dir, existing_name)
                if existing_path.is_file():
                    continue
            resolved = self.store.resolve_logo_path(lid)
            if resolved is None or not resolved.is_file():
                # Only fail immediately if currently enabled; disabled missing logos fail if enabled later.
                if any(
                    wm.get("enabled", True) and wm.get("source_type") == "logo" and wm.get("logo_id") == lid
                    for wm in effective.get("watermarks", [])
                ):
                    raise HTTPException(status_code=400, detail=f"水印 Logo 不存在或已被删除：{lid}")
                continue
            size = resolved.stat().st_size
            ensure_space(logos_dir, size + 65536)
            suffix = _safe_input_suffix(resolved.name)
            filename = f"{lid}{suffix}"
            dest = _safe_child_path(logos_dir, filename)
            tmp = _safe_child_path(logos_dir, f".{lid}.{uuid.uuid4().hex[:8]}.tmp")
            try:
                shutil.copyfile(resolved, tmp)
                tmp.replace(dest)
            except BaseException:
                tmp.unlink(missing_ok=True)
                raise
            logo_snapshots[lid] = filename

    def _resolve_recipe_resources(
        self,
        recipe: dict[str, Any],
        *,
        logos_dir: Path | None = None,
        uploads_dir: Path | None = None,
        logo_snapshots: dict[str, str] | None = None,
        uploaded_assets: dict[str, str] | None = None,
        override: dict[str, Any] | None = None,
    ) -> tuple[dict[str, str], dict[str, str], dict[str, tuple[str, int]], tuple[str, int] | None]:
        try:
            effective = merge_recipe_override(recipe, override) if override else recipe
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        logo_paths: dict[str, str] = {}
        temp_assets: dict[str, str] = {}
        for wm in effective.get("watermarks", []):
            if not wm.get("enabled", True):
                continue
            if wm["source_type"] == "logo":
                lid = str(wm.get("logo_id", "")).strip()
                if lid and not _ASSET_KEY_RE.fullmatch(lid):
                    raise HTTPException(status_code=400, detail=f"水印 logo_id 格式无效：{lid}")
                if lid and lid not in logo_paths:
                    snap: Path | None = None
                    if logos_dir is not None and logo_snapshots and lid in logo_snapshots:
                        candidate = _safe_child_path(logos_dir, str(logo_snapshots[lid]))
                        if candidate.is_file():
                            snap = candidate
                    resolved = snap if snap is not None else self.store.resolve_logo_path(lid)
                    if resolved is None:
                        raise HTTPException(status_code=400, detail=f"水印 Logo 不存在或已被删除：{lid}")
                    logo_paths[lid] = str(resolved)
            else:
                key = str(wm.get("asset_key", "")).strip()
                if key and not _ASSET_KEY_RE.fullmatch(key):
                    raise HTTPException(status_code=400, detail=f"水印 asset_key 格式无效：{key}")
                if key and key not in temp_assets and uploads_dir is not None and uploaded_assets and key in uploaded_assets:
                    candidate = _safe_child_path(uploads_dir, str(uploaded_assets[key]))
                    if candidate.is_file():
                        temp_assets[key] = str(candidate)
        if not (any(t.get("enabled", True) and t.get("content", "").strip() for t in effective.get("texts", []))
                or any(s["category"] == "callout" and s["enabled"] and s["opacity"] > 0 and s["callout_text"].strip()
                       for s in effective.get("shapes", []))):
            return logo_paths, temp_assets, {}, None
        font_specs = self.store.font_map()
        fallback_font = self.store.default_font_spec()
        return logo_paths, temp_assets, font_specs, fallback_font

    def _summarize_state(self, batch_id: str, state: dict[str, Any], *,
                         since: Optional[int] = None, summary: bool = False) -> dict[str, Any]:
        revision = state.get("revision", 0)
        delta = since is not None and 0 < since <= revision and not summary
        items_dict: dict[str, dict[str, Any]] = state.get("items", {})
        ordered_items = [items_dict[k] for k in sorted(items_dict, key=lambda x: int(x))]
        public_items = []
        succeeded = failed = processing = queued = cancelled = 0
        for item in ordered_items:
            st = item.get("status", "queued")
            if st == "done":
                succeeded += 1
            elif st == "failed":
                failed += 1
            elif st == "processing":
                processing += 1
            elif st == "cancelled":
                cancelled += 1
            else:
                queued += 1
            if summary or (delta and item.get("_revision", revision) <= since):
                continue
            idx = int(item["index"])
            public_items.append({
                "index": idx,
                "status": st,
                "original_name": item.get("original_name", ""),
                "output_name": item.get("output_name"),
                "original_bytes": int(item.get("original_bytes", 0)),
                "output_bytes": item.get("output_bytes"),
                "target_kb": item.get("target_kb"),
                "has_thumbnail": bool(st == "done" and item.get("has_thumbnail")),
                "width": item.get("width"),
                "height": item.get("height"),
                "original_width": item.get("original_width"),
                "original_height": item.get("original_height"),
                "format": item.get("format"),
                "quality": item.get("quality"),
                "has_alpha": item.get("has_alpha"),
                "subsampling": item.get("subsampling"),
                "luma_priority": item.get("luma_priority"),
                "warnings": item.get("warnings", []),
                "has_override": bool(item.get("override")),
                "error": item.get("error"),
                "output_url": f"/api/studio/batches/{batch_id}/items/{idx}/output" if st == "done" else None,
            })

        uploaded = len(ordered_items)
        total = uploaded if state.get("upload_complete") else max(int(state.get("expected_count", 0)), uploaded)
        done = succeeded + failed + cancelled
        return {
            "id": batch_id,
            "batch_id": batch_id,
            "status": state["status"],
            "upload_complete": bool(state.get("upload_complete")),
            "auto_process": bool(state.get("auto_process", True)),
            "expected_count": int(state.get("expected_count", 0)),
            "total": total,
            "uploaded": uploaded,
            "done": done,
            "succeeded": succeeded,
            "failed": failed,
            "processing": processing,
            "queued": queued,
            "cancelled": cancelled,
            "name_prefix": state.get("name_prefix", ""),
            "naming_mode": state.get("naming_mode", "original"),
            "sequence_start": state.get("sequence_start", 1),
            "created_at": state.get("created_at"),
            "finished_at": state.get("finished_at"),
            "error": state.get("error"),
            "items": public_items,
            "revision": revision,
            "delta": delta,
            "status_url": f"/api/studio/batches/{batch_id}",
            "download_url": f"/api/studio/batches/{batch_id}/download",
            "save_to_templates_url": f"/api/studio/batches/{batch_id}/save-to-templates",
        }

    @staticmethod
    def _saved_templates(batch_dir: Path) -> dict[int, dict[str, Any]]:
        # Separate append-only receipts keep the progress file small and survive reloads.
        receipts: dict[int, dict[str, Any]] = {}
        try:
            with (batch_dir / "templates.jsonl").open(encoding="utf-8") as stream:
                for line in stream:
                    index, template = json.loads(line)
                    receipts[index] = template
        except FileNotFoundError:
            pass
        except (OSError, ValueError, TypeError):
            raise HTTPException(status_code=409, detail="入库记录暂时无法读取，请先核对模板库") from None
        return receipts

    def _schedule_runner(self, batch_id: str) -> bool:
        """Schedule a detached asyncio task so HTTP upload slots release immediately."""
        lifecycle.require_running()
        runner_token = uuid.uuid4().hex
        with self._runner_lock:
            if self._shutting_down or batch_id in self._running:
                return False
            self._running[batch_id] = runner_token
        try:
            loop = asyncio.get_running_loop()
            task = loop.create_task(self._run_batch_async(batch_id, runner_token))
        except RuntimeError:
            with self._runner_lock:
                if self._running.get(batch_id) == runner_token:
                    self._running.pop(batch_id, None)
            raise
        with self._runner_lock:
            self._bg_tasks.add(task)
        task.add_done_callback(lambda t, bid=batch_id, tok=runner_token: self._on_bg_task_done(t, bid, tok))
        return True

    def _on_bg_task_done(self, task: asyncio.Task[Any], batch_id: str, runner_token: str) -> None:
        with self._runner_lock:
            self._bg_tasks.discard(task)
            if self._running.get(batch_id) == runner_token:
                self._running.pop(batch_id, None)
        if not task.cancelled():
            exc = task.exception()
            if exc is not None:
                LOGGER.exception("模板工坊后台任务异常", exc_info=exc)

    async def _run_batch_async(self, batch_id: str, runner_token: str) -> None:
        await run_in_threadpool(self._run_batch, batch_id, runner_token)

    def _run_batch(self, batch_id: str, runner_token: str) -> None:
        batch_dir = self.root / batch_id
        cancel_marker = batch_dir / "cancel.requested"
        futures: dict[Future[dict[str, Any]], int] = {}
        pool_retried: set[int] = set()

        def check_shutdown():
            if self._shutting_down or lifecycle.is_shutting_down():
                raise ServiceShuttingDown()

        def check_cancel() -> None:
            check_shutdown()
            if cancel_marker.exists():
                raise CompositionCancelled("任务已取消")

        def claim_next_items(
            limit: int,
        ) -> list[tuple[int, dict[str, Any], dict[str, Any], dict[str, str], dict[str, str]]]:
            if limit <= 0 or cancel_marker.exists():
                return []
            claimed: list[tuple[int, dict[str, Any], dict[str, Any], dict[str, str], dict[str, str]]] = []
            with self.lock(batch_id):
                state = self._read_state(batch_dir)
                if state["status"] in {"cancelled", "cancelling"} or cancel_marker.exists():
                    return []
                items = state["items"]
                logo_snaps = dict(state.get("logo_snapshots", {}))
                uploaded_assets = dict(state.get("uploaded_assets", {}))
                for key in sorted(items, key=lambda x: int(x)):
                    if len(claimed) >= limit:
                        break
                    item = items[key]
                    if item["status"] == "queued":
                        item["status"] = "processing"
                        item["error"] = None
                        current = state.get("retry_recipes", {}).get(item.get("retry_key"), state["recipe"])
                        item["target_kb"] = _item_target_kb(current, item.get("override"))
                        claimed.append((int(key), dict(item), current, logo_snaps, uploaded_assets))
                if claimed:
                    if state["upload_complete"] and state["status"] != "processing":
                        state["status"] = "processing"
                    self._write_state(batch_dir, state)
            return claimed

        def record_completions(completed: list[tuple[int, Future[dict[str, Any]]]]) -> None:
            with self._runner_lock:
                if self._running.get(batch_id) != runner_token:
                    return
                with self.lock(batch_id):
                    state = self._read_state(batch_dir)
                    for idx, future in completed:
                        key = str(idx)
                        item = state["items"].get(key)
                        if item is None:
                            continue
                        if future.cancelled():
                            item["status"] = "cancelled"
                            item["error"] = None
                        else:
                            try:
                                meta = composition_result(future)
                            except BrokenProcessPool:
                                LOGGER.warning("渲染进程池中断：批次 %s，第 %s 项", batch_id, idx, exc_info=True)
                                if cancel_marker.exists() or state["status"] in {"cancelled", "cancelling"}:
                                    item.update(status="cancelled", error=None)
                                elif idx in pool_retried or state["status"] in _FINISHED_STATUSES:
                                    item.update(status="failed", error=_POOL_INTERRUPTED)
                                else:
                                    pool_retried.add(idx)
                                    item.update(status="queued", error=None)
                            except CompositionCancelled:
                                item["status"] = "cancelled"
                                item["error"] = None
                            except Exception as exc:
                                item["status"] = "failed"
                                item["error"] = str(exc) or "图片处理失败"
                            else:
                                total_hint = max(int(state.get("expected_count", 1)), len(state["items"]))
                                item["status"] = "done"
                                item["error"] = None
                                item["output_file"] = meta["output_file"]
                                item["output_name"] = _build_output_filename(
                                    idx,
                                    item.get("original_name", ""),
                                    state.get("name_prefix", ""),
                                    state.get("naming_mode", "original"),
                                    meta["format"],
                                    total_hint,
                                    state.get("sequence_start", 1),
                                )
                                item["output_bytes"] = int(meta["bytes"])
                                item["target_kb"] = meta.get("target_kb")
                                item["has_thumbnail"] = meta.get("has_thumbnail", False)
                                item["width"] = int(meta["width"])
                                item["height"] = int(meta["height"])
                                item["original_width"] = int(meta.get("original_width", 0))
                                item["original_height"] = int(meta.get("original_height", 0))
                                item["format"] = meta["format"]
                                item["quality"] = meta.get("quality")
                                item["has_alpha"] = meta.get("has_alpha")
                                item["subsampling"] = meta.get("subsampling")
                                item["luma_priority"] = bool(meta.get("luma_priority", False))
                                item["warnings"] = list(meta.get("warnings", []))
                    self._write_state(batch_dir, state)

        try:
            with foreground_work():
                while True:
                    check_shutdown()
                    if cancel_marker.exists():
                        for fut in list(futures):
                            fut.cancel()
                        break

                    capacity = max(1, worker_count()) - len(futures)
                    claimed = claim_next_items(capacity)
                    for idx, item, recipe, logo_snaps, uploaded_assets in claimed:
                        check_shutdown()
                        try:
                            item_override = item.get("override")
                            logo_paths, temp_assets, font_specs, fallback_font = self._resolve_recipe_resources(
                                recipe,
                                logos_dir=batch_dir / "assets" / "logos",
                                uploads_dir=batch_dir / "assets" / "uploads",
                                logo_snapshots=logo_snaps,
                                uploaded_assets=uploaded_assets,
                                override=item_override,
                            )
                            source_path = _safe_child_path(batch_dir / "inputs", item["input_file"])
                            ensure_space(batch_dir, 2 * 1024 * 1024)
                            est_bytes = estimate_studio_memory(
                                source_path,
                                recipe,
                                override=item_override,
                                logo_paths=logo_paths,
                                temp_assets=temp_assets,
                            )
                            check_studio_memory_limit(est_bytes)
                            fut = submit_composition(
                                _render_studio_item_worker,
                                str(source_path),
                                str(batch_dir / "outputs"),
                                f"item-{idx:05d}",
                                recipe,
                                item_override,
                                logo_paths,
                                temp_assets,
                                font_specs,
                                fallback_font,
                                str(cancel_marker),
                                estimated_bytes=est_bytes,
                                cancel_check=check_cancel,
                                retry_broken_pool=False,  # share one retry with result() failures
                            )
                            futures[fut] = idx
                        except ServiceShuttingDown:
                            raise
                        except BrokenProcessPool as exc:
                            # Use the same ownership, cancellation and per-index checks as result().
                            failed = Future()
                            failed.set_exception(exc)
                            record_completions([(idx, failed)])
                        except CompositionCancelled:
                            with self.lock(batch_id):
                                state = self._read_state(batch_dir)
                                if str(idx) in state["items"]:
                                    state["items"][str(idx)]["status"] = "cancelled"
                                    self._write_state(batch_dir, state)
                            break
                        except Exception as exc:
                            detail = exc.detail if isinstance(exc, HTTPException) else (str(exc) or "提交处理失败")
                            with self.lock(batch_id):
                                state = self._read_state(batch_dir)
                                if str(idx) in state["items"]:
                                    state["items"][str(idx)]["status"] = "failed"
                                    state["items"][str(idx)]["error"] = str(detail)
                                    self._write_state(batch_dir, state)

                    if not futures:
                        # Atomically verify ownership + whether anything else is queued or if we can finalize/exit.
                        with self._runner_lock:
                            if self._running.get(batch_id) != runner_token:
                                return
                            with self.lock(batch_id):
                                state = self._read_state(batch_dir)
                                has_queued = any(it["status"] == "queued" for it in state["items"].values())
                                if has_queued and not cancel_marker.exists():
                                    continue
                                if cancel_marker.exists():
                                    for it in state["items"].values():
                                        if it["status"] in {"queued", "processing"}:
                                            it["status"] = "cancelled"
                                    state["status"] = "cancelled"
                                    state["error"] = None
                                    state["finished_at"] = _utc_now()
                                    self._write_state(batch_dir, state)
                                elif state.get("upload_complete"):
                                    succeeded = sum(1 for it in state["items"].values() if it["status"] == "done")
                                    if succeeded > 0:
                                        state["status"] = "done"
                                        state["error"] = None
                                    else:
                                        state["status"] = "failed"
                                        state["error"] = "批次中所有图片均处理失败，请检查原图或配方设置后重试"
                                    state["finished_at"] = _utc_now()
                                    self._write_state(batch_dir, state)
                            self._running.pop(batch_id, None)
                        return

                    completed, _ = wait(futures, timeout=0.1, return_when=FIRST_COMPLETED)
                    if completed:
                        record_completions([(futures.pop(fut), fut) for fut in completed])
        except ServiceShuttingDown:
            for future in futures:
                future.cancel()
            record_completions([(idx, fut) for fut, idx in futures.items() if fut.done() and not fut.cancelled()])
            futures.clear()
            with self._runner_lock:
                if self._running.get(batch_id) == runner_token:
                    with self.lock(batch_id):
                        state = self._read_state(batch_dir)
                        for item in state["items"].values():
                            if item["status"] in {"queued", "processing"}:
                                item.update(status="failed", error="服务重启导致处理中断，请重试")
                        state.update(status="failed", error="服务重启导致该批次中断，请重新上传处理", finished_at=_utc_now())
                        self._write_state(batch_dir, state)
        except Exception as exc:
            LOGGER.exception("模板工坊批处理运行异常：%s", batch_id)
            with self._runner_lock:
                if self._running.get(batch_id) == runner_token:
                    with self.lock(batch_id):
                        try:
                            state = self._read_state(batch_dir)
                            state["status"] = "failed"
                            state["error"] = str(exc) if isinstance(exc, StorageFull) else "批处理发生内部错误，请重试"
                            for row in state["items"].values():
                                if row["status"] in {"queued", "processing"}:
                                    row.update(status="failed", error=state["error"])
                            state["finished_at"] = _utc_now()
                            self._write_state(batch_dir, state)
                        except Exception:
                            pass
        finally:
            if futures:
                if cancel_marker.exists():
                    for fut in futures:
                        fut.cancel()
                while not (self._shutting_down or lifecycle.is_shutting_down()) and any(not f.done() for f in futures):
                    wait(futures, timeout=.1)
                record_completions([(idx, fut) for fut, idx in futures.items() if fut.done()])
            with self._runner_lock:
                is_owner = self._running.get(batch_id) == runner_token
                if is_owner and cancel_marker.exists():
                    with self.lock(batch_id):
                        try:
                            state = self._read_state(batch_dir)
                            for it in state["items"].values():
                                if it["status"] in {"queued", "processing"}:
                                    it["status"] = "cancelled"
                            state["status"] = "cancelled"
                            state["error"] = None
                            state["finished_at"] = _utc_now()
                            self._write_state(batch_dir, state)
                        except Exception:
                            pass
                if is_owner:
                    self._running.pop(batch_id, None)

    def purge(self, *, interrupted: bool = False) -> None:
        """Clean expired runtime/studio batches, corrupt/orphaned dirs, stale ``_tmp`` dirs, and mark interrupted ones on boot."""
        if not self.root.is_dir():
            return
        now = datetime.now(timezone.utc)
        # Clean transient preview/logo/download temp directories under runtime/studio/_tmp/
        tmp_dir = self.root / "_tmp"
        if tmp_dir.is_dir():
            for entry in tmp_dir.iterdir():
                try:
                    age_sec = now.timestamp() - entry.stat().st_mtime
                    if interrupted or age_sec > 3600:
                        if entry.is_dir():
                            shutil.rmtree(entry, ignore_errors=True)
                        else:
                            entry.unlink(missing_ok=True)
                except OSError:
                    LOGGER.warning("模板工坊临时目录清理失败：%s", entry.name, exc_info=True)
        retention = timedelta(hours=max(1, _DEFAULT_RETENTION_HOURS))
        root_resolved = self.root.resolve()
        for batch_dir in list(self.root.iterdir()):
            if not batch_dir.is_dir() or batch_dir.name == "_tmp":
                continue
            batch_id = batch_dir.name
            if not _BATCH_ID_RE.fullmatch(batch_id) or batch_dir.resolve().parent != root_resolved:
                continue
            with self._runner_lock:
                if batch_id in self._running:
                    continue
            state_file = self._state_path(batch_dir)
            if not state_file.is_file():
                try:
                    age_sec = now.timestamp() - batch_dir.stat().st_mtime
                    if interrupted or age_sec > 3600:
                        shutil.rmtree(batch_dir, ignore_errors=True)
                except OSError:
                    LOGGER.warning("模板工坊孤立目录清理失败：%s", batch_id, exc_info=True)
                continue
            try:
                with self.lock(batch_id):
                    try:
                        state = self._read_state(batch_dir)
                    except (json.JSONDecodeError, ValueError, HTTPException):
                        age_sec = now.timestamp() - max(batch_dir.stat().st_mtime, state_file.stat().st_mtime)
                        if interrupted or age_sec > 3600:
                            shutil.rmtree(batch_dir, ignore_errors=True)
                        continue
                    if interrupted and state.get("status") in {"uploading", "processing", "cancelling"}:
                        cancelled = (batch_dir / "cancel.requested").exists()
                        for it in state.get("items", {}).values():
                            if it.get("status") in {"queued", "processing"}:
                                it["status"] = "cancelled" if cancelled else "failed"
                                if not cancelled:
                                    it["error"] = "服务重启导致处理中断，请重试"
                        state["status"] = "cancelled" if cancelled else "failed"
                        state["error"] = None if cancelled else "服务重启导致该批次中断，请重新上传处理"
                        state["finished_at"] = now.isoformat()
                        self._write_state(batch_dir, state)
                        continue
                    if state.get("status") == "uploading":
                        last_activity = state.get("updated_at") or state.get("created_at")
                        if last_activity and datetime.fromisoformat(last_activity) + timedelta(hours=2) <= now:
                            shutil.rmtree(batch_dir, ignore_errors=True)
                        continue
                    if state.get("status") in _FINISHED_STATUSES:
                        stamp = state.get("finished_at") or state.get("created_at")
                        if stamp and datetime.fromisoformat(stamp) + retention <= now:
                            shutil.rmtree(batch_dir, ignore_errors=True)
                            continue
                    for stale_zip in batch_dir.glob("download-*.zip"):
                        if now.timestamp() - stale_zip.stat().st_mtime > 3600:
                            stale_zip.unlink(missing_ok=True)
            except (OSError, ValueError, KeyError, HTTPException):
                LOGGER.warning("模板工坊批次清理失败：%s", batch_id, exc_info=True)

    # ------------------------------------------------------------------
    # Router Definition
    # ------------------------------------------------------------------

    def _build_router(self) -> APIRouter:
        router = APIRouter(prefix="/api/studio", tags=["模板工坊"])

        @router.get("/limits")
        def get_limits() -> dict[str, Any]:
            return {
                "max_files": self.max_files, "max_file_bytes": self.max_file_bytes,
                "max_batch_bytes": self.max_batch_bytes, "max_pixels": MAX_STUDIO_INPUT_PIXELS,
                "max_logo_bytes": _MAX_LOGO_BYTES, "formats": image_capabilities()["input_formats"],
                "retention_hours": max(1, _DEFAULT_RETENTION_HOURS),
            }

        @router.post("/preflight")
        async def preflight(request: Request) -> dict[str, Any]:
            # Older clients sent a bare font -> glyphs map. Validate the shared
            # output settings once per batch, without rendering any image here.
            # Accommodate a direct check of 24 × 256 point paths while bounding JSON parsing.
            groups = await _read_json_body(request, max_bytes=512 * 1024)
            output: dict[str, Any] = {"has_cutout": False}
            callouts = []
            if (isinstance(groups.get("glyphs"), dict) or isinstance(groups.get("compression"), dict)
                    or "shapes" in groups or isinstance(groups.get("recipe"), dict)):
                source = groups["recipe"] if isinstance(groups.get("recipe"), dict) else groups
                try:
                    recipe = validate_recipe({key: source[key] for key in ("compression", "shapes") if key in source})
                    kb = target_kb(recipe)
                except ValueError as exc:
                    raise HTTPException(status_code=400, detail=str(exc)) from exc
                output = {"compression": recipe["compression"], "target_bytes": kb * 1000 if kb else None,
                          "has_cutout": has_cutout(recipe)}
                callouts = [s for s in recipe.get("shapes", []) if s["category"] == "callout" and s["enabled"]
                            and s["opacity"] > 0 and s["callout_text"].strip()]
                groups = groups.get("glyphs", {})
            if not isinstance(groups, dict) or len(groups) > 32 or any(
                not _ASSET_KEY_RE.fullmatch(k) or not isinstance(v, str) or len(v) > 1024 for k, v in groups.items()
            ):
                raise HTTPException(status_code=400, detail="字体预检参数无效")
            if sum(map(len, groups.values())) > 2048:
                raise HTTPException(status_code=400, detail="请分组检查字体")
            if not groups and not callouts:
                return {"missing": {}, "unavailable": [], **output}

            def check_fonts() -> dict[str, Any]:
                with self._glyph_lock:
                    specs = self.store.font_map()
                    # At most 24 annotations × 80 characters in addition to the bounded legacy glyph map.
                    if callouts:
                        default_id = self.store.default_font_id() or "default"
                        for shape in callouts:
                            key = shape["callout_font_id"] or default_id
                            chars = groups.get(key, "") + shape["callout_text"]
                            groups[key] = "".join(dict.fromkeys(chars))
                    missing: dict[str, list[str]] = {}
                    unavailable = []
                    for key, chars in groups.items():
                        if key not in specs:
                            unavailable.append(key)
                        else:
                            _, absent = font_supports_text_chars(*specs[key], chars)
                            # Legacy faces can use a whole-layer fallback, unlike explicit display fonts.
                            if absent and key not in DISPLAY_FONTS:
                                if any(font_supports_text_chars(*spec, chars)[0] for spec in specs.values() if spec != specs[key]):
                                    continue
                            if absent:
                                missing[key] = absent
                    return {"missing": missing, "unavailable": unavailable, **output}

            return await run_in_threadpool(check_fonts)

        @router.post("/preflight/header")
        async def inspect_header(request: Request) -> dict[str, int]:
            header = bytearray()
            async for chunk in request.stream():
                if len(header) + len(chunk) > 128 * 1024:
                    raise HTTPException(status_code=413, detail="图片头过大")
                header.extend(chunk)

            def inspect() -> dict[str, int]:
                try:
                    formats = image_capabilities()["input_formats"]
                    with Image.open(io.BytesIO(header), formats=formats) as image:
                        width, height = image.size
                        if image.getexif().get(274) in (5, 6, 7, 8):
                            width, height = height, width
                        return {"width": width, "height": height}
                except (ValueError, OSError, Image.DecompressionBombError, SyntaxError):
                    raise HTTPException(status_code=400, detail="无法读取图片尺寸，请转为 PNG 或 JPG") from None

            return await run_in_threadpool(inspect)

        # -------------------- Fonts --------------------
        @router.get("/fonts")
        def list_fonts() -> JSONResponse:
            return JSONResponse(
                {"fonts": self.store.list_fonts(), "default_font_id": self.store.default_font_id()},
                headers={"Cache-Control": "private, no-store"},
            )

        @router.get("/fonts/{font_id}/file")
        @router.get("/fonts/{font_id}/sample")
        def get_font_file(font_id: str, request: Request) -> Response:
            record = self.store.get_font(font_id)
            resolved = self.store.resolve_font(font_id)
            if record is None or resolved is None:
                raise HTTPException(status_code=404, detail="字体不存在")
            font_path, weight = resolved
            etag = _file_etag(font_path)
            sample = request.url.path.endswith("/sample")
            if sample:
                etag = f'"sample-v1-{weight}-{etag[1:-1]}"'
            headers = {
                "ETag": etag,
                "Cache-Control": "public, max-age=86400",
                "X-Content-Type-Options": "nosniff",
            }
            if request.headers.get("if-none-match") == etag:
                return Response(status_code=304, headers=headers)
            if sample:
                try:
                    data = render_font_sample(str(font_path), weight, record["supports_cjk"], etag)
                except (OSError, ValueError) as exc:
                    raise HTTPException(status_code=404, detail="字体样张不可用") from exc
                return Response(data, media_type="image/png", headers=headers)
            return FileResponse(font_path, media_type=record["mime_type"], headers=headers)

        # -------------------- Public Logo Library --------------------
        @router.get("/logos")
        def list_logos(category: Optional[str] = None) -> JSONResponse:
            return JSONResponse(
                {"logos": self.store.list_logos(category=category)},
                headers={"Cache-Control": "private, no-store"},
            )

        @router.post("/logos", status_code=201)
        async def upload_logo(
            request: Request,
            file: Annotated[UploadFile, File(description="Logo 图片（推荐透明底 PNG）")],
            name: Annotated[Optional[str], Form()] = None,
            category: Annotated[str, Form()] = "general",
        ) -> dict[str, Any]:
            temp_dir = self._make_temp_dir("logo-")
            try:
                dest = temp_dir / f"upload{_safe_input_suffix(file.filename)}"
                await self.save_upload(file, dest, current_total=0, total_limit=_MAX_LOGO_BYTES)
                username = (await run_in_threadpool(self.get_username, request)) if self.get_username else None
                try:
                    record = await run_in_threadpool(
                        self.store.create_logo,
                        dest,
                        name=_repair_utf8(name),
                        category=_repair_utf8(category) or "general",
                        created_by=username or "",
                        original_filename=_repair_utf8(file.filename),
                    )
                except StorageFull as exc:
                    raise HTTPException(status_code=507, detail=str(exc)) from None
                except ValueError as exc:
                    raise HTTPException(status_code=400, detail=str(exc)) from None
                return record
            finally:
                shutil.rmtree(temp_dir, ignore_errors=True)

        @router.get("/logos/{logo_id}/file")
        def get_logo_file(logo_id: str, request: Request) -> Response:
            record = self.store.get_logo(logo_id)
            path = self.store.resolve_logo_path(logo_id)
            if record is None or path is None:
                raise HTTPException(status_code=404, detail="Logo 不存在")
            etag = _file_etag(path)
            headers = {
                "ETag": etag,
                "Cache-Control": "public, max-age=3600",
                "X-Content-Type-Options": "nosniff",
            }
            if request.headers.get("if-none-match") == etag:
                return Response(status_code=304, headers=headers)
            return FileResponse(path, media_type=record["mime_type"], headers=headers)

        @router.delete("/logos/{logo_id}")
        def delete_logo(logo_id: str, force: bool = False) -> dict[str, str]:
            try:
                deleted = self.store.delete_logo(logo_id, force=force)
            except LogoInUseError as exc:
                raise HTTPException(status_code=409, detail=str(exc)) from None
            if not deleted:
                raise HTTPException(status_code=404, detail="Logo 不存在")
            return {"status": "deleted", "id": logo_id}

        # -------------------- Shared text snippets --------------------
        def snippet_fields(payload: dict[str, Any]) -> dict[str, Any]:
            return {key: payload[key] for key in ("title", "content", "category", "style") if key in payload}

        @router.get("/text-snippets")
        def list_text_snippets(category: Optional[str] = None, query: Optional[str] = None,
                               q: Optional[str] = None) -> JSONResponse:
            return JSONResponse(
                {"snippets": self.store.list_text_snippets(category, query or q)},
                headers={"Cache-Control": "private, no-store"},
            )

        @router.post("/text-snippets", status_code=201)
        async def create_text_snippet(request: Request) -> dict[str, Any]:
            fields = snippet_fields(await _read_json_body(request, max_bytes=16384))
            username = (await run_in_threadpool(self.get_username, request)) if self.get_username else None
            try:
                return await run_in_threadpool(self.store.create_text_snippet, created_by=username or "", **fields)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from None

        @router.put("/text-snippets/{snippet_id}")
        async def update_text_snippet(snippet_id: str, request: Request) -> dict[str, Any]:
            payload = await _read_json_body(request, max_bytes=16384)
            try:
                updated = await run_in_threadpool(
                    self.store.update_text_snippet, snippet_id,
                    expected_updated_at=payload.get("expected_updated_at"), **snippet_fields(payload),
                )
            except RecipeConflictError as exc:
                raise HTTPException(status_code=409, detail=str(exc)) from None
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from None
            if updated is None:
                raise HTTPException(status_code=404, detail="文案已删除，请刷新文字库")
            return updated

        @router.delete("/text-snippets/{snippet_id}")
        def delete_text_snippet(snippet_id: str, expected_updated_at: Optional[str] = None) -> dict[str, str]:
            try:
                deleted = self.store.delete_text_snippet(snippet_id, expected_updated_at=expected_updated_at)
            except RecipeConflictError as exc:
                raise HTTPException(status_code=409, detail=str(exc)) from None
            if not deleted:
                raise HTTPException(status_code=404, detail="文案已删除，请刷新文字库")
            return {"status": "deleted", "id": snippet_id}

        # -------------------- Poster presets --------------------
        def preset_fields(payload: dict[str, Any]) -> dict[str, Any]:
            keys = ("name", "description", "width", "height", "background", "watermarks", "texts", "shapes", "batch_slot")
            return {key: payload[key] for key in keys if key in payload}

        @router.get("/poster-presets")
        def list_poster_presets() -> JSONResponse:
            return JSONResponse(
                {"presets": self.store.list_poster_presets()},
                headers={"Cache-Control": "private, no-store"},
            )

        @router.post("/poster-presets", status_code=201)
        async def create_poster_preset(request: Request) -> dict[str, Any]:
            fields = preset_fields(await _read_json_body(request))
            username = (await run_in_threadpool(self.get_username, request)) if self.get_username else None
            try:
                return await run_in_threadpool(self.store.create_poster_preset, created_by=username or "", **fields)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from None

        @router.put("/poster-presets/{preset_id}")
        async def update_poster_preset(preset_id: str, request: Request) -> dict[str, Any]:
            payload = await _read_json_body(request)
            expected = payload.get("expected_updated_at")
            if expected is not None and not isinstance(expected, str):
                raise HTTPException(status_code=400, detail="预设版本格式不正确")
            try:
                updated = await run_in_threadpool(
                    self.store.update_poster_preset, preset_id,
                    expected_updated_at=expected, **preset_fields(payload),
                )
            except RecipeConflictError as exc:
                raise HTTPException(status_code=409, detail=str(exc)) from None
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from None
            if updated is None:
                raise HTTPException(status_code=404, detail="预设不存在")
            return updated

        @router.delete("/poster-presets/{preset_id}")
        def delete_poster_preset(preset_id: str) -> dict[str, str]:
            if not self.store.delete_poster_preset(preset_id):
                raise HTTPException(status_code=404, detail="预设不存在")
            return {"status": "deleted", "id": preset_id}

        # -------------------- Team Recipe Library --------------------
        @router.get("/recipes")
        def list_recipes(business_tag: Optional[str] = None) -> JSONResponse:
            return JSONResponse(
                {"recipes": self.store.list_recipes(business_tag=business_tag)},
                headers={"Cache-Control": "private, no-store"},
            )

        @router.post("/recipes", status_code=201)
        async def create_recipe(request: Request) -> dict[str, Any]:
            payload = await _read_json_body(request)
            name = payload.get("name")
            if not isinstance(name, str):
                raise HTTPException(status_code=400, detail="请提供有效的配方名称")
            recipe_raw = payload.get("recipe")
            if recipe_raw is None and isinstance(payload.get("recipe_json"), str):
                try:
                    recipe_raw = json.loads(payload["recipe_json"])
                except ValueError:
                    raise HTTPException(status_code=400, detail="recipe_json 格式不正确") from None
            if recipe_raw is None:
                raise HTTPException(status_code=400, detail="请提供 recipe 配方数据")
            description = payload.get("description", "")
            business_tag = payload.get("business_tag", "general")
            if not isinstance(description, str) or not isinstance(business_tag, str):
                raise HTTPException(status_code=400, detail="配方描述或标签格式不正确")
            username = (await run_in_threadpool(self.get_username, request)) if self.get_username else None
            try:
                return await run_in_threadpool(
                    self.store.create_recipe,
                    name=name,
                    recipe=recipe_raw,
                    description=description,
                    business_tag=business_tag,
                    created_by=username or "",
                )
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from None

        @router.put("/recipes/{recipe_id}")
        async def update_recipe(recipe_id: str, request: Request) -> dict[str, Any]:
            payload = await _read_json_body(request)
            name = payload.get("name")
            description = payload.get("description")
            business_tag = payload.get("business_tag")
            recipe_raw = payload.get("recipe")
            if recipe_raw is None and "recipe_json" in payload and isinstance(payload["recipe_json"], str):
                try:
                    recipe_raw = json.loads(payload["recipe_json"])
                except ValueError:
                    raise HTTPException(status_code=400, detail="recipe_json 格式不正确") from None
            if (name is not None and not isinstance(name, str)) or (
                description is not None and not isinstance(description, str)
            ) or (business_tag is not None and not isinstance(business_tag, str)):
                raise HTTPException(status_code=400, detail="配方字段格式不正确")
            try:
                updated = await run_in_threadpool(
                    self.store.update_recipe,
                    recipe_id,
                    expected_updated_at=payload.get("expected_updated_at"),
                    name=name,
                    description=description,
                    recipe=recipe_raw,
                    business_tag=business_tag,
                )
            except RecipeConflictError as exc:
                raise HTTPException(status_code=409, detail=str(exc)) from None
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from None
            if updated is None:
                raise HTTPException(status_code=404, detail="配方不存在")
            return updated

        @router.delete("/recipes/{recipe_id}")
        def delete_recipe(recipe_id: str) -> dict[str, str]:
            if not self.store.delete_recipe(recipe_id):
                raise HTTPException(status_code=404, detail="配方不存在")
            return {"status": "deleted", "id": recipe_id}

        # -------------------- Single-Image Precision Preview --------------------
        @router.post("/preview")
        async def preview_image(
            image: Annotated[UploadFile, File(description="待预览原图")],
            recipe: Annotated[str, Form(description="Recipe JSON 字符串")],
            override: Annotated[Optional[str], Form(description="可选单图覆盖 JSON")] = None,
            watermark_files: Annotated[Optional[list[UploadFile]], File(description="可选临时水印 PNG")] = None,
            watermark_keys: Annotated[Optional[str], Form(description="与 watermark_files 对应的 asset_key JSON 数组")] = None,
        ) -> Response:
            try:
                parsed_recipe = validate_recipe(json.loads(recipe))
                parsed_override = validate_override(json.loads(override)) if (override and override.strip()) else None
            except (ValueError, TypeError, RecursionError) as exc:
                raise HTTPException(status_code=400, detail=str(exc) or "配方或覆盖参数格式不正确") from None

            temp_dir = self._make_temp_dir("preview-")
            try:
                source_path = temp_dir / f"source{_safe_input_suffix(image.filename)}"
                original_bytes = await self.save_upload(image, source_path)

                uploads_dir = temp_dir / "assets" / "uploads"
                uploaded_assets: dict[str, str] = {}
                if watermark_files:
                    uploads_dir.mkdir(parents=True, exist_ok=True)
                    keys: list[str] = []
                    if watermark_keys:
                        try:
                            parsed_keys = json.loads(watermark_keys)
                            if isinstance(parsed_keys, list):
                                keys = [str(k) for k in parsed_keys]
                        except ValueError:
                            raise HTTPException(status_code=400, detail="watermark_keys 格式不正确") from None
                    for idx, wm_upload in enumerate(watermark_files):
                        key = (keys[idx] if idx < len(keys) else _sanitize_stem(wm_upload.filename, fallback=f"temp-{idx+1}")).strip()
                        if not _ASSET_KEY_RE.fullmatch(key):
                            raise HTTPException(status_code=400, detail=f"临时水印键名无效：{key}")
                        wm_filename = f"{key}{_safe_input_suffix(wm_upload.filename)}"
                        wm_dest = _safe_child_path(uploads_dir, wm_filename)
                        await self.save_upload(wm_upload, wm_dest, current_total=0, total_limit=_MAX_LOGO_BYTES)
                        uploaded_assets[key] = wm_filename

                logo_paths, temp_assets, font_specs, fallback_font = self._resolve_recipe_resources(
                    parsed_recipe,
                    uploads_dir=uploads_dir if uploads_dir.is_dir() else None,
                    uploaded_assets=uploaded_assets,
                    override=parsed_override,
                )

                try:
                    est_bytes = estimate_studio_memory(
                        source_path,
                        parsed_recipe,
                        override=parsed_override,
                        logo_paths=logo_paths,
                        temp_assets=temp_assets,
                    )
                    check_studio_memory_limit(est_bytes)

                    def render_preview():
                        for attempt in range(2):
                            try:
                                future = submit_composition(
                                    _render_studio_preview_worker,
                                    str(source_path),
                                    parsed_recipe,
                                    parsed_override,
                                    logo_paths,
                                    temp_assets,
                                    font_specs,
                                    fallback_font,
                                    estimated_bytes=est_bytes,
                                    retry_broken_pool=False,
                                )
                                return composition_result(future)
                            except BrokenProcessPool:
                                LOGGER.warning("精准预览渲染进程池中断，第 %s 次尝试", attempt + 1, exc_info=True)
                                if attempt:
                                    raise

                    data, meta = await run_in_threadpool(render_preview)
                    check_output_size(len(data), _item_target_kb(parsed_recipe, parsed_override), meta.get("bytes"))
                except BrokenProcessPool:
                    raise HTTPException(status_code=503, detail=_POOL_INTERRUPTED) from None
                except StudioMemoryBudgetError as exc:
                    raise HTTPException(status_code=422, detail=str(exc)) from None
                except ValueError as exc:
                    raise HTTPException(status_code=400, detail=str(exc)) from None
                except StorageFull as exc:
                    raise HTTPException(status_code=507, detail=str(exc)) from None
                except Exception:
                    LOGGER.exception("模板工坊单图预览渲染失败")
                    raise HTTPException(status_code=500, detail="预览渲染失败，请稍后重试") from None
            finally:
                shutil.rmtree(temp_dir, ignore_errors=True)

            meta["original_bytes"] = original_bytes
            headers = {
                "Cache-Control": "private, no-store",
                "X-Content-Type-Options": "nosniff",
                "X-Studio-Width": str(meta["width"]),
                "X-Studio-Height": str(meta["height"]),
                "X-Studio-Format": str(meta["format"]),
                "X-Studio-Bytes": str(meta["bytes"]),
                "X-Studio-Original-Bytes": str(original_bytes),
                "X-Studio-Quality": str(meta.get("quality", "")),
                "X-Studio-Luma-Priority": "1" if meta.get("luma_priority") else "0",
                "X-Studio-Metadata": quote(json.dumps(meta, ensure_ascii=False), safe=""),
            }
            return Response(data, media_type=meta["mime_type"], headers=headers)

        # -------------------- Streaming Batches --------------------
        @router.post("/batches", status_code=201)
        async def create_batch(request: Request) -> JSONResponse:
            payload = await _read_json_body(request)
            recipe_raw = payload.get("recipe")
            if recipe_raw is None:
                raise HTTPException(status_code=400, detail="请提供 recipe 配方数据")
            try:
                recipe = validate_recipe(recipe_raw)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from None

            expected_count = payload.get("expected_count", 1)
            if isinstance(expected_count, bool) or not isinstance(expected_count, int) or not (1 <= expected_count <= self.max_files):
                raise HTTPException(status_code=400, detail=f"expected_count 必须是 1 至 {self.max_files} 的整数")

            name_prefix = payload.get("name_prefix", "")
            if not isinstance(name_prefix, str) or len(name_prefix) > 60:
                raise HTTPException(status_code=400, detail="名称前缀不能超过 60 个字符")
            sequence_start = payload.get("sequence_start", 1)
            if type(sequence_start) is not int or not 1 <= sequence_start <= 999999:
                raise HTTPException(status_code=400, detail="起始序号须为 1 至 999999 之间的整数")
            naming_mode = str(payload.get("naming_mode", "original")).strip().lower()
            if naming_mode not in {"original", "sequence"}:
                raise HTTPException(status_code=400, detail="naming_mode 必须是 original 或 sequence")
            auto_process = payload.get("auto_process", True)
            if not isinstance(auto_process, bool):
                raise HTTPException(status_code=400, detail="auto_process 必须是布尔值")

            # Verify referenced logos exist early.
            self._resolve_recipe_resources(recipe)

            try:
                ensure_space(self.root, 2 * 1024 * 1024)
            except StorageFull as exc:
                raise HTTPException(status_code=507, detail=str(exc)) from None

            batch_id = uuid.uuid4().hex[:16]
            batch_dir = self.root / batch_id
            batch_dir.mkdir(parents=True, exist_ok=False)
            try:
                (batch_dir / "inputs").mkdir()
                (batch_dir / "outputs").mkdir()
                (batch_dir / "assets" / "logos").mkdir(parents=True)
                (batch_dir / "assets" / "uploads").mkdir(parents=True)

                logo_snapshots: dict[str, str] = {}
                self._snapshot_batch_logos(batch_dir, recipe, logo_snapshots)

                username = (await run_in_threadpool(self.get_username, request)) if self.get_username else None
                now = _utc_now()
                state: dict[str, Any] = {
                    "id": batch_id,
                    "owner": None,
                    "username": username,
                    "status": "uploading",
                    "upload_complete": False,
                    "auto_process": auto_process,
                    "expected_count": expected_count,
                    "name_prefix": name_prefix.strip(),
                    "naming_mode": naming_mode,
                    "sequence_start": sequence_start,
                    "recipe": recipe,
                    "logo_snapshots": logo_snapshots,
                    "uploaded_assets": {},
                    "asset_sizes": {},
                    "uploaded_bytes": 0,
                    "items": {},
                    "created_at": now,
                    "updated_at": now,
                    "finished_at": None,
                    "error": None,
                }
                summary = self._summarize_state(batch_id, state)
                response = JSONResponse(summary, status_code=201, headers={"Cache-Control": "private, no-store"})
                state["owner"] = self.get_owner(request, response)
                self._write_state(batch_dir, state)
                return response
            except BaseException:
                shutil.rmtree(batch_dir, ignore_errors=True)
                raise

        @router.post("/batches/{batch_id}/assets", status_code=201)
        async def upload_batch_asset(
            batch_id: str,
            request: Request,
            file: Annotated[UploadFile, File(description="批次临时水印图片")],
            asset_key: Annotated[Optional[str], Form()] = None,
        ) -> dict[str, Any]:
            batch_dir, state = await run_in_threadpool(self._owned_state, batch_id, request)
            retry_asset = request.query_params.get("retry") == "1"
            if retry_asset:
                if state["status"] not in _FINISHED_STATUSES or not any(
                    item["status"] in {"failed", "cancelled"} for item in state["items"].values()
                ):
                    raise HTTPException(status_code=409, detail="仅可为已结束批次的失败项补充素材")
            elif state["status"] in _FINISHED_STATUSES or (batch_dir / "cancel.requested").exists():
                raise HTTPException(status_code=409, detail="批次已结束或已取消")
            key = (asset_key or uuid.uuid4().hex[:12]).strip()
            if not _ASSET_KEY_RE.fullmatch(key):
                raise HTTPException(status_code=400, detail="临时素材键名格式不正确")
            uploads_dir = batch_dir / "assets" / "uploads"
            uploads_dir.mkdir(parents=True, exist_ok=True)
            filename = f"{key}{_safe_input_suffix(file.filename)}"
            dest = _safe_child_path(uploads_dir, filename)
            tmp_dest = _safe_child_path(uploads_dir, f".{key}.{uuid.uuid4().hex[:8]}.tmp")
            try:
                size_bytes = await self.save_upload(file, tmp_dest, current_total=0, total_limit=_MAX_LOGO_BYTES)
                try:
                    with Image.open(tmp_dest) as img:
                        if img.width * img.height > MAX_STUDIO_INPUT_PIXELS:
                            raise ValueError(f"水印像素数不能超过 {MAX_STUDIO_INPUT_PIXELS // 10000} 万")
                        width, height = int(img.width), int(img.height)
                except (ValueError, UnidentifiedImageError, OSError, Image.DecompressionBombError) as exc:
                    raise HTTPException(status_code=400, detail=str(exc) or "无效的水印图片文件") from None
            except BaseException:
                tmp_dest.unlink(missing_ok=True)
                raise

            backed_up = False
            moved_new = False
            backup_dest: Path | None = None
            old_to_delete: Path | None = None
            with self.lock(batch_id):
                # Phase 1: pre-commit staging + atomic state.json persistence (rollback on any failure)
                try:
                    latest = self._read_state(batch_dir)
                    if retry_asset:
                        if latest["status"] not in _FINISHED_STATUSES:
                            raise HTTPException(status_code=409, detail="重试素材必须使用未占用的新标识")
                        existing_name = latest.get("uploaded_assets", {}).get(key)
                        if existing_name:
                            existing_path = _safe_child_path(uploads_dir, existing_name)
                            if (
                                existing_path.is_file()
                                and existing_path.stat().st_size == size_bytes
                                and hashlib.sha256(existing_path.read_bytes()).digest()
                                == hashlib.sha256(tmp_dest.read_bytes()).digest()
                            ):
                                tmp_dest.unlink(missing_ok=True)
                                return {"asset_key": key, "width": width, "height": height, "size_bytes": size_bytes}
                            raise HTTPException(status_code=409, detail="重试素材必须使用未占用的新标识")
                    elif latest["status"] in _FINISHED_STATUSES or (batch_dir / "cancel.requested").exists():
                        raise HTTPException(status_code=409, detail="批次已结束或已取消")
                    uploaded_assets = latest.setdefault("uploaded_assets", {})
                    asset_sizes = latest.setdefault("asset_sizes", {})
                    prev_bytes = int(asset_sizes.get(key, 0))
                    new_total = max(0, int(latest.get("uploaded_bytes", 0)) - prev_bytes) + size_bytes
                    if new_total > self.max_batch_bytes:
                        raise HTTPException(status_code=413, detail="批次总上传大小超过上限")
                    old_filename = uploaded_assets.get(key)
                    if old_filename and old_filename == filename and dest.is_file():
                        backup_dest = _safe_child_path(uploads_dir, f".{key}.{uuid.uuid4().hex[:8]}.bak")
                        dest.replace(backup_dest)
                        backed_up = True
                    elif old_filename and old_filename != filename:
                        old_to_delete = _safe_child_path(uploads_dir, old_filename)
                    tmp_dest.replace(dest)
                    moved_new = True
                    uploaded_assets[key] = filename
                    asset_sizes[key] = size_bytes
                    latest["uploaded_bytes"] = new_total
                    latest["updated_at"] = _utc_now()
                    self._write_state(batch_dir, latest)
                except BaseException:
                    if moved_new:
                        try:
                            dest.unlink(missing_ok=True)
                        except OSError:
                            LOGGER.warning("回滚清理新水印文件失败：%s", dest.name, exc_info=True)
                    if backed_up and backup_dest is not None and backup_dest.is_file():
                        try:
                            backup_dest.replace(dest)
                        except OSError:
                            LOGGER.warning("回滚恢复旧水印文件失败：%s", dest.name, exc_info=True)
                    try:
                        tmp_dest.unlink(missing_ok=True)
                    except OSError:
                        pass
                    raise
                # Phase 2: post-commit best-effort cleanup (never triggers rollback or 500)
                for stale in (backup_dest, old_to_delete):
                    if stale is not None:
                        try:
                            stale.unlink(missing_ok=True)
                        except OSError:
                            LOGGER.warning("提交后清理旧水印文件失败（已忽略）：%s", stale.name, exc_info=True)
            return {"asset_key": key, "width": width, "height": height, "size_bytes": size_bytes}

        @router.put("/batches/{batch_id}/items/{index}")
        async def upload_batch_item(
            batch_id: str,
            index: int,
            request: Request,
        ) -> dict[str, Any]:
            batch_dir, state = await run_in_threadpool(self._owned_state, batch_id, request)
            if not (1 <= index <= self.max_files) or index > int(state["expected_count"]):
                raise HTTPException(status_code=404, detail="图片序号超出批次范围")
            if state["status"] in _FINISHED_STATUSES or state.get("upload_complete") or (batch_dir / "cancel.requested").exists():
                raise HTTPException(status_code=409, detail="批次已结束、已取消或已确认上传完毕")

            content_type = request.headers.get("content-type", "").lower()
            override_dict: dict[str, Any] = {}
            original_name = f"image_{index:03d}.jpg"
            input_path = batch_dir / "inputs" / f"item-{index:05d}.part"

            with self.lock(batch_id):
                state = self._read_state(batch_dir)
                current_total = int(state.get("uploaded_bytes", 0))

            if content_type.startswith("multipart/form-data"):
                form = await request.form()
                try:
                    upload = form.get("file") or form.get("image")
                    if upload is None or not hasattr(upload, "read"):
                        raise HTTPException(status_code=400, detail="请上传图片文件字段 file")
                    raw_filename = form.get("filename") or getattr(upload, "filename", None)
                    original_name = (_repair_utf8(str(raw_filename)) if raw_filename else original_name).replace("\\", "/").rsplit("/", 1)[-1]
                    raw_override = form.get("override")
                    if raw_override is not None and str(raw_override).strip():
                        try:
                            override_dict = validate_override(json.loads(str(raw_override)))
                        except (ValueError, TypeError, RecursionError) as exc:
                            raise HTTPException(status_code=400, detail=str(exc) or "单图覆盖参数格式不正确") from None
                    final_name = f"item-{index:05d}{_safe_input_suffix(original_name)}"
                    temp_dest = batch_dir / "inputs" / f".{final_name}.{uuid.uuid4().hex[:8]}.tmp"
                    written = await self.save_upload(
                        upload,
                        temp_dest,
                        current_total=current_total,
                        total_limit=self.max_batch_bytes,
                        cancel_marker=batch_dir / "cancel.requested",
                    )
                finally:
                    await form.close()
            else:
                header_name = request.headers.get("x-studio-filename")
                if header_name:
                    original_name = unquote(header_name).replace("\\", "/").rsplit("/", 1)[-1]
                header_override = request.headers.get("x-studio-override")
                if header_override:
                    try:
                        override_dict = validate_override(json.loads(unquote(header_override)))
                    except (ValueError, TypeError, RecursionError) as exc:
                        raise HTTPException(status_code=400, detail=str(exc) or "单图覆盖参数格式不正确") from None
                final_name = f"item-{index:05d}{_safe_input_suffix(original_name)}"
                temp_dest = batch_dir / "inputs" / f".{final_name}.{uuid.uuid4().hex[:8]}.tmp"
                written = 0
                max_allowed = min(self.max_file_bytes, self.max_batch_bytes - current_total)
                if max_allowed <= 0:
                    raise HTTPException(status_code=413, detail="批次总上传大小超过上限")
                try:
                    with temp_dest.open("wb") as handle:
                        async for chunk in request.stream():
                            if (batch_dir / "cancel.requested").exists():
                                raise CompositionCancelled("任务已取消")
                            written += len(chunk)
                            if written > max_allowed:
                                raise HTTPException(status_code=413, detail="上传图片超过大小限制")
                            try:
                                ensure_space(batch_dir, len(chunk))
                            except StorageFull as exc:
                                raise HTTPException(status_code=507, detail=str(exc)) from None
                            handle.write(chunk)
                except CompositionCancelled:
                    temp_dest.unlink(missing_ok=True)
                    raise HTTPException(status_code=409, detail="任务已取消") from None
                except BaseException:
                    temp_dest.unlink(missing_ok=True)
                    raise
                if written == 0:
                    temp_dest.unlink(missing_ok=True)
                    raise HTTPException(status_code=400, detail="上传的图片文件为空")

            final_dest = batch_dir / "inputs" / final_name
            should_run = False
            backed_up = False
            moved_new = False
            backup_dest: Path | None = None
            old_to_delete: Path | None = None
            with self.lock(batch_id):
                # Phase 1: pre-commit staging + atomic state.json persistence (rollback on any failure)
                try:
                    state = self._read_state(batch_dir)
                    if state["status"] in _FINISHED_STATUSES or state.get("upload_complete") or (batch_dir / "cancel.requested").exists():
                        raise HTTPException(status_code=409, detail="批次已结束、已取消或已确认上传完毕")
                    existing = state["items"].get(str(index))
                    if existing and existing.get("status") in {"processing", "done"}:
                        raise HTTPException(status_code=409, detail="该序号图片正在处理或已完成，不能覆盖")
                    prev_bytes = int(existing.get("original_bytes", 0)) if existing else 0
                    new_total = max(0, int(state.get("uploaded_bytes", 0)) - prev_bytes) + written
                    if new_total > self.max_batch_bytes:
                        raise HTTPException(
                            status_code=413,
                            detail=f"批次总上传大小不能超过 {max(1, self.max_batch_bytes // 1024 // 1024)} MB",
                        )
                    if override_dict:
                        self._snapshot_batch_logos(
                            batch_dir, state["recipe"], state.setdefault("logo_snapshots", {}), override_dict
                        )
                    old_input_file = existing.get("input_file") if existing else None
                    if old_input_file and old_input_file == final_name and final_dest.is_file():
                        backup_dest = _safe_child_path(batch_dir / "inputs", f".{final_name}.{uuid.uuid4().hex[:8]}.bak")
                        final_dest.replace(backup_dest)
                        backed_up = True
                    elif old_input_file and old_input_file != final_name:
                        old_to_delete = _safe_child_path(batch_dir / "inputs", old_input_file)
                    temp_dest.replace(final_dest)
                    moved_new = True
                    state["uploaded_bytes"] = new_total
                    state["updated_at"] = _utc_now()
                    state["items"][str(index)] = {
                        "index": index,
                        "status": "queued",
                        "original_name": original_name,
                        "input_file": final_name,
                        "original_bytes": written,
                        "override": override_dict,
                        "output_file": None,
                        "output_name": None,
                        "output_bytes": None,
                        "width": None,
                        "height": None,
                        "format": None,
                        "quality": None,
                        "luma_priority": None,
                        "warnings": [],
                        "error": None,
                    }
                    self._write_state(batch_dir, state)
                    should_run = bool(state.get("auto_process", True))
                except BaseException:
                    if moved_new:
                        try:
                            final_dest.unlink(missing_ok=True)
                        except OSError:
                            LOGGER.warning("回滚清理新原图文件失败：%s", final_dest.name, exc_info=True)
                    if backed_up and backup_dest is not None and backup_dest.is_file():
                        try:
                            backup_dest.replace(final_dest)
                        except OSError:
                            LOGGER.warning("回滚恢复旧原图文件失败：%s", final_dest.name, exc_info=True)
                    try:
                        temp_dest.unlink(missing_ok=True)
                    except OSError:
                        pass
                    raise
                # Phase 2: post-commit best-effort cleanup (never triggers rollback or 500)
                for stale in (backup_dest, old_to_delete):
                    if stale is not None:
                        try:
                            stale.unlink(missing_ok=True)
                        except OSError:
                            LOGGER.warning("提交后清理旧原图文件失败（已忽略）：%s", stale.name, exc_info=True)

            if should_run:
                self._schedule_runner(batch_id)

            return {
                "batch_id": batch_id,
                "index": index,
                "status": "queued",
                "original_name": original_name,
                "original_bytes": written,
                "has_override": bool(override_dict),
            }

        @router.post("/batches/{batch_id}/start")
        async def start_batch(batch_id: str, request: Request) -> JSONResponse:
            batch_dir, _ = await run_in_threadpool(self._owned_state, batch_id, request)
            need_runner = False
            with self.lock(batch_id):
                state = self._read_state(batch_dir)
                if (batch_dir / "cancel.requested").exists() or state["status"] in {"cancelled", "cancelling"}:
                    raise HTTPException(status_code=409, detail="批次已取消")
                if not state["items"]:
                    raise HTTPException(status_code=400, detail="请至少上传 1 张图片后再开始处理")
                state["upload_complete"] = True
                state["updated_at"] = _utc_now()
                pending = any(it["status"] in {"queued", "processing"} for it in state["items"].values())
                if pending:
                    state["status"] = "processing"
                    need_runner = True
                elif state["status"] not in _FINISHED_STATUSES:
                    succeeded = sum(1 for it in state["items"].values() if it["status"] == "done")
                    state["status"] = "done" if succeeded > 0 else "failed"
                    state["error"] = None if succeeded > 0 else "批次中所有图片均处理失败，请检查原图或配方设置后重试"
                    state["finished_at"] = _utc_now()
                self._write_state(batch_dir, state)
                summary = self._summarize_state(batch_id, state)
            if need_runner:
                self._schedule_runner(batch_id)
            return JSONResponse(summary, headers={"Cache-Control": "private, no-store"})

        @router.get("/batches/{batch_id}")
        def get_batch_status(batch_id: str, request: Request, since: Optional[int] = None,
                             summary: bool = False, restore: bool = False) -> JSONResponse:
            batch_dir, state = self._owned_state(batch_id, request)
            result = self._summarize_state(batch_id, state, since=since, summary=summary)
            if restore and not summary:
                with self.lock(batch_id):
                    result["saved_templates"] = self._saved_templates(batch_dir)
            return JSONResponse(result, headers={"Cache-Control": "private, no-store"})

        def queue_retries(batch_id: str, request: Request, payload: dict[str, Any], indices: list[int]) -> None:
            if (not isinstance(indices, list) or not indices or len(indices) > self.max_files
                    or any(type(i) is not int or i < 1 for i in indices) or len(set(indices)) != len(indices)):
                raise HTTPException(status_code=400, detail="请指定有效的重试图片序号")
            overrides = payload.get("overrides", {})
            if not isinstance(overrides, dict) or not set(overrides).issubset({str(i) for i in indices}):
                raise HTTPException(status_code=400, detail="单图微调序号无效")
            # Restored batches have no editor snapshot in the browser. Apply
            # only this output change to each saved recipe and sparse override.
            retry_output = payload.get("retry_output")
            if retry_output is not None and (
                retry_output not in ("unlimited", "jpeg") or "recipe" in payload or overrides
            ):
                raise HTTPException(status_code=400, detail="超限重试设置无效")
            try:
                recipe = validate_recipe(payload["recipe"]) if "recipe" in payload else None
                patches = {k: validate_override(v) for k, v in overrides.items()}
            except (ValueError, TypeError, RecursionError) as exc:
                raise HTTPException(status_code=400, detail=str(exc) or "重试设置无效") from None

            batch_dir, _ = self._owned_state(batch_id, request)
            with self.lock(batch_id):
                state = self._read_state(batch_dir)
                if state["status"] == "cancelling" or ((recipe or retry_output) and state["status"] not in _FINISHED_STATUSES):
                    raise HTTPException(status_code=409, detail="请等待当前批次结束后再重试")
                versions = state.setdefault("retry_recipes", {})
                if recipe is not None:
                    retry_key = uuid.uuid4().hex
                    versions[retry_key] = recipe
                for index in indices:
                    key = str(index)
                    item = state["items"].get(key)
                    if not item:
                        raise HTTPException(status_code=404, detail="图片序号不存在")
                    if item["status"] not in {"failed", "cancelled"}:
                        raise HTTPException(status_code=409, detail="仅失败或已取消的图片支持重试")
                    if retry_output:
                        if item["status"] != "failed" or "体积超限" not in (item.get("error") or ""):
                            raise HTTPException(status_code=409, detail="仅支持重做因体积超限失败的图片")
                        updated = dict(item.get("override") or {})
                        change = ({"enabled": False} if retry_output == "unlimited" else
                                  {"output_format": "jpeg", "preserve_format": False})
                        updated["compression"] = {**updated.get("compression", {}), **change}
                        item["override"] = updated
                    if not _safe_child_path(batch_dir / "inputs", item["input_file"]).is_file():
                        raise HTTPException(status_code=410, detail="原图文件已清理，请重新上传")
                    if recipe is not None:
                        item["retry_key"] = retry_key
                    if key in patches:
                        item["override"] = patches[key]
                    if recipe is not None or key in patches:
                        current = versions.get(item.get("retry_key"), state["recipe"])
                        self._snapshot_batch_logos(batch_dir, current, state.setdefault("logo_snapshots", {}), item.get("override"))
                    item.update(status="queued", error=None)
                used = {it.get("retry_key") for it in state["items"].values()}
                state["retry_recipes"] = {key: value for key, value in versions.items() if key in used}
                (batch_dir / "cancel.requested").unlink(missing_ok=True)
                if state["status"] in _FINISHED_STATUSES or state.get("upload_complete"):
                    state["upload_complete"] = True
                    state["status"] = "processing"
                else:
                    state["status"] = "uploading"
                state.update(error=None, finished_at=None, updated_at=_utc_now())
                self._write_state(batch_dir, state)

        @router.post("/batches/{batch_id}/retry")
        async def retry_batch_items(batch_id: str, request: Request) -> dict[str, Any]:
            payload = await _read_json_body(request)
            await run_in_threadpool(queue_retries, batch_id, request, payload, payload.get("indices"))
            self._schedule_runner(batch_id)
            return {"batch_id": batch_id, "status": "queued"}

        @router.post("/batches/{batch_id}/items/{index}/retry")
        async def retry_batch_item(batch_id: str, index: int, request: Request) -> dict[str, Any]:
            payload = await _read_json_body(request, allow_empty=True)
            if "override" in payload:
                payload["overrides"] = {str(index): payload["override"]}
            await run_in_threadpool(queue_retries, batch_id, request, payload, [index])
            self._schedule_runner(batch_id)
            return {"batch_id": batch_id, "index": index, "status": "queued"}

        @router.post("/batches/{batch_id}/cancel")
        def cancel_batch(batch_id: str, request: Request) -> JSONResponse:
            batch_dir, _ = self._owned_state(batch_id, request)
            with self._runner_lock:
                is_running = batch_id in self._running
                with self.lock(batch_id):
                    state = self._read_state(batch_dir)
                    if state["status"] not in _FINISHED_STATUSES:
                        (batch_dir / "cancel.requested").touch(exist_ok=True)
                        if is_running:
                            state["status"] = "cancelling"
                        else:
                            for it in state["items"].values():
                                if it["status"] in {"queued", "processing"}:
                                    it["status"] = "cancelled"
                            state["status"] = "cancelled"
                            state["error"] = None
                            state["finished_at"] = _utc_now()
                        state["updated_at"] = _utc_now()
                        self._write_state(batch_dir, state)
                    return JSONResponse(
                        self._summarize_state(batch_id, state),
                        headers={"Cache-Control": "private, no-store"},
                    )

        @router.get("/batches/{batch_id}/items/{index}/output")
        def get_item_output(batch_id: str, index: int, request: Request, download: bool = False,
                            thumbnail: bool = False) -> FileResponse:
            batch_dir, state = self._owned_state(batch_id, request)
            item = state["items"].get(str(index))
            if item is None or item.get("status") != "done" or not item.get("output_file"):
                raise HTTPException(status_code=404, detail="成品图片尚未生成或不存在")
            output_path = (batch_dir / "outputs" / Path(item["output_file"]).name).resolve()
            if output_path.parent != (batch_dir / "outputs").resolve() or not output_path.is_file():
                raise HTTPException(status_code=404, detail="成品图片已过期或不存在")
            _verified_size(output_path, item)
            media_type = "image/" + (item.get("format") or "jpeg")
            out_name = item.get("output_name") or output_path.name
            headers = {
                "Cache-Control": "private, no-store",
                "X-Content-Type-Options": "nosniff",
            }
            if thumbnail:
                thumb = output_path.with_suffix(".thumb.png")
                if not item.get("has_thumbnail") or thumb.is_symlink() or not thumb.is_file():
                    raise HTTPException(status_code=404, detail="缩略图不可用，请查看完整成品")
                return FileResponse(thumb, media_type="image/png", headers=headers)
            if download:
                headers["Content-Disposition"] = f"attachment; filename*=UTF-8''{quote(out_name, safe='')}"
            return FileResponse(output_path, media_type=media_type, headers=headers)

        @router.get("/batches/{batch_id}/download")
        def download_batch_zip(
            batch_id: str,
            request: Request,
            background_tasks: BackgroundTasks,
            indices: Optional[str] = None,
            check: bool = False,
        ) -> Response:
            batch_dir, state = self._owned_state(batch_id, request)
            selected_set: set[int] | None = None
            if indices is not None:
                if (len(indices) > self.max_files * 10
                        or not re.fullmatch(r"[1-9][0-9]{0,8}(,[1-9][0-9]{0,8})*", indices.strip())):
                    raise HTTPException(status_code=400, detail="indices 参数格式不正确")
                selected_set = {int(part) for part in indices.strip().split(",")}

            done_items = [
                state["items"][k]
                for k in sorted(state["items"], key=lambda x: int(x))
                if state["items"][k].get("status") == "done"
                and (selected_set is None or int(k) in selected_set)
            ]
            if not done_items:
                raise HTTPException(status_code=409, detail="当前批次没有可下载的已完成图片")
            if selected_set is not None and len(done_items) != len(selected_set):
                raise HTTPException(status_code=409, detail="所选图片尚未全部完成，请刷新后重试")

            beijing = timezone(timedelta(hours=8))
            day_tag = datetime.now(beijing).strftime("%Y%m%d")
            prefix = _SAFE_FILENAME_RE.sub("_", state.get("name_prefix", "")).strip(" ._")[:32]
            folder_name = f"{prefix}-{day_tag}" if prefix else f"template-studio-{day_tag}-{batch_id[:6]}"
            zip_filename = f"{folder_name}.zip"
            zip_path = self.tmp_root / f"download-{batch_id}-{uuid.uuid4().hex[:12]}.zip"
            used_names: set[str] = set()
            if not self._zip_lock.acquire(blocking=False):
                raise HTTPException(status_code=429, detail="正在打包其他成品，请稍后再试", headers={"Retry-After": "3"})
            try:
                outputs = (batch_dir / "outputs").resolve()
                required = 65536
                sources = []
                for item in done_items:
                    src = (outputs / Path(item["output_file"]).name).resolve()
                    if src.parent != outputs or not src.is_file():
                        raise HTTPException(status_code=409, detail="部分成品已过期，请重新处理")
                    required += _verified_size(src, item) + 4096
                    sources.append(src)
                ensure_space(self.tmp_root, required)
                if check:
                    return Response(status_code=204, headers={"Cache-Control": "private, no-store"})
                with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_STORED) as archive:
                    for item, src in zip(done_items, sources):
                        member_name = item.get("output_name") or src.name
                        if member_name in used_names:
                            p = Path(member_name)
                            member_name = f"{p.stem}_{item['index']}{p.suffix}"
                        used_names.add(member_name)
                        with src.open("rb") as incoming, archive.open(f"{folder_name}/{member_name}", "w", force_zip64=True) as outgoing:
                            while chunk := incoming.read(1024 * 1024):
                                ensure_space(self.tmp_root, len(chunk) + 4096)
                                outgoing.write(chunk)
                background_tasks.add_task(zip_path.unlink, missing_ok=True)
                return FileResponse(
                    zip_path,
                    media_type="application/zip",
                    headers={
                        "Content-Disposition": f"attachment; filename*=UTF-8''{quote(zip_filename, safe='')}",
                        "Cache-Control": "private, no-store",
                    },
                    background=background_tasks,
                )
            except StorageFull as exc:
                zip_path.unlink(missing_ok=True)
                raise HTTPException(status_code=507, detail=str(exc)) from None
            except BaseException:
                zip_path.unlink(missing_ok=True)
                raise
            finally:
                self._zip_lock.release()

        @router.post("/batches/{batch_id}/save-to-templates")
        async def save_batch_to_templates(batch_id: str, request: Request) -> dict[str, Any]:
            if self.save_to_template_library is None:
                raise HTTPException(status_code=503, detail="共享模板库未启用")
            payload = await _read_json_body(request, allow_empty=True)
            indices = payload.get("indices")
            selected_set: set[int] | None = None
            if indices is not None:
                if not isinstance(indices, list) or any(isinstance(i, bool) or not isinstance(i, int) for i in indices):
                    raise HTTPException(status_code=400, detail="indices 必须是整数数组")
                selected_set = set(indices)
            prefix = payload.get("name_prefix")
            if prefix is None:
                prefix = payload.get("tag", "")
            if not isinstance(prefix, str) or len(prefix) > 60:
                raise HTTPException(status_code=400, detail="模板名称前缀不能超过 60 个字符")
            clean_prefix = prefix.strip()

            batch_dir, state = await run_in_threadpool(self._owned_state, batch_id, request)
            reuse = payload.get("reuse_saved") is True
            with self._save_lock:
                if batch_id in self._saving_batches:
                    raise HTTPException(status_code=409, detail="该批次正在入库，请稍后再试")
                self._saving_batches.add(batch_id)
            try:
                return await run_in_threadpool(save_selected, batch_id, batch_dir, state, selected_set, clean_prefix, reuse)
            finally:
                with self._save_lock:
                    self._saving_batches.discard(batch_id)

        def save_selected(batch_id: str, batch_dir: Path, state: dict[str, Any],
                          selected_set: set[int] | None, clean_prefix: str, reuse: bool) -> dict[str, Any]:
            done_items = [
                state["items"][k]
                for k in sorted(state["items"], key=lambda x: int(x))
                if state["items"][k].get("status") == "done"
                and (selected_set is None or int(k) in selected_set)
            ]
            if not done_items:
                raise HTTPException(status_code=409, detail="没有可存入模板库的已完成图片")

            saved_records: list[dict[str, Any]] = []
            failed: list[dict[str, Any]] = []
            effective_prefix = clean_prefix or state.get("name_prefix", "").strip()

            receipts = self._saved_templates(batch_dir) if reuse else {}
            for item in done_items:
                index = int(item["index"])
                if index in receipts:
                    saved_records.append(receipts[index])
                    continue
                src = (batch_dir / "outputs" / Path(item["output_file"]).name).resolve()
                if src.parent != (batch_dir / "outputs").resolve() or not src.is_file():
                    failed.append({"index": int(item["index"]), "error": "成品文件不存在"})
                    continue
                try:
                    _verified_size(src, item)
                except HTTPException as exc:
                    failed.append({"index": index, "error": exc.detail})
                    continue
                base_stem = Path(item.get("output_name") or item.get("original_name") or f"模板{item['index']}").stem
                if clean_prefix and not base_stem.startswith(clean_prefix):
                    template_name = f"{clean_prefix}-{base_stem}"[:80]
                elif effective_prefix and not base_stem.startswith(effective_prefix):
                    template_name = f"{effective_prefix}-{base_stem}"[:80]
                else:
                    template_name = base_stem[:80]
                try:
                    record = self.save_to_template_library(src, name=template_name, source="template_studio")
                    saved_records.append(record)
                    if reuse:
                        try:
                            with self.lock(batch_id), (batch_dir / "templates.jsonl").open("a", encoding="utf-8") as stream:
                                stream.write(json.dumps([index, record], ensure_ascii=False) + "\n")
                        except OSError:
                            # The shared library already accepted the file. Do not report it as failed.
                            LOGGER.warning("模板已入库但无法写入批次回执：%s/%s", batch_id, index, exc_info=True)
                except HTTPException:
                    # Propagate OSS configuration / availability errors (e.g. 503) directly.
                    if not saved_records:
                        raise
                    failed.append({"index": int(item["index"]), "error": "共享模板库暂时不可用"})
                except Exception as exc:
                    LOGGER.warning("模板工坊批量入库单张失败：%s/%s", batch_id, item["index"], exc_info=True)
                    failed.append({"index": int(item["index"]), "error": str(exc) or "入库失败"})

            return {
                "saved_count": len(saved_records),
                "template_ids": [str(rec["id"]) for rec in saved_records],
                "templates": saved_records,
                "failed": failed,
            }

        return router
