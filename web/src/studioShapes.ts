import {
  computeAnchorPosition, computeRotatedBounds, inverseAnchorOffset, roundPx, studioFontFamilyName,
  type CanvasHitBox, type StudioFontInfo,
} from './studioCanvas'
import { clamp, round2, type AnchorPoint } from './studioRecipe'

export const MAX_SHAPES = 24
export const MAX_FREEHAND_POINTS = 256
export const shapePresets = {
  line: {
    line_solid: '实线', line_dashed: '虚线', line_dotted: '点线',
    arrow_end: '单向箭头', arrow_both: '双向箭头', arrow_open: '开放箭头',
  },
  shape: {
    rect: '矩形', rounded_rect: '圆角矩形', pill: '胶囊形', circle: '圆形', triangle: '三角形',
    pentagon: '五边形', hexagon: '六边形', diamond: '菱形', star: '五角星', bubble: '对话气泡',
  },
  callout: { dimension_bar: '尺寸标注', dimension_arrow: '箭头标注', leader_line: '引出标注' },
  freehand: {
    brush_solid: '实线笔', brush_marker: '粗马克笔', brush_dashed: '虚线笔',
    brush_highlighter: '荧光笔', brush_dotted: '圆点笔', brush_arrow: '曲线箭头',
  },
}
export type ShapeCategory = keyof typeof shapePresets
export type ShapeVariant = { [K in ShapeCategory]: keyof typeof shapePresets[K] }[ShapeCategory]
export type ShapeFillMode = 'solid' | 'gradient' | 'none' | 'cutout'
export type ShapeStrokeStyle = 'solid' | 'dashed' | 'dotted'
export type LineCapStyle = 'none' | 'arrow' | 'open_arrow' | 'dot' | 'bar'
export type ShapePoint = [number, number]
export interface ShapeGradient { start_color: string; end_color: string; angle_deg: number }
export interface ShapeLayer {
  id: string
  z_index?: number
  locked?: boolean
  enabled: boolean
  category: ShapeCategory
  variant: ShapeVariant
  anchor: AnchorPoint
  offset_x_pct: number
  offset_y_pct: number
  width_pct: number
  height_pct: number
  lock_aspect?: boolean
  rotation: number
  flip_x?: boolean
  flip_y?: boolean
  fill_mode: ShapeFillMode
  fill_color: string
  fill_gradient?: ShapeGradient
  opacity: number
  corner_radius_pct: number
  corner_radii_pct?: [number, number, number, number] | null
  stroke_enabled: boolean
  stroke_color: string
  stroke_width_pct: number
  stroke_style: ShapeStrokeStyle
  start_cap?: LineCapStyle
  end_cap?: LineCapStyle
  shadow_enabled: boolean
  shadow_color: string
  shadow_opacity: number
  shadow_blur_pct: number
  shadow_offset_x_pct: number
  shadow_offset_y_pct: number
  callout_text?: string
  callout_font_id?: string
  callout_font_size_pct?: number
  callout_text_color?: string
  points?: ShapePoint[]
}

export const defaultGradient: ShapeGradient = { start_color: '#FFE773', end_color: '#FF6038', angle_deg: 45 }
const names = { ...shapePresets.line, ...shapePresets.shape, ...shapePresets.callout, ...shapePresets.freehand }

export function shapeName(layer: ShapeLayer) {
  const suffix = layer.fill_mode === 'cutout' ? '（透明挖空）'
    : layer.fill_mode === 'solid' && layer.fill_color.toUpperCase() === '#00FF00' ? '（绿幕）' : ''
  return names[layer.variant] + suffix
}

export function createDefaultShape(variant: ShapeVariant = 'rect', patch: Partial<ShapeLayer> = {}): ShapeLayer {
  const category = (Object.keys(shapePresets) as ShapeCategory[]).find(k => variant in shapePresets[k])!
  const highlight = variant === 'brush_highlighter'
  const pair = variant === 'arrow_both' || variant === 'dimension_arrow'
  const bar = variant === 'dimension_bar'
  const leader = variant === 'leader_line'
  return {
    id: patch.id ?? crypto.randomUUID(), z_index: 500, locked: false, enabled: true, category, variant,
    anchor: 'center', offset_x_pct: 0, offset_y_pct: 0, width_pct: 36, height_pct: 25, lock_aspect: false,
    rotation: 0, flip_x: false, flip_y: false,
    fill_mode: category === 'shape' ? 'solid' : 'none', fill_color: '#00FF00', fill_gradient: { ...defaultGradient },
    opacity: highlight ? .45 : 1, corner_radius_pct: variant === 'rounded_rect' ? 18 : 0, corner_radii_pct: null,
    stroke_enabled: category !== 'shape', stroke_color: highlight ? '#FFE238' : '#21283B',
    stroke_width_pct: highlight ? 3 : variant === 'brush_marker' ? 2 : .6,
    stroke_style: variant.endsWith('_dashed') ? 'dashed' : variant.endsWith('_dotted') ? 'dotted' : 'solid',
    start_cap: pair ? 'arrow' : bar ? 'bar' : leader ? 'dot' : 'none',
    end_cap: pair || variant === 'arrow_end' || variant === 'brush_arrow' ? 'arrow'
      : bar ? 'bar' : variant === 'arrow_open' ? 'open_arrow' : 'none',
    shadow_enabled: false, shadow_color: '#000000', shadow_opacity: .35, shadow_blur_pct: 1,
    shadow_offset_x_pct: 0, shadow_offset_y_pct: 1,
    ...(category === 'callout' && { callout_text: leader ? '标注说明' : '50 cm',
      callout_font_id: '', callout_font_size_pct: 4, callout_text_color: '#21283B' }),
    ...(category === 'freehand' && { points: [[0, .5], [1, .5]] as ShapePoint[] }),
    ...patch,
  }
}

export function shapeBox(layer: ShapeLayer, width: number, height: number): CanvasHitBox {
  const { anchor, rotation, id, locked } = layer
  const w = Math.max(1, roundPx(width * layer.width_pct / 100))
  const h = Math.max(1, roundPx(height * layer.height_pct / 100))
  const { x, y } = computeAnchorPosition(width, height, w, h, anchor, layer.offset_x_pct, layer.offset_y_pct)
  const bounds = computeRotatedBounds(w, h, rotation)
  const dx = (w - bounds.width) / 2, dy = (h - bounds.height) / 2
  return { kind: 'shape', id, locked, anchor, rotation, x, y, w, h,
    overflow: x + dx < 0 || y + dy < 0 || x + w - dx > width || y + h - dy > height }
}

export type ShapeAlignment = 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom'
export function alignShape(layer: ShapeLayer, width: number, height: number, side: ShapeAlignment) {
  const { w, h, x, y, rotation } = shapeBox(layer, width, height)
  const bounds = computeRotatedBounds(w, h, rotation ?? 0)
  const cx = (width - w) / 2, cy = (height - h) / 2
  const dx = (width - bounds.width) / 2, dy = (height - bounds.height) / 2
  const nextX = side === 'left' ? cx - dx : side === 'right' ? cx + dx : side === 'center' ? cx : x
  const nextY = side === 'top' ? cy - dy : side === 'bottom' ? cy + dy : side === 'middle' ? cy : y
  return inverseAnchorOffset(width, height, w, h, layer.anchor, nextX, nextY)
}

// Budgeted Ramer–Douglas–Peucker. Split the least accurate segment first so
// densely sampled strokes never collapse to a straight line at the point limit.
function simplify(points: ShapePoint[], tolerance: number) {
  const last = points.length - 1
  const keep = new Uint8Array(points.length)
  keep[0] = keep[last] = 1
  const pending: { start: number; end: number; best: number; error: number }[] = []
  function measure(start: number, end: number) {
    const [ax, ay] = points[start], [bx, by] = points[end]
    const vx = bx - ax, vy = by - ay
    const length2 = vx * vx + vy * vy
    let max = tolerance * tolerance, best = -1
    for (let i = start + 1; i < end; i++) {
      const dx = points[i][0] - ax, dy = points[i][1] - ay
      const t = length2 ? clamp((dx * vx + dy * vy) / length2, 0, 1) : 0
      const dist = (dx - t * vx) ** 2 + (dy - t * vy) ** 2
      if (dist > max) { max = dist; best = i }
    }
    if (best >= 0) pending.push({ start, end, best, error: max })
  }
  measure(0, last)
  for (let count = 2; pending.length && count < MAX_FREEHAND_POINTS; count++) {
    let next = 0
    for (let j = 1; j < pending.length; j++) if (pending[j].error > pending[next].error) next = j
    const [{ start, end, best }] = pending.splice(next, 1)
    keep[best] = 1
    measure(start, best)
    measure(best, end)
  }
  return points.filter((_, i) => keep[i])
}

export function finishFreehand(brush: ShapeLayer, points: ShapePoint[], width: number, height: number): ShapeLayer | null {
  if (width <= 0 || height <= 0) return null
  const path: ShapePoint[] = []
  let left = width, top = height, right = 0, bottom = 0
  for (const [px, py] of points) {
    if (!Number.isFinite(px) || !Number.isFinite(py)) continue
    const x = clamp(px, 0, width), y = clamp(py, 0, height)
    const last = path[path.length - 1]
    if (last && last[0] === x && last[1] === y) continue
    left = Math.min(left, x); right = Math.max(right, x)
    top = Math.min(top, y); bottom = Math.max(bottom, y)
    path.push([x, y])
  }
  if (path.length < 2) return null
  const reduced = simplify(path, Math.max(.45, Math.min(width, height) / 1400))
  // Pad a horizontal/vertical stroke around its true centre instead of stretching it.
  const w = Math.min(width, Math.max(Math.ceil(width / 100), Math.ceil(right) - Math.floor(left)))
  const h = Math.min(height, Math.max(Math.ceil(height / 100), Math.ceil(bottom) - Math.floor(top)))
  const x = clamp(Math.floor((left + right - w) / 2 + .5), 0, width - w)
  const y = clamp(Math.floor((top + bottom - h) / 2 + .5), 0, height - h)
  const norm = (n: number) => Math.round(clamp(n, 0, 1) * 1e6) / 1e6
  return { ...brush, id: crypto.randomUUID(), anchor: 'center', width_pct: round2(w * 100 / width),
    height_pct: round2(h * 100 / height), ...inverseAnchorOffset(width, height, w, h, 'center', x, y),
    points: reduced.map(([px, py]) => [norm((px - x) / w), norm((py - y) / h)]) }
}

// SVG and Path2D share one silhouette, including independently rounded corners.
export function silhouette(layer: ShapeLayer, w: number, h: number) {
  const { variant } = layer
  const short = Math.min(w, h)
  if (variant === 'circle') {
    const a = w / 2, b = h / 2
    return `M0 ${b} A${a} ${b} 0 1 0 ${w} ${b} A${a} ${b} 0 1 0 0 ${b}Z`
  }
  if (variant === 'triangle') return `M${w / 2} 0 L${w} ${h} H0Z`
  if (variant === 'diamond') return `M${w / 2} 0 L${w} ${h / 2} L${w / 2} ${h} L0 ${h / 2}Z`
  if (variant === 'pentagon' || variant === 'hexagon' || variant === 'star') {
    const n = variant === 'star' ? 10 : variant === 'pentagon' ? 5 : 6
    return Array.from({ length: n }, (_, i) => {
      const t = Math.PI * 2 * i / n
      const r = n === 10 && i % 2 === 1 ? .45 : 1
      return (i ? 'L' : 'M') + w * (1 + r * Math.sin(t)) / 2 + ' ' + h * (1 - r * Math.cos(t)) / 2
    }).join(' ') + 'Z'
  }
  const bubble = variant === 'bubble'
  const bottom = bubble ? .8 * h : h
  const [tl, tr, br, bl] = [0, 1, 2, 3].map(i => {
    if (variant === 'pill') return short / 2
    if (bubble) return short * .14
    return short * (layer.corner_radii_pct?.[i] ?? layer.corner_radius_pct) / 100
  })
  const corner = (r: number, x: number, y: number) => r ? ` A${r} ${r} 0 0 1 ${x} ${y}` : ''
  const tail = bubble ? ` H${.48 * w} L${.18 * w} ${h} L${.22 * w} ${bottom}` : ''
  return `M${tl} 0 H${w - tr}` + corner(tr, w, tr) + ' V' + (bottom - br) + corner(br, w - br, bottom)
    + tail + ' H' + bl + corner(bl, 0, bottom - bl) + ' V' + tl + corner(tl, tl, 0) + 'Z'
}

export function gradientEnds(w: number, h: number, angle: number) {
  const theta = angle * Math.PI / 180, dx = Math.cos(theta), dy = Math.sin(theta)
  const radius = (Math.abs(w * dx) + Math.abs(h * dy)) / 2
  return [w / 2 - radius * dx, h / 2 - radius * dy, w / 2 + radius * dx, h / 2 + radius * dy] as const
}

function ink(ctx: CanvasRenderingContext2D, layer: ShapeLayer, sw: number) {
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.lineWidth = sw
  ctx.strokeStyle = ctx.fillStyle = layer.stroke_color
  ctx.setLineDash(layer.stroke_style === 'dotted' ? [0, 2.5 * sw] : layer.stroke_style === 'dashed' ? [4 * sw, 3 * sw] : [])
}

function cap(ctx: CanvasRenderingContext2D, style: LineCapStyle | undefined, p: ShapePoint, from: ShapePoint) {
  if (!style || style === 'none') return
  const s = ctx.lineWidth
  ctx.save()
  ctx.translate(...p)
  ctx.rotate(Math.atan2(p[1] - from[1], p[0] - from[0]))
  ctx.setLineDash([])
  ctx.beginPath()
  if (style === 'dot') ctx.arc(0, 0, 1.5 * s, 0, 2 * Math.PI)
  else if (style === 'bar') { ctx.moveTo(0, -2.5 * s); ctx.lineTo(0, 2.5 * s) }
  else {
    ctx.moveTo(-3.5 * s, -1.75 * s)
    ctx.lineTo(0, 0)
    ctx.lineTo(-3.5 * s, 1.75 * s)
  }
  if (style === 'arrow' || style === 'dot') ctx.fill()
  else ctx.stroke()
  ctx.restore()
}

function stroke(ctx: CanvasRenderingContext2D, layer: ShapeLayer, points: ShapePoint[]) {
  const last = points.length - 1
  if (last < 1) return
  ctx.beginPath()
  ctx.moveTo(...points[0])
  for (let i = 1; i < last; i++) {
    const [x, y] = points[i], [nx, ny] = points[i + 1]
    if (layer.category === 'freehand') ctx.quadraticCurveTo(x, y, (x + nx) / 2, (y + ny) / 2)
    else ctx.lineTo(x, y)
  }
  ctx.lineTo(...points[last])
  ctx.stroke()
  cap(ctx, layer.start_cap, points[0], points[1])
  cap(ctx, layer.end_cap, points[last], points[last - 1])
}

// The pointer overlay and the committed vector follow the same quadratic path.
export function drawFreehandDraft(ctx: CanvasRenderingContext2D, width: number, height: number,
  brush: ShapeLayer, points: ShapePoint[]) {
  if (!points.length) return
  ctx.save()
  ctx.globalAlpha = brush.opacity
  const sw = Math.max(1, Math.min(width, height) * brush.stroke_width_pct / 100)
  ink(ctx, brush, sw)
  if (points.length === 1) {
    ctx.beginPath()
    ctx.arc(...points[0], sw / 2, 0, Math.PI * 2)
    ctx.fill()
  } else stroke(ctx, brush, points)
  ctx.restore()
}

function callout(ctx: CanvasRenderingContext2D, layer: ShapeLayer, w: number, h: number, short: number, font?: StudioFontInfo) {
  const text = (layer.callout_text ?? '').replace(/\r\n|[\r\n]/g, ' ')
  const leader = layer.variant === 'leader_line'
  const fontFace = font ? '"' + studioFontFamilyName(font.id) + '", ' : ''
  const setFont = (px: number) => {
    ctx.font = (font?.weight || 400) + ' ' + px + 'px ' + fontFace + '"Noto Sans SC", sans-serif'
  }
  let size = Math.max(1, roundPx(short * (layer.callout_font_size_pct ?? 4) / 100))
  setFont(size)
  const max = w * .7
  const measured = ctx.measureText(text).width
  if (measured > max) {
    size = Math.max(1, Math.floor(size * max / measured))
    setFont(size)
  }
  if (leader) stroke(ctx, layer, [[0, h], [w * .25, h * .3], [w, h * .3]])
  else {
    const extra = text ? Math.min(w, ctx.measureText(text).width + .6 * size) / 2 : 0
    const left: ShapePoint = [0, h / 2], right: ShapePoint = [w, h / 2]
    ctx.beginPath()
    ctx.moveTo(...left); ctx.lineTo(w / 2 - extra, h / 2)
    ctx.moveTo(w / 2 + extra, h / 2); ctx.lineTo(...right)
    ctx.stroke()
    cap(ctx, layer.start_cap, left, right)
    cap(ctx, layer.end_cap, right, left)
  }
  ctx.fillStyle = layer.callout_text_color ?? layer.stroke_color
  ctx.textAlign = 'center'
  ctx.textBaseline = 'alphabetic'
  const label = ctx.measureText(text)
  const cx = leader ? w * .28 + Math.min(label.width, max) / 2 : w / 2
  const cy = leader ? h * .3 - size * .65 : h / 2
  ctx.fillText(text, cx, cy + (label.actualBoundingBoxAscent - label.actualBoundingBoxDescent) / 2, max)
}

let scratch: HTMLCanvasElement | undefined

// Reuse a single bounded surface when strokes, arrowheads or callout text must
// take opacity or shadow as a group. Ordinary opaque layers render directly.
function drawGroup(ctx: CanvasRenderingContext2D, layer: ShapeLayer, w: number, h: number, margin: number,
  paint: (surface: CanvasRenderingContext2D) => void) {
  if (layer.opacity === 1 && !layer.shadow_enabled) { paint(ctx); return }
  const ww = w + 2 * margin, hh = h + 2 * margin
  const m = ctx.getTransform()
  const scale = Math.min(2, 2 * Math.hypot(m.a, m.b), 2048 / Math.max(ww, hh))
  const canvas = scratch ??= document.createElement('canvas')
  const pw = Math.max(1, Math.ceil(ww * scale)), ph = Math.max(1, Math.ceil(hh * scale))
  if (canvas.width !== pw) canvas.width = pw
  if (canvas.height !== ph) canvas.height = ph
  const local = canvas.getContext('2d')
  if (!local) { paint(ctx); return }
  local.clearRect(0, 0, pw, ph)
  local.save()
  local.scale(pw / ww, ph / hh)
  local.translate(margin, margin)
  paint(local)
  local.restore()
  ctx.drawImage(canvas, -margin, -margin, ww, hh)
}

export function drawShapeLayer(ctx: CanvasRenderingContext2D, width: number, height: number, layer: ShapeLayer,
  fonts: Map<string, StudioFontInfo>, fallbackFont: StudioFontInfo | undefined, hitBoxes: CanvasHitBox[]) {
  if (!layer.enabled || layer.opacity <= 0) return
  const box = shapeBox(layer, width, height)
  const { x, y, w, h } = box
  const short = Math.min(width, height)
  const sw = Math.max(1, short * layer.stroke_width_pct / 100)
  const path = layer.category === 'shape' ? new Path2D(silhouette(layer, w, h)) : null
  const cutout = path && layer.fill_mode === 'cutout'
  ctx.save()
  ctx.translate(x + w / 2, y + h / 2)
  ctx.rotate(layer.rotation * Math.PI / 180)
  ctx.scale(layer.flip_x ? -1 : 1, layer.flip_y ? -1 : 1)
  ctx.translate(-w / 2, -h / 2)
  ctx.globalAlpha = layer.opacity
  if (layer.shadow_enabled && layer.shadow_opacity > 0) {
    const m = ctx.getTransform(), scale = Math.hypot(m.a, m.b)
    ctx.shadowColor = layer.shadow_color + Math.round(255 * layer.shadow_opacity).toString(16).padStart(2, '0')
    ctx.shadowBlur = 2 * short * layer.shadow_blur_pct / 100 * scale
    ctx.shadowOffsetX = roundPx(width * layer.shadow_offset_x_pct / 100) * scale
    ctx.shadowOffsetY = roundPx(height * layer.shadow_offset_y_pct / 100) * scale
    if (cutout) {
      // Offset the source beyond the viewport to cast only the silhouette's
      // shadow. Painting the source itself would contaminate partial cutouts.
      const shift = ctx.canvas.width + Math.abs(m.e) + Math.hypot(w, h) * scale + 2
      ctx.setTransform(m.a, m.b, m.c, m.d, m.e - shift, m.f)
      ctx.shadowOffsetX += shift
      ctx.fillStyle = '#000'
      ctx.fill(path)
      ctx.setTransform(m)
      ctx.shadowColor = 'transparent'
    }
  }
  if (cutout) {
    ctx.globalCompositeOperation = 'destination-out'
    ctx.fillStyle = '#000'
    ctx.fill(path)
    ctx.globalCompositeOperation = 'source-over'
    if (layer.stroke_enabled) { ink(ctx, layer, sw); ctx.stroke(path) }
  } else {
    const labelRoom = layer.category === 'callout' ? short * (layer.callout_font_size_pct ?? 4) * .013 : 0
    const margin = 2 + Math.max(sw * (path ? .5 : 4), labelRoom)
    drawGroup(ctx, layer, w, h, margin, surface => {
      ink(surface, layer, sw)
      if (path) {
        if (layer.fill_mode === 'gradient') {
          const colors = layer.fill_gradient ?? defaultGradient
          const gradient = surface.createLinearGradient(...gradientEnds(w, h, colors.angle_deg))
          gradient.addColorStop(0, colors.start_color)
          gradient.addColorStop(1, colors.end_color)
          surface.fillStyle = gradient
        } else surface.fillStyle = layer.fill_color
        if (layer.fill_mode !== 'none') surface.fill(path)
        if (layer.stroke_enabled) surface.stroke(path)
      } else if (layer.category === 'callout') {
        callout(surface, layer, w, h, short, fonts.get(layer.callout_font_id || '') ?? fallbackFont)
      } else if (layer.category === 'freehand') {
        stroke(surface, layer, (layer.points ?? []).map(([u, v]) => [u * w, v * h]))
      } else stroke(surface, layer, [[0, h / 2], [w, h / 2]])
    })
  }
  ctx.restore()
  hitBoxes.push(box)
}
