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


def _lossy(image: Image.Image, fmt: str, comp: dict, limit: int, flexible: bool, last: bool) -> Encoded:
    """Both strategies size from the same legibility probe, even on very dense images."""
    high = comp["quality"] if comp["mode"] == "quality" else 96
    floor = min(high, 62 if fmt == "jpeg" and flexible else 55)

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

    best = _clarity(encode, floor, high, limit, fmt == "jpeg")
    if comp["strategy"] == "compact" and (len(best.data) < limit or last):
        # One extra probe at the final size. Lower quality is not guaranteed
        # to yield fewer bytes, particularly when switching JPEG quantizers.
        q = max(45, min(78, (best.quality or floor) - 10))
        smaller = encode(q)
        if len(smaller.data) < len(best.data):
            return smaller
    return best


def _clarity(encode: Callable[..., Encoded], floor: int, high: int, limit: int, prefer_luma: bool) -> Encoded:
    best = encode(floor, luma=prefer_luma)
    if len(best.data) >= limit:
        return best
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


def _palette_png(image: Image.Image, colors: int, *, limit: int | None = None) -> bytes:
    """Quantize color separately. Never average clear, translucent and opaque alpha."""
    def encode(pixels: Image.Image, **options: Any) -> bytes:
        data = _png_bytes(pixels, compress_level=4, **options)
        # A small zlib size difference must not cost an entire palette tier.
        # Repack the same indexed pixels, without running the quantizer again.
        if limit is not None and limit <= len(data) < int(limit * 1.15):
            tight = _png_bytes(pixels, compress_level=6, **options)
            if len(tight) < len(data):
                return tight
        return data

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
        return encode(indexed)
    if not any(alpha.histogram()[1:255]):
        # The palette has <=255 colors, leaving a dedicated transparent index.
        indexed.paste(255, mask=alpha.point([255] + [0] * 255))
        table = indexed.getpalette()
        indexed.putpalette(table + [0] * (768 - len(table)))
        return encode(indexed, transparency=255)
    # Semi-transparent edges retain their exact alpha values and unassociated RGB.
    result = indexed.convert("RGB")
    result.putalpha(alpha)
    return encode(result)


def _png(image: Image.Image, compact: bool, limit: int, first: bool, last: bool) -> Encoded:
    if first:
        lossless = _png_bytes(image, compress_level=1)
        if len(lossless) < limit:
            return Encoded(lossless, 100)
        # Flat graphics and gradients can shrink by more than 3x at level 9.
        # Keep the old lossless chance for highly compressible canvases, while
        # skipping the expensive scan on dense, far-over-budget photographs.
        raw_size = image.width * image.height * len(image.getbands())
        compressible = len(lossless) <= raw_size // 8 and len(lossless) < limit * 5
        near_limit = len(lossless) < int(limit * 1.15)
        del lossless
        if near_limit or compressible:
            tight = _png_bytes(image, optimize=True)
            if len(tight) < limit:
                return Encoded(tight, 100)
            del tight
    # A shared 64-color probe drives reductions. Otherwise a 32-color probe
    # can produce a larger compact canvas and invert the two final file sizes.
    best = previous = None
    palette = 64
    for count in ((255, 128, 64) if first else (64, 128, 255)):
        check_cancelled()
        data = _palette_png(image, count, limit=limit)
        if first and count == 255 and len(data) >= int(limit * 1.35):
            # Use the same reduction estimate as the sequential search. Only
            # spend time on 128 if the smaller palette fits at this size.
            del data
            check_cancelled()
            data = _palette_png(image, 64, limit=limit)
            if len(data) < limit:
                best = data
                check_cancelled()
                richer = _palette_png(image, 128, limit=limit)
                if len(richer) < limit:
                    previous, best, palette = data, richer, 128
                del richer
            break
        if len(data) < limit:
            previous, best, palette = best if compact else None, data, count
            if first:
                break
        elif not first:
            break
    if best is None:
        if not compact or not last:
            return Encoded(data)
        best = data
    if compact:
        # Reuse the adjacent palette if already measured. At most one new
        # candidate is needed, including for a size-locked 32-color fallback.
        del data
        smaller = previous or _palette_png(image, (palette + 1) // 2, limit=limit)
        if len(smaller) < len(best):
            best = smaller
    return Encoded(best)


def encode_limited(image: Image.Image, fmt: str, comp: dict, flexible: bool) -> tuple[Encoded, tuple[int, int]]:
    """At most four reductions, each resampled from the full rendered canvas."""
    kb = comp["target_kb"]
    limit = kb * 1000
    size = image.size
    for step in range(MAX_REDUCTIONS + 1):
        check_cancelled()
        work = image if not step else image.resize(size, Image.Resampling.LANCZOS)
        last = not flexible or step == MAX_REDUCTIONS or min(size) <= 64
        try:
            if fmt == "png":
                result = _png(work, comp["strategy"] == "compact", limit, step == 0, last)
            else:
                result = _lossy(work, fmt, comp, limit, flexible, last)
        finally:
            if work is not image:
                work.close()
        actual = len(result.data)
        if actual < limit:
            return result, size
        del result
        if last:
            break
        # Filtering texture reduces entropy too. A pure area estimate over-shrinks it.
        # Leave room for a smaller correction near the JPEG clarity floor.
        max_factor = 0.97 if fmt == "jpeg" and step < MAX_REDUCTIONS - 1 else 0.94
        factor = max(0.65, min(max_factor, (limit / actual) ** 0.36))
        scale = max(64 / min(image.size), size[0] / image.width * factor)
        smaller = tuple(math.floor(n * scale + 0.5) for n in image.size)
        if min(smaller) < 64 or max(smaller) >= max(size):
            break
        size = smaller
    constraint = "已按比例缩小至" if flexible else "已锁定尺寸"
    raise ValueError(f"成品体积超限，{fmt.upper()} {constraint} {size[0]} × {size[1]}，"
                     f"保留可读画质仍无法小于 {kb} KB。请提高上限或调整尺寸。")
