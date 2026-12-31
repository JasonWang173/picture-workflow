import { useRef, useState } from 'react'
import {
  AlignCenter, AlignLeft, AlignRight, ArrowLeft, Bold, ChevronRight, Copy, RotateCcw, Trash2,
} from 'lucide-react'
import { ANCHOR_GRID, clamp, type TextLayer, type TextOverride } from './studioRecipe'
import { STROKE_STEPS_PER_EM, textStrokeRadius, type StudioFontInfo } from './studioCanvas'
import { FontStatus, StudioFontLibrary } from './StudioFontLibrary'
import { SaveTextSnippet } from './StudioTextLibrary'
import { fontName, type FontState } from './studioFonts'

import { currentStylesKey, getStyles, readStyle, type SavedStyle } from './studioStyles'

function StyleShelf({ layer, fonts, update }: {
  layer: TextLayer; fonts: StudioFontInfo[]; update: (patch: TextOverride) => void
}) {
  const [saved, setSaved] = useState(() => getStyles())
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const store = (next: SavedStyle[]) => {
    try {
      localStorage.setItem(currentStylesKey(), JSON.stringify(next))
      setSaved(next)
      setName('')
      setError('')
    } catch { setError('浏览器未允许保存样式，请检查本地存储。') }
  }
  const save = () => {
    const style = readStyle(layer)
    if (!style) return setError('请检查字体和样式参数。')
    if (saved.some(s => s.name === name.trim())) return setError('该名称已存在，请换个名称。')
    if (saved.length >= 24) return setError('最多保存 24 个，请先删除不常用的样式。')
    store([{ name: name.trim(), style }, ...saved])
  }
  return <details className="studio-style-shelf">
    <summary>我的文字样式 · {saved.length}</summary>
    <small>保存在本浏览器，套用时保留文案与位置。</small>
    <div><input aria-label="样式名称" placeholder="例如 门店标题" maxLength={24} value={name}
      onChange={e => { setName(e.target.value); setError('') }}/>
      <button type="button" className="studio-btn" disabled={!name.trim()} onClick={save}>保存样式</button></div>
    {error && <small role="alert">{error}</small>}
    {saved.map(item => {
      const font = fonts.find(f => f.id === item.style.font_id)
      return <div key={item.name}>
        <button className="studio-btn" type="button" title={font ? fontName(font) : '字体不可用'}
          onClick={() => update(item.style)} disabled={!font}>
          <b style={{ color: item.style.color, WebkitTextStroke: item.style.stroke_enabled ? '1px ' + item.style.stroke_color : '', paintOrder: 'stroke fill' }}>字</b>
          <span>{item.name}{!font && ' · 字体不可用'}</span></button>
        <button type="button" className="studio-icon" aria-label={'删除样式' + item.name}
          onClick={() => store(saved.filter(value => value !== item))}><Trash2 size={14}/></button>
      </div>
    })}
  </details>
}

const colors = ['#FFFFFF', '#000000', '#FFCD38', '#F66D32', '#E73749', '#4968ED', '#20A48D']
const looks = [
  { name: '白字黑边', color: '#FFFFFF', stroke: '#000000' },
  { name: '黑字白边', color: '#181B24', stroke: '#FFFFFF' },
  { name: '亮黄黑边', color: '#FFCD38', stroke: '#171719' },
  { name: '红字白边', color: '#E73749', stroke: '#FFFFFF' },
]

export function NumberBox({ label, value, min, max, change, unit }: {
  label: string; value: number; min: number; max: number; change: (v: number) => void; unit?: string
}) {
  const [draft, setDraft] = useState<string | null>(null)
  return (
    <div className="studio-number">
      <input type="number" aria-label={label} min={min} max={max} value={draft ?? value}
        onFocus={(e) => e.target.select()}
        onChange={(e) => {
          setDraft(e.target.value)
          const n = e.target.valueAsNumber
          if (Number.isInteger(n) && n >= min && n <= max) change(n)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
        }}
        onBlur={() => {
          if (draft) {
            const next = clamp(Math.round(Number(draft)), min, max)
            if (Number.isFinite(next) && next !== value) change(next)
          }
          setDraft(null)
        }} />
      {unit && <span>{unit}</span>}
    </div>
  )
}

export function Slider({ label, caption, value, min = 0, max = 100, unit, change }: {
  label: string; caption?: string; value: number; min?: number; max?: number; unit?: string; change: (v: number) => void
}) {
  return (
    <div className="studio-style-row">
      <span>{caption ?? label}</span>
      <input className="studio-range" type="range" aria-label={label + '滑杆'} min={min} max={max}
        value={value} onChange={(e) => change(e.target.valueAsNumber)} />
      <NumberBox label={label} value={value} min={min} max={max} change={change} unit={unit} />
    </div>
  )
}

export function Palette({ label, value, change }: { label: string; value: string; change: (color: string) => void }) {
  return (
    <div className="studio-palette">
      <span>{label}</span>
      <div className="studio-swatch-row">
        {colors.map((color) => (
          <button key={color} type="button" className={`studio-swatch ${color === value ? 'is-active' : ''}`}
            style={{ background: color }} aria-label={label + ' ' + color} aria-pressed={color === value}
            onClick={() => change(color)} />
        ))}
        <label className="studio-color-wheel" title="自定义颜色">
          <input type="color" aria-label={'自定义' + label} value={value === 'transparent' ? '#FFFFFF' : value}
            onChange={(e) => change(e.target.value.toUpperCase())} />
        </label>
      </div>
    </div>
  )
}

function Effect({ label, enabled, change, children }: {
  label: string; enabled: boolean; change: (enabled: boolean) => void; children: React.ReactNode
}) {
  return (
    <section className="studio-style-block">
      <label className="studio-field-row">
        <strong>{label}</strong>
        <span className="studio-mini-switch">
          <input type="checkbox" checked={enabled} onChange={(event) => change(event.target.checked)} />
          <span />
        </span>
      </label>
      {enabled && children}
    </section>
  )
}

export function StudioTextPanel({ layer, fonts, defaultFontId, fontState, retryFont, width, height, update, duplicate, close, remove }: {
  layer: TextLayer; fonts: StudioFontInfo[]; defaultFontId: string; width: number; height: number
  fontState?: FontState; retryFont: (font: StudioFontInfo) => void
  update: (patch: TextOverride) => void; duplicate?: () => void; close: () => void; remove?: () => void
}) {
  const [libraryOpen, setLibraryOpen] = useState(false)
  const [effect, setEffect] = useState<'stroke' | 'background' | 'shadow'>('stroke')
  const fontButton = useRef<HTMLButtonElement>(null)
  const shortEdge = Math.min(width, height)
  const base = layer.font_size_base === 'width' ? width : shortEdge
  const fontPx = Math.max(10, Math.round(base * layer.font_size_pct / 100))
  const strokeSize = layer.stroke_size ?? Math.min(100, Math.round(
    STROKE_STEPS_PER_EM * textStrokeRadius({ ...layer, stroke_enabled: true }, shortEdge, fontPx) / fontPx))
  const currentFont = fonts.find((font) => font.id === (layer.font_id || defaultFontId))
  if (libraryOpen) return (
    <StudioFontLibrary fonts={fonts} current={currentFont} content={layer.content} state={fontState} retry={retryFont}
      select={font_id => update({ font_id })} close={() => {
        setLibraryOpen(false)
        requestAnimationFrame(() => fontButton.current?.focus())
      }} />
  )
  const family = currentFont?.id.replace(/-(light|regular|medium|bold|black)$/, '')
  const pairedFont = currentFont && fonts.find((font) =>
    font.id === family + (currentFont.weight >= 600 ? '-regular' : '-bold'))
  const anchorPosition = (value: TextLayer['anchor']) => ({
    tile_enabled: false,
    anchor: value,
    offset_x_pct: value.includes('left') ? 4 : value.includes('right') ? -4 : 0,
    offset_y_pct: value.includes('top') ? 5 : value.includes('bottom') ? -5 : 0,
  })
  const aligned = anchorPosition(layer.anchor)
  return (
    <aside className="studio-inspector studio-text-properties" aria-label="文字属性">
      <div className="studio-inspector-head">
        <button type="button" className="studio-icon" aria-label="返回工具列表" onClick={close}><ArrowLeft size={17} /></button>
        <strong>文字属性</strong>
        {duplicate && <button type="button" className="studio-icon" title="复制文字" onClick={duplicate}><Copy size={16} /></button>}
        {remove && <button type="button" className="studio-icon" title="删除图层 (Delete)" aria-label="删除图层"
          onClick={remove}><Trash2 size={16} /></button>}
      </div>
      <div className="studio-inspector-content">
        <section className="studio-style-block">
          <textarea className="studio-textarea" aria-label="文字内容" placeholder="输入文字，可换行" maxLength={500}
            value={layer.content} onChange={(e) => update({ content: e.target.value })} />
          <SaveTextSnippet layer={{ ...layer, font_id: layer.font_id || defaultFontId, stroke_size: strokeSize }} />
          <div className="studio-font-row">
            <button ref={fontButton} className="studio-font-trigger" type="button" aria-label="打开字体库"
              title={currentFont ? fontName(currentFont) : '选择字体'} onClick={() => setLibraryOpen(true)}>
              <span>{currentFont ? fontName(currentFont) : '选择字体'}</span>
              <small>字体库<ChevronRight size={13} /></small>
            </button>
            <NumberBox label="字号" value={fontPx} min={Math.max(10, Math.round(base * 0.008))}
              max={Math.max(10, Math.round(base * 0.3))} unit="px"
              change={(n) => update({ font_size_base: layer.font_size_base, font_size_pct: clamp(n * 100 / base, 0.8, 30) })} />
          </div>
          <FontStatus font={currentFont} state={fontState} retry={retryFont} />
          <Palette label="字色" value={layer.color} change={(color) => update({ color })} />
          <div className="studio-align">
            {pairedFont && <button type="button" title="粗体" aria-pressed={currentFont!.weight >= 600}
              onClick={() => update({ font_id: pairedFont.id })}><Bold size={16} /></button>}
            {([['left', '左对齐', AlignLeft], ['center', '居中对齐', AlignCenter], ['right', '右对齐', AlignRight]] as const).map(([align, title, Icon]) => (
              <button type="button" key={align} aria-pressed={layer.align === align} title={title} onClick={() => update({ align })}>
                <Icon size={16} />
              </button>
            ))}
          </div>
        </section>
        <div className="studio-seg studio-effects" role="tablist" aria-label="文字效果">
          {([['stroke', '描边'], ['background', '背景'], ['shadow', '投影']] as const).map(([key, label]) =>
            <button key={key} type="button" role="tab" className={effect === key ? 'is-active' : ''}
              aria-selected={effect === key} onClick={() => setEffect(key)}>{label}</button>)}
        </div>
        <div role="tabpanel">
          {effect === 'stroke' && <>
            <div className="studio-looks">
              {looks.map(({ name, color, stroke }) =>
                <button type="button" key={name} aria-label={name}
                  aria-pressed={layer.stroke_enabled && layer.color === color && layer.stroke_color === stroke}
                  onClick={() => update({ color, stroke_enabled: true, stroke_size: strokeSize || 5,
                    stroke_color: stroke, enabled: true })}>
                  <span style={{ color, WebkitTextStroke: '1.6px ' + stroke, paintOrder: 'stroke fill' }}>样例</span>{name}
                </button>)}
            </div>
            <Effect label="描边" enabled={layer.stroke_enabled}
              change={(on) => update({ stroke_enabled: on, ...(on && !strokeSize ? { stroke_size: 5 } : {}) })}>
              <Palette label="边色" value={layer.stroke_color} change={(stroke_color) => update({ stroke_enabled: true, stroke_color })} />
              <Slider label="粗细" value={strokeSize} change={(stroke_size) => update({ stroke_enabled: true, stroke_size })} />
            </Effect>
          </>}
          {effect === 'background' && <Effect label="背景" enabled={layer.bg_enabled} change={(bg_enabled) => update({ bg_enabled })}>
            <Palette label="底色" value={layer.bg_color} change={(bg_color) => update({ bg_enabled: true, bg_color })} />
            <Slider label="背景浓度" value={Math.round(layer.bg_opacity * 100)} unit="%" change={(n) => update({ bg_enabled: true, bg_opacity: n / 100 })} />
            <Slider label="圆角" max={15} value={layer.bg_radius_pct} unit="%" change={(bg_radius_pct) => update({ bg_enabled: true, bg_radius_pct })} />
          </Effect>}
          {effect === 'shadow' && <Effect label="投影" enabled={layer.shadow_enabled} change={(shadow_enabled) => update({ shadow_enabled })}>
            <Palette label="影色" value={layer.shadow_color} change={(shadow_color) => update({ shadow_enabled: true, shadow_color })} />
            <Slider label="投影浓度" value={Math.round(layer.shadow_opacity * 100)} unit="%" change={(n) => update({ shadow_enabled: true, shadow_opacity: n / 100 })} />
          </Effect>}
        </div>
        <section className="studio-style-block studio-stretch">
          <div className="studio-field-row"><strong>排版与拉伸</strong>
            <button type="button" className="studio-reset-scale"
              disabled={(layer.stretch_x ?? 1) === 1 && (layer.stretch_y ?? 1) === 1}
              onClick={() => update({ stretch_x: 1, stretch_y: 1 })}>恢复比例</button>
          </div>
          <Slider label="最大宽度" min={10} value={layer.max_width_pct} unit="%" change={max_width_pct => update({ max_width_pct })} />
          <Slider label="横向拉伸" min={40} max={250} value={Math.round((layer.stretch_x ?? 1) * 100)} unit="%"
            change={n => update({ stretch_x: n / 100 })} />
          <Slider label="纵向拉伸" min={40} max={250} value={Math.round((layer.stretch_y ?? 1) * 100)} unit="%"
            change={n => update({ stretch_y: n / 100 })} />
          <small>左右拖动调换行宽度，按住 Shift 拉伸字形。</small>
        </section>
        <details className="studio-advanced">
          <summary>更多设置 · 位置、排版与水印</summary>
          <section className="studio-style-block">
            <Slider label="不透明度" value={Math.round(layer.opacity * 100)} unit="%" change={(n) => update({ opacity: n / 100 })} />
            <Slider label="旋转" value={Math.round(layer.rotation)} min={-180} max={180} unit="°" change={(rotation) => update({ rotation })} />
            <label className="studio-field-row">超宽处理
              <select aria-label="超宽处理" value={layer.overflow_mode}
                onChange={(e) => update({ overflow_mode: e.target.value as TextLayer['overflow_mode'] })}>
                <option value="wrap">自动换行</option><option value="shrink">缩小字号</option>
              </select>
            </label>
            {!layer.tile_enabled && <div className="studio-field-row">
              <div className="studio-anchor-grid studio-dots" aria-label="文字位置">
                {ANCHOR_GRID.map(({ value, label }) => <button key={value} type="button" title={label} aria-label={label}
                  className={`studio-anchor-btn ${layer.anchor === value && aligned.offset_x_pct === layer.offset_x_pct && aligned.offset_y_pct === layer.offset_y_pct ? 'is-active' : ''}`}
                  onClick={() => update(anchorPosition(value))} />)}
              </div>
              <button type="button" className="studio-btn studio-btn-ghost" onClick={() =>
                update({ ...anchorPosition('center'), rotation: 0 })}>
                <RotateCcw size={13} />复位
              </button>
            </div>}
          </section>
          <StyleShelf layer={{ ...layer, font_id: layer.font_id || defaultFontId, stroke_size: strokeSize }} fonts={fonts} update={update} />
          <Effect label="全屏水印" enabled={layer.tile_enabled} change={tile_enabled => update({ tile_enabled })}>
            <TileSettings layer={layer} update={patch => update({ tile_enabled: true, ...patch })} />
          </Effect>
        </details>
      </div>
    </aside>
  )
}

type TileOptions = Pick<TextLayer, 'tile_stagger_pct' | 'tile_spacing_pct'>

export function TileSettings({ layer, update }: { layer: TileOptions; update: (patch: Partial<TileOptions>) => void }) {
  return <>
    <Slider label="间距" min={2} unit="%" value={layer.tile_spacing_pct} change={tile_spacing_pct => update({ tile_spacing_pct })} />
    <Slider label="交错" unit="%" value={layer.tile_stagger_pct} change={tile_stagger_pct => update({ tile_stagger_pct })} />
  </>
}
