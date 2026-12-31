import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { Check, X } from 'lucide-react'
import { getConfirmedTabUser } from './authEvents'
import { clamp } from './studioRecipe'
import { defaultGradient, type ShapeFillMode, type ShapeLayer } from './studioShapes'

const presets = [
  '#00FF00', '#000000', '#FFFFFF', '#FFD333', '#FF7026', '#F02B41', '#D73688', '#754CDB',
  '#143058', '#376BEA', '#12B5D8', '#16AC89', '#406D34', '#A65D35', '#E7C393', '#ABB6C7',
]
const fields = {
  fill_color: '填充颜色', stroke_color: '描边颜色', shadow_color: '阴影颜色', callout_text_color: '标注文字颜色',
}
type Field = keyof typeof fields
const modes: Record<ShapeFillMode, string> = { solid: '纯色', gradient: '渐变', none: '无填充', cutout: '透明挖空' }
const hex6 = /^#[0-9a-f]{6}$/i

function recentKey() {
  const username = getConfirmedTabUser()
  return username ? 'studio-recent-colors:' + username : null
}

function readRecent() {
  try {
    const key = recentKey()
    const colors = key && JSON.parse(localStorage.getItem(key) || '[]')
    return Array.isArray(colors) ? colors.filter((v): v is string => typeof v === 'string' && hex6.test(v)).slice(0, 8) : []
  } catch { return [] }
}

function remember(colors: string[]) {
  try {
    const key = recentKey()
    if (key) localStorage.setItem(key, JSON.stringify([...new Set([...colors, ...readRecent()])].slice(0, 8)))
  } catch { /* Storage may be unavailable in a private tab. */ }
}

function toHSV(hex: string, lastHue = 0) {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
  const v = Math.max(r, g, b), delta = v - Math.min(r, g, b)
  const hue = v === r ? g - b : v === g ? b - r : r - g
  const h = delta ? ((hue / delta + (v === r ? 0 : v === g ? 2 : 4)) * 60 + 360) % 360 : lastHue
  return { h, s: v ? delta / v : 0, v }
}

function toHex({ h, s, v }: ReturnType<typeof toHSV>) {
  const channel = (n: number) => {
    const k = (n + h / 60) % 6
    const c = v * (1 - s * Math.max(0, Math.min(k, 4 - k, 1)))
    return Math.round(c * 255).toString(16).padStart(2, '0')
  }
  return ('#' + channel(5) + channel(3) + channel(1)).toUpperCase()
}

type Props = {
  layer: ShapeLayer
  field: Field
  update: (patch: Partial<ShapeLayer>, merge?: boolean) => void
}

function Swatches({ colors, color, pick }: { colors: string[]; color: string; pick: (hex: string) => void }) {
  return <div className="draw-palette">
    {colors.map(hex => <button type="button" key={hex} aria-label={hex} aria-pressed={hex === color}
      title={hex === '#00FF00' ? '绿幕 #00FF00' : hex} style={{ background: hex }} onClick={() => pick(hex)}>
      {hex === color && <Check size={15} strokeWidth={3} />}
    </button>)}
  </div>
}

function ColorDialog({ layer, field, update, close }: Props & { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const edited = useRef(false)
  const [recent] = useState(readRecent)
  const fill = field === 'fill_color'
  const mode = fill ? layer.fill_mode : 'solid'
  const gradient = layer.fill_gradient ?? defaultGradient
  const [stop, setStop] = useState<'start_color' | 'end_color'>('start_color')
  const color = mode === 'gradient' ? gradient[stop] : layer[field] ?? layer.stroke_color
  const [hsv, setHSV] = useState(() => toHSV(color))
  const [input, setInput] = useState<string | null>(null)
  const [alphaDraft, setAlphaDraft] = useState<string | null>(null)
  const alpha = field === 'shadow_color' ? 'shadow_opacity' : 'opacity'
  const opacity = Math.round(layer[alpha] * 100)
  const showColor = mode === 'solid' || mode === 'gradient'
  useLayoutEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])
  function apply(patch: Partial<ShapeLayer>) {
    // Treat a continuous color adjustment, including the SV plane, as one undo step.
    update(patch, edited.current)
    edited.current = true
  }
  function finish() {
    if (edited.current && showColor) remember(mode === 'gradient' ? [gradient.start_color, gradient.end_color] : [color])
    close()
  }
  function switchMode(next: ShapeFillMode) {
    if (mode === next) return
    apply({ fill_mode: next, ...(next === 'none' && { stroke_enabled: true }) })
    setHSV(toHSV(next === 'gradient' ? gradient[stop] : layer.fill_color))
  }
  function setColor(hex: string) {
    if (mode === 'gradient') apply({ fill_gradient: { ...gradient, [stop]: hex } })
    else apply({ [field]: hex })
  }
  function pick(hex: string) {
    setHSV(toHSV(hex, hsv.h))
    setColor(hex)
  }
  function adjust(patch: Partial<typeof hsv>) {
    const next = { ...hsv, ...patch }
    setHSV(next)
    setColor(toHex(next))
  }
  const [angleDraft, setAngleDraft] = useState<string | null>(null)
  function point(e: PointerEvent<HTMLDivElement>) {
    const r = e.currentTarget.getBoundingClientRect()
    adjust({ s: clamp((e.clientX - r.left) / r.width, 0, 1), v: 1 - clamp((e.clientY - r.top) / r.height, 0, 1) })
  }
  return <dialog className="studio-color-picker" ref={dialog} aria-label={fields[field]} onCancel={finish}
    onClick={e => { if (e.target === e.currentTarget) finish() }}>
    <div className="draw-picker-body">
      <div className="studio-field-row">
        <strong>{fields[field]}</strong>
        <button type="button" className="studio-icon" aria-label="关闭取色器" onClick={finish}><X size={16} /></button>
      </div>
      {fill && <div className="studio-seg draw-fill-modes">{(Object.keys(modes) as ShapeFillMode[]).map(m =>
        <button type="button" key={m} aria-pressed={mode === m} className={mode === m ? 'is-active' : ''}
          onClick={() => switchMode(m)}>{modes[m]}</button>)}</div>}
      {mode === 'gradient' && <div className="draw-gradient">
        {(['start_color', 'end_color'] as const).map((name, i) =>
          <button type="button" key={name} aria-pressed={stop === name}
            onClick={() => { setStop(name); setHSV(toHSV(gradient[name])) }}>
            <i style={{ background: gradient[name] }} />{i ? '终点' : '起点'}
          </button>)}
        <label>角度<input type="number" aria-label="渐变角度" value={angleDraft ?? gradient.angle_deg} min={0} max={360}
          onFocus={e => e.target.select()}
          onChange={e => {
            setAngleDraft(e.target.value)
            const n = e.target.valueAsNumber
            if (Number.isFinite(n) && n >= 0 && n <= 360) apply({ fill_gradient: { ...gradient, angle_deg: Math.round(n) } })
          }}
          onBlur={() => {
            if (angleDraft !== null && angleDraft.trim() !== '') {
              const n = Number(angleDraft)
              if (Number.isFinite(n)) apply({ fill_gradient: { ...gradient, angle_deg: clamp(Math.round(n), 0, 360) } })
            }
            setAngleDraft(null)
          }} />°</label>
        <div style={{ background: gradientCSS(layer) }} />
      </div>}
      {showColor ? <>
        <div className="draw-sv" style={{ backgroundColor: 'hsl(' + hsv.h + ' 100% 50%)' }}
          role="group" tabIndex={0} aria-label="饱和度与明度" title="左右调饱和度，上下调明度"
          onPointerDown={e => {
            if (e.button !== 0 || !e.isPrimary) return
            e.currentTarget.setPointerCapture(e.pointerId)
            point(e)
          }} onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) point(e) }}
          onKeyDown={e => {
            const delta = e.shiftKey ? .1 : .01
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') adjust({ s: clamp(hsv.s + (e.key === 'ArrowLeft' ? -delta : delta), 0, 1) })
            else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') adjust({ v: clamp(hsv.v + (e.key === 'ArrowDown' ? -delta : delta), 0, 1) })
            else return
            e.preventDefault()
          }}>
          <i style={{ left: hsv.s * 100 + '%', top: (1 - hsv.v) * 100 + '%', background: color }} />
        </div>
        <input aria-label="色相" className="draw-hue" type="range" min="0" max="360" value={hsv.h}
          onChange={e => adjust({ h: e.target.valueAsNumber })} />
        <div className="draw-hex">
          <i style={{ background: color }} />
          <label>HEX<input aria-label="HEX 颜色" maxLength={7} spellCheck={false} value={input ?? color}
            onFocus={e => e.target.select()} onBlur={() => setInput(null)}
            onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
            onChange={e => {
              const value = e.target.value.toUpperCase()
              setInput(value)
              const hex = value.startsWith('#') ? value : '#' + value
              if (hex6.test(hex)) pick(hex)
            }} /></label>
        </div>
      </> : <small>{mode === 'none' ? '保留描边，显示下方图层。' : '擦除下方图层和底图，使用 PNG 导出保留透明区域。'}</small>}
      <label className="draw-alpha">
        {field === 'shadow_color' ? '阴影透明度' : '不透明度'}
        <input aria-label="取色不透明度滑杆" type="range" min="0" max="100" value={opacity} className="studio-range"
          onChange={e => apply({ [alpha]: e.target.valueAsNumber / 100 })} />
        <input aria-label="取色不透明度" type="number" min="0" max="100" value={alphaDraft ?? opacity}
          onFocus={e => e.target.select()} onBlur={() => setAlphaDraft(null)}
          onChange={e => {
            setAlphaDraft(e.target.value)
            if (e.target.value) apply({ [alpha]: clamp(e.target.valueAsNumber, 0, 100) / 100 })
          }} />%
      </label>
      {showColor && <>
        <strong>常用颜色</strong><Swatches colors={presets} color={color} pick={pick} />
        {!!recent.length && <><strong>最近使用</strong><Swatches colors={recent} color={color} pick={pick} /></>}
      </>}
      <button type="button" className="draw-apply" onClick={finish}>完成</button>
    </div>
  </dialog>
}

function gradientCSS(layer: ShapeLayer) {
  const g = layer.fill_gradient ?? defaultGradient
  return `linear-gradient(${g.angle_deg + 90}deg, ${g.start_color}, ${g.end_color})`
}

export function StudioColorPicker(props: Props) {
  const [open, setOpen] = useState(false)
  const { layer, field } = props
  const mode = field === 'fill_color' ? layer.fill_mode : 'solid'
  const color = layer[field] ?? layer.stroke_color
  const background = mode === 'solid' ? color : mode === 'gradient' ? gradientCSS(layer) : undefined
  return <>
    <button type="button" className="draw-color" aria-label={fields[field]} title={fields[field]}
      onClick={() => setOpen(true)}>
      <i data-fill={mode} style={{ background }} />{mode === 'solid' ? color : modes[mode]}
    </button>
    {open && <ColorDialog {...props} close={() => setOpen(false)} />}
  </>
}
