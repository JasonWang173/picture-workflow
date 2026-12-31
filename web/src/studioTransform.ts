import {
  inverseAnchorOffset, measureStudioText, resolveWatermarkSize,
  type CanvasHitBox, type StudioFontInfo,
} from './studioCanvas'
import { clamp, round2, type ShapeLayer, type TextLayer, type WatermarkLayer } from './studioRecipe'

export const handles = ['nw', 'ne', 'sw', 'se', 'n', 's', 'w', 'e', 'rotate'] as const
export type LayerHandle = typeof handles[number]
export type Layer = TextLayer | WatermarkLayer | ShapeLayer
export type LayerPatch = Partial<TextLayer & WatermarkLayer & ShapeLayer>

const controlTypes = new Set(['range', 'checkbox', 'radio', 'color', 'button', 'submit', 'reset', 'file'])
export function isTextEntryElement(target: EventTarget | null) {
  const el = target as HTMLElement | null
  if (!el) return false
  return !!el.isContentEditable || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA' ||
    (el.tagName === 'INPUT' && !controlTypes.has((el as HTMLInputElement).type))
}

export function watermarkHeight(layer: WatermarkLayer, images: Map<string, HTMLImageElement>, width: number, height: number) {
  if (layer.scale_y_pct != null) return layer.scale_y_pct
  const img = images.get(layer.source_type === 'logo' ? 'logo:' + layer.logo_id : 'temp:' + layer.asset_key)
  if (!img?.naturalWidth || !width || !height) return layer.scale_pct
  const { targetH } = resolveWatermarkSize(width, height, img.naturalWidth, img.naturalHeight, layer.scale_pct, layer.scale_base)
  return targetH * 100 / (layer.scale_base === 'short_edge' ? Math.min(width, height) : width)
}

export function nudgeLayer(box: CanvasHitBox, width: number, height: number, dx: number, dy: number) {
  return inverseAnchorOffset(width, height, box.w, box.h, box.anchor, box.x + dx, box.y + dy, box.rotation, box.kind)
}

type Transform = {
  box: CanvasHitBox; layer: Layer; handle: LayerHandle; width: number; height: number
  startX: number; startY: number; dx: number; dy: number; shift: boolean
  ctx: CanvasRenderingContext2D; fonts: StudioFontInfo[]; defaultFontId: string
}

// Derive every frame from the pointer-down snapshot, never from the last rounded frame.
export function transformLayer({ box: b, layer, handle, width, height, startX, startY, dx, dy,
  shift, ctx, fonts, defaultFontId }: Transform): LayerPatch {
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2
  const angle = b.rotation ?? 0
  if (handle === 'rotate') {
    const delta = Math.atan2(startY + dy - cy, startX + dx - cx) - Math.atan2(startY - cy, startX - cx)
    const step = b.kind === 'shape' && shift ? 15 : 1
    const rotation = (Math.round((angle + delta * 180 / Math.PI) / step) * step + 900) % 360 - 180
    return { rotation, ...inverseAnchorOffset(width, height, b.w, b.h, b.anchor, b.x, b.y, rotation, b.kind) }
  }
  const rad = angle * Math.PI / 180
  const c = Math.cos(rad), s = Math.sin(rad)
  const x = handle.endsWith('e') ? 1 : handle.endsWith('w') ? -1 : 0
  const y = handle.startsWith('s') ? 1 : handle.startsWith('n') ? -1 : 0
  const alongX = x * (dx * c + dy * s)
  const alongY = y * (-dx * s + dy * c)
  const ratio = 1 + (alongX * b.w + alongY * b.h) / (b.w ** 2 + b.h ** 2)
  let w = b.w, h = b.h
  const patch: LayerPatch = { anchor: b.anchor }
  if ('width_pct' in layer) {
    // Midpoints stretch a single axis. The ratio lock and Shift apply to corners.
    if (x && y && (shift || layer.lock_aspect)) {
      const factor = clamp(ratio, Math.max(1 / layer.width_pct, 1 / layer.height_pct),
        Math.min(200 / layer.width_pct, 200 / layer.height_pct))
      patch.width_pct = round2(layer.width_pct * factor)
      patch.height_pct = round2(layer.height_pct * factor)
    } else {
      if (x) patch.width_pct = round2(clamp((b.w + alongX) * 100 / width, 1, 200))
      if (y) patch.height_pct = round2(clamp((b.h + alongY) * 100 / height, 1, 200))
    }
    w = Math.max(1, Math.round(width * (patch.width_pct ?? layer.width_pct) / 100))
    h = Math.max(1, Math.round(height * (patch.height_pct ?? layer.height_pct) / 100))
  } else if ('scale_pct' in layer) {
    const base = layer.scale_base === 'short_edge' ? Math.min(width, height) : width
    const pct = (px: number) => round2(clamp(px * 100 / base, 1, 200))
    const vertical = layer.scale_y_pct
    patch.scale_base = layer.scale_base
    if (x && y) {
      const factor = clamp(ratio, Math.max(1 / layer.scale_pct, vertical ? 1 / vertical : 0),
        Math.min(200 / layer.scale_pct, vertical ? 200 / vertical : Infinity))
      patch.scale_pct = clamp(layer.scale_pct * factor, 1, 200)
      if (vertical != null) patch.scale_y_pct = clamp(vertical * factor, 1, 200)
    } else if (x) {
      patch.scale_pct = pct(b.w + alongX)
      patch.scale_y_pct = vertical ?? pct(b.h)
    } else {
      patch.scale_y_pct = pct(b.h + alongY)
    }
    const next = resolveWatermarkSize(width, height, b.naturalWidth ?? b.w, b.naturalHeight ?? b.h,
      patch.scale_pct ?? layer.scale_pct, layer.scale_base, patch.scale_y_pct)
    w = next.targetW
    h = next.targetH
  } else {
    const sx = layer.stretch_x ?? 1, sy = layer.stretch_y ?? 1
    if (x && y) {
      patch.font_size_base = layer.font_size_base
      patch.font_size_pct = clamp(layer.font_size_pct * ratio, 0.8, 30)
    } else if (y) {
      patch.stretch_y = round2(clamp(sy * (1 + alongY / b.h), 0.4, 2.5))
    } else if (shift) {
      patch.stretch_x = round2(clamp(sx * (1 + alongX / b.w), 0.4, 2.5))
    } else {
      // Start at the visible ink box. Wrapping happens before the horizontal stretch.
      patch.max_width_pct = clamp(Math.round((b.w + alongX) * 100 / (width * sx)), 10, 100)
    }
    const font = fonts.find(f => f.id === layer.font_id) ?? fonts.find(f => f.id === defaultFontId)
    ctx.save()
    const layout = measureStudioText(ctx, width, height, { ...layer, ...patch }, font)
    ctx.restore()
    if (!layout) return {}
    w = layout.finalW
    h = layout.finalH
  }
  // Anchor the opposite corner or edge midpoint, including when line wrapping changes height.
  const u = x * (w - b.w) / 2, v = y * (h - b.h) / 2
  return { ...patch, ...inverseAnchorOffset(width, height, w, h, b.anchor,
    cx + c * u - s * v - w / 2, cy + s * u + c * v - h / 2, angle, b.kind) }
}
