from __future__ import annotations

import os
# Set before numpy/OpenCV are imported, including in spawned worker processes.
for _thread_setting in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS"):
    os.environ.setdefault(_thread_setting, "1")
import re
import asyncio
import hashlib
import shutil
import tempfile
import uuid
import zipfile
import logging
import json
import base64
from collections import Counter
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from ipaddress import ip_address
from pathlib import Path
from sqlite3 import Error as SQLiteError
from typing import Annotated, Literal, Optional
from urllib.parse import quote
from concurrent.futures import CancelledError, ThreadPoolExecutor, wait, FIRST_COMPLETED
from contextlib import asynccontextmanager, contextmanager, suppress
from threading import BoundedSemaphore, Lock
import time

from fastapi import APIRouter, BackgroundTasks, Body, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.routing import APIRoute
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import MutableHeaders
from starlette.requests import ClientDisconnect
from starlette.routing import get_route_path

from food_compositor import compose, composition_archive
from food_compositor.diagnostics import EventLoopMonitor, LockWaitTracker, TrackedLock, collect_diagnostics, format_diag_line
from food_compositor.account_api import check_origin, create_account_router, current_account
from food_compositor.accounts import AccountStore, accounts_path
from food_compositor.composition_archive import CompositionArchive, OWNER_ID, RECORD_ID, history_time, history_day, history_timestamp
from food_compositor.archive_snapshot import (
    folder_name as _archive_folder_name, owner_username as _archive_record_owner_username, recent_timestamp,
)
from food_compositor.archive_thumbs import ArchiveThumbCache, archive_thumb_key
from food_compositor.db_backup import DailyBackupScheduler
from food_compositor.desktop_release import valid_filename as valid_desktop_filename
from food_compositor.desktop_release_api import UPDATES_PATH, create_desktop_release_router
from food_compositor.naming_api import create_naming_router
from food_compositor.naming_store import NamingStore
from food_compositor.lifecycle import RESTART, ServiceShuttingDown, lifecycle
from food_compositor.execution import submit_composition, worker_count, estimate_memory, shutdown_executor
from food_compositor.record_cache import CatalogPending, RecordCache, read_records
from food_compositor.request_limits import RequestLimits
from food_compositor.cancellation import CompositionCancelled, cancellation_scope
from food_compositor.storage_guard import ensure_space, StorageFull, reserve_bytes
from food_compositor.conversion_api import ConversionJobs
from food_compositor.download_folders import NUMBERED_FOLDER, allocate_download_folder
from food_compositor.upload_plan import build_upload_plan
from food_compositor.idle_gallery import IdleGallery
from food_compositor.gallery_metadata import GallerySources
from food_compositor.activity import foreground_busy
from food_compositor.export_jobs import ExportJobs
from food_compositor.batch_progress import BatchJournal
from food_compositor.studio_store import StudioStore, default_studio_db_path, default_studio_logo_dir
from food_compositor.studio_api import StudioJobs

ROOT = Path(__file__).resolve().parent
WEB_DIST = ROOT / "web" / "dist"
BATCH_ROOT = Path(os.environ.get("COMPOSITION_BATCH_ROOT", ROOT / "runtime" / "batches"))
# Some hosts mount /tmp as a small RAM disk. Multipart spools and ZIPs must
# use application storage, otherwise the disk guard can reject every upload
# or a large request can exhaust RAM despite free space on the main disk.
UPLOAD_TEMP_ROOT = Path(os.environ.get("COMPOSITION_TEMP_ROOT", BATCH_ROOT.parent / "upload-temp")).resolve()
UPLOAD_TEMP_ROOT.mkdir(parents=True, exist_ok=True, mode=0o700)
tempfile.tempdir = str(UPLOAD_TEMP_ROOT)
# Optional machine-specific settings contain no credentials and are never committed.
_local_oss_settings = ROOT / "runtime" / "local-oss.json"
if _local_oss_settings.is_file():
    try:
        _settings = json.loads(_local_oss_settings.read_text(encoding="utf-8"))
        for _name in ("OSS_BUCKET", "OSS_ENDPOINT", "OSS_TEMPLATE_PREFIX", "OSS_COMPOSITION_PREFIX", "OSS_TRANSPORT",
                      "OSS_DESKTOP_RELEASE_PREFIX"):
            if isinstance(_settings.get(_name), str):
                os.environ.setdefault(_name, _settings[_name])
    except (OSError, ValueError, AttributeError):
        logging.getLogger(__name__).warning("本地 OSS 配置无法读取，请检查 runtime/local-oss.json")
# The template library lives in OSS so every user shares one library. Each
# template is a set of self-describing objects (image, thumb, meta json), so
# concurrent uploads never fight over a shared mutable index.
OSS_PREFIX = os.environ.get("OSS_TEMPLATE_PREFIX", "picture-workflow/templates/")
ARCHIVE_PREFIX = os.environ.get("OSS_COMPOSITION_PREFIX", "picture-workflow/compositions/").strip("/") + "/"
ARCHIVE_BATCH_MAX_ITEMS = 200
ARCHIVE_ZIP_MAX_ITEMS = 200
ARCHIVE_ZIP_MAX_BYTES = 120 * 1024 * 1024
archive_thumbs = ArchiveThumbCache()
account_store = AccountStore(accounts_path())
naming_store = NamingStore()
_db_backup_scheduler = DailyBackupScheduler()
BEIJING_TIME = timezone(timedelta(hours=8))
_lock_wait = LockWaitTracker()
_loop_monitor = EventLoopMonitor()
_batch_locks = [TrackedLock(_lock_wait) for _ in range(64)]
_OSS_BUCKET = None
_TEMPLATE_ID_RE = re.compile(r"[0-9a-f]{16}")
_template_cache = RecordCache()


def _template_cache_key(bucket):
    return f"{os.environ.get('OSS_ENDPOINT', '')}:{getattr(bucket, 'bucket_name', getattr(bucket, 'bucket', id(bucket)))}:{OSS_PREFIX}"
DEMO_ASSETS = {
    "template": ROOT / "1.jpg",
    "product": ROOT / "商品1.png",
}
MAX_UPLOAD_MB = int(os.environ.get("MAX_UPLOAD_MB", "200"))
MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024
MAX_BATCH_UPLOAD_BYTES = int(os.environ.get("MAX_BATCH_UPLOAD_MB", "8192")) * 1024 * 1024
MAX_BATCH_PRODUCTS = int(os.environ.get("MAX_BATCH_PRODUCTS", "1000"))
MAX_BATCH_TEMPLATES = int(os.environ.get("MAX_BATCH_TEMPLATES", "1000"))
MAX_BATCH_OUTPUTS = int(os.environ.get("MAX_BATCH_OUTPUTS", "10000"))
MAX_UPLOAD_GROUP_FILES = 32
MAX_UPLOAD_GROUP_BYTES = 8 * 1024 * 1024
THUMBNAIL_MAX_EDGE = 360
BATCH_ROOT.mkdir(parents=True, exist_ok=True)
LOGGER = logging.getLogger(__name__)
job_manager = lifecycle
export_jobs = ExportJobs(lifecycle.shutdown_event)

def _diagnostics():
    snapshot = collect_diagnostics(BATCH_ROOT, composition_archive._catalogs, _template_cache,
                                   _loop_monitor, _lock_wait, lifecycle)
    snapshot["jobs"].update(studio=studio_jobs.active_count(), exports=export_jobs.active_count())
    return snapshot


async def _diagnostics_loop():
    while True:
        await asyncio.sleep(300)
        try:
            logging.getLogger("uvicorn.error").info(format_diag_line(await run_in_threadpool(_diagnostics)))
        except Exception:
            LOGGER.warning("运行诊断采样失败", exc_info=True)


def _local_diagnostics(request):
    if not request.client or any(name in request.headers for name in ("X-Forwarded-For", "X-Real-IP", "Forwarded")):
        return False
    try:
        return ip_address(request.client.host).is_loopback
    except ValueError:
        return False


@asynccontextmanager
async def lifespan(app):
    lifecycle.startup()
    studio_jobs.startup()
    export_jobs.startup()
    loops = []
    try:
        _fail_interrupted_batches()
        studio_jobs.purge(interrupted=True)
        export_jobs.interrupted(BATCH_ROOT)
        await run_in_threadpool(conversion_jobs.purge, True)
        loops = [asyncio.create_task(task) for task in (
            _archive_cleanup_loop(), conversion_jobs.cleanup_loop(), _idle_gallery_loop(),
            _loop_monitor.run(), _diagnostics_loop())]
        yield
    finally:
        lifecycle.begin_shutdown()
        studio_jobs.begin_shutdown()
        deadline = time.monotonic() + 20
        try:
            for task in loops:
                task.cancel()
            if loops:
                await asyncio.wait(loops, timeout=1)
            await asyncio.gather(asyncio.to_thread(lifecycle.wait_and_shutdown, 12),
                                 studio_jobs.shutdown(timeout=12), asyncio.to_thread(export_jobs.shutdown, 8))
        finally:
            await asyncio.to_thread(shutdown_executor, wait_timeout=max(0, min(10, deadline - time.monotonic())))
            lifecycle.restore_signals()


class RequireAccount:
    """Authenticate before parsing uploads without buffering request or response streams."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            path = get_route_path(scope)
            # The native updater has no browser login cookie. Never exempt the
            # rest of /api/desktop or forward malformed paths to the SPA.
            if scope["method"] in {"GET", "HEAD"} and path.startswith(UPDATES_PATH):
                if not valid_desktop_filename(path[len(UPDATES_PATH):]):
                    return await JSONResponse({"detail": "Not Found"}, status_code=404,
                                              headers={"Cache-Control": "no-store"})(scope, receive, send)
                return await self.app(scope, receive, send)
            if path == "/api/internal/diagnostics":
                if not _local_diagnostics(Request(scope)):
                    return await JSONResponse({"detail": "Not Found"}, status_code=404,
                                              headers={"Cache-Control": "private, no-store"})(scope, receive, send)
                return await self.app(scope, receive, send)
            if path.startswith("/api/") and not path.startswith("/api/auth/") and path not in {"/api/health", "/api/ready"}:
                request = Request(scope)
                account = await run_in_threadpool(current_account, account_store, request)
                varies_by_account = path.startswith(("/api/composition-archive", "/api/naming/"))
                if account is None:
                    response = JSONResponse({"detail": "请先登录账号"}, status_code=401,
                                            headers={"Cache-Control": "private, no-store", "Vary": "Cookie"}
                                            if varies_by_account else {"Cache-Control": "no-store"})
                    await response(scope, receive, send)
                    return
                request.state.account = account

                async def private_send(message):
                    if message["type"] == "http.response.start":
                        # A proxy must never serve team assets without checking a session.
                        headers = MutableHeaders(scope=message)
                        headers.setdefault("Cache-Control", "private, no-store")
                        if "max-age" in headers["Cache-Control"]:
                            headers["Cache-Control"] = headers["Cache-Control"].replace("public", "private")
                        private_cache = ("max-age" in headers["Cache-Control"] or varies_by_account
                                         or path.startswith("/api/converter/"))
                        if private_cache and "cookie" not in headers.get("Vary", "").lower():
                            headers.add_vary_header("Cookie")
                    await send(message)

                return await self.app(scope, receive, private_send)
        await self.app(scope, receive, send)


app = FastAPI(title="商品海报合成工作台", version="0.1.0", lifespan=lifespan)
app.add_middleware(RequestLimits, storage=BATCH_ROOT)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173", "http://localhost:4173", "http://127.0.0.1:4173"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.add_middleware(RequireAccount)


def _safe_upload_suffix(filename: Optional[str], default: str) -> str:
    suffix = Path(filename or "").suffix.lower()
    return suffix if suffix in {".jpg", ".jpeg", ".png", ".webp"} else default


def _repair_latin1_utf8(value: Optional[str]) -> Optional[str]:
    """Undo latin-1 mojibake for UTF-8 form text and header filenames.

    Some multipart parsers decode text fields as latin-1; re-encode and
    decode as UTF-8 when that round-trip is lossless, otherwise keep as-is.
    """
    if not value:
        return value
    try:
        return value.encode("latin-1").decode("utf-8")
    except (UnicodeEncodeError, UnicodeDecodeError):
        return value


def _uploaded_dish_name(filename: Optional[str]) -> str:
    name = (_repair_latin1_utf8(filename) or "").replace("\\", "/").rsplit("/", 1)[-1]
    return Path(name).stem.strip() or "美食"


def _request_username(request: Request) -> Optional[str]:
    account = getattr(request.state, "account", None) or current_account(account_store, request)
    return account["username"] if account else None


def _output_orientation(path: Path) -> str:
    from PIL import Image
    with Image.open(path) as image:
        width, height = image.size
    if width == height:
        return "方版"
    return "竖版" if width < height else "横板"


def _account_image_name(created_at: datetime, username: str, orientation: str, index: int) -> str:
    day = created_at.astimezone(BEIJING_TIME).strftime("%Y%m%d")
    return f"{day}-{username}-{orientation}-（{index}）.jpg"


def _composition_filename(created_at: datetime, index: int, dish: str, sequence_width: int = 3) -> str:
    date = created_at.astimezone(BEIJING_TIME).strftime("%Y%m%d")
    # Leave room for the date and sequence within a 255-byte UTF-8 filename.
    safe_dish = re.sub(r'[<>:"/\\|?*\x00-\x1f\x7f]+', "_", dish).strip(" ._")[:56].rstrip(" ._")
    return f"{date}-{index:0{sequence_width}d}-{safe_dish or '美食'}.jpg"


def _parse_manual_slot(raw: Optional[str]) -> tuple[float, float, float, float] | None:
    """Parse a normalized ``x,y,w,h`` rectangle drawn on the template preview."""
    if raw is None or not raw.strip():
        return None
    try:
        x, y, w, h = (float(part) for part in raw.split(","))
    except ValueError:
        raise HTTPException(status_code=400, detail="框选区域格式不正确") from None
    if not (0 <= x <= 1 and 0 <= y <= 1 and 0.01 < w <= 1 and 0.01 < h <= 1 and x + w <= 1.001 and y + h <= 1.001):
        raise HTTPException(status_code=400, detail="框选区域超出图片范围")
    return (x, y, min(w, 1 - x), min(h, 1 - y))


def _validate_output_size(size: str) -> str:
    size = size.strip() or "1080x1920"
    try:
        width, height = (int(value) for value in size.lower().split("x"))
        if width <= 0 or height <= 0 or max(width, height) > 4096 or width * height > 8_000_000:
            raise ValueError()
    except ValueError:
        raise HTTPException(status_code=400, detail="输出尺寸无效，最长边须在 4096 像素内，总像素不超过 800 万") from None
    return size


def _oss_sdk():
    """Select the standard SDK or the native-extension-free HTTPS transport."""
    transport = os.environ.get("OSS_TRANSPORT", "sdk").lower()
    if transport == "rest":
        from food_compositor import oss_rest
        return oss_rest
    if transport != "sdk":
        raise HTTPException(status_code=503, detail="OSS_TRANSPORT 配置无效")
    try:
        import oss2
        return oss2
    except ImportError:
        raise HTTPException(status_code=503, detail="模板库依赖加载失败，请检查 oss2 和 pycryptodome 安装及 Windows 应用控制策略") from None
    except OSError:
        LOGGER.exception("模板库依赖的原生组件加载失败")
        raise HTTPException(status_code=503, detail="模板库依赖的原生组件无法加载，请检查 Windows 应用控制策略和 pycryptodome 安装") from None


def _oss_bucket():
    """Lazily build the OSS bucket client from the service environment."""
    global _OSS_BUCKET
    if _OSS_BUCKET is not None:
        return _OSS_BUCKET
    missing = [key for key in ("OSS_ACCESS_KEY_ID", "OSS_ACCESS_KEY_SECRET", "OSS_ENDPOINT", "OSS_BUCKET") if not os.environ.get(key)]
    if missing:
        raise HTTPException(status_code=503, detail=f"模板库 OSS 未配置，缺少环境变量：{', '.join(missing)}")
    oss2 = _oss_sdk()
    auth = oss2.Auth(os.environ["OSS_ACCESS_KEY_ID"], os.environ["OSS_ACCESS_KEY_SECRET"])
    _OSS_BUCKET = oss2.Bucket(auth, os.environ["OSS_ENDPOINT"], os.environ["OSS_BUCKET"], connect_timeout=15)
    return _OSS_BUCKET


def _workspace_owner(request: Request, response: Response | None = None) -> Optional[str]:
    username = _request_username(request)
    return hashlib.sha256(f"account:{username}".encode("ascii")).hexdigest() if username else None


@contextmanager
def _composition_archive():
    sdk = _oss_sdk()
    try:
        bucket = _oss_bucket()
        cache_dir = BATCH_ROOT.parent / "archive-catalogs" if bucket is _OSS_BUCKET else None
        yield CompositionArchive(bucket, sdk, ARCHIVE_PREFIX, cache_dir=cache_dir)
    except sdk.exceptions.OssError as exc:
        LOGGER.warning("合成记录 OSS 操作失败", exc_info=True)
        raise HTTPException(status_code=503, detail="合成记录暂时无法连接 OSS，请稍后重试") from exc
    except CatalogPending as exc:
        raise HTTPException(status_code=503, detail="合成记录目录正在同步，稍后自动更新",
                            headers={"Retry-After": "5"}) from exc
    except ServiceShuttingDown:
        raise
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail="合成记录读取超时，请稍后重试") from exc


def _local_batch_retention() -> timedelta:
    raw = os.environ.get("COMPOSITION_LOCAL_RETENTION_HOURS", "48").strip()
    try:
        return timedelta(hours=max(2, int(raw)))
    except (ValueError, OverflowError):
        return timedelta(hours=48)


_MANAGED_TEMP_PREFIXES = (
    "template-upload-",
    "template-thumb-",
    "food-compositor-",
    "food-composites-",
    "archive-export-",
    "archive-snap-",
    "archive-trash-",
)


def _purge_upload_temp(max_age_seconds: float = 7200.0) -> None:
    if not UPLOAD_TEMP_ROOT.is_dir():
        return
    cutoff = time.time() - max_age_seconds
    root = UPLOAD_TEMP_ROOT.resolve()
    for entry in list(UPLOAD_TEMP_ROOT.iterdir()):
        try:
            if not entry.name.startswith(_MANAGED_TEMP_PREFIXES):
                continue
            if entry.is_symlink() or entry.resolve().parent != root:
                continue
            if max_age_seconds > 0 and entry.stat().st_mtime > cutoff:
                continue
            if entry.is_dir():
                shutil.rmtree(entry, ignore_errors=True)
            else:
                entry.unlink(missing_ok=True)
        except OSError:
            continue


def _purge_composition_storage() -> None:
    now = datetime.now(timezone.utc)
    retention = _local_batch_retention()
    root = BATCH_ROOT.resolve()
    _purge_upload_temp(7200.0)
    for directory in BATCH_ROOT.glob("*"):
        batch_id = directory.name
        if not re.fullmatch(r"[0-9a-f]{12}", batch_id):
            continue
        try:
            if not directory.is_dir() or directory.is_symlink() or directory.resolve() != root / batch_id:
                continue
            with _batch_locks[hash(batch_id) % len(_batch_locks)]:
                if any(directory.glob("export-*.lease")) or any(directory.glob("trash-*.lease")):
                    continue
                if not _batch_status_path(directory).exists():
                    if now.timestamp() - directory.stat().st_mtime > retention.total_seconds():
                        shutil.rmtree(directory)
                    continue
                status = _read_batch_status(directory, summary=True)
                if not status:
                    continue
                if status["status"] == "uploading" and not (directory / "upload.claimed").exists():
                    if datetime.fromisoformat(status["created_at"]).timestamp() < now.timestamp() - 3600:
                        shutil.rmtree(directory)
                    continue
                if status["status"] not in {"done", "failed", "cancelled"}:
                    continue
                timestamp = status.get("finished_at") or status.get("created_at")
                if timestamp and now - datetime.fromisoformat(timestamp) >= retention:
                    shutil.rmtree(directory)
                    continue
                for prepared in list(directory.glob("download-*.zip")) + list(directory.glob("download-*.zip.tmp")):
                    if now.timestamp() - prepared.stat().st_mtime > 3600:
                        prepared.unlink(missing_ok=True)
        except (OSError, ValueError, KeyError, TypeError):
            LOGGER.warning("本地批次清理失败：%s", batch_id, exc_info=True)
    studio_jobs.purge()
    if not os.environ.get("OSS_BUCKET") and _OSS_BUCKET is None:
        LOGGER.warning("未配置 OSS，跳过数据库热备")
        return
    try:
        with _composition_archive() as archive:
            archive.warm()
            archive.purge_expired()
    except Exception as exc:
        LOGGER.warning("合成空间站未能清理 OSS：%s", exc.detail if isinstance(exc, HTTPException) else type(exc).__name__)
    try:
        _db_backup_scheduler.maybe_run(_oss_bucket(), _oss_sdk(), {
            "studio": studio_store.db_path, "accounts": account_store.path, "naming": naming_store.path,
        })
    except Exception as exc:
        LOGGER.warning("无法启动数据库热备 (%s)", type(exc).__name__)


async def _archive_cleanup_loop() -> None:
    while True:
        try:
            await run_in_threadpool(_purge_composition_storage)
        except Exception:
            LOGGER.exception("合成空间站定期清理异常")
        await asyncio.sleep(15 * 60)


def _idle_gallery_records():
    try:
        with _composition_archive() as archive:
            idle_gallery.source_namespace = archive._cache_key(None)
            if archive.snapshot is not None:
                now = datetime.now(BEIJING_TIME)
                records = archive.synced_snapshot().query_idle_gallery_days(
                    now.timestamp(), now.date().isoformat(), (now.date() - timedelta(days=1)).isoformat())
            else:
                records = archive.list(None)
            return gallery_sources.enrich(records)
    except HTTPException as exc:
        if isinstance(exc.__cause__, CatalogPending):
            raise exc.__cause__
        raise


def _idle_gallery_image(reference):
    owner, entry_id = reference.split('~')
    with _composition_archive() as archive:
        image = archive.read_image(owner, entry_id, download=True)
        return image[1] if image else None


def _idle_gallery_dimensions(owner, entry_id):
    with _composition_archive() as archive:
        return archive.read_dimensions(owner, entry_id)


gallery_sources = GallerySources(BATCH_ROOT, _idle_gallery_dimensions)
_gallery_namespace = ':'.join(os.environ.get(k, '') for k in ('OSS_BUCKET', 'OSS_ENDPOINT')) + ':' + ARCHIVE_PREFIX
idle_gallery = IdleGallery(BATCH_ROOT.parent / 'idle-gallery' / hashlib.sha256(_gallery_namespace.encode()).hexdigest()[:20],
                           _idle_gallery_records, _idle_gallery_image, namespace=_gallery_namespace, busy=foreground_busy,
                           read_dimensions=gallery_sources.dimensions)


async def _idle_gallery_loop():
    while True:
        if not foreground_busy() and (os.environ.get('OSS_BUCKET') or _OSS_BUCKET is not None):
            try:
                await run_in_threadpool(idle_gallery.step)
            except Exception:
                LOGGER.warning('历史图片墙预热暂未完成', exc_info=True)
        await asyncio.sleep(.25)


@app.get('/api/idle-gallery')
def idle_gallery_catalog(offset: int = 0, limit: int = 36, orientation: Optional[str] = None):
    if offset < 0 or not 1 <= limit <= 60:
        raise HTTPException(400, '图片页码不正确')
    if orientation not in {None, 'landscape', 'portrait'}:
        raise HTTPException(400, '图片版式不正确')
    # The team wall exposes only the chosen history day.
    return JSONResponse(idle_gallery.catalog(offset, limit, orientation), headers={'Cache-Control': 'no-store'})


@app.get('/api/idle-gallery/version')
def idle_gallery_version():
    return JSONResponse(idle_gallery.version(), headers={'Cache-Control': 'no-store'})


@app.get('/api/idle-gallery/{token}/{variant}')
def idle_gallery_file(token: str, variant: str):
    if variant not in {'preview', 'image'}:
        raise HTTPException(404, '图片不存在')
    result, pending = idle_gallery.file(token, variant == 'preview')
    if not result:
        raise HTTPException(503 if pending else 404, '图片正在准备' if pending else '图片不存在或已过期',
                            headers={'Retry-After': '2', 'Cache-Control': 'no-store'})
    path, record = result
    seconds = max(0, min(300, int(record['expires'] - time.time())))
    return FileResponse(path, media_type='image/jpeg', headers={'Cache-Control': f'public, max-age={seconds}',
                                                              'X-Content-Type-Options': 'nosniff'})


def _validated_template_id(template_id: str) -> str:
    if not _TEMPLATE_ID_RE.fullmatch(template_id or ""):
        raise HTTPException(status_code=404, detail="模板不存在")
    return template_id


def _template_record(template_id: str) -> dict[str, object] | None:
    template_id = _validated_template_id(template_id)
    bucket = _oss_bucket()
    oss2 = _oss_sdk()
    cached = _template_cache.peek(_template_cache_key(bucket), template_id)
    if cached is not None:
        return cached
    try:
        result = bucket.get_object(f"{OSS_PREFIX}{template_id}.json")
        try:
            payload = json.loads(result.read())
        finally:
            result.close()
    except oss2.exceptions.NoSuchKey:
        return None
    except oss2.exceptions.OssError as exc:
        LOGGER.warning("模板元数据读取失败：%s", template_id, exc_info=True)
        raise HTTPException(status_code=503, detail="模板库暂时不可用，请稍后重试") from exc
    return payload if isinstance(payload, dict) else None


def _generate_thumbnail(source: Path, destination: Path) -> bool:
    """Write a small JPEG preview for the library grid; failures are non-fatal."""
    try:
        from PIL import Image, ImageDraw

        with Image.open(source) as image:
            # A JPEG thumbnail has no alpha. Never display the arbitrary RGB
            # hidden under transparent pixels or write the preview to the master.
            thumbnail = image
            if "transparency" in image.info and "A" not in image.getbands():
                thumbnail = image.convert("RGBA")
            thumbnail.thumbnail((THUMBNAIL_MAX_EDGE, THUMBNAIL_MAX_EDGE), Image.Resampling.LANCZOS)
            if "A" in thumbnail.getbands():
                page = Image.new("RGB", thumbnail.size, (205, 210, 218))
                draw = ImageDraw.Draw(page)
                for y in range(0, page.height, 12):
                    for x in range(y % 24, page.width, 24):
                        draw.rectangle((x, y, x + 11, y + 11), fill=(172, 180, 192))
                page.paste(thumbnail, (0, 0), thumbnail.getchannel("A"))
                thumbnail = page
            elif thumbnail.mode not in {"RGB", "L"}:
                thumbnail = thumbnail.convert("RGB")
            thumbnail.save(destination, "JPEG", quality=88, subsampling=0)
        return True
    except Exception:
        LOGGER.warning("模板缩略图生成失败：%s", source.name, exc_info=True)
        destination.unlink(missing_ok=True)
        return False


_thumbnail_slots = BoundedSemaphore(2)
_thumbnail_locks = [Lock() for _ in range(64)]


def _bounded_thumbnail(source, destination):
    with _thumbnail_slots:
        if source.stat().st_size > 2 * 1024 ** 2:
            return submit_composition(_generate_thumbnail, source, destination,
                                      estimated_bytes=estimate_memory(source, None, (360, 360))).result()
        return _generate_thumbnail(source, destination)


async def _write_upload(
    upload: UploadFile,
    destination: Path,
    *,
    current_total: int = 0,
    total_limit: int | None = None,
    cancel_marker: Path | None = None,
) -> int:
    """Stream an upload to disk while enforcing per-file and batch limits."""
    max_allowed = MAX_UPLOAD_BYTES
    if total_limit is not None:
        max_allowed = min(max_allowed, total_limit - current_total)
    if max_allowed <= 0:
        raise HTTPException(status_code=413, detail=f"批量上传总大小不能超过 {MAX_BATCH_UPLOAD_BYTES // 1024 // 1024} MB")

    written = 0
    try:
        with destination.open("wb") as handle:
            while True:
                if cancel_marker is not None and cancel_marker.exists():
                    raise CompositionCancelled('任务已取消')
                lifecycle.require_running()
                chunk = await upload.read(1024 * 1024)
                if not chunk:
                    break
                written += len(chunk)
                if written > max_allowed:
                    batch_exceeded = total_limit is not None and current_total + written > total_limit
                    raise HTTPException(
                        status_code=413,
                        detail=(f"批量上传总大小不能超过 {MAX_BATCH_UPLOAD_BYTES // 1024 // 1024} MB" if batch_exceeded else f"单个图片不能超过 {MAX_UPLOAD_MB} MB"),
                    )
                try:
                    ensure_space(destination.parent, len(chunk))
                except StorageFull as exc:
                    raise HTTPException(status_code=507, detail=str(exc)) from None
                handle.write(chunk)
    except HTTPException:
        destination.unlink(missing_ok=True)
        raise
    except Exception:
        destination.unlink(missing_ok=True)
        raise
    if written == 0:
        destination.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail=f"文件为空：{upload.filename or '未命名文件'}")
    return written


def _batch_status_path(batch_dir: Path) -> Path:
    return batch_dir / "status.json"


def _read_batch_status(batch_dir: Path, *, summary: bool = False) -> dict[str, object] | None:
    path = _batch_status_path(batch_dir)
    if not path.is_file():
        return None
    for attempt in range(6):
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(payload, dict):
                return None
            if "_result_bytes" in payload:
                BatchJournal(batch_dir).restore(payload, summary=summary)
            return payload
        except (OSError, json.JSONDecodeError):
            # Windows can refuse opens while another thread replaces the file.
            if attempt == 5:
                LOGGER.warning("批次状态读取失败：%s", path, exc_info=True)
                return None
            time.sleep(0.05)
    return None


def _write_batch_status(batch_dir: Path, status: dict[str, object]) -> None:
    path = _batch_status_path(batch_dir)
    temporary = path.with_name(f"{path.name}.{uuid.uuid4().hex[:8]}.tmp")
    temporary.write_text(json.dumps(status, ensure_ascii=False), encoding="utf-8")
    for attempt in range(10):
        try:
            temporary.replace(path)
            return
        except OSError:
            if attempt == 9:
                temporary.unlink(missing_ok=True)
                raise
            time.sleep(0.05)


def _fail_interrupted_batches() -> None:
    """Mark batches that were still running when the service last stopped."""
    _purge_upload_temp(0.0)
    if not BATCH_ROOT.is_dir():
        return
    for pattern in ("*/export-*.lease", "*/trash-*.lease"):
        for lease in BATCH_ROOT.glob(pattern):
            if re.fullmatch(r"[0-9a-f]{12}", lease.parent.name) and not lease.parent.is_symlink():
                lease.unlink(missing_ok=True)
    for status_path in BATCH_ROOT.glob("*/status.json"):
        try:
            payload = json.loads(status_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if isinstance(payload, dict) and payload.get("status") in {"queued", "processing", "cancelling", "uploading"}:
            if "_result_bytes" in payload:
                payload = _read_batch_status(status_path.parent)
                if payload is None:
                    continue
            cancelled = (status_path.parent / "cancel.requested").exists()
            payload["status"] = "cancelled" if cancelled else "failed"
            payload["error"] = None if cancelled else "服务重启导致该批次中断，请重新上传合成"
            payload["finished_at"] = datetime.now(timezone.utc).isoformat()
            _describe_stops(status_path.parent, payload)
            _write_batch_status(status_path.parent, payload)
            with suppress(OSError):
                BatchJournal(status_path.parent).path.unlink(missing_ok=True)




@app.get("/api/internal/diagnostics", include_in_schema=False)
def internal_diagnostics(request: Request):
    if not _local_diagnostics(request):
        raise HTTPException(404, "Not Found")
    return JSONResponse(_diagnostics(), headers={"Cache-Control": "private, no-store"})


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok", "service": "food-compositor"}


@app.get("/api/ready")
def readiness() -> JSONResponse:
    checks = {
        "frontend": (WEB_DIST / "index.html").is_file() and (WEB_DIST / "assets").is_dir(),
        "disk": all(shutil.disk_usage(path).free >= reserve_bytes() for path in (BATCH_ROOT, UPLOAD_TEMP_ROOT)),
    }
    return JSONResponse({"status": "ok" if all(checks.values()) else "degraded", "checks": checks},
                        status_code=200 if all(checks.values()) else 503)


@app.get("/api/templates")
def list_templates(response: Response, refresh: bool = False) -> dict[str, object]:
    bucket = _oss_bucket()
    oss2 = _oss_sdk()
    try:
        records, stale = _template_cache.get(
            _template_cache_key(bucket),
            lambda old, versions: read_records(bucket, oss2, OSS_PREFIX, old, versions, _TEMPLATE_ID_RE),
            force=refresh,
            disk=ROOT / "runtime" / "template-catalog-cache.json" if bucket is _OSS_BUCKET else None,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail="模板库读取失败或不完整，请稍后重试") from exc
    response.headers["Cache-Control"] = "private, no-store"
    records = [{**meta, "url": f"/api/templates/{meta['id']}/file", "thumb_url": f"/api/templates/{meta['id']}/thumb"} for meta in records]
    records.sort(key=lambda item: str(item.get("created_at", "")), reverse=True)
    return {"templates": records, "stale": stale}


def _persist_template_file(
    source_path: Path,
    *,
    name: Optional[str] = None,
    source: str = "upload",
) -> dict[str, object]:
    """Persist an existing image file into the shared template library and refresh cache."""
    suffix = _safe_upload_suffix(source_path.name, ".jpg")
    template_id = uuid.uuid4().hex[:16]
    size = source_path.stat().st_size
    clean_name = (_repair_latin1_utf8(name) or source_path.stem or "未命名模板").strip()[:80] or "未命名模板"
    temp_dir = Path(tempfile.mkdtemp(prefix="template-save-"))
    try:
        thumb_path = temp_dir / f"{template_id}_thumb.jpg"
        has_thumb = _bounded_thumbnail(source_path, thumb_path)
        object_key = f"{OSS_PREFIX}{template_id}{suffix}"
        thumb_key = f"{OSS_PREFIX}{template_id}_thumb.jpg"
        record: dict[str, object] = {
            "id": template_id,
            "name": clean_name,
            "filename": f"{template_id}{suffix}",
            "object_key": object_key,
            "thumb_key": thumb_key,
            "url": f"/api/templates/{template_id}/file",
            "thumb_url": f"/api/templates/{template_id}/thumb",
            "has_thumb": has_thumb,
            "created_at": datetime.now(timezone.utc).isoformat(),
            "source": (_repair_latin1_utf8(source) or "upload").strip()[:40],
            "size": size,
        }
        bucket = _oss_bucket()
        bucket.put_object_from_file(object_key, str(source_path))
        if has_thumb:
            bucket.put_object_from_file(thumb_key, str(thumb_path))
        # Meta last: a template becomes visible only once its record exists.
        bucket.put_object(f"{OSS_PREFIX}{template_id}.json", json.dumps(record, ensure_ascii=False))
        _template_cache.update(_template_cache_key(bucket), template_id, record)
        return record
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


def _validate_template_image(path: Path) -> None:
    from PIL import Image, UnidentifiedImageError
    try:
        with Image.open(path) as image:
            width, height = image.size
            if width <= 0 or height <= 0 or width * height > 60_000_000:
                raise HTTPException(status_code=400, detail="模板图片尺寸无效或超过 6000 万像素限制")
            image.verify()
    except HTTPException:
        raise
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError, ValueError):
        raise HTTPException(status_code=400, detail="请上传有效的图片文件（JPG、PNG 或 WebP）") from None


class _CleanupFileResponse(FileResponse):
    def __init__(self, *args, cleanup_path: Optional[Path] = None, cleanup_dir: Optional[Path] = None, **kwargs):
        super().__init__(*args, **kwargs)
        self._cleanup_path = cleanup_path
        self._cleanup_dir = cleanup_dir

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        except BaseException:
            if self._cleanup_path is not None:
                self._cleanup_path.unlink(missing_ok=True)
            if self._cleanup_dir is not None:
                shutil.rmtree(self._cleanup_dir, ignore_errors=True)
            raise


@app.post("/api/templates")
async def save_template(
    background_tasks: BackgroundTasks,
    template: Annotated[UploadFile, File(description="模板图片")],
    name: Annotated[Optional[str], Form()] = None,
    source: Annotated[Optional[str], Form()] = None,
) -> dict[str, object]:
    suffix = _safe_upload_suffix(template.filename, ".jpg")
    template_id = uuid.uuid4().hex[:16]
    temp_dir = Path(tempfile.mkdtemp(prefix="template-upload-"))
    destination = temp_dir / f"{template_id}{suffix}"
    thumb_path = temp_dir / f"{template_id}_thumb.jpg"
    try:
        size = await _write_upload(template, destination)
        await run_in_threadpool(_validate_template_image, destination)
        repaired_name = _repair_latin1_utf8(name)
        repaired_filename = _repair_latin1_utf8(template.filename)
        clean_name = (repaired_name or Path(repaired_filename or "未命名模板").stem).strip()[:80] or "未命名模板"
        has_thumb = await run_in_threadpool(_bounded_thumbnail, destination, thumb_path)
        object_key = f"{OSS_PREFIX}{template_id}{suffix}"
        thumb_key = f"{OSS_PREFIX}{template_id}_thumb.jpg"
        record: dict[str, object] = {
            "id": template_id,
            "name": clean_name,
            "filename": f"{template_id}{suffix}",
            "object_key": object_key,
            "thumb_key": thumb_key,
            "url": f"/api/templates/{template_id}/file",
            "thumb_url": f"/api/templates/{template_id}/thumb",
            "has_thumb": has_thumb,
            "created_at": datetime.now(timezone.utc).isoformat(),
            "source": (_repair_latin1_utf8(source) or "upload").strip()[:40],
            "size": size,
        }
        def persist():
            bucket = _oss_bucket()
            bucket.put_object_from_file(object_key, str(destination))
            if has_thumb:
                bucket.put_object_from_file(thumb_key, str(thumb_path))
            # Meta last: a template becomes visible only once its record exists.
            bucket.put_object(f"{OSS_PREFIX}{template_id}.json", json.dumps(record, ensure_ascii=False))
            _template_cache.update(_template_cache_key(bucket), template_id, record)
        await run_in_threadpool(persist)
        return record
    except HTTPException:
        raise
    except Exception:
        LOGGER.exception("模板保存失败")
        raise HTTPException(status_code=500, detail="模板保存失败，请稍后重试") from None
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


@app.get("/api/templates/{template_id}/file")
def get_template_file(template_id: str) -> StreamingResponse:
    record = _template_record(template_id)
    if record is None:
        raise HTTPException(status_code=404, detail="模板不存在")
    bucket = _oss_bucket()
    oss2 = _oss_sdk()
    key = str(record.get("object_key") or f"{OSS_PREFIX}{template_id}{Path(str(record.get('filename', '.jpg'))).suffix}")
    try:
        obj = bucket.get_object(key)
    except oss2.exceptions.NoSuchKey:
        raise HTTPException(status_code=404, detail="模板文件不存在") from None
    except oss2.exceptions.OssError as exc:
        LOGGER.warning("模板文件读取失败：%s", key, exc_info=True)
        raise HTTPException(status_code=503, detail="模板库暂时不可用，请稍后重试") from exc
    suffix = Path(key).suffix.lower()
    media_type = {".png": "image/png", ".webp": "image/webp"}.get(suffix, "image/jpeg")
    filename = str(record.get("name", Path(key).name)) + suffix
    return StreamingResponse(
        obj,
        media_type=media_type,
        headers={"Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename)}", "Cache-Control": "private, max-age=3600"},
    )


@app.get("/api/templates/{template_id}/thumb")
def get_template_thumbnail(background_tasks: BackgroundTasks, template_id: str) -> Response:
    record = _template_record(template_id)
    if record is None:
        raise HTTPException(status_code=404, detail="模板不存在")
    bucket = _oss_bucket()
    oss2 = _oss_sdk()
    with _thumbnail_locks[hash(template_id) % len(_thumbnail_locks)]:
        return _load_template_thumbnail(background_tasks, template_id, bucket, oss2, record)


def _load_template_thumbnail(background_tasks, template_id, bucket, oss2, record):
    thumb_key = str(record.get("thumb_key") or f"{OSS_PREFIX}{template_id}_thumb.jpg")
    try:
        return StreamingResponse(bucket.get_object(thumb_key), media_type="image/jpeg", headers={"Cache-Control": "private, max-age=86400"})
    except oss2.exceptions.NoSuchKey:
        pass  # older records predate thumbnails; backfill below
    except oss2.exceptions.OssError as exc:
        LOGGER.warning("模板缩略图读取失败：%s", thumb_key, exc_info=True)
        raise HTTPException(status_code=503, detail="模板库暂时不可用，请稍后重试") from exc
    object_key = str(record.get("object_key") or f"{OSS_PREFIX}{template_id}.jpg")
    temp_dir = Path(tempfile.mkdtemp(prefix="template-thumb-"))
    source_path = temp_dir / Path(object_key).name
    thumb_path = temp_dir / f"{template_id}_thumb.jpg"
    handed_off = False
    try:
        try:
            bucket.get_object_to_file(object_key, str(source_path))
            if _bounded_thumbnail(source_path, thumb_path):
                bucket.put_object_from_file(thumb_key, str(thumb_path))
                background_tasks.add_task(shutil.rmtree, temp_dir, ignore_errors=True)
                handed_off = True
                return _CleanupFileResponse(thumb_path, media_type="image/jpeg",
                                            headers={"Cache-Control": "private, max-age=86400"},
                                            background=background_tasks, cleanup_dir=temp_dir)
        except oss2.exceptions.OssError:
            LOGGER.warning("模板缩略图回填失败：%s", template_id, exc_info=True)
        except Exception:
            LOGGER.warning("模板缩略图生成失败：%s", template_id, exc_info=True)
        return StreamingResponse(bucket.get_object(object_key), media_type="image/jpeg")
    finally:
        if not handed_off:
            shutil.rmtree(temp_dir, ignore_errors=True)


@app.delete("/api/templates/{template_id}")
def delete_template(template_id: str) -> dict[str, str]:
    record = _template_record(template_id)
    if record is None:
        raise HTTPException(status_code=404, detail="模板不存在")
    bucket = _oss_bucket()
    suffix = Path(str(record.get("object_key") or ".jpg")).suffix or ".jpg"
    object_key = str(record.get("object_key") or f"{OSS_PREFIX}{template_id}{suffix}")
    thumb_key = str(record.get("thumb_key") or f"{OSS_PREFIX}{template_id}_thumb.jpg")
    try:
        bucket.delete_object(object_key)
        bucket.delete_object(thumb_key)
        bucket.delete_object(f"{OSS_PREFIX}{template_id}.json")
        _template_cache.update(_template_cache_key(bucket), template_id, None)
    except Exception as exc:
        LOGGER.exception("模板删除失败：%s", template_id)
        raise HTTPException(status_code=500, detail="模板删除失败，请稍后重试") from exc
    return {"status": "deleted", "id": template_id}


@app.get("/api/demo-assets/{kind}")
def demo_asset(kind: str) -> FileResponse:
    path = DEMO_ASSETS.get(kind)
    if path is None or not path.is_file():
        raise HTTPException(status_code=404, detail="示例素材不存在")
    media_type = "image/png" if path.suffix.lower() == ".png" else "image/jpeg"
    return FileResponse(path, media_type=media_type, filename=path.name)


@app.get("/api/demo-available")
def demo_available() -> dict[str, bool]:
    return {"available": all(path.is_file() for path in DEMO_ASSETS.values())}


def _compose_single(product_path, template_path, output_path, **settings):
    return submit_composition(compose, product_path, template_path, output_path,
                              estimated_bytes=estimate_memory(product_path, template_path, settings.get("size")),
                              **settings).result()


@app.post("/api/compose")
async def create_composition(
    request: Request,
    background_tasks: BackgroundTasks,
    template: Annotated[UploadFile, File(description="模板图")],
    product: Annotated[Optional[UploadFile], File(description="商品图；模板替换模式可不上传")] = None,
    mode: Annotated[str, Form()] = "auto",
    size: Annotated[str, Form()] = "1080x1920",
    outline: Annotated[float, Form()] = 0.78,
    preserve_logo_pill: Annotated[bool, Form()] = True,
    quality: Annotated[int, Form()] = 100,
    slot: Annotated[Optional[str], Form()] = None,
) -> FileResponse:
    lifecycle.require_running()
    size = _validate_output_size(size)
    if mode not in {"auto", "overlay", "cutout", "template_replace"}:
        raise HTTPException(status_code=400, detail="合成方式必须是 auto、overlay、cutout 或 template_replace")
    manual_slot = _parse_manual_slot(slot)
    if manual_slot is not None and mode not in {"template_replace", "cutout"}:
        raise HTTPException(status_code=400, detail="手动框选仅在模板替换和主体抠图合成中可用")
    created_at = datetime.now(timezone.utc)
    username = await run_in_threadpool(_request_username, request)
    temp_dir = Path(tempfile.mkdtemp(prefix="food-compositor-"))
    try:
        product_path = None
        if product is not None:
            product_path = temp_dir / f"product{_safe_upload_suffix(product.filename, '.png')}"
        template_path = temp_dir / f"template{_safe_upload_suffix(template.filename, '.jpg')}"
        output_path = temp_dir / f"composition-{uuid.uuid4().hex[:8]}.jpg"
        if product_path is not None and product is not None:
            await _write_upload(product, product_path)
        elif mode != "template_replace":
            raise HTTPException(status_code=400, detail="当前合成方式需要上传商品图")
        await _write_upload(template, template_path)
        if size.strip() == "":
            size = "1080x1920"
        await run_in_threadpool(
            _compose_single,
            product_path,
            template_path,
            output_path,
            mode=mode,  # type: ignore[arg-type]
            size=size.strip(),
            preserve_logo_pill=preserve_logo_pill,
            outline_strength=max(0.0, min(1.0, float(outline))),
            quality=max(1, min(100, int(quality))),
            manual_slot=manual_slot,
        )
    except HTTPException:
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise
    except ValueError as exc:
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ServiceShuttingDown:
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise HTTPException(503, RESTART) from None
    except BaseException:
        shutil.rmtree(temp_dir, ignore_errors=True)
        LOGGER.exception("单张合成失败")
        raise HTTPException(status_code=500, detail="合成失败，请稍后重试") from None
    dish = "空白模板" if mode == "template_replace" else _uploaded_dish_name(product.filename if product else None)
    background_tasks.add_task(shutil.rmtree, temp_dir, ignore_errors=True)
    return _CleanupFileResponse(
        output_path,
        media_type="image/jpeg",
        filename=(_account_image_name(created_at, username, _output_orientation(output_path), 1)
                  if username else _composition_filename(created_at, 1, dish)),
        headers={"X-Composition-Mode": mode},
        background=background_tasks,
        cleanup_dir=temp_dir,
    )


@app.post("/api/batches/reserve")
def reserve_batch(request: Request) -> JSONResponse:
    batch_id = uuid.uuid4().hex[:12]
    response = JSONResponse({"batch_id": batch_id, "total": 0, "status_url": f"/api/batches/{batch_id}/status"})
    owner = _workspace_owner(request, response)
    batch_dir = BATCH_ROOT / batch_id
    batch_dir.mkdir()
    _write_batch_status(batch_dir, {"status": "uploading", "owner": owner, "username": _request_username(request), "total": 0, "done": 0,
                                  "images": [], "skipped": [], "error": None,
                                  "download_url": f"/api/batches/{batch_id}/download",
                                  "created_at": datetime.now(timezone.utc).isoformat()})
    return response


@app.post("/api/batches/{batch_id}/cancel")
def cancel_batch(batch_id: str, request: Request) -> dict:
    batch_dir = _batch_directory(batch_id)
    with _batch_locks[hash(batch_id) % len(_batch_locks)]:
        status = _owned_batch_status(batch_dir, request)
        if not status.get("owner"):
            raise HTTPException(status_code=404, detail="批次不存在")
        if status["status"] not in {"done", "failed", "cancelled"}:
            (batch_dir / "cancel.requested").touch(exist_ok=True)
            status["status"] = "cancelling"
            if not (batch_dir / "upload.claimed").exists() and (not (batch_dir / "work" / "manifest.json").exists() or (batch_dir / "upload.activity").exists()):
                status["status"] = "cancelled"
                status["finished_at"] = datetime.now(timezone.utc).isoformat()
                if (batch_dir / 'upload.activity').exists():
                    shutil.rmtree(batch_dir / 'work', ignore_errors=True)
            _write_batch_status(batch_dir, status)
    return {"status": status["status"]}


def _stop_marker(directory: Path, index: int) -> Path:
    return directory / 'stopped' / str(index)


def _describe_stops(directory: Path, status: dict) -> None:
    """Keep original total and actual processed count distinct from intentional skips."""
    counts = status.get('template_done')
    if not counts or not (directory / 'stopped').is_dir():
        return
    products = status['total'] // len(counts)
    indices = sorted(int(p.name) for p in (directory / 'stopped').iterdir()
                     if p.name.isdecimal() and 1 <= int(p.name) <= len(counts))
    status['stopped_templates'] = [i for i in indices if counts[i - 1] < products]
    status['stopped_count'] = sum(products - counts[i - 1] for i in status['stopped_templates'])


@app.post('/api/batches/{batch_id}/templates/{template_index}/stop')
def stop_batch_template(batch_id: str, template_index: int, request: Request) -> dict:
    check_origin(request)
    directory = _batch_directory(batch_id)
    with _batch_locks[hash(batch_id) % len(_batch_locks)]:
        status = _owned_batch_status(directory, request, summary=True)
        if not status.get('owner'):
            raise HTTPException(404, '批次不存在')
        if not 1 <= template_index <= status.get('template_count', 0):
            raise HTTPException(404, '模板不存在')
        marker = _stop_marker(directory, template_index)
        if not marker.exists():
            counts = status.get('template_done', [])
            if status['status'] != 'processing' or len(counts) < 2 or status.get('phase') == 'waiting_upload':
                raise HTTPException(409, '当前任务没有可单独停止的模板')
            if (template_index < status.get('current_template_index', 1)
                    or counts[template_index - 1] >= status['total'] // len(counts)):
                raise HTTPException(409, '该模板已处理完成')
            if not any(p['template_index'] == template_index for p in status.get('previews', [])):
                raise HTTPException(409, '请等待该模板的首张预览')
            # Only the runner writes progress. A separate, idempotent signal
            # cannot overwrite concurrent completions or interrupt uploads.
            marker.parent.mkdir(exist_ok=True)
            marker.touch(exist_ok=True)
        return {'template_index': template_index, 'requested': True}


class BatchUploadRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()
        async def with_batch_parser(request: Request):
            # The framework's default 1,000-file cap counts products AND templates.
            # Cache the parsed form so FastAPI reuses it, with normal cleanup.
            await request.form(max_files=MAX_BATCH_PRODUCTS + MAX_BATCH_TEMPLATES + 1)
            return await handler(request)
        return with_batch_parser


batch_router = APIRouter(route_class=BatchUploadRoute)


@batch_router.post("/api/compose-batch")
async def create_batch_composition(
    request: Request,
    batch_id: Annotated[Optional[str], Form(description="上传前预留的任务编号")] = None,
    products: Annotated[Optional[list[UploadFile]], File(description="商品图片文件夹或多选图片")] = None,
    template: Annotated[Optional[UploadFile], File(description="兼容单张模板")] = None,
    templates: Annotated[Optional[list[UploadFile]], File(description="按顺序处理的模板图")] = None,
    template_modes: Annotated[Optional[str], Form(description="每张模板的合成方式 JSON 数组")] = None,
    mode: Annotated[str, Form()] = "auto",
    size: Annotated[str, Form()] = "1080x1920",
    outline: Annotated[float, Form()] = 0.78,
    preserve_logo_pill: Annotated[bool, Form()] = True,
    quality: Annotated[int, Form()] = 100,
    slot: Annotated[Optional[str], Form()] = None,
) -> JSONResponse:
    """Accept a batch upload and compose it in the background; poll /status for progress."""
    lifecycle.require_running()
    size = _validate_output_size(size)
    if mode not in {"auto", "overlay", "cutout", "template_replace"}:
        raise HTTPException(status_code=400, detail="合成方式必须是 auto、overlay、cutout 或 template_replace")
    image_products = [upload for upload in (products or []) if upload.filename and Path(upload.filename).suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"}]
    if mode != "template_replace" and not image_products:
        raise HTTPException(status_code=400, detail="商品文件夹里没有可处理的图片")
    if mode == "template_replace":
        image_products = []

    image_templates = list(templates or []) + ([template] if template is not None else [])
    if not image_templates or any(not upload.filename or Path(upload.filename).suffix.lower() not in {".jpg", ".jpeg", ".png", ".webp"} for upload in image_templates):
        raise HTTPException(status_code=400, detail="请上传有效的模板图片")
    if len(image_products) > MAX_BATCH_PRODUCTS or len(image_templates) > MAX_BATCH_TEMPLATES:
        raise HTTPException(status_code=413, detail=f"每批最多 {MAX_BATCH_PRODUCTS} 张商品图、{MAX_BATCH_TEMPLATES} 张模板图")
    if max(1, len(image_products)) * len(image_templates) > MAX_BATCH_OUTPUTS:
        raise HTTPException(status_code=413, detail=f"每批最多生成 {MAX_BATCH_OUTPUTS} 张合成图，请分批处理")

    manual_slot = _parse_manual_slot(slot)
    if manual_slot is not None and (mode not in {"template_replace", "cutout"} or len(image_templates) != 1):
        raise HTTPException(status_code=400, detail="手动框选仅支持单张模板的模板替换或主体抠图合成")
    requested_modes = [mode] * len(image_templates)
    if template_modes is not None:
        try:
            parsed_modes = json.loads(template_modes)
        except (ValueError, TypeError) as exc:
            raise HTTPException(status_code=400, detail="模板合成方式格式不正确") from exc
        if mode != "auto" or not isinstance(parsed_modes, list) or len(parsed_modes) != len(image_templates) or any(item not in ("auto", "cutout", "overlay") for item in parsed_modes):
            raise HTTPException(status_code=400, detail="请为每张模板提供有效的合成方式，且批次方式须为智能判断")
        requested_modes = parsed_modes

    created_at = datetime.now(timezone.utc)
    reserved = batch_id is not None
    username = await run_in_threadpool(_request_username, request)
    if reserved:
        batch_dir = _batch_directory(batch_id)
        with _batch_locks[hash(batch_id) % len(_batch_locks)]:
            previous = _owned_batch_status(batch_dir, request)
            username = previous.get("username", username)
            if not previous.get("owner") or previous["status"] != "uploading" or (batch_dir / "cancel.requested").exists() or (batch_dir / 'work' / 'manifest.json').exists():
                raise HTTPException(status_code=409, detail="任务已取消或已提交，请重新创建任务")
            try:
                (batch_dir / "upload.claimed").touch(exist_ok=False)
            except FileExistsError:
                raise HTTPException(status_code=409, detail="任务已提交，请勿重复上传") from None
    else:
        batch_id = uuid.uuid4().hex[:12]
    response = JSONResponse({
        "batch_id": batch_id,
        "total": max(1, len(image_products)) * len(image_templates),
        "status_url": f"/api/batches/{batch_id}/status",
    })
    owner = _workspace_owner(request, response)
    batch_dir = BATCH_ROOT / batch_id
    work_dir = batch_dir / "work"
    output_dir = batch_dir / "outputs"
    work_dir.mkdir(parents=True, exist_ok=True)
    output_dir.mkdir(parents=True, exist_ok=True)
    manifest_items: list[dict[str, object]] = []
    try:
        total_upload_bytes = 0
        manifest_templates = []
        for index, upload in enumerate(image_templates, start=1):
            template_path = work_dir / f"template-{index:04d}{_safe_upload_suffix(upload.filename, '.jpg')}"
            total_upload_bytes += await _write_upload(upload, template_path, current_total=total_upload_bytes, total_limit=MAX_BATCH_UPLOAD_BYTES, cancel_marker=batch_dir / "cancel.requested")
            name = Path(_repair_latin1_utf8(upload.filename) or f"模板{index}").stem
            manifest_templates.append({"index": index, "work": template_path.name, "name": name, "mode": requested_modes[index - 1], "slot": manual_slot})
        for index, upload in enumerate(image_products, start=1):
            product_path = work_dir / f"product-{index:03d}{_safe_upload_suffix(upload.filename, '.png')}"
            total_upload_bytes += await _write_upload(
                upload,
                product_path,
                current_total=total_upload_bytes,
                total_limit=MAX_BATCH_UPLOAD_BYTES,
                cancel_marker=batch_dir / "cancel.requested",
            )
            dish = _uploaded_dish_name(upload.filename)
            manifest_items.append({"index": index, "work": product_path.name, "name": dish})
        if mode == "template_replace":
            # This mode removes the existing product area; it does not use product uploads.
            manifest_items.append({"index": 1, "work": None, "name": "空白模板"})
        (work_dir / "manifest.json").write_text(
            json.dumps({"templates": manifest_templates, "items": manifest_items}, ensure_ascii=False),
            encoding="utf-8",
        )
        with _batch_locks[hash(batch_id) % len(_batch_locks)]:
            if (batch_dir / "cancel.requested").exists():
                raise CompositionCancelled('任务已取消')
            _write_batch_status(batch_dir, {
            "status": "queued",
            "owner": owner,
            "username": username,
            "total": len(manifest_items) * len(manifest_templates),
            "done": 0,
            "skipped": [],
            "error": None,
            "images": [],
            "download_url": f"/api/batches/{batch_id}/download",
            "created_at": created_at.isoformat(),
            })
        request.state.composition_job = job_manager.submit(
            "batch-compose", _run_batch_composition,
            batch_id,
            mode,
            size.strip() or "1080x1920",
            max(0.0, min(1.0, float(outline))),
            preserve_logo_pill,
            max(1, min(100, int(quality))),
        )
    except CompositionCancelled:
        def mark_cancelled():
            with _batch_locks[hash(batch_id) % len(_batch_locks)]:
                status = _read_batch_status(batch_dir) or {}
                status.update(status="cancelled", error=None, finished_at=datetime.now(timezone.utc).isoformat())
                _write_batch_status(batch_dir, status)
                shutil.rmtree(work_dir, ignore_errors=True)
        await run_in_threadpool(mark_cancelled)
        raise HTTPException(status_code=409, detail="任务已取消") from None
    except asyncio.CancelledError:
        def mark_aborted():
            with _batch_locks[hash(batch_id) % len(_batch_locks)]:
                status = _read_batch_status(batch_dir) or {}
                cancelled = (batch_dir / "cancel.requested").exists()
                status.update(status="cancelled" if cancelled else "failed", error=None if cancelled else "上传连接已中断，请重新上传",
                              finished_at=datetime.now(timezone.utc).isoformat())
                _write_batch_status(batch_dir, status)
                shutil.rmtree(work_dir, ignore_errors=True)
        await run_in_threadpool(mark_aborted)
        raise
    except HTTPException as exc:
        def mark_http_error():
            with _batch_locks[hash(batch_id) % len(_batch_locks)]:
                if exc.status_code == 503 and lifecycle.is_shutting_down():
                    status = _read_batch_status(batch_dir) or {}
                    status.update(status="failed", error="服务重启导致该批次中断，请重新上传合成",
                                  finished_at=datetime.now(timezone.utc).isoformat())
                    _write_batch_status(batch_dir, status)
                    shutil.rmtree(work_dir, ignore_errors=True)
                elif reserved:
                    status = _read_batch_status(batch_dir) or {}
                    status.update(status="failed", error="上传未完成，请重新选择图片", finished_at=datetime.now(timezone.utc).isoformat())
                    _write_batch_status(batch_dir, status)
                    shutil.rmtree(work_dir, ignore_errors=True)
                else:
                    shutil.rmtree(batch_dir, ignore_errors=True)
        await run_in_threadpool(mark_http_error)
        raise
    except Exception:
        def mark_unexpected_error():
            with _batch_locks[hash(batch_id) % len(_batch_locks)]:
                if reserved:
                    status = _read_batch_status(batch_dir) or {}
                    status.update(status="failed", error="上传未完成，请重新选择图片", finished_at=datetime.now(timezone.utc).isoformat())
                    _write_batch_status(batch_dir, status)
                    shutil.rmtree(work_dir, ignore_errors=True)
                else:
                    shutil.rmtree(batch_dir, ignore_errors=True)
        await run_in_threadpool(mark_unexpected_error)
        LOGGER.exception("批量上传失败")
        raise HTTPException(status_code=500, detail="批量上传失败，请稍后重试") from None
    return response


app.include_router(batch_router)


def _progressive_manifest(batch_dir: Path) -> dict:
    try:
        manifest = json.loads((batch_dir / 'work' / 'manifest.json').read_text(encoding='utf-8'))
        if manifest.get('progressive'):
            return manifest
    except (OSError, ValueError):
        pass
    raise HTTPException(409, '上传计划不存在或任务已结束')


def _check_upload_open(batch_dir: Path, request: Request) -> dict:
    status = _owned_batch_status(batch_dir, request, summary=True)
    if status['status'] not in {'uploading', 'processing', 'queued'} or (batch_dir / 'cancel.requested').exists():
        raise HTTPException(409, '任务已结束或取消，请重新创建任务')
    return status


@app.post('/api/batches/{batch_id}/upload-plan')
async def create_upload_plan(batch_id: str, request: Request) -> dict:
    """Declare all inputs before sending bytes so IDs/order and limits stay fixed."""
    batch_dir = _batch_directory(batch_id)
    _check_upload_open(batch_dir, request)
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > 2 * 1024 * 1024:
            raise HTTPException(413, '上传计划过大')
    try:
        data = json.loads(body)
    except (ValueError, RecursionError):
        raise HTTPException(400, '上传计划格式不正确') from None
    manifest = build_upload_plan(data, max_products=MAX_BATCH_PRODUCTS, max_templates=MAX_BATCH_TEMPLATES,
                                 max_outputs=MAX_BATCH_OUTPUTS, max_file_bytes=MAX_UPLOAD_BYTES,
                                 max_batch_bytes=MAX_BATCH_UPLOAD_BYTES, validate_size=_validate_output_size,
                                 parse_slot=_parse_manual_slot, product_name=_uploaded_dish_name)
    def commit_plan() -> dict:
        with _batch_locks[hash(batch_id) % len(_batch_locks)]:
            status = _check_upload_open(batch_dir, request)
            work = batch_dir / 'work'
            if work.exists() or (batch_dir / 'upload.claimed').exists():
                if _progressive_manifest(batch_dir) == manifest:
                    return {'batch_id': batch_id, 'total': status['total'], 'status_url': f'/api/batches/{batch_id}/status'}
                raise HTTPException(409, '任务已有上传计划，请勿重复提交')
            try:
                ensure_space(batch_dir, manifest['upload_bytes'])
            except StorageFull as exc:
                raise HTTPException(507, str(exc)) from None
            work.mkdir()
            (batch_dir / 'outputs').mkdir()
            (batch_dir / 'incoming').mkdir()
            (work / 'manifest.json').write_text(json.dumps(manifest, ensure_ascii=False), encoding='utf-8')
            (batch_dir / 'upload.activity').touch()
            total = len(manifest['items']) * len(manifest['templates'])
            status.update(total=total, template_count=len(manifest['templates']), phase='previews', progressive=True,
                          mode=manifest['settings']['mode'], size=manifest['settings']['size'])
            _write_batch_status(batch_dir, status)
            return {'batch_id': batch_id, 'total': total, 'status_url': f'/api/batches/{batch_id}/status'}
    return await run_in_threadpool(commit_plan)


@app.put('/api/batches/{batch_id}/files/{kind}/{index}')
async def upload_batch_file(batch_id: str, kind: str, index: int, request: Request) -> dict:
    result = await _receive_batch_files(batch_id, kind, [index], request)
    return {'index': index, 'bytes': result['bytes']}


@app.get('/api/batches/{batch_id}/uploads')
def get_received_uploads(batch_id: str, request: Request):
    batch_dir = _batch_directory(batch_id)
    with _batch_locks[hash(batch_id) % len(_batch_locks)]:
        _check_upload_open(batch_dir, request)
        manifest = _progressive_manifest(batch_dir)
        received = {kind: [entry['index'] for entry in manifest[key]
                           if entry['work'] and (batch_dir / 'work' / entry['work']).is_file()]
                    for kind, key in (('products', 'items'), ('templates', 'templates'))}
    return JSONResponse(received, headers={'Cache-Control': 'private, no-store'})


@app.put('/api/batches/{batch_id}/file-groups/{kind}')
async def upload_batch_group(batch_id: str, kind: str, request: Request, indices: str) -> dict:
    """Concatenated originals, split by the immutable upload plan, without ZIP/encoding."""
    if len(indices) > 256 or not re.fullmatch(r'[1-9][0-9]*(,[1-9][0-9]*)*', indices):
        raise HTTPException(400, '上传文件编号格式不正确')
    selected = [int(value) for value in indices.split(',')]
    if len(selected) > MAX_UPLOAD_GROUP_FILES or len(set(selected)) != len(selected):
        raise HTTPException(400, '分组文件过多或编号重复')
    return await _receive_batch_files(batch_id, kind, selected, request, grouped=True)


async def _receive_batch_files(batch_id: str, kind: str, indices: list[int], request: Request, *, grouped=False) -> dict:
    """Publish each complete file atomically, including while its group is still uploading."""
    batch_dir = _batch_directory(batch_id)
    parts = []
    handle = None
    try:
        def claim_parts():
            with _batch_locks[hash(batch_id) % len(_batch_locks)]:
                _check_upload_open(batch_dir, request)
                manifest = _progressive_manifest(batch_dir)
                entries = manifest.get({'products': 'items', 'templates': 'templates'}.get(kind, ''), [])
                if any(not 1 <= index <= len(entries) or entries[index - 1]['work'] is None for index in indices):
                    raise HTTPException(404, '上传文件编号不存在')
                picked = [entries[index - 1] for index in indices]
                total_expected = sum(entry['bytes'] for entry in picked)
                if any(entry['bytes'] > MAX_UPLOAD_BYTES for entry in picked) or (grouped and total_expected > MAX_UPLOAD_GROUP_BYTES):
                    raise HTTPException(413, '分组上传大小超过限制，请缩小分组')
                if any((batch_dir / 'work' / entry['work']).exists() for entry in picked):
                    raise HTTPException(409, '该图片已上传，不能覆盖正在合成的素材')
                ensure_space(batch_dir, total_expected)
                for index in indices:
                    claimed = batch_dir / 'incoming' / f'{kind}-{index}.part'
                    try:
                        claimed.touch(exist_ok=False)
                    except FileExistsError:
                        raise HTTPException(409, '该图片正在上传，请勿重复提交') from None
                    parts.append(claimed)
                return picked, total_expected
        selected, expected = await run_in_threadpool(claim_parts)

        def publish(position):
            with _batch_locks[hash(batch_id) % len(_batch_locks)]:
                _check_upload_open(batch_dir, request)
                destination = batch_dir / 'work' / selected[position]['work']
                if not destination.parent.is_dir():
                    raise HTTPException(409, '任务已结束')
                parts[position].replace(destination)
                (batch_dir / 'upload.activity').touch()

        position = written = received = 0
        last_heartbeat = 0.
        handle = parts[position].open('wb')
        async for chunk in request.stream():
            if (batch_dir / 'cancel.requested').exists():
                raise HTTPException(409, '任务已取消')
            received += len(chunk)
            if received > expected:
                raise HTTPException(413, '上传图片超过计划大小，请重新创建任务')
            ensure_space(batch_dir, len(chunk))
            remaining = memoryview(chunk)
            while remaining:
                if (batch_dir / 'cancel.requested').exists():
                    raise HTTPException(409, '任务已取消')
                length = min(len(remaining), selected[position]['bytes'] - written)
                handle.write(remaining[:length])
                written += length
                remaining = remaining[length:]
                if written == selected[position]['bytes'] and position < len(selected) - 1:
                    handle.close()
                    handle = None
                    await run_in_threadpool(publish, position)
                    position += 1
                    written = 0
                    handle = parts[position].open('wb')
            if time.monotonic() - last_heartbeat > 10:
                (batch_dir / 'upload.activity').touch()
                last_heartbeat = time.monotonic()
        if received != expected:
            raise HTTPException(400, '图片上传不完整，请重试')
        handle.close()
        handle = None
        await run_in_threadpool(publish, position)
        return {'indices': indices, 'bytes': received}
    except StorageFull as exc:
        raise HTTPException(507, str(exc)) from None
    except ClientDisconnect:
        raise HTTPException(400, '上传连接已中断，请重试') from None
    finally:
        if handle is not None:
            handle.close()
        for part in parts:
            part.unlink(missing_ok=True)


@app.post('/api/batches/{batch_id}/start')
def start_progressive_batch(batch_id: str, request: Request) -> dict:
    lifecycle.require_running()
    batch_dir = _batch_directory(batch_id)
    current = _owned_batch_status(batch_dir, request)
    submission = {'batch_id': batch_id, 'total': current['total'], 'status_url': f'/api/batches/{batch_id}/status'}
    if (batch_dir / 'upload.claimed').exists():
        return submission
    with _batch_locks[hash(batch_id) % len(_batch_locks)]:
        status = _check_upload_open(batch_dir, request)
        manifest = _progressive_manifest(batch_dir)
        for entry in (manifest['items'][0], manifest['templates'][0]):
            if entry['work'] and not (batch_dir / 'work' / entry['work']).is_file():
                raise HTTPException(409, '首张商品图和模板尚未上传完成')
        if not (batch_dir / 'upload.claimed').exists():
            (batch_dir / 'upload.claimed').touch()
            try:
                request.state.composition_job = job_manager.submit(
                    "batch-compose", _run_batch_composition, batch_id, **manifest['settings'])
            except HTTPException:
                (batch_dir / 'upload.claimed').unlink(missing_ok=True)
                raise
    return submission


@app.post('/api/batches/{batch_id}/upload-complete')
def complete_progressive_upload(batch_id: str, request: Request) -> dict:
    batch_dir = _batch_directory(batch_id)
    _owned_batch_status(batch_dir, request)
    if (batch_dir / 'upload.complete').exists():
        return {'complete': True}
    with _batch_locks[hash(batch_id) % len(_batch_locks)]:
        _check_upload_open(batch_dir, request)
        manifest = _progressive_manifest(batch_dir)
        if any(entry['work'] and not (batch_dir / 'work' / entry['work']).is_file()
               for entry in manifest['items'] + manifest['templates']):
            raise HTTPException(409, '还有图片未上传完成')
        (batch_dir / 'upload.complete').touch()
    return {'complete': True}


@app.post('/api/batches/{batch_id}/reconnect')
def reconnect_batch(batch_id: str, request: Request) -> dict:
    """Recover a lost final upload acknowledgement without re-uploading or re-rendering."""
    check_origin(request)
    batch_dir = _batch_directory(batch_id)
    current = _owned_batch_status(batch_dir, request)
    if current['status'] in {'done', 'failed', 'cancelled'}:
        # An export holds the mutation lock while reading outputs. Restoring
        # finished results must not wait for a slow OSS upload to release it.
        return {'connected': True, 'ready_to_start': False}
    ready_to_start = False
    with _batch_locks[hash(batch_id) % len(_batch_locks)]:
        status = _owned_batch_status(batch_dir, request)
        if status.get('progressive') and status['status'] in {'uploading', 'queued', 'processing'}:
            manifest = _progressive_manifest(batch_dir)
            complete = all(not entry['work'] or (batch_dir / 'work' / entry['work']).is_file()
                           for entry in manifest['items'] + manifest['templates'])
            if complete:
                (batch_dir / 'upload.complete').touch()
                ready_to_start = not (batch_dir / 'upload.claimed').exists()
    # Starting work still goes through /start and its existing admission limits.
    return {'connected': True, 'ready_to_start': ready_to_start}


def _compose_one(
    item: dict,
    template_path: str,
    mode: str,
    size: str,
    outline_strength: float,
    preserve_logo_pill: bool,
    quality: int,
    work_dir: str,
    output_dir: str,
) -> dict:
    """Compose a single batch item; runs in a worker process."""
    index = int(item["index"])
    output_path = Path(output_dir) / item["output_name"]
    metadata = {key: item[key] for key in ("template_index", "template_name", "product_index", "product_name",
                                         "template_fingerprint", "product_fingerprint") if key in item}
    try:
        directory = Path(work_dir).parent
        stops = (_stop_marker(directory, item['template_index']),) if item.get('can_stop') else ()
        with cancellation_scope(directory / "cancel.requested", *stops):
            ensure_space(output_path.parent, 300_000)
            compose(
                Path(work_dir) / str(item["work"]) if item["work"] is not None else None,
                Path(template_path),
                output_path,
                mode=mode,  # type: ignore[arg-type]
                size=size,
                preserve_logo_pill=preserve_logo_pill,
                outline_strength=outline_strength,
                quality=quality,
                manual_slot=item.get("manual_slot"),
            )
    except CompositionCancelled:
        output_path.unlink(missing_ok=True)
        return {"index": index, "cancelled": True}
    except Exception as exc:
        # Some native/image exceptions (notably MemoryError) have no message.
        # An empty error must never be mistaken for a successful output.
        return {"index": index, **metadata, "error": str(exc) or type(exc).__name__}
    return {"index": index, **metadata, "name": output_path.name}


def _run_batch_composition(
    batch_id: str,
    mode: str,
    size: str,
    outline_strength: float,
    preserve_logo_pill: bool,
    quality: int,
) -> None:
    batch_dir = BATCH_ROOT / batch_id
    work_dir = batch_dir / "work"
    output_dir = batch_dir / "outputs"
    status = _read_batch_status(batch_dir) or {
        "status": "queued",
        "total": 0,
        "done": 0,
        "skipped": [],
        "error": None,
        "images": [],
        "download_url": f"/api/batches/{batch_id}/download",
    }
    status["status"] = "processing"
    status.update(mode=mode, size=size)
    journal = BatchJournal(batch_dir)
    _write_batch_status(batch_dir, status)
    futures = {}
    username = status.get("username")
    orientation_counts: dict[str, int] = {}
    awaiting_order: dict[int, dict] = {}
    next_index = 1
    status["previews"] = []
    previewed_templates: set[int] = set()
    source_fingerprints = {}
    # Inputs are immutable within this batch. Cache only pixel counts, not
    # decoded originals, so the admission budget and memory ceiling still apply.
    pixel_counts = {}
    cancel_marker = batch_dir / "cancel.requested"
    interrupted = False

    def cancel_check():
        lifecycle.check_shutdown()
        if cancel_marker.exists():
            raise CompositionCancelled('任务已取消')
        activity = batch_dir / 'upload.activity'
        if activity.exists() and not (batch_dir / 'upload.complete').exists() and time.time() - activity.stat().st_mtime > 600:
            raise RuntimeError('图片上传已中断超过 10 分钟，已保留完成的图片，请重新提交')

    def publish_preview(result):
        # Keep one immutable copy per template. Account filenames are assigned
        # later in input order, so a preview must not depend on those renames.
        if result.get("cancelled") or result.get("error") or result["template_index"] in previewed_templates:
            return False
        template_index = result["template_index"]
        preview_dir = batch_dir / "previews"
        temporary = preview_dir / f"{template_index}.tmp"
        try:
            source = output_dir / result["name"]
            ensure_space(batch_dir, source.stat().st_size)
            preview_dir.mkdir(exist_ok=True)
            shutil.copyfile(source, temporary)
            temporary.replace(preview_dir / f"{template_index}.jpg")
        except OSError:
            temporary.unlink(missing_ok=True)
            LOGGER.warning("批次 %s 模板 %s 预览暂不可用，合成继续", batch_id, template_index, exc_info=True)
            return False
        metadata = {key: result[key] for key in ("template_index", "template_name", "product_index", "product_name",
                                               "template_fingerprint", "product_fingerprint") if key in result}
        status["previews"].append({"id": f"{result['index']:09d}", **metadata,
                                   "url": f"/api/batches/{batch_id}/previews/{template_index}"})
        status["previews"].sort(key=lambda image: image["template_index"])
        previewed_templates.add(template_index)
        return True

    def publish_result(result):
        if result.get("cancelled"):
            return
        metadata = {key: result[key] for key in ("template_index", "template_name", "product_index", "product_name",
                                               "template_fingerprint", "product_fingerprint") if key in result}
        if username and not result.get("error"):
            original = output_dir / result["name"]
            try:
                orientation = _output_orientation(original)
                number = orientation_counts.get(orientation, 0) + 1
                name = _account_image_name(created_at, username, orientation, number)
                original.rename(output_dir / name)
                orientation_counts[orientation] = number
                result["name"] = name
            except OSError as exc:
                result["error"] = f"成品命名失败：{exc}"
        if result.get("error"):
            LOGGER.warning("批次 %s 模板 %s 商品 %s 合成失败：%s", batch_id, result["template_index"], result["product_index"], result["error"])
            status["skipped"].append({"index": result["index"], **metadata, "error": result["error"]})
        else:
            name = result["name"]
            status["images"].append({"id": f"{result['index']:09d}", **metadata, "name": name, "url": f"/api/batches/{batch_id}/{quote(name)}"})

    def publish_ready(finished_through=0):
        nonlocal next_index
        # A stopped template can leave holes. Only advance past them once
        # every submitted worker in that group has settled.
        while next_index in awaiting_order or next_index <= finished_through:
            if next_index in awaiting_order:
                publish_result(awaiting_order.pop(next_index))
            next_index += 1

    def consume(future, entry):
        try:
            result = future.result()
        except (CancelledError, CompositionCancelled):
            result = {"cancelled": True}
        except Exception as exc:
            result = {**entry, "error": str(exc) or "处理进程异常"}
        if not result.get("cancelled"):
            status["done"] = int(status.get("done", 0)) + 1
            if 'template_done' in status:
                status['template_done'][entry['template_index'] - 1] += 1
        preview_added = publish_preview(result)
        if not username:
            publish_result(result)
            return preview_added
        # Workers finish out of order. Assign numbers only when prior inputs have settled.
        awaiting_order[entry["index"]] = result
        publish_ready()
        return preview_added
    try:
        cancel_check()
        manifest = json.loads((work_dir / "manifest.json").read_text(encoding="utf-8"))
        items = manifest["items"]
        template_items = manifest.get("templates") or [{"index": 1, "work": manifest.get("template"), "name": "模板"}]
        status["total"] = len(items) * len(template_items)
        created_at = datetime.fromisoformat(status["created_at"]) if status.get("created_at") else datetime.now(timezone.utc)
        sequence_width = max(3, len(str(status["total"])))
        status["template_count"] = len(template_items)
        can_stop = len(template_items) > 1 and len(items) > 1
        if can_stop:
            status['template_done'] = [0] * len(template_items)
        workers = worker_count()
        status["workers"] = workers
        last_status_write = 0.0
        last_published_done = -1
        def flush_status(force=False):
            nonlocal last_status_write, last_published_done
            now = time.monotonic()
            if force or (status['done'] != last_published_done and now - last_status_write >= 0.25):
                _write_batch_status(batch_dir, journal.checkpoint(status))
                last_status_write = now
                last_published_done = status['done']
        def entries_for(template_item, products):
            template_index = int(template_item["index"])
            slot = template_item.get("slot")
            manual_slot = tuple(slot) if slot is not None else None
            for item in products:
                product_index = int(item["index"])
                index = (template_index - 1) * len(items) + product_index
                dish = item.get("name") or item.get("stem") or "美食"
                yield (dict(item, index=index, template_index=template_index, template_name=template_item["name"],
                            product_index=product_index, product_name=dish,
                            output_name=f"result-{index}.jpg" if username else _composition_filename(created_at, index, dish, sequence_width),
                            manual_slot=manual_slot, can_stop=can_stop), template_item)

        def run_entries(jobs, stop_marker=None):
            nonlocal futures
            pending_entries = iter(jobs)
            futures = {}
            next_job = next(pending_entries, None)
            def submit_next():
                nonlocal next_job
                cancel_check()
                if next_job is None:
                    return False
                if stop_marker is not None and stop_marker.exists():
                    # Remaining jobs in this pass all belong to one template.
                    next_job = None
                    return False
                entry, template_item = next_job
                template_path = work_dir / str(template_item["work"])
                product_path = work_dir / str(entry["work"]) if entry["work"] is not None else None
                if manifest.get('progressive') and (not template_path.is_file() or (product_path is not None and not product_path.is_file())):
                    return False
                # Inputs are immutable after their atomic upload. Hash each one
                # once per task, then reuse it across all template/product pairs.
                # This identifies renamed copies across devices without using
                # filenames, and never decodes or modifies the source pixels.
                for key, path in (('template_fingerprint', template_path), ('product_fingerprint', product_path)):
                    if path is None:
                        continue
                    if path not in source_fingerprints:
                        digest = hashlib.sha256()
                        with path.open('rb') as source:
                            while chunk := source.read(1024 * 1024):
                                cancel_check()
                                digest.update(chunk)
                        source_fingerprints[path] = digest.hexdigest()
                    entry[key] = source_fingerprints[path]
                ensure_space(output_dir, 300_000 * workers)
                future = submit_composition(_compose_one, entry, str(template_path), template_item.get("mode", mode), size,
                                            outline_strength, preserve_logo_pill, quality, str(work_dir), str(output_dir),
                                            estimated_bytes=estimate_memory(product_path, template_path, size, pixel_cache=pixel_counts),
                                            cancel_check=cancel_check)
                futures[future] = entry
                next_job = next(pending_entries, None)
                return True
            while futures or next_job is not None:
                cancel_check()
                while len(futures) < workers and submit_next():
                    pass
                if not futures:
                    if next_job is None:
                        break
                    # A completed render may have hit the write throttle while
                    # its next input is still uploading. Publish that progress.
                    flush_status()
                    time.sleep(.1)
                    continue
                completed, _ = wait(futures, timeout=.1, return_when=FIRST_COMPLETED)
                if not completed:
                    continue
                future = next(iter(completed))
                entry = futures.pop(future)
                flush_status(force=consume(future, entry))
            flush_status(force=True)

        # The first product of every template is a real output, not an extra
        # render. Use the same bounded pool, then finish remaining products in
        # template order; IDs and final filenames keep their original order.
        status["phase"] = "previews"
        flush_status(force=True)
        run_entries(job for template_item in template_items for job in entries_for(template_item, items[:1]))
        if len(items) > 1:
            status["phase"] = "composing"
            for template_item in template_items:
                cancel_check()
                status["current_template_index"] = int(template_item["index"])
                status["current_template_name"] = template_item["name"]
                status["current_template_mode"] = template_item.get("mode", mode)
                flush_status(force=True)
                index = int(template_item['index'])
                run_entries(entries_for(template_item, items[1:]), _stop_marker(batch_dir, index) if can_stop else None)
                if username:
                    publish_ready(index * len(items))
        if manifest.get('progressive') and not (batch_dir / 'upload.complete').exists():
            # run_entries can use fully received inputs before the other files
            # arrive. Wait only for the final client acknowledgement, so input
            # cleanup cannot race the last upload response/completion request.
            status['phase'] = 'waiting_upload'
            flush_status(force=True)
            while not (batch_dir / 'upload.complete').exists():
                cancel_check()
                time.sleep(.1)
        if not status["images"]:
            status["status"] = "failed"
            reasons = {item["error"] for item in status["skipped"]}
            status["error"] = status.get("error") or (
                next(iter(reasons)) if len(reasons) == 1 else "没有图片合成成功，请检查模板与商品图"
            )
        else:
            status["status"] = "done"
    except ServiceShuttingDown:
        interrupted = True
        status.update(status="failed", error="服务重启导致该批次中断，请重新上传合成")
    except CompositionCancelled:
        status.update(status="cancelling", error=None)
        _write_batch_status(batch_dir, status)
    except Exception as exc:
        LOGGER.exception("批量合成失败")
        status["status"] = "failed"
        status["error"] = str(exc) or "批量合成失败"
    finally:
        # Never delete inputs used by an in-flight worker.
        while futures and not interrupted and not lifecycle.is_shutting_down():
            if cancel_marker.exists():
                for future in futures:
                    future.cancel()
            if all(future.done() for future in futures):
                break
            wait(futures, timeout=.1)
        if futures and (interrupted or lifecycle.is_shutting_down()):
            interrupted = True
            status.update(status="failed", error="服务重启导致该批次中断，请重新上传合成")
            for future in futures:
                future.cancel()
            wait([future for future in futures if not future.done()], timeout=5)
        for future, entry in futures.items():
            if future.done():
                consume(future, entry)
        # Cancellation/failure may leave gaps for unstarted products. Preserve
        # later templates' completed previews/results and number them in order.
        for index in sorted(awaiting_order):
            publish_result(awaiting_order[index])
        with _batch_locks[hash(batch_id) % len(_batch_locks)]:
            # File PUTs land in incoming/ and only enter work/ under this lock.
            # No upload can install a new input after final status/cleanup.
            if all(future.done() for future in futures):
                shutil.rmtree(work_dir, ignore_errors=True)
            if cancel_marker.exists() and not interrupted:
                status.update(status="cancelled", error=None)
            status["images"].sort(key=lambda image: int(image["id"]))
            status["skipped"].sort(key=lambda item: item["index"])
            status["finished_at"] = datetime.now(timezone.utc).isoformat()
            _describe_stops(batch_dir, status)
            _write_batch_status(batch_dir, status)
            with suppress(OSError):
                journal.path.unlink(missing_ok=True)


def _batch_directory(batch_id: str) -> Path:
    if len(batch_id) != 12 or any(character not in "0123456789abcdef" for character in batch_id):
        raise HTTPException(status_code=404, detail="批次不存在")
    directory = (BATCH_ROOT / batch_id).resolve()
    if BATCH_ROOT.resolve() not in directory.parents or not directory.is_dir():
        raise HTTPException(status_code=404, detail="批次不存在")
    return directory


def _owned_batch_status(batch_dir: Path, request: Request, *, summary: bool = False) -> dict:
    status = _read_batch_status(batch_dir, summary=summary)
    if status is None or not status.get("owner") or status["owner"] != _workspace_owner(request):
        raise HTTPException(status_code=404, detail="批次不存在")
    if status.get("status") in {"queued", "processing", "uploading"} and (batch_dir / "cancel.requested").exists():
        status["status"] = "cancelling"
    return status


def _batch_result(batch_dir: Path, image: dict) -> Path:
    output_dir = (batch_dir / "outputs").resolve()
    path = (output_dir / Path(image["name"]).name).resolve()
    if path.parent != output_dir or path.suffix.lower() != ".jpg" or not path.is_file():
        raise HTTPException(status_code=404, detail="图片不存在")
    return path


def _result_image(status: dict, image_id: str) -> dict:
    for image in status.get("images", []):
        if image["id"] == image_id:
            return image
    raise HTTPException(status_code=404, detail="图片不存在")


@app.get("/api/batches/{batch_id}/status")
def get_batch_status(batch_id: str, request: Request, summary: bool = False) -> JSONResponse:
    batch_dir = _batch_directory(batch_id)
    status = _owned_batch_status(batch_dir, request, summary=summary)
    if status['status'] in {'processing', 'cancelling'}:
        _describe_stops(batch_dir, status)
    if status.get('progressive'):
        status['upload_complete'] = (batch_dir / 'upload.complete').exists()
        status['started'] = (batch_dir / 'upload.claimed').exists()
    hidden = {'owner'}
    if summary and status.get('status') not in {'done', 'failed', 'cancelled'}:
        hidden.update({'images', 'skipped'})
    return JSONResponse({key: value for key, value in status.items() if key not in hidden},
                        headers={"Cache-Control": "private, no-store"})


@app.get("/api/batches/{batch_id}/previews/{template_index}")
def get_batch_preview(batch_id: str, template_index: int, request: Request) -> Response:
    batch_dir = _batch_directory(batch_id)
    status = _owned_batch_status(batch_dir, request, summary=True)
    if not any(image["template_index"] == template_index for image in status.get("previews", [])):
        raise HTTPException(status_code=404, detail="预览尚未生成")
    path = batch_dir / "previews" / f"{template_index}.jpg"
    if not path.is_file():
        raise HTTPException(status_code=404, detail="预览不存在或已过期")
    # Unique batch URL + immutable bytes: repeated carousel loops need no IO.
    return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=86400"})


def _download_folder(owner: str, batch_id: str, username: Optional[str]) -> str:
    day = datetime.now(timezone.utc).astimezone(BEIJING_TIME).date()
    try:
        return allocate_download_folder(BATCH_ROOT, owner, batch_id, day, username)
    except SQLiteError as exc:
        LOGGER.exception("下载批次编号保存失败")
        raise HTTPException(status_code=503, detail="暂时无法生成下载批次编号，请稍后重试") from exc


def _check_export_shutdown():
    lifecycle.check_shutdown()
    export_jobs.check_shutdown()


def _archive_selected(archive, selected, owner, batch_id, folder, username, progress, pending):
    def save_item(item):
        _check_export_shutdown()
        image, path, _ = item
        return archive.save(owner, f"{batch_id}-{image['id']}", image, path, "history",
                            download_folder=folder, username=username)

    records = [None] * len(selected)
    submitted = completed = 0
    pool = ThreadPoolExecutor(max_workers=6, thread_name_prefix="archive-export")
    try:
        while completed < len(selected):
            _check_export_shutdown()
            while submitted < len(selected) and len(pending) < 6:
                pending[pool.submit(save_item, selected[submitted])] = submitted
                submitted += 1
            done, _ = wait(pending, timeout=.1, return_when=FIRST_COMPLETED)
            for future in done:
                _check_export_shutdown()
                records[pending.pop(future)] = future.result()
                completed += 1
                if progress:
                    progress("archiving", done=completed)
        return records
    finally:
        pool.shutdown(wait=False, cancel_futures=True)

        while pending and not (lifecycle.is_shutting_down() or export_jobs.shutdown_event.is_set()):
            running = [future for future in pending if not future.done()]
            if not running:
                break
            wait(running, timeout=.1)


def _release_export_lease(lease, lock, pending):
    # On restart an in-flight network request may still have a file open.
    # Defer only the unlink in that case, never the terminal status or ZIP cleanup.
    running = {future for future in pending if not future.done()}

    def release(future=None):
        with lock:
            running.discard(future)
            if not running:
                lease.unlink(missing_ok=True)

    if not running:
        release()
    else:
        for future in list(running):
            future.add_done_callback(release)


def _prepare_batch_download(batch_id: str, request: Request, ids: Optional[str],
                            ticket: Optional[str] = None, progress=None) -> tuple[Path, list[dict], str]:
    batch_dir = _batch_directory(batch_id)
    lock = _batch_locks[hash(batch_id) % len(_batch_locks)]
    lease = batch_dir / f"export-{uuid.uuid4().hex}.lease"
    temporary = archive_path = None
    pending = {}
    wanted = {item.strip() for item in ids.split(",")} if ids is not None else None
    records = []
    try:
        _check_export_shutdown()
        with lock:
            status = _owned_batch_status(batch_dir, request)
            images = [dict(image) for image in status.get("images", []) if wanted is None or image["id"] in wanted]
            if not images:
                raise HTTPException(404, "没有可下载的合成图")
            selected_ids = [image["id"] for image in images]
            if progress and wanted is not None and wanted != set(selected_ids):
                raise HTTPException(409, "部分所选图片已被移除，请重新选择后下载；本次未导出不完整的批次")
            owner = status.get("owner")
            lease.write_text(json.dumps({"ids": selected_ids, "created_at": time.time()}), encoding="utf-8")

        # The immutable selection is now protected. Even path resolution and
        # stat can be expensive on a remote volume or a 10,000-output batch.
        selected = []
        for image in images:
            _check_export_shutdown()
            path = _batch_result(batch_dir, image)
            selected.append((image, path, path.stat().st_size))
        total_bytes = sum(size for _, _, size in selected)
        archive_dir = batch_dir if ticket else Path(tempfile.gettempdir())
        ensure_space(archive_dir, total_bytes + len(selected) * 4096)
        folder = _download_folder(owner or _workspace_owner(request) or "", batch_id, status.get("username"))
        filename = f"{folder}.zip"
        archive_path = (batch_dir / f"download-{ticket}-{filename}" if ticket
                        else archive_dir / f"food-composites-{uuid.uuid4().hex}.zip")
        temporary = archive_path.with_suffix(".zip.tmp")
        if progress:
            progress("packing", done=0, total=len(selected), bytes_done=0, bytes_total=total_bytes)
        with zipfile.ZipFile(temporary, "w", compression=zipfile.ZIP_STORED) as zipped:
            packed_bytes = 0
            for position, (_, path, size) in enumerate(selected, 1):
                _check_export_shutdown()
                ensure_space(archive_dir, size + 4096)
                zipped.write(path, arcname=f"{folder}/{path.name}")
                packed_bytes += size
                if progress:
                    progress("packing", done=position, bytes_done=packed_bytes)
        _check_export_shutdown()
        temporary.replace(archive_path)
        if owner:
            if progress:
                progress("archiving", done=0)
            username = status.get("username") or _request_username(request)
            with _composition_archive() as archive:
                records = _archive_selected(archive, selected, owner, batch_id, folder, username, progress, pending)
        _check_export_shutdown()
        return archive_path, records, filename
    except BaseException as exc:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
        if archive_path is not None:
            archive_path.unlink(missing_ok=True)
        if isinstance(exc, StorageFull):
            raise HTTPException(507, str(exc)) from None
        raise
    finally:
        _release_export_lease(lease, lock, pending)


def _export_state(batch_dir: Path, ticket: str):
    if not re.fullmatch(r'[0-9a-f]{32}', ticket):
        raise HTTPException(404, '导出任务不存在')
    with export_jobs.lock:
        state = export_jobs.read(export_jobs.path(batch_dir, ticket))
        if not state:
            raise HTTPException(404, '导出任务不存在')
        if state['stage'] == 'ready' and not (batch_dir / f"download-{ticket}-{state['filename']}").is_file():
            state.update(stage='failed', error='下载包已过期，请重新打包；无需重新合成')
            export_jobs.write(export_jobs.path(batch_dir, ticket), state)
    return state


@app.post('/api/batches/{batch_id}/exports')
def start_batch_export(batch_id: str, request: Request, selection: Annotated[dict, Body()]):
    check_origin(request)
    batch_dir = _batch_directory(batch_id)
    status = _owned_batch_status(batch_dir, request)
    if status['status'] not in {'done', 'failed', 'cancelled'}:
        raise HTTPException(409, '请等待合成结束后导出')
    ticket, values = selection.get('ticket'), selection.get('ids')
    retry = selection.get('retry', False)
    attempt, retry_of = selection.get('attempt', ticket), selection.get('retry_of')
    if not isinstance(ticket, str) or not re.fullmatch(r'[0-9a-f]{32}', ticket) or type(retry) is not bool:
        raise HTTPException(400, '导出任务编号无效')
    if (not isinstance(attempt, str) or not re.fullmatch(r'[0-9a-f]{32}', attempt)
            or (retry and (not isinstance(retry_of, str) or not re.fullmatch(r'[0-9a-f]{32}', retry_of)))):
        raise HTTPException(400, '导出重试编号无效')
    if values is not None and (not isinstance(values, list) or not 1 <= len(values) <= MAX_BATCH_OUTPUTS
                              or any(not isinstance(value, str) or not re.fullmatch(r'[0-9]{9}', value) for value in values)):
        raise HTTPException(400, '请选择有效的合成图')
    ids = sorted(set(values)) if values is not None else None
    if not status.get('images') or (ids is not None and not set(ids).issubset({item['id'] for item in status['images']})):
        raise HTTPException(404, '部分图片已不存在，请刷新结果后重新选择')
    # Validate ready ZIP lifetime before deciding whether an existing ticket can be reused.
    if export_jobs.path(batch_dir, ticket).exists():
        _export_state(batch_dir, ticket)
    export_ids = ids if ids is not None else [image['id'] for image in status['images']]

    def prepare(progress):
        _, records, filename = _prepare_batch_download(batch_id, request, ','.join(export_ids),
                                                       ticket=ticket, progress=progress)
        return filename, records, f'/api/batches/{batch_id}/downloads/{ticket}'

    state = export_jobs.submit(batch_dir, ticket, ids, prepare, retry=retry, attempt=attempt, retry_of=retry_of)
    return JSONResponse({key: value for key, value in state.items() if key != 'selection'}, status_code=202,
                        headers={'Cache-Control': 'private, no-store'})


@app.get('/api/batches/{batch_id}/exports/{ticket}')
def get_batch_export(batch_id: str, ticket: str, request: Request):
    batch_dir = _batch_directory(batch_id)
    _owned_batch_status(batch_dir, request)
    state = _export_state(batch_dir, ticket)
    return JSONResponse({key: value for key, value in state.items() if key != 'selection'},
                        headers={'Cache-Control': 'private, no-store'})


def _batch_zip_response(archive_path: Path, background_tasks: BackgroundTasks, filename: str) -> FileResponse:
    background_tasks.add_task(archive_path.unlink, missing_ok=True)
    return _CleanupFileResponse(archive_path, media_type="application/zip", filename=filename,
                                headers={"Cache-Control": "private, no-store"}, background=background_tasks,
                                cleanup_path=archive_path)


@app.get("/api/batches/{batch_id}/download")
def download_batch(batch_id: str, request: Request, background_tasks: BackgroundTasks, ids: Optional[str] = None) -> FileResponse:
    with export_jobs.slot():
        archive_path, _, filename = _prepare_batch_download(batch_id, request, ids)
    return _batch_zip_response(archive_path, background_tasks, filename)


@app.post("/api/batches/{batch_id}/download")
def prepare_batch_download(batch_id: str, request: Request, ids: Optional[str] = None,
                           selection: Annotated[Optional[dict], Body()] = None) -> JSONResponse:
    if selection is not None:
        values = selection.get('ids')
        if not isinstance(values, list) or not 1 <= len(values) <= MAX_BATCH_OUTPUTS or any(not isinstance(value, str) or not re.fullmatch(r'[0-9]{9}', value) for value in values):
            raise HTTPException(status_code=400, detail='请选择有效的合成图')
        ids = ','.join(values)
    ticket = uuid.uuid4().hex
    with export_jobs.slot():
        _, records, filename = _prepare_batch_download(batch_id, request, ids, ticket)
    return JSONResponse({"items": records, "filename": filename, "url": f"/api/batches/{batch_id}/downloads/{ticket}"},
                        headers={"Cache-Control": "private, no-store"})


@app.get("/api/batches/{batch_id}/downloads/{ticket}")
def get_prepared_batch_download(batch_id: str, ticket: str, request: Request, background_tasks: BackgroundTasks) -> FileResponse:
    batch_dir = _batch_directory(batch_id)
    status = _owned_batch_status(batch_dir, request)
    if not status.get("owner") or not re.fullmatch(r"[0-9a-f]{32}", ticket):
        raise HTTPException(status_code=404, detail="下载文件不存在，请重新下载")
    prefix = f"download-{ticket}-"
    for path in batch_dir.glob(f"{prefix}*.zip"):
        folder = path.stem[len(prefix):]
        if NUMBERED_FOLDER.fullmatch(folder) and path.is_file():
            if export_jobs.path(batch_dir, ticket).is_file():
                export = _export_state(batch_dir, ticket)
                if export['stage'] != 'ready' or export.get('filename') != f'{folder}.zip':
                    raise HTTPException(409, '导出尚未完成，请等待打包和归档结束')
                # Reconnection/repeated clicks reuse the prepared ZIP for one hour.
                # The regular storage cleanup removes it; downloading does not copy it.
                return FileResponse(path, media_type='application/zip', filename=f'{folder}.zip',
                                    headers={'Cache-Control': 'private, no-store'})
            return _batch_zip_response(path, background_tasks, f"{folder}.zip")
    legacy = batch_dir / f"download-{ticket}.zip"
    if legacy.is_file():
        return _batch_zip_response(legacy, background_tasks, "food-composites.zip")
    raise HTTPException(status_code=404, detail="下载文件不存在，请重新下载")


@app.get("/api/batches/{batch_id}/images/{image_id}/download")
def download_batch_image(batch_id: str, image_id: str, request: Request) -> Response:
    batch_dir = _batch_directory(batch_id)
    record = None
    snap_dir: Optional[Path] = None
    snapshot_path: Optional[Path] = None
    with _batch_locks[hash(batch_id) % len(_batch_locks)]:
        status = _owned_batch_status(batch_dir, request)
        image = dict(_result_image(status, image_id))
        path = _batch_result(batch_dir, image)
        content = path.read_bytes()
        owner = status.get("owner")
        username = status.get("username") or _request_username(request)
        if owner:
            snap_dir = Path(tempfile.mkdtemp(prefix="archive-snap-"))
            snapshot_path = snap_dir / path.name
            snapshot_path.write_bytes(content)
    try:
        if owner and snapshot_path is not None:
            folder = _download_folder(owner, batch_id, username)
            with _composition_archive() as archive:
                record = archive.save(owner, f"{batch_id}-{image_id}", image, snapshot_path, "history", download_folder=folder,
                                      username=username)
    finally:
        if snap_dir is not None:
            shutil.rmtree(snap_dir, ignore_errors=True)
    response = _archived_image_response(path.name, content, download=True)
    if record:
        response.headers["X-Composition-Record"] = quote(json.dumps(record, ensure_ascii=True), safe="")
    return response


@app.delete("/api/batches/{batch_id}/images/{image_id}")
def delete_batch_image(batch_id: str, image_id: str, request: Request) -> dict:
    batch_dir = _batch_directory(batch_id)
    lease_path = batch_dir / f"trash-{uuid.uuid4().hex[:12]}.lease"
    snap_dir: Optional[Path] = None
    snapshot_path: Optional[Path] = None
    with _batch_locks[hash(batch_id) % len(_batch_locks)]:
        status = _owned_batch_status(batch_dir, request)
        if status["status"] not in {"done", "failed", "cancelled"}:
            raise HTTPException(status_code=409, detail="请等待合成结束后再删除")
        owner = status.get("owner")
        if not owner:
            raise HTTPException(status_code=409, detail="该批旧结果不支持移入回收站")
        image = dict(_result_image(status, image_id))
        for lease in batch_dir.glob("export-*.lease"):
            try:
                leased = image_id in json.loads(lease.read_text(encoding="utf-8"))["ids"]
            except (OSError, ValueError, KeyError, TypeError):
                leased = True
            if leased:
                raise HTTPException(409, "该图片正在导出打包中，请等待导出完成后再删除")
        path = _batch_result(batch_dir, image)
        username = status.get("username") or _request_username(request)
        snap_dir = Path(tempfile.mkdtemp(prefix="archive-trash-"))
        snapshot_path = snap_dir / path.name
        shutil.copyfile(path, snapshot_path)
        lease_path.write_text(json.dumps({"ids": [image_id]}), encoding="utf-8")
    try:
        folder = _download_folder(owner, batch_id, username)
        with _composition_archive() as archive:
            record = archive.save(owner, f"{batch_id}-{image_id}", image, snapshot_path, "trash", download_folder=folder,
                                  username=username)
        with _batch_locks[hash(batch_id) % len(_batch_locks)]:
            latest = _owned_batch_status(batch_dir, request)
            latest["images"] = [item for item in latest["images"] if item["id"] != image_id]
            _write_batch_status(batch_dir, latest)
            try:
                path.unlink(missing_ok=True)
            except OSError:
                LOGGER.warning("已移入回收站的本地文件暂未清理：%s/%s", batch_id, image_id)
    finally:
        lease_path.unlink(missing_ok=True)
        if snap_dir is not None:
            shutil.rmtree(snap_dir, ignore_errors=True)
    return {"status": "trashed", "item": record}


def _can_manage_archive_record(record_owner: str, record: dict, my_username: Optional[str], my_owner: Optional[str]) -> bool:
    return bool((my_owner and record_owner == my_owner)
                or (my_username and _archive_record_owner_username(record) == my_username))


@app.get('/api/composition-archive/version')
def composition_archive_version():
    with _composition_archive() as archive:
        version = archive.version()
    return JSONResponse({'version': version}, headers={'Cache-Control': 'private, no-store'})


def _validate_archive_folder(folder, batch):
    if folder is not None and not (NUMBERED_FOLDER.fullmatch(folder) or re.fullmatch(r"\d{4}-\d{2}-\d{2}", folder)):
        raise HTTPException(status_code=400, detail="文件夹格式不正确")
    if batch is not None and (not folder or not re.fullmatch(r"[0-9a-f]{12}", batch)):
        raise HTTPException(status_code=400, detail="批次格式不正确")


def _archive_templates(records):
    counts = Counter(item["template_name"] for item in records if item.get("template_name"))
    return [{"name": name, "count": count}
            for name, count in sorted(counts.items(), key=lambda pair: (-pair[1], pair[0]))]


def _archive_filter(records, section, folder, batch, day, template_name, q):
    if q and len(q) > 120:
        raise HTTPException(status_code=400, detail="搜索关键词最多 120 个字符")
    needle = q.casefold() if q else None
    matching = [record for record in records if record["section"] == section
                and (day is None or history_day(record) == day)
                and (folder is None or _archive_folder_name(record) == folder)
                and (batch is None or record["id"][:12] == batch)
                and (not needle or any(needle in (record.get(field) or "").casefold()
                                       for field in ("name", "product_name", "template_name")))]
    templates = _archive_templates(matching)
    if template_name:
        matching = [item for item in matching if item.get("template_name") == template_name]
    return matching, templates


def _archive_recent_key(record):
    return recent_timestamp(record), record.get("archive_key", record["id"])


def _archive_response_item(record, my_username, my_owner, *, preview=False):
    source_owner = record.get("archive_key", "").rpartition("~")[0] or my_owner
    allowed = _can_manage_archive_record(source_owner, record, my_username, my_owner)
    if not preview:
        return {**record, "can_manage": allowed}
    fields = ("id", "name", "product_name", "template_name", "section", "saved_at", "downloaded_at",
              "trashed_at", "expires_at", "width", "height")
    return {**{field: record.get(field) for field in fields}, "username": _archive_record_owner_username(record),
            "archive_key": f"{source_owner}~{record['id']}", "can_manage": allowed}


@app.get("/api/composition-archive")
def list_composition_archive(request: Request, response: Response, view: str = "all", section: str = "history",
                             day: Optional[str] = None, cursor: Optional[str] = None, limit: int = 20, refresh: bool = False,
                             folder: Optional[str] = None, batch: Optional[str] = None, scope: str = "auto",
                             order: Optional[str] = None, previews: int = 0,
                             template_name: Optional[str] = None, q: Optional[str] = None) -> dict:
    if view not in {"all", "folders", "batch_folders", "page"} or section not in {"history", "trash"} or not 1 <= limit <= 100:
        raise HTTPException(status_code=400, detail="目录查询参数不正确")
    if day is not None and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
        raise HTTPException(status_code=400, detail="日期格式不正确")
    if not 0 <= previews <= 12:
        raise HTTPException(status_code=400, detail="预览数量应在 0 到 12 之间")
    if folder is not None and view != "page":
        raise HTTPException(status_code=400, detail="文件夹格式不正确")
    _validate_archive_folder(folder, batch)
    q = (q or "").strip() or None
    template_name = (template_name or "").strip() or None
    if scope not in {"auto", "browser", "team"}:
        raise HTTPException(status_code=400, detail="空间范围无效")
    if order is not None and (order != "recent" or view != "page" or section != "history"):
        raise HTTPException(status_code=400, detail="记录排序方式无效")
    # The archive is shared across team accounts, including historical records. Keep
    # the explicit browser scope only for compatibility with older clients.
    shared = scope != "browser"
    my_owner = _workspace_owner(request, response)
    my_username = _request_username(request)
    owner = None if shared else my_owner
    response.headers["Cache-Control"] = "private, no-store"
    with _composition_archive() as archive:
        # Capture before reading. A concurrent change can only cause one extra
        # refresh; stale results must never be labeled with a newer version.
        version = archive.version()
        if version:
            response.headers['X-Archive-Version'] = version
        snapshot = archive.synced_snapshot(refresh=refresh) if archive.snapshot is not None and view != "all" else None
        records = None if snapshot else archive.list(owner, refresh=refresh)
    now_ts = time.time()
    if view == "all":
        return {"items": records}  # compatibility for existing clients
    if view == "batch_folders":
        if snapshot:
            groups, trash_count = snapshot.query_batch_folders(owner, section, now_ts, shared=shared, previews=previews)
        else:
            trash_count = sum(record["section"] == "trash" for record in records)
            groups = {}
            for record in records:
                if record["section"] != section:
                    continue
                name = _archive_folder_name(record)
                numbered = NUMBERED_FOLDER.fullmatch(name)
                batch_id = record["id"][:12] if shared and (numbered or previews) else ""
                key = (name, batch_id)
                if key not in groups:
                    groups[key] = {"folder": name, "day": name[:10], "count": 0, "expiry_offsets_ms": [], "_records": [],
                                   **({"batch": batch_id} if batch_id else {})}
                group = groups[key]
                group["_records"].append(record)
                username = _archive_record_owner_username(record)
                if username:
                    group.setdefault("username", username)
                group["count"] += 1
                group["expiry_offsets_ms"].append(int(datetime.fromisoformat(record["expires_at"]).timestamp() * 1000))
                group["latest_at"] = max(group.get("latest_at", ""), _archive_recent_key(record)[0])

        def folder_order(group):
            stem, _, index = group["folder"].partition("（")
            sequence = int(index[:-1]) if index else 0
            if section == "history":
                return group["day"], group["latest_at"], sequence, stem, group.get("batch", "")
            return -int(group["day"].replace("-", "")), stem[10:], sequence, group.get("batch", "")

        # One epoch timestamp per folder, followed by short deltas for the rest of the batch.
        for group in groups.values():
            members = group.pop("_records")
            if not snapshot:
                group["templates"] = _archive_templates(members)
            if previews:
                members.sort(key=_archive_recent_key, reverse=True)
                group["preview_items"] = [_archive_response_item(item, my_username, my_owner, preview=True)
                                          for item in members[:previews]]
                if len(members) > previews:
                    # Only a reference for the blurred expansion tile, not an extra preview record.
                    cover = members[previews]
                    group["more_preview_key"] = cover.get("archive_key", cover["id"])
                    group["more_preview_expires_at"] = cover["expires_at"]
            times = sorted(group["expiry_offsets_ms"])
            group["expiry_offsets_ms"] = [times[0], *(later - earlier for earlier, later in zip(times, times[1:]))]
        first_expiry = min((group["expiry_offsets_ms"][0] for group in groups.values()), default=None)
        return {"folders": sorted(groups.values(), key=folder_order, reverse=section == "history"),
                "expires_at": datetime.fromtimestamp(first_expiry / 1000, timezone.utc) if first_expiry is not None else None,
                "trash_count": trash_count}
    if view == "folders":
        if snapshot:
            return snapshot.query_folders(owner, now_ts)
        days = {}
        for record in records:
            if record["section"] == "history":
                key = history_day(record)
                days[key] = days.get(key, 0) + 1
        return {"folders": [{"day": day, "count": days[day]} for day in sorted(days, reverse=True)],
                "trash_count": sum(record["section"] == "trash" for record in records)}
    if q and len(q) > 120:
        raise HTTPException(status_code=400, detail="搜索关键词最多 120 个字符")

    def sort_key(record):
        reference = record.get("archive_key", record["id"])
        if order == "recent" or section == "trash" or batch or template_name or q:
            return _archive_recent_key(record)
        if folder and folder[10:11] == "-":
            # This batch folder follows the original input order, even after a restore.
            return -int(record["id"].rsplit("-", 1)[1]), reference
        return history_time(record), reference
    cursor_spec = None
    if cursor:
        try:
            data = json.loads(base64.b64decode(cursor.encode(), altchars=b"-_", validate=True))
            if (not isinstance(data, dict) or data["section"] != section or data["day"] != day or data.get("folder") != folder
                    or data.get("template_name") != template_name or data.get("q") != q
                    or data.get("batch") != batch or data.get("order") != order or not isinstance(data["id"], str)
                    or not RECORD_ID.fullmatch(data["id"].rsplit("~", 1)[-1])
                    or ("~" in data["id"] and not OWNER_ID.fullmatch(data["id"].rsplit("~", 1)[0]))):
                raise ValueError()
            if isinstance(data["time"], str):
                datetime.fromisoformat(data["time"])
            elif type(data["time"]) is not int:
                raise ValueError()
            numeric = bool(folder and folder[10:11] == "-" and section == "history"
                           and not (order or batch or template_name or q))
            if numeric != (type(data["time"]) is int) or (numeric and not -(2**63) <= data["time"] < 2**63):
                raise ValueError()
            cursor_spec = (data["time"], data["id"])
        except (ValueError, KeyError, TypeError, UnicodeError):
            raise HTTPException(status_code=400, detail="分页位置无效，请刷新列表") from None
    if snapshot:
        records, total, templates, more = snapshot.query_page(
            owner, section, now_ts, shared=shared, folder=folder, batch=batch, day=day,
            template_name=template_name, q=q, order=order, cursor_spec=cursor_spec, limit=limit)
    else:
        records, templates = _archive_filter(records, section, folder, batch, day, template_name, q)
        records.sort(key=sort_key, reverse=True)
        total = len(records)
        if cursor_spec:
            records = [record for record in records if sort_key(record) < cursor_spec]
        more = len(records) > limit
    # Permissions belong to this response only, never to a shared catalog or OSS object.
    page = [_archive_response_item(item, my_username, my_owner) for item in records[:limit]]
    next_cursor = None
    if more and page:
        stamp, record_id = sort_key(page[-1])
        next_cursor = base64.urlsafe_b64encode(json.dumps({"section": section, "day": day, "folder": folder, "batch": batch,
                                                          "template_name": template_name, "q": q,
                                                          "order": order, "time": stamp, "id": record_id}).encode()).decode()
    return {"items": page, "next_cursor": next_cursor, "total": total, "templates": templates}


def _archive_location(request: Request, reference: str, archive: CompositionArchive) -> tuple[str, str]:
    if request.method != "GET":
        check_origin(request)
    source, separator, entry_id = reference.rpartition("~")
    owner = _workspace_owner(request)
    if not RECORD_ID.fullmatch(entry_id):
        raise HTTPException(status_code=404, detail="合成记录不存在或已过期")
    if separator:
        if OWNER_ID.fullmatch(source):
            return source, entry_id
    else:
        if archive.snapshot is not None:
            matches = archive.synced_snapshot().find_owner_by_entry_id(entry_id, time.time())
        else:
            matches = [item["archive_key"].split("~")[0] for item in archive.list(None) if item["id"] == entry_id]
        if len(matches) == 1:
            return matches[0], entry_id
    if not separator and owner:
        return owner, entry_id
    raise HTTPException(status_code=404, detail="合成记录不存在或已过期")


def _archived_image_response(name: str, content: bytes, *, download: bool) -> Response:
    headers = {"Cache-Control": "private, no-store"}
    if download:
        headers["Content-Disposition"] = f"attachment; filename*=UTF-8''{quote(name, safe='')}"
    return Response(content, media_type="image/jpeg", headers=headers)


@app.get("/api/composition-archive/{entry_id}/image")
def get_archived_image(entry_id: str, request: Request, download: bool = False, thumb: bool = False) -> Response:
    with _composition_archive() as archive:
        owner, entry_id = _archive_location(request, entry_id, archive)
        if thumb and not download:
            record = archive.get(owner, entry_id)
            if record is None:
                raise HTTPException(status_code=404, detail="合成记录不存在或已过期")

            def load():
                original = archive.read_image(owner, entry_id, download=False, mark_exported=False)
                return original[1] if original else None

            key = archive_thumb_key(owner, entry_id, record.get("updated_at"))
            data = archive_thumbs.get_or_create(key, load)
            if data is None:
                raise HTTPException(status_code=404, detail="合成图片不存在或已过期")
            return Response(data, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=3600"})
        image = archive.read_image(owner, entry_id, download=download, mark_exported=download)
    if image is None:
        raise HTTPException(status_code=404, detail="合成图片不存在或已过期")
    return _archived_image_response(*image, download=download)


def _managed_archive_location(request: Request, reference: str, archive: CompositionArchive) -> tuple[str, str]:
    owner, entry_id = _archive_location(request, reference, archive)
    existing = archive.get(owner, entry_id)
    if existing is None:
        raise HTTPException(status_code=404, detail="合成记录不存在或已过期")
    if not _can_manage_archive_record(owner, existing, _request_username(request), _workspace_owner(request)):
        raise HTTPException(status_code=403, detail="只能管理自己账号的合成记录")
    return owner, entry_id


class ArchiveBatchRequest(BaseModel):
    entry_keys: list[str]


class ArchiveZipRequest(BaseModel):
    mode: Literal["selected", "batch"]
    entry_keys: Optional[list[str]] = None
    folder: Optional[str] = None
    batch: Optional[str] = None
    template_name: Optional[str] = None
    q: Optional[str] = None
    filename: Optional[str] = None


def _check_archive_post(request: Request):
    check_origin(request)
    if not request.headers.get("origin"):
        raise HTTPException(status_code=403, detail="请求来源不正确")


def _move_archive_batch(request: Request, body: ArchiveBatchRequest, target: str):
    _check_archive_post(request)
    refs = list(dict.fromkeys(body.entry_keys))
    if not 1 <= len(refs) <= ARCHIVE_BATCH_MAX_ITEMS:
        raise HTTPException(status_code=400, detail=f"单次操作请选择 1 至 {ARCHIVE_BATCH_MAX_ITEMS} 张图片")
    succeeded, failed = [], []
    with _composition_archive() as archive:
        move = archive.restore if target == "history" else archive.trash
        for ref in refs:
            try:
                owner, entry_id = _managed_archive_location(request, ref, archive)
                # Both movement methods are idempotent, including retention deadlines.
                record = move(owner, entry_id)
                if record is None:
                    raise HTTPException(status_code=404, detail="合成记录不存在或已过期")
                succeeded.append({**record, "archive_key": f"{owner}~{entry_id}", "can_manage": True})
            except HTTPException as exc:
                if exc.status_code not in (403, 404):
                    raise
                failed.append({"entry_key": ref, "status": exc.status_code, "detail": exc.detail})
    if not succeeded:
        statuses = {item["status"] for item in failed}
        if statuses == {403}:
            raise HTTPException(status_code=403, detail="只能管理自己账号的合成记录")
        if statuses == {404}:
            raise HTTPException(status_code=404, detail="选中的合成记录不存在或已过期")
    return {"succeeded": succeeded, "failed": failed, "skipped": []}


@app.post("/api/composition-archive/batch/trash")
def batch_trash_archive(request: Request, body: ArchiveBatchRequest) -> dict:
    return _move_archive_batch(request, body, "trash")


@app.post("/api/composition-archive/batch/restore")
def batch_restore_archive(request: Request, body: ArchiveBatchRequest) -> dict:
    return _move_archive_batch(request, body, "history")


def _check_zip_count(count: int):
    if count > ARCHIVE_ZIP_MAX_ITEMS:
        raise HTTPException(status_code=400, detail=f"单次打包最多支持 {ARCHIVE_ZIP_MAX_ITEMS} 张原图，请先按模板筛选或分批勾选下载")


def _archive_zip_locations(request: Request, body: ArchiveZipRequest, archive: CompositionArchive):
    if body.mode == "batch":
        if not body.folder:
            raise HTTPException(status_code=400, detail="请选择打包文件夹")
        _validate_archive_folder(body.folder, body.batch)
        if archive.snapshot is not None:
            q = (body.q or "").strip()
            if len(q) > 120:
                raise HTTPException(status_code=400, detail="搜索关键词最多 120 个字符")
            rows = archive.synced_snapshot().query_for_zip(
                time.time(), folder=body.folder, batch=body.batch, template_name=(body.template_name or "").strip(),
                q=q, limit=ARCHIVE_ZIP_MAX_ITEMS + 1)
            _check_zip_count(len(rows))
            return [(owner, entry) for owner, entry, _ in rows]
        records, _ = _archive_filter(archive.list(None), "history", body.folder, body.batch, None,
                                     (body.template_name or "").strip(), (body.q or "").strip())
        _check_zip_count(len(records))
        return [tuple(item["archive_key"].split("~")) for item in sorted(records, key=_archive_recent_key, reverse=True)]
    if not body.entry_keys:
        raise HTTPException(status_code=400, detail="请选择要打包的合成记录")
    refs = list(dict.fromkeys(body.entry_keys))
    _check_zip_count(len(refs))
    locations = {}
    for ref in refs:
        try:
            location = _archive_location(request, ref, archive)
        except HTTPException as exc:
            if exc.status_code == 404:
                continue
            raise
        locations[location] = None
    return list(locations)


def _archive_safe_name(value: str, fallback: str) -> str:
    clean = re.sub(r'[\x00-\x1f\x7f-\x9f/\\:*?"<>|]', "_", value).strip(" .")
    return clean[:180].rstrip(" .") or fallback


def _archive_member_name(name: str, used: set[str]) -> str:
    candidate = _archive_safe_name(name, "poster.jpg")
    path = Path(candidate)
    index = 1
    while candidate.casefold() in used:
        index += 1
        candidate = f"{path.stem}_{index}{path.suffix}"
    used.add(candidate.casefold())
    return candidate


class _ArchiveZipResponse(FileResponse):
    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        except BaseException:
            # A disconnect can interrupt FileResponse before its background task.
            Path(self.path).unlink(missing_ok=True)
            raise


@app.post("/api/composition-archive/export-zip")
def export_archive_zip(request: Request, body: ArchiveZipRequest) -> FileResponse:
    _check_archive_post(request)
    desired = _archive_safe_name(body.filename or body.folder or "", "archive-export")
    filename = re.sub(r"(?i)\.zip$", "", desired) + ".zip"
    tmp_path = None
    try:
        with _composition_archive() as archive:
            locations = _archive_zip_locations(request, body, archive)
            with tempfile.NamedTemporaryFile(prefix="archive-export-", suffix=".zip", delete=False) as tmp:
                tmp_path = Path(tmp.name)
            used = set()
            total = 0
            with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_STORED) as output:
                for owner, entry_id in locations:
                    # read_image rechecks both expiry and history membership under the record lock.
                    image = archive.read_image(owner, entry_id, download=True, mark_exported=False)
                    if image is None:
                        continue
                    name, content = image
                    total += len(content)
                    if total > ARCHIVE_ZIP_MAX_BYTES:
                        raise HTTPException(status_code=400, detail="本次打包体积超过 120 MB 上限，请分批下载")
                    ensure_space(tmp_path.parent, len(content) + 4096)
                    output.writestr(_archive_member_name(name, used), content)
                    del content, image
            if not used:
                raise HTTPException(status_code=404, detail="没有可打包下载的合成记录")
        headers = {"Cache-Control": "private, no-store", "Vary": "Cookie",
                   "Content-Disposition": f"""attachment; filename="archive-export.zip"; filename*=UTF-8''{quote(filename, safe='')}"""}
        return _ArchiveZipResponse(tmp_path, media_type="application/zip", headers=headers,
                                   background=BackgroundTask(tmp_path.unlink, missing_ok=True))
    except BaseException as exc:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)
        if isinstance(exc, StorageFull):
            raise HTTPException(status_code=507, detail=str(exc)) from exc
        raise


@app.post("/api/composition-archive/{entry_id}/restore")
def restore_archived_image(entry_id: str, request: Request) -> dict:
    with _composition_archive() as archive:
        owner, entry_id = _managed_archive_location(request, entry_id, archive)
        record = archive.restore(owner, entry_id)
        if record is None:
            raise HTTPException(status_code=404, detail="合成记录不存在或已过期")
    return {"status": "restored", "item": {**record, "archive_key": f"{owner}~{entry_id}", "can_manage": True}}


@app.delete("/api/composition-archive/{entry_id}")
def trash_archived_image(entry_id: str, request: Request) -> dict:
    with _composition_archive() as archive:
        owner, entry_id = _managed_archive_location(request, entry_id, archive)
        record = archive.trash(owner, entry_id)
        if record is None:
            raise HTTPException(status_code=404, detail="合成记录不存在或已过期")
    return {"status": "trashed", "item": {**record, "archive_key": f"{owner}~{entry_id}", "can_manage": True}}


@lru_cache(maxsize=6)
def _image_index(batch_dir: Path, version: tuple):
    # Keep only membership and owner, never pixels, mutable status or access
    # decisions. Atomic status replacements (including trash) change the key.
    status = _read_batch_status(batch_dir)
    if status is None:
        raise HTTPException(404, '批次不存在')
    return status.get("owner"), frozenset(item["name"] for item in status.get("images", []))


@app.get("/api/batches/{batch_id}/{filename}")
def get_batch_image(batch_id: str, filename: str, request: Request) -> Response:
    batch_dir = _batch_directory(batch_id)
    with _batch_locks[hash(batch_id) % len(_batch_locks)]:
        try:
            info = _batch_status_path(batch_dir).stat()
        except FileNotFoundError:
            raise HTTPException(404, "批次不存在") from None
        owner, names = _image_index(batch_dir, (info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns))
        if not owner or owner != _workspace_owner(request):
            raise HTTPException(404, "批次不存在")
        if filename not in names:
            raise HTTPException(status_code=404, detail="图片不存在")
        path = _batch_result(batch_dir, {"name": filename})
        # Require revalidation even for private caches. Never send a 304 for
        # another workspace, a missing image or a removed batch.
        stat = path.stat()
        tag = f'W/"{stat.st_ino:x}-{stat.st_mtime_ns:x}-{stat.st_size:x}"'
        headers = {"Cache-Control": "private, no-cache", "ETag": tag}
        if request.headers.get("if-none-match") == tag:
            return Response(status_code=304, headers=headers)
        return Response(path.read_bytes(), media_type="image/jpeg", headers=headers)


def _studio_oss_provider():
    if os.environ.get("STUDIO_LOGO_OSS_ENABLED", "").lower() not in {"1", "true", "yes"}:
        return None
    if not os.environ.get("OSS_BUCKET") and _OSS_BUCKET is None:
        return None
    prefix = os.environ.get("OSS_STUDIO_LOGO_PREFIX", "picture-workflow/studio-logos/")
    return _oss_bucket(), _oss_sdk(), prefix


conversion_jobs = ConversionJobs(os.environ.get('CONVERSION_JOB_ROOT', ROOT / 'runtime' / 'conversions'), _workspace_owner, _write_upload,
                                 get_username=_request_username, job_manager=job_manager,
                                 max_files=MAX_BATCH_PRODUCTS, max_file_mb=MAX_UPLOAD_MB, max_batch_bytes=MAX_BATCH_UPLOAD_BYTES)
studio_store = StudioStore(default_studio_db_path(), logo_dir=default_studio_logo_dir(), oss_provider=_studio_oss_provider)
studio_jobs = StudioJobs(
    os.environ.get("STUDIO_BATCH_ROOT", ROOT / "runtime" / "studio"),
    studio_store,
    _workspace_owner,
    _write_upload,
    get_username=_request_username,
    save_to_template_library=_persist_template_file,
    max_files=MAX_BATCH_PRODUCTS,
    max_file_mb=MAX_UPLOAD_MB,
    max_batch_bytes=MAX_BATCH_UPLOAD_BYTES,
)
app.include_router(conversion_jobs.router)
app.include_router(studio_jobs.router)
app.include_router(create_account_router(account_store))
app.include_router(create_desktop_release_router(lambda: _oss_bucket()))
app.include_router(create_naming_router(naming_store))


class _ImmutableAssets(StaticFiles):
    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        if response.status_code == 200:
            response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        return response


if WEB_DIST.is_dir():
    app.mount("/assets", _ImmutableAssets(directory=WEB_DIST / "assets", check_dir=False), name="assets")


@app.api_route("/{path:path}", methods=["GET", "HEAD"])
def serve_frontend(request: Request, path: str = ""):
    index = WEB_DIST / "index.html"
    if index.is_file():
        requested = (WEB_DIST / path).resolve()
        if requested.is_file() and WEB_DIST.resolve() in requested.parents:
            media = requested.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp", ".svg", ".ico", ".avif", ".gif"}
            public = media and requested.parent == WEB_DIST.resolve() and not path.startswith("api/")
            policy = "public, max-age=86400" if public else "private, no-cache"
            return FileResponse(requested, headers={"Cache-Control": policy})
        return FileResponse(index, headers={"Cache-Control": "private, no-cache"})
    return JSONResponse(
        {"message": "前端尚未构建，请运行 npm install && npm run build，或使用 npm run dev。"},
        status_code=404,
    )
