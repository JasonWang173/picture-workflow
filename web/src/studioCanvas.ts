/**
 * 1:1 Frontend Canvas preview engine for Template Studio.
 *
 * All geometry, anchor positioning, CJK-aware text wrapping/shrinking, and
 * inverse drag coordinate math are pure functions mirroring
 * `food_compositor/studio_engine.py` exactly.
 */

import {
  ANCHOR_COORDS,
  clamp,
  round2,
  type AnchorPoint,
  type ResizeCropConfig,
  type StudioRecipe,
  type TextLayer,
  type WatermarkLayer,
} from './studioRecipe'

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
}

export interface CanvasHitBox {
  kind: 'watermark' | 'text'
  id: string
  x: number
  y: number
  w: number
  h: number
  anchor: AnchorPoint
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
  if (!rc.enabled || rc.mode === 'original' || (transformedW === canvasW && transformedH === canvasH)) {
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
    const scale = Math.max(canvasW / transformedW, canvasH / transformedH)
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
  const scale = Math.min(canvasW / transformedW, canvasH / transformedH)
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
): { offset_x_pct: number; offset_y_pct: number } {
  const [ax, ay] = ANCHOR_COORDS[anchor]
  const rawX = canvasW > 0 ? ((targetX - ax * (canvasW - elemW)) / canvasW) * 100 : 0
  const rawY = canvasH > 0 ? ((targetY - ay * (canvasH - elemH)) / canvasH) * 100 : 0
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
): { targetW: number; targetH: number } {
  const shortEdge = Math.min(canvasW, canvasH)
  const baseLen = scaleBase === 'short_edge' ? shortEdge : canvasW
  let targetW = Math.max(4, roundPx((baseLen * scalePct) / 100))
  let targetH = Math.max(4, roundPx(naturalH * (targetW / Math.max(1, naturalW))))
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

function drawCheckerboard(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const cell = Math.max(12, Math.round(Math.min(w, h) / 48))
  ctx.fillStyle = '#242724'
  ctx.fillRect(0, 0, w, h)
  ctx.fillStyle = '#1b1e1b'
  for (let y = 0; y < h; y += cell) {
    for (let x = ((Math.floor(y / cell) % 2) * cell); x < w; x += cell * 2) {
      ctx.fillRect(x, y, cell, cell)
    }
  }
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
        kind: 'watermark',
        id: wm.id,
        x,
        y,
        w: bounds.width,
        h: bounds.height,
        anchor: wm.anchor,
      })
    } else {
      const bounds = computeRotatedBounds(targetW, targetH, wm.tile_angle)
      const gap = Math.max(8, roundPx((shortEdge * wm.tile_spacing_pct) / 100))
      const stepX = Math.max(8, bounds.width + gap)
      const stepY = Math.max(8, bounds.height + gap)
      ctx.save()
      ctx.globalAlpha = clamp(wm.opacity, 0, 1)
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = 'high'
      let rowIdx = 0
      for (let yPos = -Math.floor(bounds.height / 2); yPos < canvasH + bounds.height; yPos += stepY) {
        const stagger = rowIdx % 2 === 1 ? Math.floor(stepX / 2) : 0
        for (let xPos = -Math.floor(bounds.width / 2) - stagger; xPos < canvasW + bounds.width; xPos += stepX) {
          ctx.save()
          ctx.translate(xPos + bounds.width / 2, yPos + bounds.height / 2)
          if (wm.tile_angle) ctx.rotate((wm.tile_angle * Math.PI) / 180)
          ctx.drawImage(img, -targetW / 2, -targetH / 2, targetW, targetH)
          ctx.restore()
        }
        rowIdx += 1
      }
      ctx.restore()
    }
  }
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
    const fontWeight = fontInfo?.weight || 400
    const familyChain = fontInfo
      ? `"${studioFontFamilyName(fontInfo.id)}", "Noto Sans SC", "Manrope", sans-serif`
      : '"Noto Sans SC", "Manrope", sans-serif'

    const baseLen = layer.font_size_base === 'short_edge' ? shortEdge : canvasW
    const baseFontPx = Math.max(10, roundPx((baseLen * layer.font_size_pct) / 100))
    const baseStrokePx = layer.stroke_enabled ? roundPx((shortEdge * layer.stroke_width_pct) / 100) : 0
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
      return Math.ceil(ctx.measureText(str).width + strokeW * 2)
    }

    let fontPx = baseFontPx
    let strokePx = baseStrokePx
    let lines: string[] = paragraphs

    if (layer.overflow_mode === 'shrink') {
      while (true) {
        strokePx = Math.round(baseStrokePx * (fontPx / Math.max(1, baseFontPx)))
        const widest = Math.max(0, ...paragraphs.map((p) => measureAt(fontPx, strokePx, p)))
        if (widest <= innerMaxW || fontPx <= minPx) break
        const ratio = innerMaxW / Math.max(1, widest)
        fontPx = Math.max(minPx, Math.min(fontPx - 1, Math.floor(fontPx * ratio)))
      }
      lines = paragraphs
    } else {
      while (true) {
        strokePx = Math.round(baseStrokePx * (fontPx / Math.max(1, baseFontPx)))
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
    const lineWidths = lines.map((l) => (l ? Math.ceil(ctx.measureText(l).width + strokePx * 2) : 0))
    const blockW = Math.max(0, ...lineWidths)
    if (blockW <= 0) continue

    const lineStep = Math.max(fontPx, Math.round(fontPx * layer.line_height))
    const lineHeightPx = Math.round(fontPx * 1.15)
    const blockH = lines.length === 1 ? lineHeightPx : (lines.length - 1) * lineStep + lineHeightPx

    const boxW = blockW + 2 * padX
    const boxH = blockH + 2 * padY
    const { x: boxX, y: boxY } = computeAnchorPosition(
      canvasW,
      canvasH,
      boxW,
      boxH,
      layer.anchor,
      layer.offset_x_pct,
      layer.offset_y_pct,
    )

    ctx.save()

    // 1. Rounded semi-transparent background pill
    if (layer.bg_enabled && layer.bg_opacity > 0.001) {
      drawRoundedRectPath(ctx, boxX, boxY, boxW, boxH, radiusPx)
      ctx.fillStyle = hexToRgba(layer.bg_color, layer.bg_opacity * layer.opacity)
      ctx.fill()
    }

    // 2. Text with optional drop shadow + stroke
    ctx.font = `${fontWeight} ${fontPx}px ${familyChain}`
    ctx.textBaseline = 'top'
    ctx.textAlign = 'left'
    ctx.lineJoin = 'round'
    ctx.miterLimit = 2

    const textOriginX = boxX + padX
    const textOriginY = boxY + padY + Math.round((lineHeightPx - fontPx) * 0.4)

    const drawLines = () => {
      lines.forEach((line, idx) => {
        if (!line) return
        const lw = lineWidths[idx]
        let lx = textOriginX
        if (layer.align === 'center') lx = textOriginX + Math.floor((blockW - lw) / 2)
        else if (layer.align === 'right') lx = textOriginX + (blockW - lw)
        lx += strokePx
        const ly = textOriginY + idx * lineStep
        if (strokePx > 0) {
          ctx.lineWidth = strokePx * 2
          ctx.strokeStyle = layer.stroke_color
          ctx.strokeText(line, lx, ly)
        }
        ctx.fillStyle = layer.color
        ctx.fillText(line, lx, ly)
      })
    }

    ctx.globalAlpha = clamp(layer.opacity, 0, 1)
    if (layer.shadow_enabled && layer.shadow_opacity > 0.001) {
      ctx.shadowColor = hexToRgba(layer.shadow_color, layer.shadow_opacity * layer.opacity)
      ctx.shadowOffsetX = Math.round((shortEdge * layer.shadow_offset_x_pct) / 100)
      ctx.shadowOffsetY = Math.round((shortEdge * layer.shadow_offset_y_pct) / 100)
      ctx.shadowBlur = Math.max(0, (shortEdge * layer.shadow_blur_pct) / 100 * 2)
    }
    drawLines()
    ctx.restore()

    hitBoxes.push({
      kind: 'text',
      id: layer.id,
      x: boxX,
      y: boxY,
      w: boxW,
      h: boxH,
      anchor: layer.anchor,
    })
  }
}

function drawSafeGuides(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  activeBox: CanvasHitBox | null,
  renderScale: number,
): void {
  const px = 1 / Math.max(0.2, renderScale)
  ctx.save()

  // 5% outer safe margin
  const mx = Math.round(w * 0.05)
  const my = Math.round(h * 0.05)
  ctx.strokeStyle = 'rgba(244, 101, 50, 0.52)'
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

  if (activeBox) {
    ctx.setLineDash([])
    ctx.strokeStyle = '#f46532'
    ctx.lineWidth = 1.6 * px
    ctx.strokeRect(activeBox.x, activeBox.y, activeBox.w, activeBox.h)
  }

  ctx.restore()
}

export interface RenderPreviewOptions {
  canvas: HTMLCanvasElement
  source: HTMLImageElement
  recipe: StudioRecipe
  logoImages: Map<string, HTMLImageElement>
  fonts: StudioFontInfo[]
  defaultFontId?: string
  showGuides?: boolean
  showOriginal?: boolean
  activeLayer?: { kind: 'watermark' | 'text'; id: string } | null
  maxRenderEdge?: number
}

export interface RenderPreviewResult {
  placement: ImagePlacement
  hitBoxes: CanvasHitBox[]
  renderScale: number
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
    activeLayer = null,
    maxRenderEdge = 1600,
  } = options

  const srcW = source.naturalWidth || 1
  const srcH = source.naturalHeight || 1

  if (showOriginal) {
    const scale = Math.min(1, maxRenderEdge / Math.max(srcW, srcH))
    const rw = Math.max(1, Math.round(srcW * scale))
    const rh = Math.max(1, Math.round(srcH * scale))
    if (canvas.width !== rw) canvas.width = rw
    if (canvas.height !== rh) canvas.height = rh
    const ctx = canvas.getContext('2d')
    if (ctx) {
      ctx.setTransform(scale, 0, 0, scale, 0, 0)
      drawCheckerboard(ctx, srcW, srcH)
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(source, 0, 0, srcW, srcH)
    }
    return {
      placement: {
        transformedW: srcW,
        transformedH: srcH,
        canvasW: srcW,
        canvasH: srcH,
        mode: 'direct',
        scaledW: srcW,
        scaledH: srcH,
        drawX: 0,
        drawY: 0,
        cropLeft: 0,
        cropTop: 0,
        slackX: 0,
        slackY: 0,
      },
      hitBoxes: [],
      renderScale: scale,
    }
  }

  const placement = computeImagePlacement(srcW, srcH, recipe.resize_crop)
  const { canvasW, canvasH } = placement
  const renderScale = Math.min(1, maxRenderEdge / Math.max(canvasW, canvasH))
  const pixelW = Math.max(1, Math.round(canvasW * renderScale))
  const pixelH = Math.max(1, Math.round(canvasH * renderScale))

  if (canvas.width !== pixelW) canvas.width = pixelW
  if (canvas.height !== pixelH) canvas.height = pixelH

  const ctx = canvas.getContext('2d')
  const hitBoxes: CanvasHitBox[] = []
  if (!ctx) return { placement, hitBoxes, renderScale }

  ctx.setTransform(renderScale, 0, 0, renderScale, 0, 0)
  ctx.clearRect(0, 0, canvasW, canvasH)

  // Background fill / transparency checkerboard
  const bg = recipe.resize_crop.background_color
  if (bg === 'transparent' || recipe.compression.output_format === 'png') {
    drawCheckerboard(ctx, canvasW, canvasH)
  }
  if (bg !== 'transparent') {
    ctx.fillStyle = bg
    ctx.fillRect(0, 0, canvasW, canvasH)
  }

  // Stage 1: Geometry + Source photo
  drawTransformedSource(ctx, source, placement, recipe.resize_crop)

  // Stage 2: Watermarks
  drawWatermarkLayers(ctx, canvasW, canvasH, recipe.watermarks, logoImages, hitBoxes)

  // Stage 3: Typography
  const fontById = new Map<string, StudioFontInfo>()
  for (const f of fonts) fontById.set(f.id, f)
  const fallbackFont = (defaultFontId ? fontById.get(defaultFontId) : undefined) || fonts[0]
  drawTextLayers(ctx, canvasW, canvasH, recipe.texts, fontById, fallbackFont, hitBoxes)

  // Stage 4: Optional safe guides + active layer selection outline
  const activeBox = activeLayer
    ? hitBoxes.find((b) => b.kind === activeLayer.kind && b.id === activeLayer.id) || null
    : null

  if (showGuides) {
    drawSafeGuides(ctx, canvasW, canvasH, activeBox, renderScale)
  } else if (activeBox) {
    const px = 1 / Math.max(0.2, renderScale)
    ctx.save()
    ctx.strokeStyle = 'rgba(244, 101, 50, 0.85)'
    ctx.lineWidth = 1.5 * px
    ctx.setLineDash([5 * px, 3 * px])
    ctx.strokeRect(activeBox.x, activeBox.y, activeBox.w, activeBox.h)
    ctx.restore()
  }

  return { placement, hitBoxes, renderScale }
}

/** Hit-test top-most draggable element at logical canvas point `(px, py)`. */
export function hitTestCanvas(hitBoxes: CanvasHitBox[], px: number, py: number): CanvasHitBox | null {
  for (let i = hitBoxes.length - 1; i >= 0; i -= 1) {
    const box = hitBoxes[i]
    if (px >= box.x && px <= box.x + box.w && py >= box.y && py <= box.y + box.h) {
      return box
    }
  }
  return null
}
