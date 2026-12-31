"""Calibrate an already detected, opaque, near-white product panel."""
from __future__ import annotations

from math import ceil, gcd
from typing import NamedTuple

import numpy as np
from PIL import Image, ImageDraw


class LightPatch(NamedTuple):
    native: Image.Image
    paste_at: tuple[int, int]
    size: tuple[int, int]
    sharpen: bool
    crop: tuple[int, int, int, int]
    destination: tuple[int, int]


class LightSlot(NamedTuple):
    box: tuple[int, int, int, int]
    alpha: Image.Image
    patch: LightPatch | None = None


def _patch_axis(start: int, end: int, source: int, target: int):
    # One halo for pixels affected by the photo, another for reading the
    # original neighbours of those pixels. Lanczos has three lobes. Allow
    # four more output pixels for the three box passes in the detail filter.
    halo = ceil(3 * max(1, target / source)) + 4
    # Snap outwards to whole periods of the global sampling grid. This
    # keeps both the phase and scale identical, with no fractional PIL box.
    period = target // gcd(source, target)
    first = max(0, (start * target // source - 2 * halo) // period * period)
    last = min(target, ceil((ceil(end * target / source) + 2 * halo) / period) * period)
    lo = halo if first else 0
    hi = last - first - (halo if last < target else 0)
    return first * source // target, last * source // target, last - first, lo, hi, first + lo


def light_patch(page: Image.Image, slot: LightSlot, size: tuple[int, int]) -> LightPatch | None:
    """Cache just the native area needed for a registered update of the scaled page."""
    if page.size == size:
        return None
    scale = min(size[0] / page.width, size[1] / page.height)
    w, h = max(1, round(page.width * scale)), max(1, round(page.height * scale))
    x0, y0, x1, y1 = slot.box
    left, right, width, crop_x0, crop_x1, dest_x = _patch_axis(x0, x1, page.width, w)
    top, bottom, height, crop_y0, crop_y1, dest_y = _patch_axis(y0, y1, page.height, h)
    # Coprime dimensions or a very large opening can require the whole
    # image. In that case do not cache an additional full-size backdrop.
    if width * height >= .85 * w * h:
        return None
    destination = (dest_x + (size[0] - w) // 2, dest_y + (size[1] - h) // 2)
    return LightPatch(page.crop((left, top, right, bottom)), (x0 - left, y0 - top),
                      (width, height), scale < .98, (crop_x0, crop_y0, crop_x1, crop_y1), destination)


def _fit_panel(flat: np.ndarray, pixels: np.ndarray, matte: np.ndarray, pad: int, search: int):
    """Find the first break in the matte going outwards, even inside a rim."""
    sides = []
    for turn in range(4):
        view, colors = np.rot90(flat, turn), np.rot90(pixels, turn)
        # A sticker can hide part of a side. Require agreement across the
        # middle 75% and only recover the detector's small safety inset.
        trim = len(view) // 8
        lines = view[trim:-trim, :pad + search]
        stops = lines.shape[1] - np.argmax(lines[:, ::-1] == 0, axis=1)
        edge = round(float(np.median(stops)))
        if edge < 10 or edge >= pad + search - 1 or np.mean(abs(stops - edge) <= 1) < .75:
            return None
        outside = colors[trim:-trim, edge - 10:edge, :3]
        if np.mean(np.max(abs(outside - matte), axis=(1, 2)) >= 16) < .65:
            return None
        sides.append(edge)
    left, top, right, bottom = sides
    height, width = flat.shape
    right, bottom = width - right, height - bottom
    panel = flat[top:bottom, left:right]

    # The 45-degree intersection of a quarter circle is r*(1-1/sqrt(2))
    # from the corner. Fit the common radius without trusting a single corner.
    depth = min(panel.shape) // 8
    offsets = []
    for corner in (panel, panel[::-1], panel[:, ::-1], panel[::-1, ::-1]):
        breaks = np.flatnonzero(corner.diagonal()[:depth] == 0)
        offsets.append(int(breaks[-1]) + 1 if breaks.size else 0)
    offset = float(np.median(offsets))
    if offset >= depth - 1 or np.count_nonzero(abs(np.array(offsets) - offset) <= 1.5) < 3:
        return None
    return (left, top, right, bottom), round(offset / (1 - 2 ** -.5))


def _recover_transition(pixels, matte, alpha, bounds, radius, bleed):
    """Solve C = a*matte + (1-a)*outside on a narrow band of the fitted arc."""
    left, top, right, bottom = bounds
    shell = Image.new("L", (alpha.shape[1], alpha.shape[0]))
    draw = ImageDraw.Draw(shell)
    for delta, value in ((3, 255), (-3, 0)):
        # Allow one pixel of rounding error on the arc, within the same
        # outer straight limits. The measured colours decide actual coverage.
        draw.rounded_rectangle((left - delta, top - delta, right - 1 + delta, bottom - 1 + delta),
                               radius=max(0, radius + delta - (1 if value else 0)), fill=value)
    ys, xs = np.nonzero((np.asarray(shell) > 0) & (alpha == 0))
    if not len(xs):
        return
    # Closest point on the rounded rectangle's inner box gives its normal.
    r = max(1, radius)
    dx = xs - np.clip(xs, left + r, right - 1 - r)
    dy = ys - np.clip(ys, top + r, bottom - 1 - r)
    length = np.maximum(np.hypot(dx, dy), 1)

    def coordinates(distance):
        y = ys + np.rint(distance * dy / length).astype(int)
        x = xs + np.rint(distance * dx / length).astype(int)
        return y, x

    def sample(distance):
        return pixels[coordinates(distance)][:, :3].astype(np.float32)

    # Use the nearby shadow itself as backing. Reject jumps, intervening
    # lines and colours inconsistent with a single matte-to-backing blend.
    near, far = sample(bleed + 1), sample(bleed + 3)
    stable = np.max(abs(near - far), axis=1) <= 30
    outside = np.where(stable[:, None], (near + far) / 2, sample(2))
    adjacent = sample(1)
    # A narrow separator in front of a white rim is the true local backing.
    rim = np.max(abs(far - matte), axis=1) <= 12
    divider = rim & (np.max(abs(adjacent - matte), axis=1) > 60)
    outside[divider] = adjacent[divider]
    direction = matte - outside
    contrast = np.sum(direction ** 2, axis=1)
    current = pixels[ys, xs, :3].astype(np.float32)
    delta = current - outside
    coverage = np.sum(delta * direction, axis=1) / np.maximum(contrast, 1)
    residual = np.linalg.norm(delta - coverage[:, None] * direction, axis=1)
    inward = np.max(abs(sample(-1) - matte), axis=1)
    outward = np.max(abs(adjacent - matte), axis=1)
    distance = np.max(abs(current - matte), axis=1)
    valid = ((alpha[coordinates(-4)] > 0) & (contrast >= 24 ** 2)
             & (coverage >= .08) & (coverage <= 1.02)
             & (residual <= 10 + .14 * np.sqrt(contrast))
             & (stable | divider | (distance <= 18) | ((distance <= 60) & (outward >= distance + 45)))
             & (inward <= distance + 8) & (outward >= distance - 8))
    # A bright decoration crossing the shadow can resemble an extra pixel
    # of coverage. Beyond a fitted side, require support along that side.
    for pos, start, end, span in ((xs, left, right, bottom - top), (ys, top, bottom, right - left)):
        counts = np.bincount(pos[valid], minlength=end + 3)
        valid &= ((pos >= start) & (pos < end)) | (counts[pos] >= .3 * span)
    # On a one-pixel separator the adjacent corner pixel can itself be
    # antialiased white. Only refine already accepted blends, using the ink
    # of a demonstrably uniform rule, never extending coverage onto the rim.
    corner = (dx != 0) & (dy != 0)
    refine = valid & divider & corner & (inward <= 8)
    if refine.any():
        rule = current[~corner & rim & (inward <= 8) & (distance > 60)]
        if len(rule) >= right - left + bottom - top:
            ink = np.median(rule, axis=0)
            if np.mean(np.max(abs(rule - ink), axis=1) <= 5) > .95:
                vector = matte - ink
                estimate = np.sum((current - ink) * vector, axis=1) / np.sum(vector ** 2)
                refine &= np.max(abs(current - ink - estimate[:, None] * vector), axis=1) < 4
                refine &= (estimate > coverage) & (estimate < 1)
                outside[refine] = ink
                coverage[refine] = estimate[refine]
    y, x = ys[valid], xs[valid]
    pixels[y, x, :3] = np.rint(outside[valid])
    alpha[y, x] = np.rint(255 * np.minimum(coverage[valid], 1))


def prepare_light_slot(template: Image.Image, detected) -> tuple[Image.Image, LightSlot] | None:
    """Prepare once per template. Leave all low-confidence slots to the old path."""
    import cv2

    (x0, y0, x1, y1), mask = detected
    w, h = x1 - x0, y1 - y0
    short = min(w, h)
    if short < 64:
        return None
    center = (x0 + w // 8, y0 + h // 8, x1 - w // 8, y1 - h // 8)
    samples = np.asarray(template.resize((48, 48), Image.Resampling.NEAREST, box=center))[..., :3]
    matte = np.median(samples, axis=(0, 1)).astype(np.float32)
    if (matte.min() < 205 or np.ptp(matte) > 26
            or np.mean(np.max(abs(samples - matte), axis=2) <= 8) < .98
            or mask.resize((48, 48), Image.Resampling.NEAREST, box=center).getextrema()[0] < 128):
        return None

    bleed = 3 if short >= 800 else 2
    pad = max(2, round(short * .006)) + 11
    if min(x0, y0, template.width - x1, template.height - y1) < pad:
        return None
    region = (x0 - pad, y0 - pad, x1 + pad, y1 + pad)
    pixels = np.array(template.crop(region))
    tolerance = 6 if np.all(samples == matte) else 10
    lower, upper = (matte - tolerance).tolist(), (matte + tolerance).tolist()
    flat = cv2.inRange(pixels, (*lower, 255), (*upper, 255))
    fitted = _fit_panel(flat, pixels, matte, pad, max(6, round(short * .04)))
    if fitted is None:
        return None
    bounds, radius = fitted
    left, top, right, bottom = bounds
    # Only the connected interior is replaceable. Preserve independent white
    # strokes beyond a divider, and non-matte artwork crossing the opening.
    shape = Image.new("L", (flat.shape[1], flat.shape[0]))
    ImageDraw.Draw(shape).rounded_rectangle((left, top, right - 1, bottom - 1), radius, fill=255)
    flat &= np.asarray(shape)
    seed = (flat.shape[1] // 2, flat.shape[0] // 2)
    if not flat[seed[1], seed[0]]:
        return None
    area, _, _, _ = cv2.floodFill(flat, None, seed, 128)
    if area < .88 * (right - left) * (bottom - top):
        return None
    alpha = cv2.compare(flat, 128, cv2.CMP_EQ)
    _recover_transition(pixels, matte, alpha, bounds, radius, bleed)
    page = template.convert("RGB")
    page.paste(Image.fromarray(pixels), region[:2])
    opening = Image.new("L", template.size)
    opening.paste(Image.fromarray(alpha), region[:2])
    x0, y0, x1, y1 = opening.getbbox()
    return page, LightSlot((x0 - bleed, y0 - bleed, x1 + bleed, y1 + bleed), opening)
