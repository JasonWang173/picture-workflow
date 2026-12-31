"""Rasterize one Studio vector at a time. Coordinates mirror web/src/studioShapes.ts.

The only supersampled surfaces are local, one-channel coverage masks. Transform
geometry before allocating them so neither rotation nor a large off-canvas
shape requires a full unrotated copy. The same bounds feed worker admission.
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Callable

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFilter

from .cancellation import check_cancelled
from .core import cv2

Point = tuple[float, float]
Layer = dict[str, Any]


@dataclass(frozen=True)
class ShapeLayout:
    width: int
    height: int
    origin: tuple[int, int]
    size: tuple[int, int]
    center: Point
    matrix: tuple[float, float, float, float]
    scale: int
    stroke: float
    font_size: int
    blur: float
    shift: tuple[int, int]

    def transform(self, p: Point) -> Point:
        x, y = p[0] - self.width / 2, p[1] - self.height / 2
        a, b, c, d = self.matrix
        return (self.center[0] + a * x + b * y, self.center[1] + c * x + d * y)

    @property
    def memory_bytes(self) -> int:
        # Fill, ink, label, blur and composition scratch, including RGBA
        # destination crop and a second mask while resampling. One layer live.
        pixels = self.size[0] * self.size[1]
        return pixels * (20 + 3 * self.scale ** 2) + (8 * 1024 * 1024 if self.font_size else 0)


def shape_layout(layer: Layer, canvas: tuple[int, int], rect: tuple[int, int, int, int]) -> ShapeLayout:
    cw, ch = canvas
    x, y, w, h = rect
    short = min(cw, ch)
    cx, cy = x + w / 2, y + h / 2
    radians = math.radians(layer["rotation"])
    cos, sin = math.cos(radians), math.sin(radians)
    sx, sy = (-1 if layer["flip_x"] else 1), (-1 if layer["flip_y"] else 1)
    sw = max(1.0, layer["stroke_width_pct"] * short / 100) if layer["stroke_enabled"] else 0.0
    font_size = (max(1, math.floor(short * layer["callout_font_size_pct"] / 100 + 0.5))
                 if layer["category"] == "callout" else 0)
    has_cap = layer["category"] != "shape" and (layer["start_cap"] != "none" or layer["end_cap"] != "none")
    margin = 3 + math.ceil(max(sw * (4.5 if has_cap else 0.5), font_size * 1.5))
    rx = (abs(w * cos) + abs(h * sin)) / 2 + margin
    ry = (abs(w * sin) + abs(h * cos)) / 2 + margin
    blur, dx, dy = 0.0, 0, 0
    if layer["shadow_enabled"] and layer["shadow_opacity"]:
        blur = short * layer["shadow_blur_pct"] / 100
        dx = math.floor(cw * layer["shadow_offset_x_pct"] / 100 + 0.5)
        dy = math.floor(ch * layer["shadow_offset_y_pct"] / 100 + 0.5)
    # Include just enough off-canvas silhouette for shadows cast onto visible pixels.
    pad = math.ceil(3 * blur)
    left = max(min(0, -dx - pad), math.floor(cx - rx) - pad)
    top = max(min(0, -dy - pad), math.floor(cy - ry) - pad)
    right = min(max(cw, cw - dx + pad), math.ceil(cx + rx) + pad)
    bottom = min(max(ch, ch - dy + pad), math.ceil(cy + ry) + pad)
    size = max(0, right - left), max(0, bottom - top)
    scale = 2 if max(w, h, *size) <= 1600 else 1
    return ShapeLayout(w, h, (left, top), size, (cx - left, cy - top),
                       (cos * sx, -sin * sy, sin * sx, cos * sy), scale, sw, font_size, blur, (dx, dy))


def _arc(x: float, y: float, rx: float, ry: float, start: float, sweep: float) -> list[Point]:
    # Bound the sagitta error of the flattened arc without oversampling tiny radii.
    steps = max(1, min(512, math.ceil(abs(sweep) * math.sqrt(max(rx, ry)))))
    return [(x + rx * math.cos(start + i * sweep / steps), y + ry * math.sin(start + i * sweep / steps))
            for i in range(steps + 1)]


def _outline(layer: Layer, w: int, h: int) -> list[Point]:
    variant = layer["variant"]
    if variant == "circle":
        return _arc(w / 2, h / 2, w / 2, h / 2, math.pi, -math.tau)[:-1]
    if variant == "triangle":
        return [(w / 2, 0), (w, h), (0, h)]
    if variant == "diamond":
        return [(w / 2, 0), (w, h / 2), (w / 2, h), (0, h / 2)]
    if variant in ("pentagon", "hexagon", "star"):
        count = {"pentagon": 5, "hexagon": 6, "star": 10}[variant]
        points = []
        for i in range(count):
            r = 0.45 if count == 10 and i % 2 else 1
            angle = math.tau * i / count
            points.append((w * (1 + r * math.sin(angle)) / 2, h * (1 - r * math.cos(angle)) / 2))
        return points
    radii = layer["corner_radii_pct"] or [layer["corner_radius_pct"]] * 4
    bubble = variant == "bubble"
    if bubble or variant == "pill":
        radii = [14 if bubble else 50] * 4
    if not any(radii):
        return [(0, 0), (w, 0), (w, h), (0, h)]
    tl, tr, br, bl = [min(w, h) * r / 100 for r in radii]
    bottom = 0.8 * h if bubble else h
    points = [(tl, 0)]
    quarter = math.pi / 2
    points.extend(_arc(w - tr, tr, tr, tr, -quarter, quarter))
    points.extend(_arc(w - br, bottom - br, br, br, 0, quarter))
    if bubble:
        points.extend([(0.48 * w, bottom), (0.18 * w, h), (0.22 * w, bottom)])
    points.extend(_arc(bl, bottom - bl, bl, bl, quarter, quarter))
    points.extend(_arc(tl, tl, tl, tl, math.pi, quarter))
    return points


def _smooth(points: list[Point]) -> list[Point]:
    """Quadratic curves through successive midpoints, matching the live pen."""
    result = [points[0]]
    for i in range(1, len(points) - 1):
        ax, ay = result[-1]
        bx, by = points[i]
        cx = (bx + points[i + 1][0]) / 2
        cy = (by + points[i + 1][1]) / 2
        steps = min(64, max(2, math.ceil(math.sqrt(math.hypot(ax - 2 * bx + cx, ay - 2 * by + cy)))))
        for n in range(1, steps + 1):
            t = n / steps
            u = 1 - t
            result.append((u*u*ax + 2*t*u*bx + t*t*cx, u*u*ay + 2*t*u*by + t*t*cy))
    result.append(points[-1])
    return result


class _Coverage:
    """Path rasterizer in output pixels. Coverage, never RGB, is downsampled."""

    def __init__(self, layout: ShapeLayout):
        self.scale = layout.scale
        self.size = layout.size
        self.width = max(1, math.floor(layout.stroke * layout.scale + 0.5))
        # Large shapes stay at 1x. Use the native subpixel edge rasterizer on
        # that path rather than allocating a 4x supersampled image there.
        self.subpixel = np.zeros(self.size[::-1], dtype=np.uint8) if self.scale == 1 and cv2 is not None else None
        if self.subpixel is None:
            self.image = Image.new("L", tuple(n * self.scale for n in self.size), 0)
            self.draw = ImageDraw.Draw(self.image)

    def path(self, points: list[Point], *, fill: bool = False) -> None:
        if self.subpixel is not None:
            coords = np.rint((np.asarray(points) - 0.5) * 16).astype(np.int32)
            if fill:
                cv2.fillPoly(self.subpixel, [coords], 255, lineType=cv2.LINE_AA, shift=4)
            else:
                cv2.polylines(self.subpixel, [coords], False, 255, max(1, self.width - 1), cv2.LINE_AA, shift=4)
        else:
            coords = [(math.floor(x * self.scale), math.floor(y * self.scale)) for x, y in points]
            if fill:
                self.draw.polygon(coords, fill=255)
            else:
                self.draw.line(coords, fill=255, width=self.width, joint="curve")

    def dot(self, p: Point, radius: float) -> None:
        if self.subpixel is not None:
            center = tuple(round((v - 0.5) * 16) for v in p)
            cv2.circle(self.subpixel, center, round(radius * 16), 255, -1, cv2.LINE_AA, shift=4)
        else:
            x, y = p
            self.draw.ellipse((math.floor((x - radius) * self.scale), math.floor((y - radius) * self.scale),
                               math.ceil((x + radius) * self.scale) - 1, math.ceil((y + radius) * self.scale) - 1), fill=255)

    def stroke(self, points: list[Point], width: float, style: str = "solid") -> None:
        if style == "solid":
            self.path(points)
            self.dot(points[0], width / 2)
            self.dot(points[-1], width / 2)
            return
        # Preserve dash phase at corners and along the flattened curves.
        drawing = style == "dashed"
        dash = 4 * width if drawing else 0
        gap = (3 if drawing else 2.5) * width
        remaining = dash
        marks = 0
        for p, q in zip(points, points[1:]):
            length = math.dist(p, q)
            if length == 0:
                continue
            t = 0.0
            while t < length:
                if remaining <= 1e-8:
                    if dash:
                        drawing = not drawing
                    marks += 1
                    if marks % 1024 == 0:
                        check_cancelled()
                    if marks > 32768:
                        raise ValueError("曲线路径过长，请缩短笔迹或增大线宽")
                    if not dash:
                        self.dot((p[0] + (q[0]-p[0])*t/length, p[1] + (q[1]-p[1])*t/length), width / 2)
                    remaining = dash if drawing else gap
                step = min(remaining, length - t)
                if drawing:
                    a = (p[0] + (q[0]-p[0])*t/length, p[1] + (q[1]-p[1])*t/length)
                    b = (p[0] + (q[0]-p[0])*(t+step)/length, p[1] + (q[1]-p[1])*(t+step)/length)
                    self.stroke([a, b], width)
                remaining -= step
                t += step

    def cap(self, p: Point, other: Point, style: str, width: float) -> None:
        if style == "none":
            return
        if style == "dot":
            self.dot(p, 1.5 * width)
            return
        angle = math.atan2(p[1] - other[1], p[0] - other[0])
        u, v = width * math.cos(angle), width * math.sin(angle)

        def local(a: float, b: float) -> Point:
            return p[0] + a * u - b * v, p[1] + a * v + b * u

        if style == "bar":
            self.stroke([local(0, -2.5), local(0, 2.5)], width)
        else:
            ends = [local(-3.5, -1.75), p, local(-3.5, 1.75)]
            if style == "arrow":
                self.path(ends, fill=True)
            else:
                self.stroke(ends, width)

    def finish(self) -> Image.Image:
        if self.subpixel is not None:
            return Image.fromarray(self.subpixel)
        if self.scale == 1:
            return self.image
        return self.image.resize(self.size, Image.Resampling.LANCZOS)


def _label(layout: ShapeLayout, layer: Layer, load_font: Callable[[int], Any]) -> tuple[Image.Image | None, float]:
    """Measure before rasterizing so an 80-character annotation cannot allocate an unbounded strip."""
    text = " ".join(layer["callout_text"].splitlines())
    if not text.strip():
        return None, 0
    leader = layer["variant"] == "leader_line"
    w, h, scale = layout.width, layout.height, layout.scale
    size = layout.font_size
    font = load_font(size * scale)
    length = font.getlength(text) / scale
    if length > w * 0.7:
        size = max(1, math.floor(size * w * 0.7 / length))
        font = load_font(size * scale)
        length = font.getlength(text) / scale
    # FreeType maintains a minimum raster font size. Shrink its small mask to
    # the requested scale before positioning it in very narrow boxes.
    ratio = min(1, w * 0.7 / max(length, 1), size * scale / max(1, getattr(font, "size", size * scale)))
    length *= ratio
    left, top, right, bottom = font.getbbox(text)
    mw, mh = max(1, right - left), max(1, bottom - top)
    glyph = Image.new("L", (mw, mh), 0)
    ImageDraw.Draw(glyph).text((-left, -top), text, font=font, fill=255)
    tx = w * 0.28 + length / 2 if leader else w / 2
    ty = h * 0.3 - size * 0.65 if leader else h / 2
    x, y = layout.transform((tx, ty))
    a, b, c, d = layout.matrix
    # Invert the orthonormal rotation/flip and sample the tiny text mask
    # directly into the clipped ROI. This never rotates an RGBA copy.
    matrix = (a / ratio, c / ratio, mw / 2 - (a*x + c*y)*scale/ratio,
              b / ratio, d / ratio, mh / 2 - (b*x + d*y)*scale/ratio)
    target = tuple(n * scale for n in layout.size)
    mask = glyph.transform(target, Image.Transform.AFFINE, matrix, resample=Image.Resampling.BICUBIC)
    if scale > 1:
        mask = mask.resize(layout.size, Image.Resampling.LANCZOS)
    return mask, min(w, length + 0.6 * size) / 2


def _ink_mask(layout: ShapeLayout, layer: Layer, path: list[Point], gap: float) -> Image.Image:
    ink = _Coverage(layout)
    points = [layout.transform(pt) for pt in path]
    width = layout.stroke
    style = layer["stroke_style"]
    if layer["category"] == "shape":
        ink.stroke(points + [points[0]], width, style)
    else:
        if gap:
            w, h = layout.width, layout.height
            ink.stroke([points[0], layout.transform((w / 2 - gap, h / 2))], width, style)
            ink.stroke([layout.transform((w / 2 + gap, h / 2)), points[-1]], width, style)
        else:
            ink.stroke(_smooth(points) if layer["category"] == "freehand" else points, width, style)
        ink.cap(points[0], points[1], layer["start_cap"], width)
        ink.cap(points[-1], points[-2], layer["end_cap"], width)
    return ink.finish()


def _fill_mask(layout: ShapeLayout, path: list[Point]) -> Image.Image:
    points = [layout.transform(pt) for pt in path]
    # ImageDraw polygon edges are inclusive. For integer-aligned rectangles
    # use the half-open pixel box directly so a W x H slot clears exactly W x H.
    if len(path) == 4 and path[0] == (0, 0):
        xs, ys = zip(*points)
        rect = min(xs), min(ys), max(xs), max(ys)
        a, b, _, _ = layout.matrix
        if min(abs(a), abs(b)) < 1e-10 and all(abs(v - round(v)) < 1e-8 for v in rect):
            mask = Image.new("L", layout.size)
            mask.paste(255, tuple(round(v) for v in rect))
            return mask
    fill = _Coverage(layout)
    fill.path(points, fill=True)
    return fill.finish()


def _gradient(layout: ShapeLayout, gradient: Layer, mask: Image.Image | None = None,
              *, destination: Image.Image | None = None) -> Image.Image:
    """Project once in canvas space, then apply the coverage mask.

    The projection is separable. Work in short strips, without 2D float grids
    or three full-size floating-point channels for each color stop. For an
    opaque full-canvas rectangle we can write straight to the destination.
    """
    angle = math.radians(gradient["angle_deg"])
    u, v = math.cos(angle), math.sin(angle)
    span = abs(u * layout.width) + abs(v * layout.height)
    a, b, c, d = layout.matrix
    dx, dy = 255 * (a*u + b*v) / span, 255 * (c*u + d*v) / span
    w, h = layout.size
    cx, cy = layout.center
    start = tuple(bytes.fromhex(gradient["start_color"][1:]))
    end = tuple(bytes.fromhex(gradient["end_color"][1:]))
    # Wide gradients are translated samples of one long ramp. Rounding each
    # row's origin costs <= 0.25 of one channel step at this slope. Gather
    # contiguous packed pixels and never allocate a full-size index grid.
    if 1e-9 < abs(dx) <= 0.5 and w + abs(dy / dx) * h <= 65536 and h <= 65536:
        offsets = np.rint(np.arange(h) * (dy / dx)).astype(np.intp)
        first = offsets.min()
        x = np.arange(first, offsets.max() + w, dtype=np.float32)
        t = np.clip(0.5 + ((x + 0.5 - cx) * dx + (0.5 - cy) * dy) / 255, 0, 1)
        ramp = np.empty((len(t), 4), dtype=np.uint8)
        for i in range(3):
            ramp[:, i] = np.rint(start[i] + (end[i] - start[i]) * t)
        ramp[:, 3] = 255
        rows = np.lib.stride_tricks.sliding_window_view(ramp.view(np.uint32).ravel(), w)
        if destination is not None:
            # Keep the working set near 768 KiB instead of allocating a second RGBA canvas.
            band_rows = max(1, 196608 // w)
            for top in range(0, h, band_rows):
                packed = rows[offsets[top:top + band_rows] - first]
                destination.paste(Image.fromarray(packed.view(np.uint8).reshape(-1, w, 4)), (0, top))
                del packed
            return destination
        pixels = rows[offsets - first].view(np.uint8).reshape(h, w, 4)
        if mask is not None:
            pixels[:, :, 3] = np.asarray(mask)
        return Image.fromarray(pixels)
    if abs(dx) < 1e-9 and h <= 65536:
        t = np.clip(0.5 + (np.arange(h) + 0.5 - cy) * (dy / 255), 0, 1)
        column = np.empty((h, 4), dtype=np.uint8)
        column[:, :3] = np.rint(np.array(start) + t[:, None] * np.subtract(end, start))
        column[:, 3] = 255
        if destination is not None:
            # Each run of identical scanlines can be filled by one native paste.
            changes = np.flatnonzero(np.diff(column.view(np.uint32).ravel())) + 1
            top = 0
            for bottom in changes.tolist() + [h]:
                destination.paste(tuple(column[top].tolist()), (0, top, w, bottom))
                top = bottom
            return destination
        pixels = np.broadcast_to(column.view(np.uint32), (h, w)).copy().view(np.uint8).reshape(h, w, 4)
        if mask is not None:
            pixels[:, :, 3] = np.asarray(mask)
        return Image.fromarray(pixels)
    indexes = np.empty((h, w), dtype=np.uint8)
    for left in range(0, w, 8192):
        right = min(w, left + 8192)
        x = (np.arange(left, right, dtype=np.float32) + 0.5 - cx) * dx + 128
        for top in range(0, h, 128):
            bottom = min(h, top + 128)
            y = (np.arange(top, bottom, dtype=np.float32) + 0.5 - cy) * dy
            band = x + y[:, None]
            indexes[top:bottom, left:right] = np.clip(band, 0, 255, out=band)
    image = Image.fromarray(indexes)
    image.putpalette(np.rint(np.linspace(start, end, 256)).astype(np.uint8).tobytes())
    rgba = image.convert("RGBA")
    if mask is not None:
        rgba.putalpha(mask)
    if destination is not None:
        destination.paste(rgba)
        return destination
    return rgba


def _erase_alpha(canvas: Image.Image, mask: Image.Image, origin: tuple[int, int], opacity: float) -> None:
    """Destination-out in straight-alpha space. Round once for partial masks."""
    x, y = origin
    left, top = max(0, x), max(0, y)
    right, bottom = min(canvas.width, x + mask.width), min(canvas.height, y + mask.height)
    if left >= right or top >= bottom:
        return
    values = np.arange(256, dtype=np.float64)
    table = np.rint(values[:, None] * (1 - opacity * values / 255)).astype(np.uint8)
    # Limit alpha scratch even for 24-megapixel originals.
    rows = max(1, 524288 // (right - left))
    for start in range(top, bottom, rows):
        stop = min(bottom, start + rows)
        with canvas.crop((left, start, right, stop)) as area:
            alpha = np.asarray(area.getchannel("A"))
            cut = np.asarray(mask.crop((left - x, start - y, right - x, stop - y)))
            area.putalpha(Image.fromarray(table[alpha, cut]))
            canvas.paste(area, (left, start))


def _opacity(mask: Image.Image, amount: float) -> Image.Image:
    return mask if amount == 1 else mask.point([math.floor(i * amount + 0.5) for i in range(256)])


def draw_shape(canvas: Image.Image, layer: Layer, layout: ShapeLayout, load_font: Callable[[int], Any]) -> None:
    """Composite shadow, then body/cutout, then the optional border in this z slot."""
    if min(layout.size) <= 0:
        raise ValueError("图形位于画布外，请调整位置或隐藏该图层")
    w, h = layout.width, layout.height
    category = layer["category"]
    fill = label = None
    gap = 0.0
    if category == "shape":
        path = _outline(layer, w, h)
        # No alpha scratch or source-over pass for an opaque full-bleed gradient.
        if (layer["fill_mode"] == "gradient" and layer["opacity"] == 1 and not layer["stroke_enabled"]
                and not layer["shadow_enabled"] and layer["rotation"] == 0 and path[0] == (0, 0)
                and len(path) == 4 and layout.center == (w / 2, h / 2)
                and layout.origin == (0, 0) and layout.size == canvas.size == (w, h)):
            _gradient(layout, layer["fill_gradient"], destination=canvas)
            return
        if layer["fill_mode"] != "none":
            fill = _fill_mask(layout, path)
    elif category == "freehand":
        path = [(u * w, v * h) for u, v in layer["points"]]
    else:
        path = [(0, h / 2), (w, h / 2)]
        if category == "callout":
            label, gap = _label(layout, layer, load_font)
            if layer["variant"] == "leader_line":
                path = [(0, h), (0.25 * w, 0.3 * h), (w, 0.3 * h)]
                gap = 0

    cutout = layer["fill_mode"] == "cutout"
    opacity = layer["opacity"]
    ink = _ink_mask(layout, layer, path, gap) if layer["stroke_enabled"] else None
    if layer["shadow_enabled"] and layer["shadow_opacity"] > 0:
        silhouette = fill
        if not cutout:
            for coverage in (ink, label):
                if coverage is not None:
                    silhouette = coverage if silhouette is None else ImageChops.lighter(silhouette, coverage)
        if silhouette is not None:
            if layout.blur:
                silhouette = silhouette.filter(ImageFilter.GaussianBlur(radius=layout.blur))
            shadow = Image.new("RGBA", layout.size, layer["shadow_color"])
            shadow.putalpha(_opacity(silhouette, opacity * layer["shadow_opacity"]))
            canvas.alpha_composite(shadow, tuple(a+b for a, b in zip(layout.origin, layout.shift)))
            del shadow, silhouette
    body = None
    if cutout:
        _erase_alpha(canvas, fill, layout.origin, opacity)
    elif fill is not None:
        if layer["fill_mode"] == "gradient":
            body = _gradient(layout, layer["fill_gradient"], fill)
        else:
            body = Image.new("RGBA", layout.size, layer["fill_color"])
            body.putalpha(fill)
    for coverage, color_key in ((ink, "stroke_color"), (label, "callout_text_color")):
        if coverage is None:
            continue
        paint = Image.new("RGBA", layout.size, layer[color_key])
        paint.putalpha(coverage)
        if body is None:
            body = paint
        else:
            body.alpha_composite(paint)
        del paint
    if body is not None:
        if opacity != 1:
            body.putalpha(_opacity(body.getchannel("A"), opacity))
        canvas.alpha_composite(body, layout.origin)
