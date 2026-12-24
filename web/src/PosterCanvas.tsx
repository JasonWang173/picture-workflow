import { memo, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { Minus, Plus, RotateCw, Scan } from 'lucide-react'
import {
  hitTestCanvas, inverseAnchorOffset, renderStudioPreviewCanvas, snapLayer,
  type CanvasHitBox, type StudioFontInfo,
} from './studioCanvas'
import { clamp, type TextLayer, type WatermarkLayer } from './studioRecipe'
import { pageToStudioRecipe, type PosterPage } from './posterDesigner.ts'

export interface PosterResources {
  logoImages: Map<string, HTMLImageElement>
  fonts: StudioFontInfo[]
  defaultFontId: string
}

export const PosterThumbnail = memo(function PosterThumbnail({ page, resources }: {
  page: PosterPage; resources: PosterResources
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    renderStudioPreviewCanvas({ canvas: ref.current!, source: null, blankCanvas: page,
      recipe: pageToStudioRecipe(page), ...resources, maxRenderEdge: 280 })
  }, [page, resources])
  return <canvas className={page.background === 'transparent' ? 'poster-checker' : ''} ref={ref} />
})

type Handle = 'nw' | 'ne' | 'sw' | 'se' | 'rotate'
type Drag = {
  pointer: number; box: CanvasHitBox; x: number; y: number; handle?: Handle; size: number; moved: boolean
}

export function PosterCanvas({ page, resources, selected, select, change, snap, actions, pageNumber, count }: {
  page: PosterPage; resources: PosterResources; selected: string | null; select: (id: string | null) => void
  change: (id: string, patch: Partial<TextLayer & WatermarkLayer>, merge: boolean) => void
  snap: boolean; actions: ReactNode; pageNumber: number; count: number
}) {
  const viewport = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [area, setArea] = useState({ width: 0, height: 0 })
  const [zoom, setZoom] = useState<number | null>(null)
  const [boxes, setBoxes] = useState<CanvasHitBox[]>([])
  const [guides, setGuides] = useState<{ x?: number; y?: number }>({})
  const drag = useRef<Drag | null>(null)
  const { width, height } = page
  const fit = Math.max(0.01, Math.min((area.width - 100) / width, (area.height - 84) / height))
  const scale = zoom ?? fit
  const edge = Math.min(4096, Math.max(1000, Math.ceil(Math.max(width, height) * scale * window.devicePixelRatio)))
  const box = boxes.find(b => b.id === selected)
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      setArea({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(viewport.current!)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    const target = canvas.current!
    return () => {
      const current = drag.current
      drag.current = null
      if (current && target.hasPointerCapture(current.pointer)) target.releasePointerCapture(current.pointer)
    }
  }, [])
  useLayoutEffect(() => {
    const result = renderStudioPreviewCanvas({ canvas: canvas.current!, source: null, blankCanvas: page,
      recipe: pageToStudioRecipe(page), ...resources, maxRenderEdge: edge })
    setBoxes(result.hitBoxes)
  }, [page, resources, edge])

  const point = (e: Pick<PointerEvent, 'clientX' | 'clientY'>) => {
    const rect = canvas.current!.getBoundingClientRect()
    return { x: (e.clientX - rect.left) * width / rect.width, y: (e.clientY - rect.top) * height / rect.height }
  }
  function start(e: PointerEvent, handle?: Handle) {
    if (!e.isPrimary || e.button !== 0 || drag.current) return
    const p = point(e)
    const hit = handle ? box : hitTestCanvas(boxes, p.x, p.y)
    select(hit?.id ?? null)
    if (!hit || hit.locked) return
    const layer = [...page.texts, ...page.watermarks].find(l => l.id === hit.id)!
    e.preventDefault()
    canvas.current!.focus({ preventScroll: true })
    canvas.current!.setPointerCapture(e.pointerId)
    drag.current = { pointer: e.pointerId, box: hit, ...p, handle, moved: false,
      size: 'scale_pct' in layer ? layer.scale_pct : layer.font_size_pct }
  }
  function move(e: PointerEvent) {
    const d = drag.current
    if (!d || d.pointer !== e.pointerId) return
    const p = point(e)
    const dx = p.x - d.x, dy = p.y - d.y
    if (!d.moved && Math.hypot(dx, dy) * scale < 1) return
    const { box: b, handle } = d
    const cx = b.x + b.w / 2, cy = b.y + b.h / 2
    const angle = b.rotation ?? 0
    let patch: Partial<TextLayer & WatermarkLayer>
    if (!handle) {
      const moving = { ...b, x: b.x + dx, y: b.y + dy }
      const aligned = snap && !e.altKey ? snapLayer(moving, boxes, width, height, 5 / scale) : { ...moving, guides: {} }
      setGuides(aligned.guides)
      patch = inverseAnchorOffset(width, height, b.w, b.h, b.anchor, aligned.x, aligned.y, angle)
    } else if (handle === 'rotate') {
      const delta = Math.atan2(p.y - cy, p.x - cx) - Math.atan2(d.y - cy, d.x - cx)
      const rotation = (Math.round(angle + delta * 180 / Math.PI) + 540) % 360 - 180
      patch = { rotation, ...inverseAnchorOffset(width, height, b.w, b.h, b.anchor, b.x, b.y, rotation) }
    } else {
      // Project the drag onto the rotated diagonal, keeping the opposite corner fixed.
      const rad = angle * Math.PI / 180
      const w = handle.endsWith('e') ? b.w : -b.w, h = handle.startsWith('s') ? b.h : -b.h
      const vx = Math.cos(rad) * w - Math.sin(rad) * h, vy = Math.sin(rad) * w + Math.cos(rad) * h
      const raw = d.size * (1 + (dx * vx + dy * vy) / (w * w + h * h))
      const size = b.kind === 'text' ? clamp(raw, 0.8, 30) : clamp(raw, 1, 100)
      const ratio = size / d.size
      patch = {
        ...(b.kind === 'text' ? { font_size_pct: size } : { scale_pct: size }),
        ...inverseAnchorOffset(width, height, b.w * ratio, b.h * ratio, b.anchor,
          cx + (vx * (ratio - 1) - b.w * ratio) / 2, cy + (vy * (ratio - 1) - b.h * ratio) / 2, angle),
      }
    }
    change(b.id, patch, d.moved)
    d.moved = true
  }
  function release(e: PointerEvent) {
    if (e.pointerId !== drag.current?.pointer) return
    drag.current = null
    setGuides({})
  }
  function magnify(factor: number) {
    setZoom(clamp(scale * factor, Math.min(fit, 0.05), Math.max(fit, 4)))
  }

  return <section className="poster-stage" aria-label="设计区">
    <div className="poster-viewport" ref={viewport} onPointerDown={e => {
      if (e.target === e.currentTarget || e.target === e.currentTarget.firstElementChild) select(null)
    }}>
      <div className="poster-space">
        <div className={'poster-canvas-frame' + (page.background === 'transparent' ? ' is-transparent poster-checker' : '')}
          style={{ width: width * scale, height: height * scale }}>
          <canvas ref={canvas} tabIndex={-1} aria-label={'海报画布 第 ' + pageNumber + ' 页'}
            onPointerDown={e => start(e)} onPointerMove={move} onPointerUp={release}
            onPointerCancel={release} onLostPointerCapture={release}
            onDoubleClick={e => {
              const p = point(e)
              if (hitTestCanvas(boxes, p.x, p.y)?.kind === 'text') {
                e.currentTarget.closest('.poster-designer')?.querySelector<HTMLTextAreaElement>('.studio-textarea')?.select()
              }
            }} />
          {guides.x !== undefined && <i className="studio-snap-x" style={{ left: guides.x * scale }} />}
          {guides.y !== undefined && <i className="studio-snap-y" style={{ top: guides.y * scale }} />}
          {box && !box.locked && <div className="studio-text-selection" style={{
            left: box.x * scale, top: box.y * scale, width: box.w * scale, height: box.h * scale,
            transform: 'rotate(' + (box.rotation ?? 0) + 'deg)',
          }}>
            {(['nw', 'ne', 'sw', 'se', 'rotate'] as const).map(handle => (
              <button type="button" className={'studio-handle ' + handle} key={handle}
                aria-label={handle === 'rotate' ? '旋转图层' : '缩放图层 ' + handle}
                onPointerDown={e => start(e, handle)}>{handle === 'rotate' && <RotateCw size={14} />}</button>
            ))}
          </div>}
          <div className="poster-page-actions">{actions}</div>
        </div>
      </div>
    </div>
    <footer className="poster-zoom">
      <span>第 {pageNumber} / {count} 页</span><span>{width} × {height} px</span>
      <button type="button" title="缩小" onClick={() => magnify(0.8)}><Minus size={15} /></button>
      <output>{Math.round(scale * 100)}%</output>
      <button type="button" title="放大" onClick={() => magnify(1.25)}><Plus size={15} /></button>
      <button type="button" onClick={() => setZoom(null)}><Scan size={15} />适应窗口</button>
    </footer>
  </section>
}
