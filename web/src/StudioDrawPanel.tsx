import { useState } from 'react'
import { Check, PenLine } from 'lucide-react'
import { clamp, round2 } from './studioRecipe'
import { createDefaultShape, shapePresets, silhouette, type ShapeLayer, type ShapeCategory, type ShapeVariant } from './studioShapes'
import { StudioColorPicker } from './StudioColorPicker'

const categories: Record<ShapeCategory, string> = { line: '直线笔', shape: '形状', callout: '标注笔', freehand: '曲线笔' }
const keys = Object.keys(categories) as ShapeCategory[]
const samples = ['#19A780', '#5F75E6', '#EF8750', '#F6BC3F', '#DE5A75', '#5472CF']
const thumbnails = keys.map(category => ({
  category, entries: Object.entries(shapePresets[category]).map(([id, label], index) => ({
    variant: id as ShapeVariant, label, index,
    example: createDefaultShape(id as ShapeVariant, { id: 'preview' }),
  })),
}))

function Miniature({ shape, index }: { shape: ShapeLayer; index: number }) {
  const { category, variant, stroke_style, start_cap, end_cap } = shape
  const fill = samples[index % samples.length]
  if (category === 'shape') {
    const w = variant === 'pill' ? 46 : variant === 'rect' || variant === 'rounded_rect' || variant === 'bubble' ? 38 : 31
    const h = variant === 'pill' ? 18 : w === 31 ? 31 : 27
    return <svg viewBox="0 0 62 40" aria-hidden="true">
      <path transform={`translate(${31 - w / 2} ${20 - h / 2})`} d={silhouette(shape, w, h)} fill={fill} />
    </svg>
  }
  const dash = stroke_style === 'dashed' ? '6 5' : stroke_style === 'dotted' ? '0 5' : undefined
  const head = (cap: ShapeLayer['end_cap']) => cap === 'bar' ? <path d="M0 -6 V6" />
    : cap === 'arrow' ? <path d="M0 0L-7 -3.5V3.5Z" fill="currentColor" />
      : cap === 'open_arrow' ? <path d="M-7 -5L0 0L-7 5" /> : null
  const width = variant === 'brush_marker' ? 6 : variant === 'brush_highlighter' ? 9 : 2
  const brush = category === 'freehand'
  return <svg viewBox="0 0 62 40" aria-hidden="true" stroke="currentColor" fill="none" strokeWidth="2"
    strokeLinejoin="round" strokeLinecap="round" style={{ color: brush ? fill : undefined }}>
    {variant === 'leader_line' ? <>
      <path d="M6 31L21 17H57" /><circle cx="6" cy="31" r="2" fill="currentColor" />
      <text x="38" y="13" fontSize="10" fill="currentColor" stroke="none" textAnchor="middle">Aa</text>
    </> : <>
      {category === 'callout' ? <>
        <path d="M5 20H16M46 20H57" />
        <text x="31" y="23" fontSize="9" fill="currentColor" stroke="none" textAnchor="middle">50 cm</text>
      </> : <path d={brush ? 'M6 26 Q19 2 30 20 T56 14' : 'M5 20H57'} strokeWidth={width}
        strokeDasharray={dash} opacity={variant === 'brush_highlighter' ? .55 : 1} />}
      <g transform="translate(5 20) rotate(180)">{head(start_cap)}</g>
      <g transform={brush ? 'translate(56 14) rotate(-58)' : 'translate(57 20)'}>{head(end_cap)}</g>
    </>}
  </svg>
}

export function StudioDrawPanel({ width, height, brush, setBrush, add, disabled = false }: {
  width: number; height: number; brush: ShapeLayer | null; setBrush: (brush: ShapeLayer | null) => void
  add: (shape: ShapeLayer) => void; disabled?: boolean
}) {
  const [active, setActive] = useState<ShapeCategory | 'all'>('all')
  function choose(variant: ShapeVariant) {
    const shape = createDefaultShape(variant)
    if (shape.category === 'freehand') { setBrush(shape); return }
    setBrush(null)
    const w = Math.max(width || 0, 1), h = Math.max(height || 0, 1)
    const short = Math.min(w, h)
    // Base symmetric presets on the short edge so a circle starts out round on any poster.
    if (shape.category === 'shape') {
      const wide = ['rect', 'rounded_rect', 'pill', 'bubble'].includes(variant)
      shape.width_pct = Math.max(1, round2(short * (wide ? 50 : 36) / w))
      shape.height_pct = Math.max(1, round2(short * (variant === 'pill' ? 16 : wide ? 29 : 36) / h))
      if (variant !== 'rect') shape.fill_color = '#5472CF'
    } else {
      shape.width_pct = 55
      shape.height_pct = Math.max(1, round2(short * (variant === 'leader_line' ? 20 : 8) / h))
    }
    add(shape)
  }
  return <div className="studio-draw-panel">
    <div className="draw-tabs" role="group" aria-label="画图工具分类">
      {(['all', ...keys] as const).map(key => <button type="button" key={key} aria-pressed={active === key}
        onClick={() => { setActive(key); if (key !== 'all' && key !== 'freehand') setBrush(null) }}>
        {key === 'all' ? '全部' : categories[key]}
      </button>)}
    </div>
    {brush && <div className="draw-brush">
      <div className="studio-field-row"><strong><PenLine size={14} />在画布上拖动画线</strong>
        <button type="button" onClick={() => setBrush(null)}><Check size={15} />完成绘制</button></div>
      <div className="studio-field-row">
        <StudioColorPicker layer={brush} field="stroke_color" update={patch => setBrush({ ...brush, ...patch })} />
        <label>粗细
          <input className="studio-range" aria-label="画笔粗细" type="range" value={brush.stroke_width_pct}
            min={.1} max={20} step={.1} onChange={e => setBrush({ ...brush,
              stroke_width_pct: clamp(e.target.valueAsNumber, .1, 20) })} />
          <output>{Math.max(1, Math.round(Math.min(width, height) * brush.stroke_width_pct / 100))}px</output>
        </label>
      </div>
    </div>}
    {thumbnails.filter(group => active === 'all' || group.category === active).map(({ category, entries }) =>
      <section key={category}>
        <strong>{categories[category]}</strong>
        <div className="draw-presets">
          {entries.map(({ variant, label, index, example }) =>
            <button key={variant} type="button" aria-label={label} title={label} disabled={disabled}
              aria-pressed={category === 'freehand' ? brush?.variant === variant : undefined}
              onClick={() => choose(variant)}>
              <Miniature shape={example} index={index} /><span>{label}</span>
            </button>)}
        </div>
      </section>)}
  </div>
}
