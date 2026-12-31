import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode, type RefObject } from 'react'
import { Minus, Plus, Scan } from 'lucide-react'
import {
  computeAnchorPosition, hitTestCanvas, inverseAnchorOffset, renderStudioPreviewCanvas, resolveWatermarkSize, snapLayer,
  type CanvasHitBox, type StudioFontInfo,
} from './studioCanvas'
import { clamp, hasCutout } from './studioRecipe'
import { StudioHandles } from './StudioHandles'
import { handles, transformLayer, type LayerHandle, type Layer, type LayerPatch } from './studioTransform'
import {
  fitStickerToSlot, moveBatchSlot, resizeBatchSlot, slotFromHitBox, type BatchSlotHandle, type PosterBatchSlot,
} from './posterBatch'
import { pageToStudioRecipe, type PosterPage } from './posterDesigner.ts'

export interface PosterResources {
  logoImages: Map<string, HTMLImageElement>
  fonts: StudioFontInfo[]
  defaultFontId: string
}

const tones = [['light', '浅格'], ['medium', '中格'], ['dark', '深格']] as const
export type CheckerTone = typeof tones[number][0]

export const PosterThumbnail = memo(function PosterThumbnail({ page, resources, backdropImage, checkerTone }: {
  backdropImage?: HTMLImageElement
  page: PosterPage; resources: PosterResources; checkerTone: CheckerTone
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    renderStudioPreviewCanvas({ canvas: ref.current!, source: null, blankCanvas: page, backdropImage,
      recipe: pageToStudioRecipe(page), ...resources, maxRenderEdge: 280 })
  }, [page, resources, backdropImage])
  return <canvas className={page.background === 'transparent' || hasCutout(page) ? 'poster-checker' : ''} data-checker={checkerTone} ref={ref} />
})

// Check the visible crop in tiles so a small transparent edge isn't lost to downsampling.
function coversBackground(image: HTMLImageElement, width: number, height: number) {
  const { naturalWidth: w, naturalHeight: h } = image
  if (!w || !h) return false
  const scale = Math.min(w / width, h / height)
  const left = Math.max(0, Math.floor((w - width * scale) / 2))
  const top = Math.max(0, Math.floor((h - height * scale) / 2))
  const probe = document.createElement('canvas')
  probe.width = Math.min(1024, w - 2 * left)
  probe.height = Math.min(1024, h - 2 * top)
  const ctx = probe.getContext('2d', { willReadFrequently: true })
  if (!ctx) return false
  try {
    ctx.globalCompositeOperation = 'copy'
    for (let y = top; y < h - top; y += probe.height) {
      for (let x = left; x < w - left; x += probe.width) {
        const cw = Math.min(probe.width, w - left - x), ch = Math.min(probe.height, h - top - y)
        ctx.drawImage(image, x, y, cw, ch, 0, 0, cw, ch)
        const { data } = ctx.getImageData(0, 0, cw, ch)
        for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return false
      }
    }
    return true
  } catch { return false }
}

function outlineStyle(box: CanvasHitBox, scale: number) {
  return {
    left: box.x * scale, top: box.y * scale, width: box.w * scale, height: box.h * scale,
    transform: 'rotate(' + (box.rotation ?? 0) + 'deg)',
  }
}

type Feedback = { slot?: boolean; handle?: LayerHandle; guides: { x?: number; y?: number } }
type Rect = Pick<CanvasHitBox, 'x' | 'y' | 'w' | 'h' | 'rotation'>
type PreviewSticker = { url: string; naturalWidth: number; naturalHeight: number }

function stickerPreview(slot: PosterBatchSlot, sticker: PreviewSticker, width: number, height: number) {
  const { naturalWidth, naturalHeight } = sticker
  try {
    const wm = fitStickerToSlot(width, height, slot, naturalWidth, naturalHeight)
    const { targetW, targetH } = resolveWatermarkSize(width, height, naturalWidth, naturalHeight,
      wm.scale_pct, wm.scale_base, wm.scale_y_pct)
    const { x, y } = computeAnchorPosition(width, height, targetW, targetH, wm.anchor, wm.offset_x_pct, wm.offset_y_pct)
    return { x, y, w: targetW, h: targetH }
  } catch {
    // A very narrow image may not fit at minimum scale. Keep the slot editable.
    return null
  }
}

function dragLabel(box: Rect, feedback: Feedback, width: number, height: number) {
  if (feedback.handle === 'rotate') return { text: Math.round(box.rotation ?? 0) + '°' }
  if (feedback.handle) return { text: Math.round(box.w) + ' × ' + Math.round(box.h) + ' px' }
  const x = box.x + box.w / 2, y = box.y + box.h / 2
  const centeredX = feedback.guides.x === width / 2 && Math.abs(x - width / 2) < 1
  const centeredY = feedback.guides.y === height / 2 && Math.abs(y - height / 2) < 1
  if (centeredX && centeredY) return { text: '已居中', centered: true }
  if (centeredX) return { text: '已水平居中', centered: true }
  if (centeredY) return { text: '已垂直居中', centered: true }
  return { text: 'X ' + Math.round(x) + ' · Y ' + Math.round(y) }
}

type Drag = { pointer: number; x: number; y: number; moved: boolean } & (
  | { box: CanvasHitBox; handle?: LayerHandle; layer: Layer }
  | { slot: PosterBatchSlot; handle?: BatchSlotHandle }
)

export function PosterCanvas({ page, resources, backdropImage, toggleBackdrop, checkerTone, chooseChecker,
  selected, selectedBox, hitBoxes, batchSlotOverlay, batchTargetId, onChangeBatchSlot, batchPreviewSticker,
  select, change, snap, actions, pageNumber, count, drawingOverlay, drawingHint }: {
  drawingOverlay?: ReactNode
  drawingHint?: ReactNode
  batchSlotOverlay?: PosterBatchSlot | null
  batchTargetId?: string
  onChangeBatchSlot?: (slot: PosterBatchSlot, merge: boolean) => void
  batchPreviewSticker?: PreviewSticker | null
  hitBoxes?: RefObject<CanvasHitBox[]>
  page: PosterPage; resources: PosterResources; selected: string | null; select: (id: string | null) => void
  change: (id: string, patch: LayerPatch, merge: boolean) => void
  selectedBox: RefObject<CanvasHitBox | null>
  backdropImage?: HTMLImageElement; toggleBackdrop?: () => void
  checkerTone: CheckerTone; chooseChecker: (tone: CheckerTone) => void
  snap: boolean; actions: ReactNode; pageNumber: number; count: number
}) {
  const viewport = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [area, setArea] = useState({ width: 0, height: 0 })
  const [zoom, setZoom] = useState<number | null>(null)
  const [boxes, setBoxes] = useState<CanvasHitBox[]>([])
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const selection = useRef<HTMLDivElement>(null)
  const slotFrame = useRef<HTMLDivElement>(null)
  const hud = useRef<HTMLDivElement>(null)
  const drag = useRef<Drag | null>(null)
  const { width, height } = page
  const cutout = hasCutout(page)
  const transparent = page.background === 'transparent' || cutout
  const showChecker = useMemo(() => cutout || (transparent && (!backdropImage || !coversBackground(backdropImage, width, height))),
    [cutout, transparent, backdropImage, width, height])
  const fit = Math.max(0.01, Math.min((area.width - 100) / width, (area.height - 84) / height))
  const scale = zoom ?? fit
  const edge = Math.min(4096, Math.max(1000, Math.ceil(Math.max(width, height) * scale * window.devicePixelRatio)))
  const box = boxes.find(b => b.id === selected)
  const hovered = boxes.find(b => b.id === hoveredId)
  // Read the live hit box when replacing a layer, including during resize, rotation and undo.
  const target = batchTargetId && boxes.find(b => b.id === batchTargetId && b.kind === 'watermark' && !b.locked)
  const slot = batchTargetId
    ? target && batchSlotOverlay ? slotFromHitBox(width, height, target, batchSlotOverlay.fit_mode) : null
    : batchSlotOverlay
  const slotBox = slot && {
    x: width * slot.x_pct / 100, y: height * slot.y_pct / 100,
    w: width * slot.w_pct / 100, h: height * slot.h_pct / 100,
  }
  const editable = !!(slot && onChangeBatchSlot)
  const preview = slot && batchPreviewSticker && stickerPreview(slot, batchPreviewSticker, width, height)
  const guides = feedback?.guides
  const activeBox = feedback?.slot ? slotBox : box && !box.locked ? box : null
  const label = feedback && activeBox ? dragLabel(activeBox, feedback, width, height) : null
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
  // Dragging a slot only changes metadata. Keep the master canvas and its hit boxes intact.
  useLayoutEffect(() => {
    const result = renderStudioPreviewCanvas({ canvas: canvas.current!, source: null, blankCanvas: page, backdropImage,
      recipe: pageToStudioRecipe(page), ...resources, maxRenderEdge: edge })
    if (hitBoxes) hitBoxes.current = result.hitBoxes
    setBoxes(result.hitBoxes)
  }, [width, height, page.background, page.backgroundImage, page.texts, page.watermarks, page.shapes, resources, edge, backdropImage, hitBoxes])

  useLayoutEffect(() => {
    if (!editable && drag.current && 'slot' in drag.current) {
      drag.current = null
      setFeedback(null)
    }
  }, [editable])

  // Use the transformed selection bounds, so the badge stays upright at every angle and zoom.
  const positionHud = useCallback(() => {
    const panel = viewport.current, badge = hud.current, surface = canvas.current
    const border = drag.current && 'slot' in drag.current ? slotFrame.current : selection.current
    if (!panel || !border || !badge || !surface) return
    const view = panel.getBoundingClientRect(), rect = border.getBoundingClientRect()
    const x = rect.left + rect.width / 2 - view.left - badge.offsetWidth / 2
    const handle = border.querySelector('.studio-handle.rotate')?.getBoundingClientRect()
    const above = Math.min(rect.top - 14, (handle?.top ?? rect.top) - 8) - badge.offsetHeight
    const below = Math.max(rect.bottom + 14, (handle?.bottom ?? rect.bottom) + 8)
    const y = (above < Math.max(view.top, surface.getBoundingClientRect().top) + 4 ? below : above) - view.top
    badge.style.left = clamp(x, 5, panel.clientWidth - badge.offsetWidth - 5) + 'px'
    badge.style.top = clamp(y, 5, panel.clientHeight - badge.offsetHeight - 5) + 'px'
  }, [])
  useLayoutEffect(positionHud, [positionHud, label?.text, box, slot, scale, area])

  const point = (e: Pick<PointerEvent, 'clientX' | 'clientY'>) => {
    const rect = canvas.current!.getBoundingClientRect()
    return { x: (e.clientX - rect.left) * width / rect.width, y: (e.clientY - rect.top) * height / rect.height }
  }
  function start(e: PointerEvent, handle?: LayerHandle) {
    if (!e.isPrimary || e.button !== 0 || drag.current) return
    const p = point(e)
    const hit = handle ? box : hitTestCanvas(boxes, p.x, p.y)
    setHoveredId(null)
    select(hit?.id ?? null)
    if (!hit || hit.locked) return
    const layer = [...page.texts, ...page.watermarks, ...page.shapes].find(l => l.id === hit.id)!
    e.preventDefault()
    canvas.current!.focus({ preventScroll: true })
    canvas.current!.setPointerCapture(e.pointerId)
    drag.current = { pointer: e.pointerId, box: hit, ...p, handle, moved: false, layer }
  }
  function startSlot(e: PointerEvent, handle?: BatchSlotHandle) {
    if (!slot || !onChangeBatchSlot || !e.isPrimary || e.button !== 0 || drag.current) return
    e.preventDefault()
    e.stopPropagation()
    setHoveredId(null)
    select(null)
    // Capture on the frame: an edge handle can disappear as the slot shrinks.
    slotFrame.current!.focus({ preventScroll: true })
    slotFrame.current!.setPointerCapture(e.pointerId)
    drag.current = { pointer: e.pointerId, slot, ...point(e), handle, moved: false }
  }
  function move(e: PointerEvent) {
    const d = drag.current
    if (!d) {
      if (e.pointerType === 'touch' || e.currentTarget !== canvas.current) return
      const p = point(e)
      setHoveredId(hitTestCanvas(boxes, p.x, p.y, true)?.id ?? null)
      return
    }
    if (d.pointer !== e.pointerId) return
    const p = point(e)
    const dx = p.x - d.x, dy = p.y - d.y
    if (!d.moved && Math.hypot(dx, dy) * scale < 1) return
    if ('slot' in d) {
      if (!onChangeBatchSlot) return
      const result = d.handle
        ? { slot: resizeBatchSlot(d.slot, width, height, d.handle, dx, dy, e.shiftKey), guides: {} }
        : moveBatchSlot(d.slot, width, height, dx, dy, { snap, altKey: e.altKey, others: boxes, threshold: 5 / scale })
      setFeedback({ slot: true, handle: d.handle, guides: result.guides })
      // Snapping or a clamped edge can leave the first few frames unchanged.
      const next = result.slot
      if (!d.moved && next.x_pct === d.slot.x_pct && next.y_pct === d.slot.y_pct &&
          next.w_pct === d.slot.w_pct && next.h_pct === d.slot.h_pct) return
      onChangeBatchSlot(next, d.moved)
      d.moved = true
      return
    }
    const { box: b, handle } = d
    const angle = b.rotation ?? 0
    let patch: LayerPatch
    if (!handle) {
      const moving = { ...b, x: b.x + dx, y: b.y + dy }
      const aligned = snap && !e.altKey ? snapLayer(moving, boxes, width, height, 5 / scale) : { ...moving, guides: {} }
      setFeedback({ guides: aligned.guides })
      patch = inverseAnchorOffset(width, height, b.w, b.h, b.anchor, aligned.x, aligned.y, angle, b.kind)
    } else {
      const ctx = canvas.current?.getContext('2d')
      if (!ctx) return
      patch = transformLayer({ box: b, layer: d.layer, handle, width, height, ctx,
        startX: d.x, startY: d.y, dx, dy, shift: e.shiftKey, fonts: resources.fonts, defaultFontId: resources.defaultFontId })
      setFeedback({ handle, guides: {} })
    }
    change(b.id, patch, d.moved)
    d.moved = true
  }
  function release(e: PointerEvent) {
    if (e.pointerId !== drag.current?.pointer) return
    drag.current = null
    setFeedback(null)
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
    <div className="poster-viewport" ref={viewport} onScroll={positionHud} onPointerDown={e => {
      if (e.target === e.currentTarget || e.target === e.currentTarget.firstElementChild) select(null)
    }}>
      <div className="poster-space">
        <div className="poster-artboard" style={{ width: width * scale, height: height * scale }}>
          <div className={'poster-canvas-frame' + (transparent ? ' is-transparent poster-checker' : '')}
            data-checker={transparent ? checkerTone : undefined}>
            <canvas ref={canvas} tabIndex={-1} aria-label={'海报画布 第 ' + pageNumber + ' 页'}
              style={{ cursor: feedback ? 'grabbing' : hovered && !hovered.locked ? 'pointer' : 'default' }}
              onPointerDown={e => start(e)} onPointerMove={move} onPointerUp={release}
              onPointerCancel={release} onLostPointerCapture={release} onPointerLeave={() => setHoveredId(null)}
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
            {drawingOverlay}
            {hovered && hovered.id !== selected && !feedback &&
              <div className="poster-hover-box" aria-hidden="true" style={outlineStyle(hovered, scale)} />}
            {slot && slotBox && <div ref={slotFrame}
              className={'poster-batch-overlay' + (editable ? ' is-editable' : '') + (feedback?.slot ? ' is-dragging' : '')}
              role="group" aria-label="替换槽位" tabIndex={editable ? 0 : undefined}
              data-narrow={slotBox.w * scale < 32 || undefined} data-short={slotBox.h * scale < 32 || undefined}
              style={{ left: slot.x_pct + '%', top: slot.y_pct + '%', width: slot.w_pct + '%', height: slot.h_pct + '%' }}
              onPointerDown={e => startSlot(e)} onPointerMove={move} onPointerUp={release}
              onPointerCancel={release} onLostPointerCapture={release}
              onKeyDown={e => {
                if (!onChangeBatchSlot || selected || drag.current || e.ctrlKey || e.metaKey || e.altKey) return
                const step = e.shiftKey ? 10 : 1
                const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0
                const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0
                if (!dx && !dy) return
                e.preventDefault()
                onChangeBatchSlot(moveBatchSlot(slot, width, height, dx, dy).slot, false)
              }}>
              {preview && batchPreviewSticker && <img className="poster-batch-preview" alt="" draggable={false}
                src={batchPreviewSticker.url} style={{
                  left: (preview.x - slotBox.x) * scale, top: (preview.y - slotBox.y) * scale,
                  width: preview.w * scale, height: preview.h * scale,
                }} />}
              <span data-right={slot.x_pct > 50 || undefined}>{batchPreviewSticker && !preview ? '贴纸过窄，请加高槽位' :
                (preview ? '预览第 1 张' : '替换槽位') + ' · ' + Math.round(slotBox.w) + '×' + Math.round(slotBox.h) + ' px'}</span>
              {editable && handles.map(handle => {
                if (handle === 'rotate' || ((handle === 'e' || handle === 'w') && slotBox.h * scale < 32) ||
                  ((handle === 'n' || handle === 's') && slotBox.w * scale < 32)) return null
                return <button type="button" key={handle} className={'studio-handle ' + handle}
                  aria-label={'缩放替换槽位 ' + handle} onPointerDown={e => startSlot(e, handle)} />
              })}
            </div>}
            {guides?.x !== undefined && <i className="studio-snap-x" style={{ left: guides.x * scale }} />}
            {guides?.y !== undefined && <i className="studio-snap-y" style={{ top: guides.y * scale }} />}
            {box && !box.locked && <div ref={selection} className="studio-text-selection" style={outlineStyle(box, scale)}>
              <StudioHandles box={box} scale={scale} label="图层" start={start} />
            </div>}
          </div>
          <div className="poster-page-actions">{actions}</div>
        </div>
      </div>
    </div>
    {drawingHint}
    {label && <div className="poster-drag-hud" ref={hud} data-centered={label.centered}>{label.text}</div>}
    <footer className="poster-zoom">
      <span>第 {pageNumber} / {count} 页</span><span>{width} × {height} px</span>
      {toggleBackdrop && <button className="poster-photo-chip" type="button" aria-pressed={!!backdropImage}
        onClick={toggleBackdrop}>{backdropImage ? '预览底图已开 · 点此隐藏' : '预览底图已关 · 点此显示'}</button>}
      {page.backgroundImage && <strong className="poster-photo-warning">本页将导出背景图</strong>}
      {showChecker && <div className="poster-checker-tones" role="group" aria-label="透明底预览明暗">
        {tones.map(([tone, text]) => <button type="button" key={tone} aria-pressed={tone === checkerTone}
          title="仅切换透明底预览明暗，不影响导出透明 PNG" onClick={() => chooseChecker(tone)}>
          <i aria-hidden="true" className="poster-checker" data-checker={tone} />{text}
        </button>)}
      </div>}
      <button type="button" title="缩小" onClick={() => magnify(0.8)}><Minus size={15} /></button>
      <output>{Math.round(scale * 100)}%</output>
      <button type="button" title="放大" onClick={() => magnify(1.25)}><Plus size={15} /></button>
      <button type="button" onClick={() => setZoom(null)}><Scan size={15} />适应窗口</button>
    </footer>
  </section>
}
