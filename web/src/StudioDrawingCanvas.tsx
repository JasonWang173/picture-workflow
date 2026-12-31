import { useEffect, useRef, useState, type PointerEvent } from 'react'
import { StudioDrawPanel } from './StudioDrawPanel'
import { clamp, nextLayerZ, type StudioRecipe } from './studioRecipe'
import { drawFreehandDraft, finishFreehand, type ShapeLayer, type ShapePoint } from './studioShapes'

// The draft lives above the actual preview. Only a finished path enters the recipe and undo stack.
function FreehandSurface({ width, height, brush, commit }: {
  width: number; height: number; brush: ShapeLayer; commit: (layer: ShapeLayer) => void
}) {
  const path = useRef<{ id: number; points: ShapePoint[]; frame?: number } | null>(null)
  function reset(canvas?: HTMLCanvasElement) {
    if (path.current?.frame !== undefined) cancelAnimationFrame(path.current.frame)
    path.current = null
    if (canvas) canvas.getContext('2d')?.clearRect(0, 0, width, height)
  }
  useEffect(() => () => reset(), [])
  function sample(event: PointerEvent<HTMLCanvasElement>) {
    const current = path.current
    if (current?.id !== event.pointerId) return
    const canvas = event.currentTarget
    const bounds = canvas.getBoundingClientRect()
    if (!bounds.width || !bounds.height) return
    const events = event.nativeEvent.getCoalescedEvents?.() ?? []
    const { points } = current
    for (const point of events.length ? events : [event]) {
      const x = clamp((point.clientX - bounds.left) * width / bounds.width, 0, width)
      const y = clamp((point.clientY - bounds.top) * height / bounds.height, 0, height)
      const last = points[points.length - 1]
      if (last && Math.hypot(x - last[0], y - last[1]) < .35) continue
      // Bound even a very long pen gesture before the final RDP simplification.
      if (points.length >= 4096) {
        for (let i = 0; i < 2048; i++) points[i] = points[2 * i]
        points.length = 2048
      }
      points.push([x, y])
    }
    if (current.frame !== undefined) return
    current.frame = requestAnimationFrame(() => {
      current.frame = undefined
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.clearRect(0, 0, width, height)
      drawFreehandDraft(ctx, width, height, brush, points)
    })
  }
  function start(e: PointerEvent<HTMLCanvasElement>) {
    if (!e.isPrimary || e.button !== 0 || path.current) return
    e.preventDefault()
    const canvas = e.currentTarget
    canvas.focus({ preventScroll: true })
    canvas.setPointerCapture(e.pointerId)
    const scale = Math.min(1, 1600 / Math.max(width, height))
    canvas.width = Math.max(1, Math.round(width * scale))
    canvas.height = Math.max(1, Math.round(height * scale))
    canvas.getContext('2d')?.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0)
    path.current = { id: e.pointerId, points: [] }
    sample(e)
  }
  function end(e: PointerEvent<HTMLCanvasElement>) {
    if (path.current?.id !== e.pointerId) return
    const { points } = path.current
    if (e.type === 'pointerup') sample(e)
    reset(e.currentTarget)
    if (e.type !== 'pointerup') return
    const layer = finishFreehand(brush, points, width, height)
    if (layer) commit(layer)
  }
  return <canvas className="studio-freehand" tabIndex={-1} aria-label="自由绘制画布" onPointerDown={start}
    onPointerMove={sample} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end} />
}

interface DrawingOptions {
  active: boolean
  target?: string
  recipe: StudioRecipe
  width: number
  height: number
  canAdd: boolean
  select: (id: string | null) => void
  insert: (shape: ShapeLayer) => void
}

export function useStudioDrawing({ active, target, recipe, width, height, canAdd, select, insert }: DrawingOptions) {
  const [brush, setBrush] = useState<ShapeLayer | null>(null)
  const lastStroke = useRef<string | null>(null)
  useEffect(() => {
    setBrush(null)
    lastStroke.current = null
  }, [target, active])
  function choose(next: ShapeLayer | null) {
    setBrush(next)
    if (next) select(null)
    else if (lastStroke.current && recipe.shapes.some(s => s.id === lastStroke.current)) select(lastStroke.current)
    if (!next) lastStroke.current = null
  }
  useEffect(() => {
    if (!active || !brush) return
    function stop(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing || document.querySelector('dialog[open]')) return
      event.preventDefault()
      choose(null)
    }
    window.addEventListener('keydown', stop, true)
    return () => window.removeEventListener('keydown', stop, true)
  })
  function add(layer: ShapeLayer) {
    if (!canAdd) return
    insert({ ...layer, z_index: Math.max(500, nextLayerZ(recipe)) })
    if (layer.category === 'freehand' && brush) lastStroke.current = layer.id
    else select(layer.id)
  }
  function duplicate(layer: ShapeLayer) {
    const offset = layer.offset_y_pct
    add({ ...structuredClone(layer), id: crypto.randomUUID(), enabled: true, locked: false,
      offset_y_pct: offset + (offset > 0 ? -5 : 5) })
  }
  return {
    duplicate,
    panel: <StudioDrawPanel width={width} height={height} brush={brush} setBrush={choose} add={add} disabled={!canAdd} />,
    overlay: active && brush && canAdd && target ? <FreehandSurface key={target + brush.id + width + 'x' + height}
      width={width} height={height} brush={brush} commit={add} /> : null,
    hint: active && brush && <div className="studio-pen-hint" role="status">
      <span>{!canAdd ? '已达 24 个图形上限' : target ? '正在自由绘制 · 拖动即可画线' : '请先导入图片'}</span>
      <button type="button" onClick={() => choose(null)}>完成绘制 <kbd>Esc</kbd></button>
    </div>,
  }
}
