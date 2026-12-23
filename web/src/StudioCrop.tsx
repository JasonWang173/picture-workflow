import { useRef, useState, type PointerEvent } from 'react'
import { ArrowLeftRight, FlipHorizontal2, FlipVertical2, LockKeyhole, LockKeyholeOpen, RotateCcw, RotateCw } from 'lucide-react'
import { computeImagePlacement } from './studioCanvas'
import { clamp, CROP_RATIOS, createDefaultRecipe, PRESET_OPTIONS, type ResizeCropConfig, type RotateAngle } from './studioRecipe'
import { NumberBox, Palette, Slider } from './StudioTextPanel'

type Patch = Partial<ResizeCropConfig>
type Source = { rc: ResizeCropConfig; srcW: number; srcH: number }

const modes = [['preset', '尺寸'], ['ratio', '比例'], ['custom', '自定义'], ['percent', '缩放']] as const
const fits = [['cover', '裁剪'], ['contain', '加背景'], ['stretch', '拉伸']] as const
const centered = { offset_x_pct: 0, offset_y_pct: 0, zoom_pct: 100, image_pct: 100 }

export function CropPanel({ rc, srcW, srcH, update, editing, toggle }: Source & {
  update: (patch: Patch) => void; editing: boolean; toggle: () => void
}) {
  const [lock, setLock] = useState<number | null>(null)
  const { canvasW, canvasH, slackX, slackY } = computeImagePlacement(srcW || 1280, srcH || 720, rc)
  const active = rc.enabled && rc.mode !== 'original'
  const mode = active ? rc.mode : 'preset'
  const apply = (patch: Patch) => update({ enabled: true, mode, ...patch })
  const adjust = (patch: Patch) => apply({ fit: rc.fit, ...patch })
  const preset = (p: typeof PRESET_OPTIONS[number]) => <button type="button" key={p.value}
    className={'studio-preset-btn ' + (active && rc.preset === p.value ? 'is-active' : '')}
    onClick={() => apply({ preset: p.value, width: p.width, height: p.height, ...centered })}>
    {p.label}<small>{p.tag}</small>
  </button>
  function custom(side: 'width' | 'height', value: number) {
    const next: Patch = { [side]: value }
    if (lock) {
      const other = side === 'width' ? 'height' : 'width'
      const ratio = side === 'width' ? lock : 1 / lock
      next[other] = clamp(Math.round(value / ratio), 64, 4096)
      next[side] = clamp(Math.round(next[other] * ratio), 64, 4096)
    }
    apply(next)
  }
  return <div className="studio-section-body">
    <div className="studio-field-row">
      <div className="studio-tool-icons">
        {([-90, 90] as const).map(n => <button key={n} type="button" className="studio-icon"
          title={n === 90 ? '向右旋转 90°' : '向左旋转 90°'}
          onClick={() => update({ rotate: ((rc.rotate + n + 360) % 360) as RotateAngle })}>
          {n === 90 ? <RotateCw size={16} /> : <RotateCcw size={16} />}
        </button>)}
        <button type="button" className="studio-icon" title="水平翻转" aria-pressed={rc.flip_horizontal}
          onClick={() => update({ flip_horizontal: !rc.flip_horizontal })}><FlipHorizontal2 size={16} /></button>
        <button type="button" className="studio-icon" title="垂直翻转" aria-pressed={rc.flip_vertical}
          onClick={() => update({ flip_vertical: !rc.flip_vertical })}><FlipVertical2 size={16} /></button>
      </div>
      <button type="button" className="studio-btn studio-btn-ghost" onClick={() => {
        setLock(null)
        update(createDefaultRecipe().resize_crop)
      }}>恢复原图尺寸</button>
    </div>
    <div className="studio-seg">
      {modes.map(([id, label]) => <button type="button" key={id} className={mode === id ? 'is-active' : ''}
        onClick={() => {
          setLock(null)
          apply({ mode: id, ...centered })
        }}>{label}</button>)}
    </div>
    {mode === 'preset' && <>
      <div className="studio-preset-grid">
        {PRESET_OPTIONS.slice(0, 4).map(p => preset(p))}
      </div>
      <details className="studio-crop-fine" open={PRESET_OPTIONS.slice(4).some(p => active && p.value === rc.preset) || undefined}>
        <summary>更多尺寸</summary>
        <div className="studio-preset-grid">{PRESET_OPTIONS.slice(4).map(p => preset(p))}</div>
      </details>
    </>}
    {mode === 'ratio' && <div className="studio-ratio-grid">
      {CROP_RATIOS.map(ratio => {
        const [a, b] = ratio.split(':').map(Number)
        const unit = 20 / Math.max(a, b)
        return <button type="button" key={ratio} className={'studio-preset-btn ' + (rc.ratio === ratio ? 'is-active' : '')}
          onClick={() => apply({ ratio, ...centered })}>
          <i style={{ width: unit * a, height: unit * b }} />{ratio}
        </button>
      })}
    </div>}
    {mode === 'custom' && <div className="studio-custom-size">
      <NumberBox label="宽度" unit="px" min={64} max={4096} value={rc.width} change={v => custom('width', v)} />
      <button type="button" className="studio-icon" title="锁定宽高比" aria-pressed={!!lock}
        onClick={() => setLock(lock ? null : rc.width / rc.height)}>
        {lock ? <LockKeyhole size={15} /> : <LockKeyholeOpen size={15} />}
      </button>
      <NumberBox label="高度" unit="px" min={64} max={4096} value={rc.height} change={v => custom('height', v)} />
      <button type="button" className="studio-icon" title="交换宽高"
        onClick={() => { if (lock) setLock(1 / lock); apply({ width: rc.height, height: rc.width }) }}>
        <ArrowLeftRight size={15} />
      </button>
    </div>}
    {mode === 'percent' ? <Slider label="缩放" unit="%" min={5} max={400} value={rc.percent} change={percent => apply({ percent })} /> :
      <>
        <div className="studio-field">
          <label>画面适配</label>
          <div className="studio-seg">{fits.map(([id, label]) =>
            <button type="button" key={id} className={rc.fit === id ? 'is-active' : ''}
              onClick={() => apply({ fit: id, ...(id !== rc.fit ? { offset_x_pct: 0, offset_y_pct: 0 } : {}) })}>{label}</button>
          )}</div>
        </div>
        {rc.fit === 'cover' && active && <>
          <Slider label="放大" min={100} max={400} unit="%" value={rc.zoom_pct} change={zoom_pct => adjust({ zoom_pct })} />
          <div className="studio-field-row">
            <button type="button" className="studio-btn studio-btn-ghost" onClick={() => adjust(centered)}>重置取景</button>
            <button type="button" className="studio-btn studio-finish-crop" disabled={!srcW} onClick={toggle}>
              {editing ? '完成裁剪' : '调整裁剪框'}
            </button>
          </div>
        </>}
        {rc.fit === 'contain' && <>
          <Palette label="底色" value={rc.background_color}
            change={background_color => adjust({ background_color })} />
          <label className="studio-field-row">透明背景
            <input type="checkbox" checked={rc.background_color === 'transparent'}
              onChange={e => adjust({ background_color: e.target.checked ? 'transparent' : '#FFFFFF' })} />
          </label>
          {rc.background_color === 'transparent' && <small className="studio-muted">导出为 PNG 可保留透明区域。</small>}
          <Slider label="图像大小" min={10} unit="%" value={rc.image_pct} change={image_pct => adjust({ image_pct })} />
        </>}
        {active && srcW > 0 && (slackX > 0 || slackY > 0) && <details className="studio-crop-fine">
          <summary className="studio-label">精确调整位置</summary>
          {slackX > 0 && <Slider label="水平" min={-100} value={Math.round(rc.offset_x_pct)} unit="%"
            change={offset_x_pct => adjust({ offset_x_pct })} />}
          {slackY > 0 && <Slider label="垂直" min={-100} value={Math.round(rc.offset_y_pct)} unit="%"
            change={offset_y_pct => adjust({ offset_y_pct })} />}
        </details>}
        {rc.fit === 'stretch' && <small className="studio-warning-box">拉伸会改变原图比例，人物或商品可能变形。</small>}
      </>}
    {srcW > 0 && <div className="studio-size-note">{srcW} × {srcH} → <strong>{canvasW} × {canvasH} px</strong></div>}
  </div>
}

const handles = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']
export function CropFrame({ rc, srcW, srcH, url, area, move }: Source & {
  url: string; area: { width: number; height: number }; move: (patch: Patch, first: boolean) => void
}) {
  const placement = computeImagePlacement(srcW, srcH, rc)
  const { transformedW, transformedH, canvasW, canvasH, scaledW, scaledH, cropLeft, cropTop } = placement
  const scale = Math.min(area.width / transformedW, area.height / transformedH, 2)
  const width = transformedW * scale, height = transformedH * scale
  const drag = useRef<{ x: number; y: number; handle: string; start: ResizeCropConfig; moved: boolean } | null>(null)
  function dragFrame(e: PointerEvent<HTMLDivElement>) {
    const state = drag.current
    if (!state || !e.currentTarget.hasPointerCapture(e.pointerId)) return
    const { x, y, handle, start } = state
    const dx = (e.clientX - x) / width, dy = (e.clientY - y) / height
    if (!state.moved && !dx && !dy) return
    const p = computeImagePlacement(srcW, srcH, start)
    const sx = handle.includes('e') ? 1 : handle.includes('w') ? -1 : 0
    const sy = handle.includes('s') ? 1 : handle.includes('n') ? -1 : 0
    const w = canvasW / p.scaledW, h = canvasH / p.scaledH
    const change = handle ? (dx * sx / w + dy * sy / h) / (Math.abs(sx) + Math.abs(sy)) : 0
    const zoom_pct = clamp(Math.round(start.zoom_pct / Math.max(0.01, 1 + change)), 100, 400)
    const next = computeImagePlacement(srcW, srcH, { ...start, zoom_pct })
    // Keep the opposite corner fixed, or translate the entire crop window.
    const left = p.cropLeft / p.scaledW + (handle ? (1 - sx) / 2 * (w - canvasW / next.scaledW) : dx)
    const top = p.cropTop / p.scaledH + (handle ? (1 - sy) / 2 * (h - canvasH / next.scaledH) : dy)
    const offset = (origin: number, dim: number, slack: number) =>
      slack ? clamp(200 * origin * dim / slack - 100, -100, 100) : 0
    move({ enabled: true, mode: start.mode, fit: 'cover', ...(handle && { zoom_pct }),
      offset_x_pct: offset(left, next.scaledW, next.slackX),
      offset_y_pct: offset(top, next.scaledH, next.slackY) }, !state.moved)
    state.moved = true
  }
  return <div className="studio-crop-source" style={{ width, height }}>
    <img draggable={false} src={url} alt="裁剪原图" style={{
      width: srcW * scale, height: srcH * scale,
      transform: 'translate(-50%, -50%) rotate(' + rc.rotate + 'deg) scale(' +
        (rc.flip_horizontal ? -1 : 1) + ',' + (rc.flip_vertical ? -1 : 1) + ')',
    }} />
    <div className="studio-crop-window" style={{
      left: 100 * cropLeft / scaledW + '%', top: 100 * cropTop / scaledH + '%',
      width: 100 * canvasW / scaledW + '%', height: 100 * canvasH / scaledH + '%',
    }} onPointerDown={e => {
      if (!e.isPrimary || e.button !== 0) return
      drag.current = { x: e.clientX, y: e.clientY, handle: (e.target as HTMLElement).dataset.handle || '', start: rc, moved: false }
      e.currentTarget.setPointerCapture(e.pointerId)
    }} onPointerMove={dragFrame} onLostPointerCapture={() => { drag.current = null }}>
      <span>{canvasW} × {canvasH} px</span>
      {handles.map(handle => <i key={handle} data-handle={handle} style={{ cursor: handle + '-resize' }} />)}
    </div>
  </div>
}
