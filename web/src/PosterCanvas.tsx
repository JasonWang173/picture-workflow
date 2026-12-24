import { memo, useCallback, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode, type RefObject } from 'react'
import { Minus, Plus, Scan } from 'lucide-react'
import {
  hitTestCanvas, inverseAnchorOffset, renderStudioPreviewCanvas, snapLayer,
  type CanvasHitBox, type StudioFontInfo,
} from './studioCanvas'
import { clamp, type TextLayer, type WatermarkLayer } from './studioRecipe'
import { StudioHandles } from './StudioHandles'
import { transformLayer, type LayerHandle, type Layer } from './studioTransform'
import { pageToStudioRecipe, type PosterPage } from './posterDesigner.ts'

export interface PosterResources {
  logoImages: Map<string, HTMLImageElement>
  fonts: StudioFontInfo[]
  defaultFontId: string
}

export const PosterThumbnail = memo(function PosterThumbnail({ page, resources, backdropImage }: {
  backdropImage?: HTMLImageElement
  page: PosterPage; resources: PosterResources
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    renderStudioPreviewCanvas({ canvas: ref.current!, source: null, blankCanvas: page, backdropImage,
      recipe: pageToStudioRecipe(page), ...resources, maxRenderEdge: 280 })
  }, [page, resources, backdropImage])
  return <canvas className={page.background === 'transparent' ? 'poster-checker' : ''} ref={ref} />
})

type Drag = {
  pointer: number; box: CanvasHitBox; x: number; y: number; handle?: LayerHandle; layer: Layer; moved: boolean
}

export function PosterCanvas({ page, resources, backdropImage, toggleBackdrop, selected, selectedBox, select, change, snap, actions, pageNumber, count }: {
  page: PosterPage; resources: PosterResources; selected: string | null; select: (id: string | null) => void
  change: (id: string, patch: Partial<TextLayer & WatermarkLayer>, merge: boolean) => void
  selectedBox: RefObject<CanvasHitBox | null>
  backdropImage?: HTMLImageElement; toggleBackdrop?: () => void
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
    selectedBox.current = box ?? null
    return () => { selectedBox.current = null }
  }, [box, selectedBox])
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
    const result = renderStudioPreviewCanvas({ canvas: canvas.current!, source: null, blankCanvas: page, backdropImage,
      recipe: pageToStudioRecipe(page), ...resources, maxRenderEdge: edge })
    setBoxes(result.hitBoxes)
  }, [page, resources, edge, backdropImage])

  const point = (e: Pick<PointerEvent, 'clientX' | 'clientY'>) => {
    const rect = canvas.current!.getBoundingClientRect()
    return { x: (e.clientX - rect.left) * width / rect.width, y: (e.clientY - rect.top) * height / rect.height }
  }
  function start(e: PointerEvent, handle?: LayerHandle) {
    if (!e.isPrimary || e.button !== 0 || drag.current) return
    const p = point(e)
    const hit = handle ? box : hitTestCanvas(boxes, p.x, p.y)
    select(hit?.id ?? null)
    if (!hit || hit.locked) return
    const layer = [...page.texts, ...page.watermarks].find(l => l.id === hit.id)!
    e.preventDefault()
    canvas.current!.focus({ preventScroll: true })
    canvas.current!.setPointerCapture(e.pointerId)
    drag.current = { pointer: e.pointerId, box: hit, ...p, handle, moved: false, layer }
  }
  function move(e: PointerEvent) {
    const d = drag.current
    if (!d || d.pointer !== e.pointerId) return
    const p = point(e)
    const dx = p.x - d.x, dy = p.y - d.y
    if (!d.moved && Math.hypot(dx, dy) * scale < 1) return
    const { box: b, handle } = d
    const angle = b.rotation ?? 0
    let patch: Partial<TextLayer & WatermarkLayer>
    if (!handle) {
      const moving = { ...b, x: b.x + dx, y: b.y + dy }
      const aligned = snap && !e.altKey ? snapLayer(moving, boxes, width, height, 5 / scale) : { ...moving, guides: {} }
      setGuides(aligned.guides)
      patch = inverseAnchorOffset(width, height, b.w, b.h, b.anchor, aligned.x, aligned.y, angle, b.kind)
    } else {
      const ctx = canvas.current?.getContext('2d')
      if (!ctx) return
      patch = transformLayer({ box: b, layer: d.layer, handle, width, height, ctx,
        startX: d.x, startY: d.y, dx, dy, shift: e.shiftKey, fonts: resources.fonts, defaultFontId: resources.defaultFontId })
    }
    change(b.id, patch, d.moved)
    d.moved = true
  }
  function release(e: PointerEvent) {
    if (e.pointerId !== drag.current?.pointer) return
    drag.current = null
    setGuides({})
  }
  const magnify = useCallback((factor: number) => {
    setZoom(old => clamp((old ?? fit) * factor, Math.min(fit, 0.05), Math.max(fit, 4)))
  }, [fit])
  useLayoutEffect(() => {
    const target = viewport.current!
    function wheel(event: WheelEvent) {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      if (event.deltaY) magnify(event.deltaY < 0 ? 1.12 : 1 / 1.12)
    }
    target.addEventListener('wheel', wheel, { passive: false })
    return () => target.removeEventListener('wheel', wheel)
  }, [magnify])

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
              const hit = hitTestCanvas(boxes, p.x, p.y)
              if (hit?.kind !== 'text') return
              select(hit.id)
              requestAnimationFrame(() => {
                const field = canvas.current?.closest('.poster-designer')?.querySelector<HTMLTextAreaElement>('.studio-textarea')
                field?.focus()
                field?.select()
              })
            }} />
          {guides.x !== undefined && <i className="studio-snap-x" style={{ left: guides.x * scale }} />}
          {guides.y !== undefined && <i className="studio-snap-y" style={{ top: guides.y * scale }} />}
          {box && !box.locked && <div className="studio-text-selection" style={{
            left: box.x * scale, top: box.y * scale, width: box.w * scale, height: box.h * scale,
            transform: 'rotate(' + (box.rotation ?? 0) + 'deg)',
          }}>
            <StudioHandles box={box} scale={scale} label="图层" start={start} />
          </div>}
          <div className="poster-page-actions">{actions}</div>
        </div>
      </div>
    </div>
    <footer className="poster-zoom">
      <span>第 {pageNumber} / {count} 页</span><span>{width} × {height} px</span>
      {toggleBackdrop && <button className="poster-photo-chip" type="button" aria-pressed={!!backdropImage}
        onClick={toggleBackdrop}>{backdropImage ? '预览底图已开 · 点此隐藏' : '预览底图已关 · 点此显示'}</button>}
      {page.backgroundImage && <strong className="poster-photo-warning">本页将导出背景图</strong>}
      <button type="button" title="缩小" onClick={() => magnify(0.8)}><Minus size={15} /></button>
      <output>{Math.round(scale * 100)}%</output>
      <button type="button" title="放大" onClick={() => magnify(1.25)}><Plus size={15} /></button>
      <button type="button" onClick={() => setZoom(null)}><Scan size={15} />适应窗口</button>
    </footer>
  </section>
}
