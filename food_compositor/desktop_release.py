"""The single-installer electron-builder manifest shared by publication and delivery."""
from __future__ import annotations

import base64
import re
from datetime import datetime

MAX_MANIFEST_BYTES = 64 * 1024
_VERSION = r'[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?'
_ARTIFACT = re.compile(rf'FrameFood-Setup-{_VERSION}\.exe(?:\.blockmap)?')


def release_prefix(value: str | None) -> str:
    """Never allow an empty prefix to expose the bucket root."""
    if value is None:
        return 'desktop-releases/win-x64/'
    root = value.strip().strip('/')
    if ('..' in root or re.search(r'[\x00-\x1f\\?#]', root)
            or any(part in ('', '.') for part in root.split('/'))):
        raise ValueError('OSS_DESKTOP_RELEASE_PREFIX 无效')
    return root + '/'


def valid_filename(name: str) -> bool:
    return name == 'latest.yml' or ('..' not in name and _ARTIFACT.fullmatch(name) is not None)


def parse_latest(raw: bytes) -> dict:
    """Accept only the flat fields emitted for a single Windows NSIS installer.

    The public updater receives these same bytes. Reject ambiguous/duplicate keys,
    extra files and conflicting legacy path/hash fields rather than letting the
    updater's YAML parser select a different file from the browser download.
    """
    if not raw or len(raw) > MAX_MANIFEST_BYTES:
        raise ValueError('latest.yml 不能为空或超过 64 KB')
    top, entry = {}, {}
    in_files = False
    for line in raw.decode('utf-8-sig').splitlines():
        if not line.strip():
            continue
        if line == 'files:' and 'files' not in top:
            top['files'] = True
            in_files = True
            continue
        if line.startswith(' '):
            indent = '    ' if entry else '  - '
            if not in_files or not line.startswith(indent):
                raise ValueError('latest.yml 只允许一个安装包')
            fields, line = entry, line[len(indent):]
        else:
            in_files = False
            fields = top
        key, sep, value = line.partition(': ')
        if not sep or not key or key in fields:
            raise ValueError('latest.yml 字段格式错误或重复')
        value = value.strip(' ')
        if len(value) >= 2 and value[0] in ("'", '"') and value[-1] == value[0]:
            value = value[1:-1]
        fields[key] = value

    if (set(top) != {'version', 'files', 'path', 'sha512', 'releaseDate'}
            or set(entry) != {'url', 'size', 'sha512'}):
        raise ValueError('latest.yml 字段不完整或含有未知字段')
    version = top['version']
    name = top['path']
    if (not valid_filename(name) or name != f'FrameFood-Setup-{version}.exe'
            or entry['url'] != name or not re.fullmatch(_VERSION, version)):
        raise ValueError('latest.yml 文件名或版本号不匹配')
    digest = top['sha512']
    try:
        decoded = base64.b64decode(digest, validate=True)
    except ValueError:
        raise ValueError('latest.yml 的 sha512 无效') from None
    if (len(decoded) != 64 or base64.b64encode(decoded).decode('ascii') != digest
            or digest != entry['sha512']):
        raise ValueError('latest.yml 的 sha512 无效或不一致')
    if not re.fullmatch(r'[1-9][0-9]{0,15}', entry['size']) or int(entry['size']) >= 2 ** 53:
        raise ValueError('latest.yml 的安装包大小无效')
    date = top['releaseDate']
    if not re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}(?:\.[0-9]{3})?Z', date):
        raise ValueError('latest.yml 的 releaseDate 无效')
    datetime.fromisoformat(date[:-1])  # Validate the actual date on Python 3.9, which cannot parse "Z".
    return {'version': version, 'path': name, 'sha512': digest,
            'releaseDate': date, 'size': int(entry['size'])}
