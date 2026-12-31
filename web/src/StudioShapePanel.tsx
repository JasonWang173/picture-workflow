import {
  AlignCenterHorizontal, AlignCenterVertical, AlignEndHorizontal, AlignEndVertical, AlignStartHorizontal,
  AlignStartVertical, ArrowDown, ArrowLeft, ArrowUp, Copy, FlipHorizontal, FlipVertical, Link2,
  LockKeyhole, Scissors, Trash2, Unlink2,
} from 'lucide-react'
import { NumberBox, Slider } from './StudioTextPanel'
import { StudioColorPicker } from './StudioColorPicker'
import { inverseAnchorOffset, type StudioFontInfo } from './studioCanvas'
import { fontName } from './studioFonts'
import { clamp, round2 } from './studioRecipe'
import { alignShape, shapeBox, type LineCapStyle, type ShapeLayer } from './studioShapes'

const alignments = [
  ['left', '左对齐', AlignStartVertical], ['center', '水平居中', AlignCenterVertical], ['right', '右对齐', AlignEndVertical],
  ['top', '顶对齐', AlignStartHorizontal], ['middle', '垂直居中', AlignCenterHorizontal], ['bottom', '底对齐', AlignEndHorizontal],
] as const
const caps: Record<LineCapStyle, string> = {
  none: '无', arrow: '实心箭头', open_arrow: '开放箭头', dot: '圆点', bar: '竖杠',
}

function Toggle({ label, active, change }: { label: string; active: boolean; change: (flag: boolean) => void }) {
  return <label className="draw-switch"><span>{label}</span><span className="studio-mini-switch">
    <input type="checkbox" checked={active} aria-label={label} onChange={e => change(e.target.checked)} /><span />
  </span></label>
}

type Props = {
  layer: ShapeLayer
  width: number
  height: number
  fonts?: StudioFontInfo[]
  update: (patch: Partial<ShapeLayer>, merge?: boolean) => void
  move?: (step: 1 | -1) => void
  remove?: () => void
  duplicate?: () => void
  close: () => void
}

export function StudioShapePanel({ layer, width, height, fonts = [], update, duplicate, move, remove, close }: Props) {
  const isShape = layer.category === 'shape'
  const cutout = layer.fill_mode === 'cutout'
  const radius = layer.corner_radius_pct
  const independent = layer.corner_radii_pct
  const { w, h, x, y } = shapeBox(layer, width, height)
  const short = Math.max(1, Math.min(width, height))
  function size(horizontal: boolean, px: number) {
    if (layer.lock_aspect) {
      const targetPct = px * 100 / (horizontal ? width : height)
      const basePct = horizontal ? layer.width_pct : layer.height_pct
      const minFactor = Math.max(1 / layer.width_pct, 1 / layer.height_pct)
      const maxFactor = Math.min(200 / layer.width_pct, 200 / layer.height_pct)
      const factor = clamp(targetPct / Math.max(0.01, basePct), minFactor, Math.max(minFactor, maxFactor))
      update({
        width_pct: clamp(round2(layer.width_pct * factor), 1, 200),
        height_pct: clamp(round2(layer.height_pct * factor), 1, 200),
      })
    } else update(horizontal ? { width_pct: clamp(round2(px * 100 / width), 1, 200) }
      : { height_pct: clamp(round2(px * 100 / height), 1, 200) })
  }
  const position = (nx: number, ny: number) => update(inverseAnchorOffset(width, height, w, h, layer.anchor, nx, ny))
  const colorProps = { layer, update }
  return <aside className="studio-inspector studio-shape-panel" aria-label="图形属性">
    <div className="studio-inspector-head">
      <button type="button" className="studio-icon" aria-label="返回工具列表" onClick={close}><ArrowLeft size={16} /></button>
      <strong>图形属性</strong>
      {duplicate && <button type="button" title="复制图形" aria-label="复制图形" className="studio-icon"
        onClick={duplicate}><Copy size={15} /></button>}
      {move && <>
        <button type="button" title="上移一层" aria-label="上移一层" className="studio-icon" onClick={() => move(1)}><ArrowUp size={15} /></button>
        <button type="button" title="下移一层" aria-label="下移一层" className="studio-icon" onClick={() => move(-1)}><ArrowDown size={15} /></button>
      </>}
      <button type="button" title="锁定图形" aria-label="锁定图形" className="studio-icon"
        onClick={() => update({ locked: true })}><LockKeyhole size={15} /></button>
      {remove && <button type="button" title="删除图层 (Delete)" aria-label="删除图层" className="studio-icon"
        onClick={remove}><Trash2 size={15} /></button>}
    </div>
    <div className="studio-inspector-content">
      <section className="studio-style-block">
        {isShape && <>
          <div className="studio-field-row draw-fill">
            <strong>填充</strong>
            <StudioColorPicker {...colorProps} field="fill_color" />
            <button type="button" className="draw-cutout" aria-label="透明挖空" aria-pressed={cutout}
              onClick={() => update({ fill_mode: cutout ? 'solid' : 'cutout' })}><Scissors size={13} />透明挖空</button>
          </div>
          {cutout && <small className="draw-tip">透明区会穿透下方图层，导出 PNG 可保留透明效果。</small>}
        </>}
        <Slider label="不透明度" value={Math.round(layer.opacity * 100)} unit="%" change={n => update({ opacity: n / 100 })} />
        {(layer.variant === 'rect' || layer.variant === 'rounded_rect') && <>
          <Toggle label="独立四角" active={!!independent} change={on =>
            update({ corner_radii_pct: on ? [radius, radius, radius, radius] : null })} />
          {independent ? <div className="draw-grid">
            {(['左上', '右上', '左下', '右下'] as const).map((name, i) => {
              const index = [0, 1, 3, 2][i]
              return <label key={name}>{name}
                <NumberBox label={name + '圆角'} value={independent[index]} min={0} max={50} unit="%" change={n => {
                  const radii: typeof independent = [...independent]
                  radii[index] = n
                  update({ corner_radii_pct: radii })
                }} />
              </label>
            })}
          </div> : <Slider label="圆角" value={radius} min={0} max={50} unit="%" change={n => update({ corner_radius_pct: n })} />}
        </>}
      </section>
      <section className="studio-style-block">
        {isShape ? <Toggle label="描边" active={layer.stroke_enabled} change={on => update({ stroke_enabled: on })} /> : <strong>线条</strong>}
        {(!isShape || layer.stroke_enabled) && <>
          <div className="studio-field-row">
            <StudioColorPicker {...colorProps} field="stroke_color" />
            <div className="studio-seg draw-styles">
              {([['solid', '实线'], ['dashed', '虚线'], ['dotted', '点线']] as const).map(([style, label]) =>
                <button key={style} type="button" aria-label={'线型' + label} title={label} aria-pressed={style === layer.stroke_style}
                  className={style === layer.stroke_style ? 'is-active' : ''} onClick={() => update({ stroke_style: style })}>
                  <i style={{ borderTopStyle: style }} />
                </button>)}
            </div>
          </div>
          <Slider label={isShape ? '描边宽度' : '线宽'} min={Math.max(1, Math.round(short * .001))} max={Math.round(short * .2)} unit="px"
            value={Math.max(1, Math.round(short * layer.stroke_width_pct / 100))}
            change={n => update({ stroke_width_pct: clamp(round2(n * 100 / short), .1, 20) })} />
          {!isShape && <div className="draw-grid">
            {(['start_cap', 'end_cap'] as const).map((key, i) =>
              <label key={key}>{i ? '终点' : '起点'}<select className="studio-select" aria-label={i ? '终点样式' : '起点样式'}
                value={layer[key] ?? 'none'} onChange={e => update({ [key]: e.target.value })}>
                {Object.entries(caps).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select></label>)}
          </div>}
        </>}
      </section>
      {layer.category === 'callout' && <section className="studio-style-block">
        <strong>标注文字</strong>
        <input className="studio-input" aria-label="标注文字" maxLength={80} value={layer.callout_text ?? ''}
          onChange={e => update({ callout_text: e.target.value })} />
        <div className="studio-field-row">
          <select aria-label="标注字体" className="studio-select" value={layer.callout_font_id ?? ''}
            onChange={e => update({ callout_font_id: e.target.value })}>
            <option value="">默认字体</option>
            {fonts.map(f => <option key={f.id} value={f.id}>{fontName(f)}</option>)}
          </select>
          <StudioColorPicker {...colorProps} field="callout_text_color" />
        </div>
        <Slider label="标注字号" min={1} max={15} unit="%" value={layer.callout_font_size_pct ?? 4}
          change={n => update({ callout_font_size_pct: n })} />
      </section>}
      <section className="studio-style-block">
        <Toggle label="阴影" active={layer.shadow_enabled} change={shadow_enabled => update({ shadow_enabled })} />
        {layer.shadow_enabled && <>
          <div className="studio-field-row">阴影颜色<StudioColorPicker {...colorProps} field="shadow_color" /></div>
          <Slider label="阴影深度" value={Math.round(layer.shadow_opacity * 100)} unit="%"
            change={n => update({ shadow_opacity: n / 100 })} />
          <Slider label="阴影模糊" max={Math.round(short * .05)} value={Math.round(short * layer.shadow_blur_pct / 100)}
            unit="px" change={n => update({ shadow_blur_pct: clamp(round2(n * 100 / short), 0, 5) })} />
          {(['shadow_offset_x_pct', 'shadow_offset_y_pct'] as const).map((key, i) => {
            const side = i ? height : width, limit = Math.round(side * .1)
            return <Slider key={key} label={i ? '阴影 Y' : '阴影 X'} min={-limit} max={limit}
              value={Math.round(side * layer[key] / 100)} unit="px"
              change={n => update({ [key]: clamp(round2(n * 100 / side), -10, 10) })} />
          })}
        </>}
      </section>
      <section className="studio-style-block">
        <div className="studio-field-row"><strong>尺寸与位置</strong>
          <button type="button" className="draw-ratio" aria-pressed={!!layer.lock_aspect}
            onClick={() => update({ lock_aspect: !layer.lock_aspect })}>
            {layer.lock_aspect ? <Link2 size={14} /> : <Unlink2 size={14} />}锁定比例</button>
        </div>
        <div className="draw-grid">
          <label>宽<NumberBox label="图形宽度" min={Math.max(1, Math.round(width / 100))} max={width * 2}
            value={w} unit="px" change={n => size(true, n)} /></label>
          <label>高<NumberBox label="图形高度" min={Math.max(1, Math.round(height / 100))} max={height * 2}
            value={h} unit="px" change={n => size(false, n)} /></label>
          <label>X<NumberBox label="图形位置 X" min={-width} max={width} value={x} unit="px" change={n => position(n, y)} /></label>
          <label>Y<NumberBox label="图形位置 Y" min={-height} max={height} value={y} unit="px" change={n => position(x, n)} /></label>
        </div>
        <div className="studio-seg draw-align">
          {alignments.map(([side, label, Icon]) => <button type="button" title={label} aria-label={label} key={side}
            onClick={() => update(alignShape(layer, width, height, side))}><Icon size={16} /></button>)}
        </div>
        <Slider label="旋转" min={-180} max={180} unit="°" value={layer.rotation} change={rotation => update({ rotation })} />
        <div className="studio-seg draw-flip">
          <button type="button" aria-pressed={!!layer.flip_x} onClick={() => update({ flip_x: !layer.flip_x })}>
            <FlipHorizontal size={14} />水平翻转</button>
          <button type="button" aria-pressed={!!layer.flip_y} onClick={() => update({ flip_y: !layer.flip_y })}>
            <FlipVertical size={14} />垂直翻转</button>
        </div>
      </section>
    </div>
  </aside>
}
