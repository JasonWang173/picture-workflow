/**
 * 1:1 Frontend Canvas preview engine for Template Studio.
 *
 * All geometry, anchor positioning, CJK-aware text wrapping/shrinking, and
 * inverse drag coordinate math are pure functions mirroring
 * `food_compositor/studio_engine.py` exactly.
 */

import {
  ANCHOR_COORDS,
  orderedLayers,
  hasCutout,
  clamp,
  round2,
  type AnchorPoint,
  type ResizeCropConfig,
  type StudioRecipe,
  type TextLayer,
  type WatermarkLayer,
} from './studioRecipe'

import { drawShapeLayer } from './studioShapes'

export interface StudioFontInfo {
  id: string
  display_name: string
  font_key: string
  file_name: string
  weight: number
  is_builtin: boolean
  supports_cjk?: boolean
  mime_type?: string
  format?: string
  file_url: string
  sample_url?: string
  category?: string
}

export interface CanvasHitBox {
  overflow?: boolean
  naturalWidth?: number
  naturalHeight?: number
  locked?: boolean
  kind: 'watermark' | 'text' | 'shape'
  id: string
  x: number
  y: number
  w: number
  h: number
  anchor: AnchorPoint
  rotation?: number
}

export interface ImagePlacement {
  transformedW: number
  transformedH: number
  canvasW: number
  canvasH: number
  mode: 'direct' | 'cover' | 'contain'
  scaledW: number
  scaledH: number
  drawX: number
  drawY: number
  cropLeft: number
  cropTop: number
  slackX: number
  slackY: number
}

export const MIN_OUTPUT_EDGE = 64
export const MAX_OUTPUT_EDGE = 4096
export const MAX_OUTPUT_PIXELS = 8_000_000

/**
 * Deterministic half-up pixel rounding matching `studio_engine._round_px`.
 * Avoids Python round-half-to-even vs JS round-half-up 1px drift at `.5`.
 */
export function roundPx(value: number): number {
  const v = Math.floor(value + 0.5)
  return v === 0 ? 0 : v
}

export function validateCanvasDimensions(width: number, height: number): string | null {
  if (width < MIN_OUTPUT_EDGE || height < MIN_OUTPUT_EDGE) {
    return `输出尺寸过小（${width}×${height}），宽高至少为 ${MIN_OUTPUT_EDGE}px`
  }
  if (width > MAX_OUTPUT_EDGE || height > MAX_OUTPUT_EDGE) {
    return `输出尺寸 ${width}×${height} 超过单边上限 ${MAX_OUTPUT_EDGE}px，请调小缩放比例或目标尺寸`
  }
  if (width * height > MAX_OUTPUT_PIXELS) {
    return `输出总像素 ${width}×${height}（${((width * height) / 1_000_000).toFixed(2)}MP）超过上限 8.0MP，请调小目标尺寸`
  }
  return null
}

export function parsePresetDimensions(preset: string): { width: number; height: number } {
  const match = /^(\d{2,4})x(\d{2,4})$/i.exec((preset || '').trim())
  if (!match) return { width: 1280, height: 720 }
  return {
    width: clamp(Number(match[1]), MIN_OUTPUT_EDGE, MAX_OUTPUT_EDGE),
    height: clamp(Number(match[2]), MIN_OUTPUT_EDGE, MAX_OUTPUT_EDGE),
  }
}

export function resolveCanvasDimensions(
  srcW: number,
  srcH: number,
  rc: ResizeCropConfig,
): { transformedW: number; transformedH: number; canvasW: number; canvasH: number } {
  const rot = ((rc.rotate % 360) + 360) % 360
  const swapped = rot === 90 || rot === 270
  const transformedW = Math.max(1, swapped ? srcH : srcW)
  const transformedH = Math.max(1, swapped ? srcW : srcH)

  if (!rc.enabled || rc.mode === 'original') {
    return { transformedW, transformedH, canvasW: transformedW, canvasH: transformedH }
  }

  let canvasW = transformedW
  let canvasH = transformedH
  if (rc.mode === 'preset') {
    const parsed = parsePresetDimensions(rc.preset)
    canvasW = parsed.width
    canvasH = parsed.height
  } else if (rc.mode === 'ratio') {
    const [rw, rh] = (rc.ratio || '1:1').split(':').map(Number)
    const unit = Math.max(MIN_OUTPUT_EDGE / Math.min(rw, rh), Math.min(
      transformedW / rw, transformedH / rh, MAX_OUTPUT_EDGE / Math.max(rw, rh),
      Math.sqrt(MAX_OUTPUT_PIXELS / (rw * rh)),
    ))
    canvasW = roundPx(unit * rw)
    canvasH = roundPx(unit * rh)
    if (canvasW * canvasH > MAX_OUTPUT_PIXELS) {
      canvasW = Math.floor(unit * rw)
      canvasH = Math.floor(unit * rh)
    }
  } else if (rc.mode === 'custom') {
    canvasW = clamp(roundPx(rc.width || 1280), MIN_OUTPUT_EDGE, MAX_OUTPUT_EDGE)
    canvasH = clamp(roundPx(rc.height || 720), MIN_OUTPUT_EDGE, MAX_OUTPUT_EDGE)
  } else {
    const factor = clamp(rc.percent || 100, 5, 400) / 100
    canvasW = Math.max(MIN_OUTPUT_EDGE, roundPx(transformedW * factor))
    canvasH = Math.max(MIN_OUTPUT_EDGE, roundPx(transformedH * factor))
  }
  return { transformedW, transformedH, canvasW, canvasH }
}

/**
 * Exact mirror of `studio_engine._apply_geometry`.
 */
export function computeImagePlacement(srcW: number, srcH: number, rc: ResizeCropConfig): ImagePlacement {
  const { transformedW, transformedH, canvasW, canvasH } = resolveCanvasDimensions(srcW, srcH, rc)
  const zoom = rc.mode === 'percent' ? 1 : (rc.zoom_pct ?? 100) / 100
  const sameSize = transformedW === canvasW && transformedH === canvasH
  if (!rc.enabled || rc.mode === 'original' || rc.fit === 'stretch' ||
      (sameSize && (rc.mode === 'percent' || (rc.fit === 'cover' && zoom === 1)))) {
    return {
      transformedW,
      transformedH,
      canvasW,
      canvasH,
      mode: 'direct',
      scaledW: canvasW,
      scaledH: canvasH,
      drawX: 0,
      drawY: 0,
      cropLeft: 0,
      cropTop: 0,
      slackX: 0,
      slackY: 0,
    }
  }

  const focalX = 0.5 + clamp(rc.offset_x_pct || 0, -100, 100) / 200
  const focalY = 0.5 + clamp(rc.offset_y_pct || 0, -100, 100) / 200

  if (rc.fit === 'cover') {
    const scale = Math.max(canvasW / transformedW, canvasH / transformedH) * zoom
    const scaledW = Math.max(canvasW, roundPx(transformedW * scale))
    const scaledH = Math.max(canvasH, roundPx(transformedH * scale))
    const maxCropX = Math.max(0, scaledW - canvasW)
    const maxCropY = Math.max(0, scaledH - canvasH)
    const cropLeft = clamp(roundPx(maxCropX * focalX), 0, maxCropX)
    const cropTop = clamp(roundPx(maxCropY * focalY), 0, maxCropY)
    return {
      transformedW,
      transformedH,
      canvasW,
      canvasH,
      mode: 'cover',
      scaledW,
      scaledH,
      drawX: cropLeft ? -cropLeft : 0,
      drawY: cropTop ? -cropTop : 0,
      cropLeft,
      cropTop,
      slackX: maxCropX,
      slackY: maxCropY,
    }
  }

  // contain
  const scale = Math.min(canvasW / transformedW, canvasH / transformedH) * (rc.mode === 'percent' ? 1 : (rc.image_pct ?? 100) / 100)
  const scaledW = Math.max(1, roundPx(transformedW * scale))
  const scaledH = Math.max(1, roundPx(transformedH * scale))
  const slackX = Math.max(0, canvasW - scaledW)
  const slackY = Math.max(0, canvasH - scaledH)
  const drawX = clamp(roundPx(slackX * focalX), 0, slackX)
  const drawY = clamp(roundPx(slackY * focalY), 0, slackY)
  return {
    transformedW,
    transformedH,
    canvasW,
    canvasH,
    mode: 'contain',
    scaledW,
    scaledH,
    drawX,
    drawY,
    cropLeft: 0,
    cropTop: 0,
    slackX,
    slackY,
  }
}

/**
 * Exact mirror of `studio_engine.compute_anchor_position`.
 */
export function computeAnchorPosition(
  canvasW: number,
  canvasH: number,
  elemW: number,
  elemH: number,
  anchor: AnchorPoint,
  offsetXPct: number,
  offsetYPct: number,
): { x: number; y: number } {
  const [ax, ay] = ANCHOR_COORDS[anchor]
  const x = roundPx(ax * (canvasW - elemW) + (offsetXPct / 100) * canvasW)
  const y = roundPx(ay * (canvasH - elemH) + (offsetYPct / 100) * canvasH)
  return { x, y }
}

/**
 * Inverse of `computeAnchorPosition` for drag-and-drop updates.
 */
export function inverseAnchorOffset(
  canvasW: number,
  canvasH: number,
  elemW: number,
  elemH: number,
  anchor: AnchorPoint,
  targetX: number,
  targetY: number,
  rotation = 0,
  kind: CanvasHitBox['kind'] = 'text',
): { offset_x_pct: number; offset_y_pct: number } {
  const [ax, ay] = ANCHOR_COORDS[anchor]
  const { width, height } = rotation && kind !== 'shape' ? computeRotatedBounds(elemW, elemH, rotation) : { width: elemW, height: elemH }
  // Watermark hit boxes are centered on the stamp, while text origins are rounded.
  const gap = (delta: number) => kind === 'watermark' ? delta / 2 : roundPx(delta / 2)
  const x = targetX - gap(width - elemW)
  const y = targetY - gap(height - elemH)
  const rawX = canvasW > 0 ? ((x - ax * (canvasW - width)) / canvasW) * 100 : 0
  const rawY = canvasH > 0 ? ((y - ay * (canvasH - height)) / canvasH) * 100 : 0
  return {
    offset_x_pct: round2(clamp(rawX, -100, 100)),
    offset_y_pct: round2(clamp(rawY, -100, 100)),
  }
}

/**
 * Convert pointer drag delta in logical canvas pixels into updated cover/contain crop offset percentages.
 */
export function applyCropDragDelta(
  placement: ImagePlacement,
  startOffsetX: number,
  startOffsetY: number,
  deltaCanvasX: number,
  deltaCanvasY: number,
): { offset_x_pct: number; offset_y_pct: number } {
  let nextX = startOffsetX
  let nextY = startOffsetY
  if (placement.mode === 'cover') {
    // Dragging image right (+deltaX) reduces cropLeft (-deltaX) -> reduces offset_x_pct.
    if (placement.slackX > 0) {
      nextX = startOffsetX - (deltaCanvasX / placement.slackX) * 200
    }
    if (placement.slackY > 0) {
      nextY = startOffsetY - (deltaCanvasY / placement.slackY) * 200
    }
  } else if (placement.mode === 'contain') {
    if (placement.slackX > 0) {
      nextX = startOffsetX + (deltaCanvasX / placement.slackX) * 200
    }
    if (placement.slackY > 0) {
      nextY = startOffsetY + (deltaCanvasY / placement.slackY) * 200
    }
  }
  return {
    offset_x_pct: round2(clamp(nextX, -100, 100)),
    offset_y_pct: round2(clamp(nextY, -100, 100)),
  }
}

export function computeRotatedBounds(w: number, h: number, clockwiseDeg: number): { width: number; height: number } {
  const angle = ((clockwiseDeg % 360) + 360) % 360
  if (Math.abs(angle) < 1e-3 || Math.abs(angle - 360) < 1e-3 || Math.abs(angle - 180) < 1e-3) {
    return { width: Math.max(1, Math.trunc(w)), height: Math.max(1, Math.trunc(h)) }
  }
  if (Math.abs(angle - 90) < 1e-3 || Math.abs(angle - 270) < 1e-3) {
    return { width: Math.max(1, Math.trunc(h)), height: Math.max(1, Math.trunc(w)) }
  }
  const rad = (angle * Math.PI) / 180
  const c = Math.abs(Math.cos(rad))
  const s = Math.abs(Math.sin(rad))
  return {
    width: Math.max(1, roundPx(w * c + h * s)),
    height: Math.max(1, roundPx(w * s + h * c)),
  }
}

export function resolveWatermarkSize(
  canvasW: number,
  canvasH: number,
  naturalW: number,
  naturalH: number,
  scalePct: number,
  scaleBase: WatermarkLayer['scale_base'],
  scaleYPct?: number | null,
): { targetW: number; targetH: number } {
  const shortEdge = Math.min(canvasW, canvasH)
  const baseLen = scaleBase === 'short_edge' ? shortEdge : canvasW
  let targetW = Math.max(4, roundPx((baseLen * scalePct) / 100))
  let targetH = Math.max(4, roundPx(scaleYPct == null ? naturalH * (targetW / Math.max(1, naturalW)) : baseLen * scaleYPct / 100))
  if (targetW > MAX_OUTPUT_EDGE || targetH > MAX_OUTPUT_EDGE) {
    const ratio = Math.min(MAX_OUTPUT_EDGE / targetW, MAX_OUTPUT_EDGE / targetH)
    targetW = Math.max(4, roundPx(targetW * ratio))
    targetH = Math.max(4, roundPx(targetH * ratio))
  }
  return { targetW, targetH }
}

/**
 * CJK-aware + ASCII word-aware line wrapper mirroring `studio_engine._wrap_paragraph`.
 */
export function wrapTextParagraph(
  paragraph: string,
  maxWidth: number,
  measure: (text: string) => number,
): string[] {
  if (!paragraph) return ['']
  if (measure(paragraph) <= maxWidth) return [paragraph]

  const tokens = paragraph.match(/[A-Za-z0-9_@#%¥$.,:;!?+-]+|\s+|./gu) || [paragraph]
  const lines: string[] = []
  let current = ''
  for (const token of tokens) {
    const candidate = current + token
    if (measure(candidate.trimEnd()) <= maxWidth) {
      current = candidate
      continue
    }
    if (current.trim()) lines.push(current.trimEnd())
    const clean = current ? token.trimStart() : token
    if (!clean) {
      current = ''
      continue
    }
    if (measure(clean) <= maxWidth) {
      current = clean
    } else {
      let piece = ''
      for (const ch of Array.from(clean)) {
        if (piece && measure(piece + ch) > maxWidth) {
          lines.push(piece)
          piece = ch
        } else {
          piece += ch
        }
      }
      current = piece
    }
  }
  if (current || !lines.length) lines.push(current.trimEnd())
  return lines
}

// ---------------------------------------------------------------------------
// Same-Origin FontFace Loader (Backend `/api/studio/fonts/{id}/file`)
// ---------------------------------------------------------------------------

const loadedFonts = new Map<string, Promise<boolean>>()

export function studioFontFamilyName(fontId: string): string {
  return `StudioFont-${fontId.replace(/[^A-Za-z0-9_-]/g, '_')}`
}

export function ensureStudioFontLoaded(font: StudioFontInfo | undefined | null): Promise<boolean> {
  if (!font || !font.id || typeof window === 'undefined' || typeof FontFace === 'undefined') {
    return Promise.resolve(false)
  }
  const existing = loadedFonts.get(font.id)
  if (existing) return existing

  const family = studioFontFamilyName(font.id)
  const task = (async () => {
    try {
      const face = new FontFace(family, `url("${font.file_url}")`, {
        weight: String(font.weight || 400),
        style: 'normal',
      })
      const loaded = await face.load()
      document.fonts.add(loaded)
      return true
    } catch {
      return false
    }
  })()
  loadedFonts.set(font.id, task)
  void task.then(ok => { if (!ok) loadedFonts.delete(font.id) })
  return task
}

// ---------------------------------------------------------------------------
// Canvas Drawing Helpers
// ---------------------------------------------------------------------------

function hexToRgba(hex: string, alpha: number): string {
  const clean = (hex || '#000000').replace('#', '')
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean.padEnd(6, '0')
  const r = parseInt(full.slice(0, 2), 16) || 0
  const g = parseInt(full.slice(2, 4), 16) || 0
  const b = parseInt(full.slice(4, 6), 16) || 0
  return `rgba(${r}, ${g}, ${b}, ${clamp(alpha, 0, 1)})`
}

function drawRoundedRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2))
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.arcTo(x + w, y, x + w, y + h, radius)
  ctx.arcTo(x + w, y + h, x, y + h, radius)
  ctx.arcTo(x, y + h, x, y, radius)
  ctx.arcTo(x, y, x + w, y, radius)
  ctx.closePath()
}

function drawTransformedSource(
  ctx: CanvasRenderingContext2D,
  source: HTMLImageElement,
  placement: ImagePlacement,
  rc: ResizeCropConfig,
): void {
  const { drawX, drawY, scaledW, scaledH, transformedW, transformedH } = placement
  const rot = ((rc.rotate % 360) + 360) % 360
  const swapped = rot === 90 || rot === 270
  const preW = swapped ? scaledH : scaledW
  const preH = swapped ? scaledW : scaledH

  ctx.save()
  // Translate to center of the target drawn rectangle, then apply rotate -> flip (inverse of pixel transform order).
  ctx.translate(drawX + scaledW / 2, drawY + scaledH / 2)
  if (rot !== 0) {
    ctx.rotate((rot * Math.PI) / 180)
  }
  ctx.scale(rc.flip_horizontal ? -1 : 1, rc.flip_vertical ? -1 : 1)
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(source, -preW / 2, -preH / 2, preW, preH)
  ctx.restore()
  void transformedW
  void transformedH
}

function drawTiles(
  ctx: CanvasRenderingContext2D, canvasW: number, canvasH: number,
  source: CanvasImageSource, width: number, height: number, angle: number,
  layer: Pick<WatermarkLayer, 'tile_stagger_pct' | 'tile_spacing_pct'>,
) {
  const bounds = computeRotatedBounds(width, height, angle)
  const gap = Math.max(8, roundPx(Math.min(canvasW, canvasH) * layer.tile_spacing_pct / 100))
  const stepX = bounds.width + gap
  const shift = Math.floor(stepX * (layer.tile_stagger_pct ?? 50) / 100)
  let row = 0
  for (let y = -Math.floor(bounds.height / 2); y < canvasH; y += bounds.height + gap, row++) {
    const start = -Math.floor(bounds.width / 2) - (row % 2 ? shift : 0)
    for (let x = start; x < canvasW; x += stepX) {
      ctx.save()
      ctx.translate(x + bounds.width / 2, y + bounds.height / 2)
      ctx.rotate(angle * Math.PI / 180)
      ctx.drawImage(source, -width / 2, -height / 2, width, height)
      ctx.restore()
    }
  }
}

function drawWatermarkLayers(
  ctx: CanvasRenderingContext2D,
  canvasW: number,
  canvasH: number,
  watermarks: WatermarkLayer[],
  logoImages: Map<string, HTMLImageElement>,
  hitBoxes: CanvasHitBox[],
): void {
  const shortEdge = Math.min(canvasW, canvasH)
  for (const wm of watermarks) {
    if (!wm.enabled || wm.opacity <= 0.001) continue
    const key = wm.source_type === 'logo' ? `logo:${wm.logo_id}` : `temp:${wm.asset_key}`
    const img = logoImages.get(key)
    if (!img || !img.naturalWidth || !img.naturalHeight) continue

    const { targetW, targetH } = resolveWatermarkSize(
      canvasW,
      canvasH,
      img.naturalWidth,
      img.naturalHeight,
      wm.scale_pct,
      wm.scale_base,
      wm.scale_y_pct,
    )

    if (wm.mode === 'single') {
      const bounds = computeRotatedBounds(targetW, targetH, wm.rotation)
      const { x, y } = computeAnchorPosition(
        canvasW,
        canvasH,
        bounds.width,
        bounds.height,
        wm.anchor,
        wm.offset_x_pct,
        wm.offset_y_pct,
      )
      ctx.save()
      ctx.globalAlpha = clamp(wm.opacity, 0, 1)
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = 'high'
      ctx.translate(x + bounds.width / 2, y + bounds.height / 2)
      if (wm.rotation) ctx.rotate((wm.rotation * Math.PI) / 180)
      ctx.drawImage(img, -targetW / 2, -targetH / 2, targetW, targetH)
      ctx.restore()
      hitBoxes.push({
        kind: 'watermark', locked: wm.locked,
        naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight,
        overflow: x < 0 || y < 0 || x + bounds.width > canvasW || y + bounds.height > canvasH,
        id: wm.id,
        x: x + (bounds.width - targetW) / 2,
        y: y + (bounds.height - targetH) / 2,
        w: targetW,
        h: targetH,
        rotation: wm.rotation,
        anchor: wm.anchor,
      })
    } else {
      ctx.save()
      ctx.globalAlpha = clamp(wm.opacity, 0, 1)
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = 'high'
      drawTiles(ctx, canvasW, canvasH, img, targetW, targetH, wm.tile_angle, wm)
      ctx.restore()
    }
  }
}

export const STROKE_STEPS_PER_EM = 250

export function textStrokeRadius(layer: TextLayer, shortEdge: number, fontPx: number, originalPx = fontPx): number {
  if (!layer.stroke_enabled) return 0
  const radius = layer.stroke_size == null
    ? roundPx(shortEdge * layer.stroke_width_pct / 100) * fontPx / originalPx
    : fontPx * layer.stroke_size / STROKE_STEPS_PER_EM
  // Pillow uses a 2x local buffer. Keep thin edges down to half a pixel.
  return radius > 0 ? Math.max(1, roundPx(radius * 2)) / 2 : 0
}

export function measureStudioText(ctx: CanvasRenderingContext2D, canvasW: number, canvasH: number,
  layer: TextLayer, fontInfo?: StudioFontInfo) {
  const shortEdge = Math.min(canvasW, canvasH)
  const fontWeight = fontInfo?.weight || 400
  const familyChain = fontInfo
    ? `"${studioFontFamilyName(fontInfo.id)}", "Noto Sans SC", "Manrope", sans-serif`
    : '"Noto Sans SC", "Manrope", sans-serif'

  const baseLen = layer.font_size_base === 'short_edge' ? shortEdge : canvasW
  const baseFontPx = Math.max(10, roundPx((baseLen * layer.font_size_pct) / 100))
  const padX = layer.bg_enabled ? roundPx((shortEdge * layer.bg_padding_x_pct) / 100) : 0
  const padY = layer.bg_enabled ? roundPx((shortEdge * layer.bg_padding_y_pct) / 100) : 0
  const radiusPx = layer.bg_enabled ? roundPx((shortEdge * layer.bg_radius_pct) / 100) : 0
  const maxBoxW = Math.max(32, roundPx((canvasW * layer.max_width_pct) / 100))
  const innerMaxW = Math.max(16, maxBoxW - 2 * padX)

  const minPx = Math.max(10, roundPx(baseFontPx * 0.35))
  const paragraphs = layer.content.split('\n')

  const measureAt = (px: number, strokeW: number, str: string) => {
    if (!str) return 0
    ctx.font = `${fontWeight} ${px}px ${familyChain}`
    return Math.ceil(ctx.measureText(str).width * 2) / 2 + strokeW * 2
  }

  let fontPx = baseFontPx
  let strokePx = 0
  let lines: string[] = paragraphs

  if (layer.overflow_mode === 'shrink') {
    while (true) {
      strokePx = textStrokeRadius(layer, shortEdge, fontPx, baseFontPx)
      const widest = Math.max(0, ...paragraphs.map((p) => measureAt(fontPx, strokePx, p)))
      if (widest <= innerMaxW) break
      if (fontPx <= minPx) {
        lines = paragraphs.flatMap(para => wrapTextParagraph(para, innerMaxW, str => measureAt(fontPx, strokePx, str)))
        break
      }
      const ratio = innerMaxW / Math.max(1, widest)
      fontPx = Math.max(minPx, Math.min(fontPx - 1, Math.floor(fontPx * ratio)))
    }
  } else {
    while (true) {
      strokePx = textStrokeRadius(layer, shortEdge, fontPx, baseFontPx)
      const wrapped: string[] = []
      for (const para of paragraphs) {
        wrapped.push(...wrapTextParagraph(para, innerMaxW, (s) => measureAt(fontPx, strokePx, s)))
      }
      const widest = Math.max(0, ...wrapped.map((l) => measureAt(fontPx, strokePx, l)))
      lines = wrapped
      if (widest <= innerMaxW || fontPx <= minPx) break
      fontPx = Math.max(minPx, fontPx - Math.max(1, Math.round(fontPx * 0.1)))
    }
  }

  ctx.font = `${fontWeight} ${fontPx}px ${familyChain}`
  ctx.textBaseline = 'alphabetic'
  ctx.textAlign = 'left'
  const metrics = lines.map((line) => ctx.measureText(line))
  const lineWidths = lines.map((line) => measureAt(fontPx, strokePx, line))
  const blockW = Math.max(0, ...lineWidths)
  if (blockW <= 0) return

  const lineStep = roundPx(fontPx * layer.line_height * 2) / 2
  const last = metrics[metrics.length - 1]
  const lineHeightPx = Math.max(fontPx, last.actualBoundingBoxAscent + last.actualBoundingBoxDescent + 2 * strokePx)
  const blockH = (lines.length - 1) * lineStep + lineHeightPx
  const boxW = Math.min(canvasW, roundPx(blockW + 2 * padX))
  const boxH = Math.min(canvasH, roundPx(blockH + 2 * padY))
  const sx = layer.stretch_x ?? 1, sy = layer.stretch_y ?? 1
  const stretched = sx !== 1 || sy !== 1
  const finalW = stretched ? Math.max(4, roundPx(boxW * sx)) : boxW
  const finalH = stretched ? Math.max(4, roundPx(boxH * sy)) : boxH
  return { fontPx, padX, padY, radiusPx, strokePx, lines, lineWidths, metrics, lineStep,
    blockW, blockH, boxW, boxH, sx, sy, stretched, finalW, finalH }
}

function drawTextLayers(
  ctx: CanvasRenderingContext2D,
  canvasW: number,
  canvasH: number,
  texts: TextLayer[],
  fontById: Map<string, StudioFontInfo>,
  fallbackFont: StudioFontInfo | undefined,
  hitBoxes: CanvasHitBox[],
): void {
  const shortEdge = Math.min(canvasW, canvasH)

  for (const layer of texts) {
    if (!layer.enabled || !layer.content.trim() || layer.opacity <= 0.001) continue
    const fontInfo = fontById.get(layer.font_id) || fallbackFont
    const layout = measureStudioText(ctx, canvasW, canvasH, layer, fontInfo)
    if (!layout) continue
    const { padX, padY, radiusPx, strokePx, lines, lineWidths, metrics, lineStep,
      blockW, blockH, boxW, boxH, sx, sy, stretched, finalW, finalH } = layout
    const bounds = computeRotatedBounds(finalW, finalH, layer.rotation)
    const position = computeAnchorPosition(
      canvasW,
      canvasH,
      bounds.width,
      bounds.height,
      layer.anchor,
      layer.offset_x_pct,
      layer.offset_y_pct,
    )

    const boxX = position.x + roundPx((bounds.width - finalW) / 2)
    const boxY = position.y + roundPx((bounds.height - finalH) / 2)
    ctx.save()

    ctx.translate(boxX + finalW / 2, boxY + finalH / 2)
    ctx.rotate(layer.rotation * Math.PI / 180)
    ctx.translate(-finalW / 2, -finalH / 2)
    if (stretched) ctx.scale(finalW / boxW, finalH / boxH)
    // Draw the outline under the fill before applying a single opacity to
    // the whole layer. Keep temporary surfaces local, even on large originals.
    const shadow = layer.shadow_enabled && layer.shadow_opacity > 0
    const dx = shortEdge * layer.shadow_offset_x_pct / 100
    const dy = shortEdge * layer.shadow_offset_y_pct / 100
    const blur = shortEdge * layer.shadow_blur_pct / 100
    const margin = shadow ? 2 + Math.ceil(3 * blur + Math.max(Math.abs(dx), Math.abs(dy))) : 2
    const w = boxW + 2 * margin
    const h = boxH + 2 * margin
    const scale = Math.min(2, 2 * Math.hypot(ctx.getTransform().a, ctx.getTransform().b), 2048 / Math.max(w, h))
    const buffer = () => {
      const surface = document.createElement('canvas')
      surface.width = Math.max(1, Math.ceil(w * scale))
      surface.height = Math.max(1, Math.ceil(h * scale))
      const context = surface.getContext('2d')
      if (!context) return ctx
      context.scale(surface.width / w, surface.height / h)
      context.translate(margin, margin)
      return context
    }
    const group = layer.opacity < 1 || layer.tile_enabled || stretched ? buffer() : ctx
    if (layer.bg_enabled && layer.bg_opacity > 0.001) {
      drawRoundedRectPath(group, 0, 0, boxW, boxH, radiusPx)
      group.fillStyle = hexToRgba(layer.bg_color, layer.bg_opacity)
      group.fill()
    }
    const ink = shadow ? buffer() : group
    ink.font = ctx.font
    ink.textBaseline = 'alphabetic'
    ink.textAlign = 'left'
    ink.lineJoin = 'round'
    ink.lineWidth = strokePx * 2
    ink.strokeStyle = layer.stroke_color
    ink.fillStyle = layer.color
    lines.forEach((line, idx) => {
      if (!line || padY + idx * lineStep >= boxH) return
      const slack = blockW - lineWidths[idx]
      const inset = layer.align === 'center' ? slack / 2 : layer.align === 'right' ? slack : 0
      const x = padX + strokePx + inset
      const y = padY + strokePx + metrics[idx].actualBoundingBoxAscent + idx * lineStep
      if (strokePx > 0) ink.strokeText(line, x, y)
      ink.fillText(line, x, y)
    })
    if (shadow && ink !== group && ink !== ctx) {
      const matrix = group.getTransform()
      group.shadowColor = hexToRgba(layer.shadow_color, layer.shadow_opacity)
      group.shadowOffsetX = matrix.a * dx + matrix.c * dy
      group.shadowOffsetY = matrix.b * dx + matrix.d * dy
      group.shadowBlur = Math.hypot(matrix.a, matrix.b) * blur * 2
      group.drawImage(ink.canvas, -margin, -margin, w, h)
    }
    if (layer.tile_enabled && group !== ctx) {
      ctx.restore()
      ctx.save()
      ctx.globalAlpha = layer.opacity
      drawTiles(ctx, canvasW, canvasH, group.canvas,
        finalW + 2 * roundPx(margin * sx), finalH + 2 * roundPx(margin * sy), layer.rotation, layer)
      ctx.restore()
      continue
    }
    if (group !== ctx) {
      ctx.globalAlpha = layer.opacity
      ctx.drawImage(group.canvas, -margin, -margin, w, h)
    }
    ctx.restore()
    hitBoxes.push({
      kind: 'text', locked: layer.locked, id: layer.id, x: boxX, y: boxY, w: finalW, h: finalH,
      anchor: layer.anchor, rotation: layer.rotation,
      overflow: blockW + 2 * padX > canvasW || blockH + 2 * padY > canvasH || finalW > canvasW || finalH > canvasH ||
        position.x < 0 || position.y < 0 || position.x + bounds.width > canvasW || position.y + bounds.height > canvasH,
    })
  }
}

// Keep the editing surface bounded even when zoomed to actual pixels (32 MiB RGBA).
export function previewScale(width: number, height: number, maxEdge: number) {
  return Math.min(1, maxEdge / Math.max(width, height), Math.sqrt(8_000_000 / (width * height)))
}

function drawSafeGuides(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  renderScale: number,
): void {
  const px = 1 / Math.max(0.2, renderScale)
  ctx.save()

  // 5% outer safe margin
  const mx = Math.round(w * 0.05)
  const my = Math.round(h * 0.05)
  ctx.strokeStyle = 'rgba(79, 81, 224, 0.75)'
  ctx.lineWidth = px
  ctx.setLineDash([6 * px, 4 * px])
  ctx.strokeRect(mx, my, w - mx * 2, h - my * 2)

  // Center crosshairs
  ctx.strokeStyle = 'rgba(245, 239, 227, 0.36)'
  ctx.beginPath()
  ctx.moveTo(w / 2, 0)
  ctx.lineTo(w / 2, h)
  ctx.moveTo(0, h / 2)
  ctx.lineTo(w, h / 2)
  ctx.stroke()

  ctx.restore()
}

export interface BlankCanvasSpec {
  width: number
  height: number
  background: 'transparent' | string
  backgroundImage?: { sourceType: 'temp' | 'logo'; assetKey?: string; logoId?: string }
}

function directPlacement(width: number, height: number): ImagePlacement {
  return {
    transformedW: width, transformedH: height, canvasW: width, canvasH: height,
    mode: 'direct', scaledW: width, scaledH: height,
    drawX: 0, drawY: 0, cropLeft: 0, cropTop: 0, slackX: 0, slackY: 0,
  }
}

export interface RenderPreviewOptions {
  canvas: HTMLCanvasElement
  source: HTMLImageElement | null
  blankCanvas?: BlankCanvasSpec
  backdropImage?: HTMLImageElement | null
  recipe: StudioRecipe
  logoImages: Map<string, HTMLImageElement>
  fonts: StudioFontInfo[]
  defaultFontId?: string
  sourceType?: string
  showGuides?: boolean
  showOriginal?: boolean
  maxRenderEdge?: number
}

export interface RenderPreviewResult {
  placement: ImagePlacement
  hitBoxes: CanvasHitBox[]
  renderScale: number
}

// Rendering is synchronous. Share a bounded scratch surface across previews and
// thumbnails, never a cached image of the previous source or edited layers.
let cutoutSurface: HTMLCanvasElement | undefined
function previewContext(canvas: HTMLCanvasElement, cutout: boolean) {
  // At 100–150% a large photo already occupies the full display surface.
  // Composite in-place there instead of retaining a second full-size bitmap.
  if (!cutout || canvas.width * canvas.height > 4096 * 4096 || typeof document === 'undefined') {
    return canvas.getContext('2d')
  }
  const surface = cutoutSurface ??= document.createElement('canvas')
  if (surface.width !== canvas.width) surface.width = canvas.width
  if (surface.height !== canvas.height) surface.height = canvas.height
  return surface.getContext('2d') ?? canvas.getContext('2d')
}

export function renderStudioPreviewCanvas(options: RenderPreviewOptions): RenderPreviewResult {
  const {
    canvas,
    source,
    recipe,
    logoImages,
    fonts,
    defaultFontId,
    showGuides = false,
    showOriginal = false,
    maxRenderEdge = 1600,
  } = options

  const blank = options.blankCanvas
  const srcW = source?.naturalWidth || 1
  const srcH = source?.naturalHeight || 1

  if (showOriginal && source) {
    const scale = previewScale(srcW, srcH, maxRenderEdge)
    const rw = Math.max(1, Math.round(srcW * scale))
    const rh = Math.max(1, Math.round(srcH * scale))
    if (canvas.width !== rw) canvas.width = rw
    if (canvas.height !== rh) canvas.height = rh
    const ctx = canvas.getContext('2d')
    if (ctx) {
      ctx.setTransform(scale, 0, 0, scale, 0, 0)
      ctx.clearRect(0, 0, srcW, srcH)
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(source, 0, 0, srcW, srcH)
    }
    return {
      placement: directPlacement(srcW, srcH),
      hitBoxes: [],
      renderScale: scale,
    }
  }

  const placement = blank ? directPlacement(blank.width, blank.height)
    : computeImagePlacement(srcW, srcH, recipe.resize_crop)
  const { canvasW, canvasH } = placement
  const renderScale = previewScale(canvasW, canvasH, maxRenderEdge)
  const pixelW = Math.max(1, Math.round(canvasW * renderScale))
  const pixelH = Math.max(1, Math.round(canvasH * renderScale))

  if (canvas.width !== pixelW) canvas.width = pixelW
  if (canvas.height !== pixelH) canvas.height = pixelH

  const cutout = hasCutout(recipe)
  const ctx = previewContext(canvas, cutout)
  const hitBoxes: CanvasHitBox[] = []
  if (!ctx) return { placement, hitBoxes, renderScale }

  if (cutout) {
    ctx.resetTransform()
    ctx.clearRect(0, 0, pixelW, pixelH)
  }
  ctx.setTransform(renderScale, 0, 0, renderScale, 0, 0)
  if (!cutout) ctx.clearRect(0, 0, canvasW, canvasH)

  if (blank) {
    if (blank.background !== 'transparent') {
      ctx.fillStyle = blank.background
      ctx.fillRect(0, 0, canvasW, canvasH)
    }
    const img = options.backdropImage
    if (img?.naturalWidth && img.naturalHeight) {
      const scale = Math.max(canvasW / img.naturalWidth, canvasH / img.naturalHeight)
      const w = img.naturalWidth * scale, h = img.naturalHeight * scale
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(img, (canvasW - w) / 2, (canvasH - h) / 2, w, h)
    }
  } else if (source) {
    // CSS shows transparency behind both the canvas and the actual server output.
    const rc = recipe.resize_crop
    const bg = rc.background_color
    const format = recipe.compression.output_format
    const transparentPadding = rc.enabled && rc.mode !== 'original' && rc.fit === 'contain' && bg === 'transparent'
    const supportsAlpha = cutout || format === 'png' || format === 'webp' || (format === 'original' && (options.sourceType !== 'image/jpeg' || (transparentPadding && !recipe.compression.preserve_format)))
    if (!supportsAlpha || (placement.mode === 'contain' && bg !== 'transparent')) {
      ctx.fillStyle = bg === 'transparent' ? '#FFFFFF' : bg
      ctx.fillRect(0, 0, canvasW, canvasH)
    }
    drawTransformedSource(ctx, source, placement, rc)
  }

  const fontById = new Map<string, StudioFontInfo>()
  for (const f of fonts) fontById.set(f.id, f)
  const fallbackFont = (defaultFontId ? fontById.get(defaultFontId) : undefined) || fonts[0]
  for (const entry of orderedLayers(recipe)) {
    if (entry.kind === 'texts') drawTextLayers(ctx, canvasW, canvasH, [entry.layer], fontById, fallbackFont, hitBoxes)
    else if (entry.kind === 'shapes') drawShapeLayer(ctx, canvasW, canvasH, entry.layer, fontById, fallbackFont, hitBoxes)
    else drawWatermarkLayers(ctx, canvasW, canvasH, [entry.layer], logoImages, hitBoxes)
  }

  // Selection handles are separate DOM elements and never become output pixels.
  if (showGuides) drawSafeGuides(ctx, canvasW, canvasH, renderScale)
  if (cutout && ctx.canvas !== canvas) {
    const target = canvas.getContext('2d')
    if (target) {
      target.resetTransform()
      target.clearRect(0, 0, pixelW, pixelH)
      target.drawImage(ctx.canvas, 0, 0)
    }
  }

  return { placement, hitBoxes, renderScale }
}

// Coordinates are in output pixels, tolerance is supplied by the zoomed viewport.
export function snapLayer(moving: Pick<CanvasHitBox, 'kind' | 'id' | 'x' | 'y' | 'w' | 'h' | 'rotation'>,
  others: CanvasHitBox[], canvasW: number, canvasH: number, tolerance: number) {
  const edges = (box: typeof moving) => {
    const { width, height } = computeRotatedBounds(box.w, box.h, box.rotation ?? 0)
    const cx = box.x + box.w / 2, cy = box.y + box.h / 2
    return { x: [cx - width / 2, cx, cx + width / 2], y: [cy - height / 2, cy, cy + height / 2] }
  }
  const refs = others.filter(b => b.id !== moving.id || b.kind !== moving.kind).map(edges)
  const bounds = edges(moving)
  const guides: { x?: number; y?: number } = {}
  function align(axis: 'x' | 'y', size: number) {
    let distance = tolerance, delta = 0
    // Centre to centre, edge to edge. A thin rotated layer should not align
    // its outside edge to the centre line while the user is centring it.
    for (const target of [[0, size / 2, size], ...refs.map(r => r[axis])]) {
      for (const i of [1, 0, 2]) {
        const guide = target[i]
        if (guide < 0 || guide > size) continue
        for (const j of i === 1 ? [1] : [0, 2]) {
          const displacement = guide - bounds[axis][j]
          if (Math.abs(displacement) >= distance) continue
          delta = displacement
          distance = Math.abs(delta)
          guides[axis] = guide
        }
      }
    }
    return moving[axis] + delta
  }
  return { x: align('x', canvasW), y: align('y', canvasH), guides }
}

/** Hit-test top-most draggable element at logical canvas point `(px, py)`. */
export function hitTestCanvas(hitBoxes: CanvasHitBox[], px: number, py: number, includeLocked = false): CanvasHitBox | null {
  for (let i = hitBoxes.length - 1; i >= 0; i -= 1) {
    const box = hitBoxes[i]
    if (box.locked && !includeLocked) continue
    const angle = (box.rotation || 0) * Math.PI / 180
    const dx = px - (box.x + box.w / 2)
    const dy = py - (box.y + box.h / 2)
    const localX = Math.cos(angle) * dx + Math.sin(angle) * dy
    const localY = Math.cos(angle) * dy - Math.sin(angle) * dx
    if (Math.abs(localX) <= box.w / 2 && Math.abs(localY) <= box.h / 2) {
      return box
    }
  }
  return null
}
