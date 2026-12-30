"""Publish a verified electron-builder Windows release to the private OSS bucket."""
from __future__ import annotations

import argparse
import base64
import hashlib
import os
import shlex
import sys
from pathlib import Path
from typing import Mapping, NamedTuple

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from food_compositor import oss_rest
from food_compositor.desktop_release import MAX_MANIFEST_BYTES, parse_latest, release_prefix

REQUIRED = ("OSS_BUCKET", "OSS_ENDPOINT", "OSS_ACCESS_KEY_ID", "OSS_ACCESS_KEY_SECRET")
CONFIG = (*REQUIRED, "OSS_DESKTOP_RELEASE_PREFIX", "OSS_ENABLED")
CHECK_URL = "https://cwb.ainiankj.com/api/desktop/updates/latest.yml"


class FileStamp(NamedTuple):
    inode: int
    size: int
    modified_ns: int


def read_config(env_file: Path | None) -> dict[str, str]:
    """Explicit file settings override ambient values. Never execute a shell."""
    settings = {name: os.environ[name] for name in CONFIG if name in os.environ}
    if env_file:
        for line in env_file.read_text(encoding="utf-8-sig").splitlines():
            name, separator, value = line.strip().removeprefix("export ").partition("=")
            name = name.strip()
            if name not in CONFIG:
                continue
            try:
                parts = shlex.split(value, comments=True)
            except ValueError:
                raise ValueError(f"环境文件中的 {name} 引号不匹配") from None
            if not separator or len(parts) > 1:
                raise ValueError(f"环境文件中的 {name} 格式无效")
            settings[name] = parts[0] if parts else ""
    return settings


def make_bucket(settings: Mapping[str, str]) -> oss_rest.Bucket:
    if settings.get("OSS_ENABLED", "true").strip().lower() not in {"1", "true", "yes", "on"}:
        raise ValueError("OSS 未启用，未发布")
    missing = [name for name in REQUIRED if not settings.get(name)]
    if missing:
        raise ValueError("缺少 OSS 配置 " + ", ".join(missing))
    auth = oss_rest.Auth(settings["OSS_ACCESS_KEY_ID"], settings["OSS_ACCESS_KEY_SECRET"])
    # Override the bucket default in each PUT so there is no public-read window.
    return oss_rest.Bucket(auth, settings["OSS_ENDPOINT"], settings["OSS_BUCKET"],
                           connect_timeout=300, private_uploads=True)


def file_stamp(path: Path) -> FileStamp:
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"缺少有效发布文件 {path.name}")
    stat = path.stat()
    if not stat.st_size:
        raise ValueError(f"发布文件为空 {path.name}")
    return FileStamp(stat.st_ino, stat.st_size, stat.st_mtime_ns)


def version_key(version: str) -> tuple:
    """SemVer precedence for the release and prerelease names allowed by parse_latest."""
    core, _, suffix = version.partition("-")
    identifiers = tuple((0, int(part)) if part.isdigit() else (1, part) for part in suffix.split("."))
    return tuple(map(int, core.split("."))), not suffix, identifiers


def already_published(bucket: oss_rest.Bucket, key: str, release: dict) -> bool:
    try:
        with bucket.get_object(key) as stream:
            current = parse_latest(stream.read(MAX_MANIFEST_BYTES + 1))
    except oss_rest.NoSuchKey:
        return False
    if version_key(current["version"]) > version_key(release["version"]):
        raise ValueError(f"线上版本 v{current['version']} 更新，已阻止降级")
    if current["version"] != release["version"]:
        return False
    if current["sha512"] != release["sha512"] or current["size"] != release["size"]:
        raise ValueError("同一版本已发布不同的安装包，请递增版本号后重新构建")
    return True


def publish(dist: Path, settings: Mapping[str, str], *, dry_run: bool = False) -> None:
    manifest = dist / "latest.yml"
    file_stamp(manifest)
    with manifest.open("rb") as stream:
        raw = stream.read(MAX_MANIFEST_BYTES + 1)
    release = parse_latest(raw)
    installer = dist / release["path"]
    blockmap = dist / (release["path"] + ".blockmap")
    files = {path: file_stamp(path) for path in (installer, blockmap)}
    if files[installer].size != release["size"]:
        raise ValueError("安装包大小与 latest.yml 不一致")
    digest = hashlib.sha512()
    with installer.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    if base64.b64encode(digest.digest()).decode("ascii") != release["sha512"]:
        raise ValueError("安装包 SHA-512 与 latest.yml 不一致")

    prefix = release_prefix(settings.get("OSS_DESKTOP_RELEASE_PREFIX"))
    latest_key = prefix + "latest.yml"
    print(f"FrameFood v{release['version']} · {release['size']:,} 字节 · SHA-512 校验通过")
    for path in (installer, blockmap, manifest):
        print(f"OSS Key  {prefix}{path.name}")
    if dry_run:
        print("仅本地校验，未连接 OSS")
    else:
        bucket = make_bucket(settings)
        if already_published(bucket, latest_key, release):
            print("此版本已发布，安装包校验信息一致，未重复上传")
        else:
            for path, stamp in files.items():
                if file_stamp(path) != stamp:
                    raise ValueError(f"构建产物已变化，未更新线上清单 {path.name}")
                bucket.put_object_from_file(prefix + path.name, str(path))
                if file_stamp(path) != stamp:
                    raise ValueError(f"上传期间文件已变化，未更新线上清单 {path.name}")
            # A long upload can overlap another publish. Recheck the pointer and
            # commit only the exact manifest bytes validated above.
            if not already_published(bucket, latest_key, release):
                bucket.put_object(latest_key, raw)
            print("发布完成")
    print(f"线上检查地址  {CHECK_URL}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="发布 Windows 桌面端安装包及更新清单到私有 OSS")
    parser.add_argument("--dist", type=Path, default=Path("desktop/dist"), help="electron-builder 产物目录")
    parser.add_argument("--env-file", type=Path, help="读取指定环境文件的 OSS 配置，覆盖同名环境变量")
    parser.add_argument("--dry-run", action="store_true", help="只校验本地发布文件，不访问 OSS")
    args = parser.parse_args(argv)
    settings = {}
    try:
        settings = read_config(args.env_file)
        publish(args.dist, settings, dry_run=args.dry_run)
    except UnicodeError:
        print("请检查环境文件和 latest.yml 的 UTF-8 编码", file=sys.stderr)
        return 1
    except (ValueError, oss_rest.OssError) as error:
        message = str(error)
        for name in ("OSS_ACCESS_KEY_ID", "OSS_ACCESS_KEY_SECRET"):
            if settings.get(name):
                message = message.replace(settings[name], "***")
        print(f"发布失败，{message}", file=sys.stderr)
        return 1
    except OSError as error:
        print(f"发布失败，文件或网络读写错误（{type(error).__name__}）", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
