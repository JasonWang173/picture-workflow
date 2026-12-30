"""Deliver a validated update feed without proxying installer or blockmap bytes."""
from __future__ import annotations

import logging
import os
import re
import time
from threading import Lock
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, RedirectResponse, Response

from .desktop_release import MAX_MANIFEST_BYTES, parse_latest, release_prefix, valid_filename

LOGGER = logging.getLogger(__name__)
NO_STORE = {'Cache-Control': 'no-store'}
UPDATES_PATH = '/api/desktop/updates/'


class _ManifestCache:
    """One entry per running service, shared by browsers and updater requests."""

    def __init__(self):
        self.lock = Lock()
        self.bucket = self.prefix = self.value = None
        self.deadline = 0.0

    def read(self, bucket, prefix):
        with self.lock:
            if self.bucket is bucket and self.prefix == prefix and time.monotonic() < self.deadline:
                return self.value
            try:
                with bucket.get_object(prefix + 'latest.yml') as response:
                    raw = response.read(MAX_MANIFEST_BYTES + 1)
                value = (parse_latest(raw), raw)
            except Exception as exc:
                # SDK and REST errors can include credentials or private request URLs.
                LOGGER.info('桌面端更新清单暂不可用 (%s)', type(exc).__name__)
                value = None
            self.bucket, self.prefix, self.value = bucket, prefix, value
            self.deadline = time.monotonic() + (60 if value else 15)
            return value


def _missing():
    return HTTPException(404, '桌面端版本不存在', headers=NO_STORE)


def _redirect(bucket, method, key, attachment=None):
    try:
        disposition = f'attachment; filename="{attachment}"' if attachment else None
        if isinstance(getattr(bucket, 'bucket_name', None), str):
            # oss2.Bucket takes response overrides as query params.
            params = {'response-content-disposition': disposition} if disposition else None
            signed = bucket.sign_url(method, key, expires=3600, params=params, slash_safe=True)
        else:
            signed = bucket.sign_url(method, key, expires=3600, response_content_disposition=disposition)
        url = urlsplit(signed)
        if url.scheme not in ('http', 'https') or not url.hostname or url.username or url.password:
            raise ValueError('无效 OSS 服务地址')
        # The ECS endpoint is private. OSS V1 signs /bucket/key, not the host.
        # Keep reads on the intranet and send end users to the same public region.
        host = re.sub(r'(\.oss-[a-z0-9-]+)-internal(\.aliyuncs\.com)$', r'\1\2', url.netloc)
        public_url = url._replace(scheme='https', netloc=host).geturl()
        return RedirectResponse(public_url, status_code=302, headers=NO_STORE)
    except Exception as exc:
        LOGGER.warning('桌面端下载地址生成失败 (%s)', type(exc).__name__)
        raise HTTPException(503, '桌面端下载暂不可用', headers=NO_STORE) from None


def create_desktop_release_router(get_bucket):
    router = APIRouter(prefix='/api/desktop', tags=['桌面端'])
    cache = _ManifestCache()

    def source():
        if os.environ.get('OSS_ENABLED', 'true').strip().lower() not in {'1', 'true', 'yes', 'on'}:
            return None
        try:
            prefix = release_prefix(os.environ.get('OSS_DESKTOP_RELEASE_PREFIX'))
            bucket = get_bucket()
        except (HTTPException, ValueError):
            return None
        if bucket is None:
            return None
        return bucket, prefix, cache.read(bucket, prefix)

    @router.get('/latest')
    def latest():
        current = source()
        if not current or not current[2]:
            return JSONResponse({'available': False}, headers=NO_STORE)
        info, _ = current[2]
        return JSONResponse({
            'available': True, 'version': info['version'], 'filename': info['path'],
            'size': info['size'], 'releaseDate': info['releaseDate'],
            'downloadUrl': '/api/desktop/download',
        }, headers=NO_STORE)

    @router.get('/download')
    def download():
        current = source()
        if not current or not current[2]:
            raise _missing()
        bucket, prefix, (info, _) = current
        return _redirect(bucket, 'GET', prefix + info['path'], attachment=info['path'])

    @router.api_route('/updates/{filename}', methods=['GET', 'HEAD'])
    def updates(request: Request, filename: str):
        if not valid_filename(filename):
            raise _missing()
        current = source()
        if not current:
            raise _missing()
        bucket, prefix, manifest = current
        if filename == 'latest.yml':
            if not manifest:
                raise _missing()
            raw = manifest[1]
            return Response(b'' if request.method == 'HEAD' else raw, media_type='text/yaml',
                            headers={**NO_STORE, 'Content-Length': str(len(raw))})

        # Differential updates also fetch blockmaps from earlier versions.
        # A metadata-only check is enough for keys outside the cached manifest.
        key = prefix + filename
        if not manifest or filename != manifest[0]['path']:
            try:
                exists = bucket.object_exists(key)
            except Exception as exc:
                LOGGER.warning('桌面端文件查询失败 (%s)', type(exc).__name__)
                raise HTTPException(503, '桌面端下载暂不可用', headers=NO_STORE) from None
            if not exists:
                raise _missing()
        return _redirect(bucket, request.method, key)

    return router
