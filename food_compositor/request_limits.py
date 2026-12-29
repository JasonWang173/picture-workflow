"""Reject oversized requests before multipart parsing and bound task admission."""
from __future__ import annotations

import os
import time
from collections import OrderedDict, deque
from threading import Lock

from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse
from starlette.formparsers import MultiPartException
from .storage_guard import ensure_space, StorageFull, reserve_bytes
from .activity import foreground_work
from .lifecycle import RESTART, lifecycle


class BodyTooLarge(MultiPartException):
    pass


class BodyStorageFull(MultiPartException):
    pass


class RequestLimits:
    def __init__(self, app, storage):
        self.app, self.storage = app, storage
        self.max_batch_mb = int(os.environ.get("MAX_BATCH_UPLOAD_MB", "8192"))
        self.max_file_mb = int(os.environ.get("MAX_UPLOAD_MB", "200"))
        self.max_bytes = self.max_batch_mb * 1024 * 1024 + 4 * 1024 * 1024
        self.max_single_bytes = self.max_file_mb * 1024 * 1024 + 4 * 1024 * 1024
        self.max_logo_bytes = 24 * 1024 * 1024
        self.per_client = int(os.environ.get("MAX_ACTIVE_TASKS_PER_CLIENT", "2"))
        self.max_active = int(os.environ.get("MAX_ACTIVE_TASKS", "4"))
        self.per_minute = int(os.environ.get("MAX_TASKS_PER_MINUTE", "10"))
        self.max_studio_previews = int(os.environ.get("MAX_STUDIO_PREVIEWS", "2"))
        self.max_studio_uploads = int(os.environ.get("MAX_STUDIO_UPLOADS", "4"))
        self.per_client_studio_uploads = int(os.environ.get("MAX_STUDIO_UPLOADS_PER_CLIENT", "2"))
        self.disk_reserve = reserve_bytes()
        self.lock = Lock()
        self.active = {}
        self.recent = OrderedDict()
        self.studio_previews_active = 0
        self.studio_uploads_active = {}

    async def __call__(self, scope, receive, send):
        if scope['type'] == 'http' and (scope['method'] in {'POST', 'PUT', 'DELETE'} or scope['path'].endswith('/download')):
            with foreground_work():
                return await self._dispatch(scope, receive, send)
        return await self._dispatch(scope, receive, send)

    async def _dispatch(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        path = scope["path"]
        method = scope["method"]
        progressive_start = path.startswith('/api/batches/') and path.endswith('/start')
        studio_start = path.startswith('/api/studio/batches/') and path.endswith('/start')
        studio_item_upload = method == 'PUT' and path.startswith('/api/studio/batches/') and '/items/' in path
        studio_asset_upload = method == 'POST' and path.startswith('/api/studio/batches/') and path.endswith('/assets')
        studio_logo_upload = method == 'POST' and path == '/api/studio/logos'
        studio_preview = method == 'POST' and path == '/api/studio/preview'
        complete = method == "POST" and path.startswith("/api/converter/") and path.endswith("/upload-complete")
        composing = method == "POST" and (
            path in {"/api/compose", "/api/compose-batch", "/api/converter/upload", "/api/converter/start"}
            or complete
            or progressive_start
            or studio_start
        )
        studio_upload = studio_item_upload or studio_asset_upload or studio_logo_upload
        uploading = composing or studio_upload or studio_preview or (method == "POST" and path == "/api/templates")
        new_work = method in {"POST", "PUT"} and (
            (path.startswith("/api/studio/") and not path.endswith("/cancel"))
            or (path.startswith(("/api/converter/", "/api/batches/")) and
                path.endswith(("/plan", "/reserve", "/file-groups", "/exports", "/download", "/upload-plan")))
            or path == "/api/composition-archive/export-zip"
        )
        if lifecycle.is_shutting_down() and (uploading or new_work):
            return await JSONResponse({"detail": RESTART}, status_code=503)(scope, receive, send)
        if not uploading:
            return await self.app(scope, receive, send)

        # Tighten pre-parse body cap per route so small-payload endpoints cannot spool gigabytes.
        if complete:
            route_max_bytes = 65536
            route_limit_label = "64 KB"
            disk_floor = 0
        elif studio_logo_upload or studio_asset_upload:
            route_max_bytes = min(self.max_bytes, self.max_logo_bytes)
            route_limit_label = f"{self.max_logo_bytes // (1024 * 1024)} MB"
            disk_floor = self.max_logo_bytes
        elif studio_preview or studio_item_upload:
            route_max_bytes = min(self.max_bytes, self.max_single_bytes)
            route_limit_label = f"{self.max_file_mb} MB"
            disk_floor = self.max_file_mb * 1024 * 1024
        else:
            route_max_bytes = self.max_bytes
            route_limit_label = f"{self.max_batch_mb} MB"
            disk_floor = self.max_file_mb * 1024 * 1024

        headers = dict(scope["headers"])
        try:
            length = int(headers.get(b"content-length", b"0"))
        except ValueError:
            return await JSONResponse({"detail": "上传长度无效"}, status_code=400)(scope, receive, send)
        if length > route_max_bytes:
            return await JSONResponse({"detail": f"上传总大小超过 {route_limit_label}，请分批或压缩后上传"}, status_code=413)(scope, receive, send)
        try:
            # Multipart parsing and the task's input copy temporarily coexist.
            if not complete:
                ensure_space(self.storage, 2 * max(length, disk_floor), include_temporary=True)
        except StorageFull as exc:
            return await JSONResponse({"detail": str(exc)}, status_code=507)(scope, receive, send)
        # Use the ASGI peer; forwarded headers must be resolved only by a trusted proxy.
        client = (scope.get("client") or ("unknown",))[0]
        acquired_studio_preview = False
        acquired_studio_upload = False
        admitted = False

        def admit():
            nonlocal admitted
            with self.lock:
                now = time.monotonic()
                recent = self.recent.setdefault(client, deque())
                while recent and recent[0] <= now - 60:
                    recent.popleft()
                rejected = (self.active.get(client, 0) >= self.per_client or sum(self.active.values()) >= self.max_active or len(recent) >= self.per_minute)
                if not rejected:
                    recent.append(now)
                    self.active[client] = self.active.get(client, 0) + 1
                self.recent.move_to_end(client)
                while len(self.recent) > 4096:
                    self.recent.popitem(last=False)
            if rejected:
                raise HTTPException(429, "当前任务较多，请等待任务完成后再提交", headers={"Retry-After": "10"})
            admitted = True

        if complete:
            # Idempotent retries do not launch another inspection or consume quota.
            scope.setdefault("state", {})["admit_inspection"] = admit
        elif composing:
            try:
                admit()
            except HTTPException as exc:
                return await JSONResponse({"detail": exc.detail}, status_code=exc.status_code,
                                          headers=exc.headers)(scope, receive, send)
        elif studio_preview:
            with self.lock:
                if self.studio_previews_active >= self.max_studio_previews:
                    rejected = True
                else:
                    rejected = False
                    self.studio_previews_active += 1
                    acquired_studio_preview = True
            if rejected:
                return await JSONResponse({"detail": "当前精准预览请求较多，请稍候 2 秒重试"}, status_code=429,
                                          headers={"Retry-After": "2"})(scope, receive, send)
        elif studio_upload:
            with self.lock:
                total_up = sum(self.studio_uploads_active.values())
                client_up = self.studio_uploads_active.get(client, 0)
                if total_up >= self.max_studio_uploads or client_up >= self.per_client_studio_uploads:
                    rejected = True
                else:
                    rejected = False
                    self.studio_uploads_active[client] = client_up + 1
                    acquired_studio_upload = True
            if rejected:
                return await JSONResponse({"detail": "当前上传并发较高，请稍候重试"}, status_code=429,
                                          headers={"Retry-After": "2"})(scope, receive, send)

        transferred = 0
        too_large = False
        disk_full = False
        async def limited_receive():
            nonlocal transferred, too_large, disk_full
            message = await receive()
            transferred += len(message.get("body", b""))
            if transferred > route_max_bytes:
                too_large = True
                raise BodyTooLarge(f"上传总大小超过 {route_limit_label}，请分批或压缩后上传")
            try:
                ensure_space(self.storage, len(message.get('body', b'')), include_temporary=True)
            except StorageFull as exc:
                disk_full = True
                raise BodyStorageFull(str(exc)) from None
            return message
        async def limited_send(message):
            if too_large and message["type"] == "http.response.start":
                message = {**message, "status": 413}
            if disk_full and message["type"] == "http.response.start":
                message = {**message, "status": 507}
            await send(message)
        try:
            await self.app(scope, limited_receive, limited_send)
        except BodyTooLarge:
            await JSONResponse({"detail": f"上传总大小超过 {route_limit_label}，请分批或压缩后上传"}, status_code=413)(scope, receive, send)
        except BodyStorageFull as exc:
            await JSONResponse({"detail": str(exc)}, status_code=507)(scope, receive, send)
        finally:
            if admitted:
                def release_task(_=None):
                    with self.lock:
                        self.active[client] -= 1
                        if not self.active[client]:
                            del self.active[client]

                # The HTTP response can end before its admitted job finishes.
                job = scope.get("state", {}).get("composition_job")
                if job is None:
                    release_task()
                else:
                    job.add_done_callback(release_task)
            if acquired_studio_preview:
                with self.lock:
                    self.studio_previews_active = max(0, self.studio_previews_active - 1)
            if acquired_studio_upload:
                with self.lock:
                    remaining = self.studio_uploads_active.get(client, 1) - 1
                    if remaining <= 0:
                        self.studio_uploads_active.pop(client, None)
                    else:
                        self.studio_uploads_active[client] = remaining
