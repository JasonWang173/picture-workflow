"""Bounded Studio encoders. All sizes are decimal, with an exclusive upper bound."""
from __future__ import annotations

import io
import math
from dataclasses import dataclass
from decimal import Decimal
from typing import Any, Callable

from PIL import Image

from .cancellation import check_cancelled
from .core import _encode_jpeg, _encode_luma_priority_jpeg

DEFAULT_TARGET_KB = 300
MIN_TARGET_KB = 10
MAX_TARGET_KB = 20_000
MAX_REDUCTIONS = 4
EXTENSIONS = {"jpeg": ".jpg", "png": ".png", "webp": ".webp"}


def parse_target_kb(comp: dict[str, Any]) -> int:
    """Recipes always store whole KB. Also accept up to three decimals in MB."""
    mb = comp.get("target_mb")
    kb = comp.get("target_kb")
    if mb is not None and kb is not None:
        raise ValueError("请只指定一种体积单位")
    value = mb if mb is not None else kb
    if value is None:
        return DEFAULT_TARGET_KB
    if type(value) not in (float, int) or not 0 < value <= MAX_TARGET_KB:
        raise ValueError("目标大小须在 10 KB 至 20 MB 之间")
    amount = Decimal(str(value)) * (1000 if mb is not None else 1)
    if not MIN_TARGET_KB <= amount <= MAX_TARGET_KB or amount != int(amount):
        raise ValueError("目标大小须在 10 KB 至 20 MB 之间，KB 为整数，MB 最多三位小数")
    return int(amount)


def target_kb(recipe: dict[str, Any]) -> int | None:
    comp = recipe.get("compression", {})
    return parse_target_kb(comp) if comp.get("enabled", True) else None


def check_output_size(size: int, kb: int | None, expected: int | None = None) -> None:
    if kb is not None and size >= kb * 1000:
        raise ValueError(f"成品体积超限，必须小于 {kb} KB（实际 {size} 字节）")
    if size <= 0 or (expected is not None and size != expected):
        raise ValueError("成品文件大小与渲染结果不一致，请重新处理")


@dataclass(frozen=True)
class Encoded:
    data: bytes
    quality: int | None = None
    subsampling: int | None = None
    chroma_scale: float | None = None


def _search(encode: Callable[[int], Encoded], low: int, high: int, limit: int, best: Encoded) -> Encoded:
    """Keep just the best fitting buffer and the current probe."""
    while low <= high:
        check_cancelled()
        q = (low + high) // 2
        trial = encode(q)
        if len(trial.data) < limit:
            best = trial
            low = q + 1
        else:
            high = q - 1
        del trial
    return best


def _lossy(image: Image.Image, fmt: str, comp: dict, limit: int) -> Encoded:
    """Probe the legibility floor first. Return that probe for sizing if it fails."""
    compact = comp["strategy"] == "compact"
    high = comp["quality"] if comp["mode"] == "quality" else (78 if compact else 96)
    floor = min(high, 45 if compact else 55)

    def encode(q: int, sampling: int = 2, luma: bool = False) -> Encoded:
        if fmt == "webp":
            buf = io.BytesIO()
            image.save(buf, "WEBP", quality=q, method=4, alpha_quality=100)
            return Encoded(buf.getvalue(), q)
        try:
            if luma:
                return Encoded(_encode_luma_priority_jpeg(image, q, 2.0), q, 2, 2.0)
            return Encoded(_encode_jpeg(image, q, sampling), q, sampling)
        except OSError:
            # A progressive scan can exceed Pillow's buffer on dense 4:4:4
            # textures. A sequential JPEG streams without that fixed buffer.
            buf = io.BytesIO()
            image.save(buf, "JPEG", quality=q, subsampling=sampling)
            return Encoded(buf.getvalue(), q, sampling)

    prefer_luma = fmt == "jpeg" and not compact
    best = encode(floor, luma=prefer_luma)
    if len(best.data) >= limit:
        return best
    if compact:
        # Leave some headroom without sacrificing dimensions for a soft target.
        limit = max(len(best.data) + 1, limit * 4 // 5)
    if prefer_luma:
        if high >= 84:
            sharp = encode(84, 0)
            if len(sharp.data) < limit:
                return _search(lambda q: encode(q, 0), 85, high, limit, sharp)
            del sharp
        normal = encode(floor)
        if len(normal.data) < limit:
            best = normal
        del normal
    best = _search(encode, floor + 1, high, limit, best)
    if prefer_luma:
        # As in core, trade chroma for a meaningful gain in edge detail only.
        low = floor + 1 if best.chroma_scale else int(best.quality) + 3
        if low <= high:
            probe = encode(low, luma=True)
            if len(probe.data) < limit:
                return _search(lambda q: encode(q, luma=True), low + 1, high, limit, probe)
    return best


def _png_bytes(image: Image.Image, **options: Any) -> bytes:
    check_cancelled()
    buf = io.BytesIO()
    image.save(buf, "PNG", **options)
    return buf.getvalue()


def _palette_png(image: Image.Image, colors: int) -> bytes:
    """Quantize color separately. Never average clear, translucent and opaque alpha."""
    alpha = image.getchannel("A") if image.mode == "RGBA" else None
    rgb = image.convert("RGB") if alpha else image
    if alpha:
        rgb.paste((0, 0, 0), mask=alpha.point([255] + [0] * 255))
    sample = rgb if max(rgb.size) <= 256 else rgb.resize(
        tuple(max(1, round(n * 256 / max(rgb.size))) for n in rgb.size), Image.Resampling.NEAREST
    )
    palette = sample.quantize(colors=colors)
    indexed = rgb.quantize(palette=palette, dither=Image.Dither.NONE)
    if alpha is None:
        return _png_bytes(indexed)
    if not any(alpha.histogram()[1:255]):
        # The palette has <=255 colors, leaving a dedicated transparent index.
        indexed.paste(255, mask=alpha.point([255] + [0] * 255))
        table = indexed.getpalette()
        indexed.putpalette(table + [0] * (768 - len(table)))
        return _png_bytes(indexed, transparency=255)
    # Semi-transparent edges retain their exact alpha values and unassociated RGB.
    result = indexed.convert("RGB")
    result.putalpha(alpha)
    return _png_bytes(result)


def _png(image: Image.Image, compact: bool, limit: int, first: bool) -> Encoded:
    if first:
        lossless = _png_bytes(image, optimize=True)
        if len(lossless) < limit:
            return Encoded(lossless, 100)
        del lossless
    # On reduced canvases try the smallest palette first to bound failed work.
    colors = (128, 64, 32) if compact else (255, 128, 64)
    best = None
    for count in colors if first else reversed(colors):
        check_cancelled()
        data = _palette_png(image, count)
        if len(data) < limit:
            best = Encoded(data)
            if first:
                break
        elif not first:
            break
    return best or Encoded(data)


def encode_limited(image: Image.Image, fmt: str, comp: dict, flexible: bool) -> tuple[Encoded, tuple[int, int]]:
    """At most four reductions, each resampled from the full rendered canvas."""
    kb = comp["target_kb"]
    limit = kb * 1000
    size = image.size
    for step in range(MAX_REDUCTIONS + 1):
        check_cancelled()
        work = image if not step else image.resize(size, Image.Resampling.LANCZOS)
        try:
            if fmt == "png":
                result = _png(work, comp["strategy"] == "compact", limit, step == 0)
            else:
                result = _lossy(work, fmt, comp, limit)
        finally:
            if work is not image:
                work.close()
        actual = len(result.data)
        if actual < limit:
            return result, size
        del result
        if not flexible or step == MAX_REDUCTIONS:
            break
        # Filtering texture reduces entropy too. A pure area estimate over-shrinks it.
        factor = max(0.65, min(0.94, (limit / actual) ** 0.36))
        scale = max(64 / min(image.size), size[0] / image.width * factor)
        smaller = tuple(math.floor(n * scale + 0.5) for n in image.size)
        if min(smaller) < 64 or max(smaller) >= max(size):
            break
        size = smaller
    constraint = "已按比例缩小至" if flexible else "已锁定尺寸"
    raise ValueError(f"成品体积超限，{fmt.upper()} {constraint} {size[0]} × {size[1]}，"
                     f"保留可读画质仍无法小于 {kb} KB。请提高上限或调整尺寸。")
