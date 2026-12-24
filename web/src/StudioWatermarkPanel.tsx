import { ArrowLeft, Copy, ImagePlus, Trash2 } from 'lucide-react'
import { ANCHOR_GRID, type WatermarkLayer } from './studioRecipe'
import { Slider, TileSettings } from './StudioTextPanel'

export function StudioWatermarkPanel({ layer, missing, update, replace, duplicate, close, remove, heightPct }: {
  layer: WatermarkLayer
  remove?: () => void
  heightPct: number
  missing: boolean
  update: (patch: Partial<WatermarkLayer>) => void
  replace: () => void
  duplicate?: () => void
  close: () => void
}) {
  const tiled = layer.mode === 'tile'
  const angle = tiled ? layer.tile_angle : layer.rotation
  return <aside className="studio-inspector" aria-label="水印属性">
    <div className="studio-inspector-head">
      <button type="button" className="studio-icon" aria-label="返回工具列表" onClick={close}><ArrowLeft size={17} /></button>
      <strong>水印属性</strong>
      {duplicate && <button type="button" className="studio-icon" title="复制水印" onClick={duplicate}><Copy size={16} /></button>}
      {remove && <button type="button" className="studio-icon" title="删除图层 (Delete)" aria-label="删除图层"
        onClick={remove}><Trash2 size={16} /></button>}
    </div>
    <div className="studio-inspector-content">
      <section className="studio-style-block">
        {missing && <small className="studio-warning-box">公共 Logo 已删除，请换一张图片。</small>}
        <button type="button" className="studio-btn" onClick={replace}><ImagePlus size={15} />替换水印图片</button>
        <div className="studio-seg">
          <button type="button" className={tiled ? '' : 'is-active'} onClick={() => update({ mode: 'single' })}>单个水印</button>
          <button type="button" className={tiled ? 'is-active' : ''} onClick={() => update({ mode: 'tile' })}>全屏水印</button>
        </div>
        <Slider label="大小" caption="大小（宽）" value={Math.round(layer.scale_pct)} min={1} max={200} unit="%"
          change={scale_pct => update({ scale_pct, scale_base: layer.scale_base })} />
        <Slider label="高度" min={1} max={200} unit="%" value={Math.max(1, Math.min(200, Math.round(heightPct)))}
          change={scale_y_pct => update({ scale_y_pct, scale_base: layer.scale_base })} />
        <div className="studio-field-row">
          <small>{layer.scale_y_pct == null ? '原始比例' : '宽高独立'}</small>
          <button type="button" className="studio-reset-scale" disabled={layer.scale_y_pct == null}
            onClick={() => update({ scale_y_pct: null })}>恢复原始比例</button>
        </div>
        <Slider label="不透明度" value={Math.round(layer.opacity * 100)} unit="%" change={n => update({ opacity: n / 100 })} />
        <Slider label={tiled ? '平铺角度' : '旋转'} value={Math.round(angle)} min={-180} max={180} unit="°"
          change={value => update(tiled ? { mode: 'tile', tile_angle: value } : { mode: 'single', rotation: value })} />
      </section>
      <section className="studio-style-block">
        {tiled ? <>
          <strong>平铺排列</strong>
          <TileSettings layer={layer} update={patch => update({ mode: 'tile', ...patch })} />
          <div className="studio-seg">
            {[[0, '对齐'], [25, '错开 ¼'], [50, '错开 ½']].map(([value, label]) =>
              <button type="button" key={value} className={layer.tile_stagger_pct === value ? 'is-active' : ''}
                onClick={() => update({ mode: 'tile', tile_stagger_pct: Number(value) })}>{label}</button>)}
          </div>
        </> : <>
          <strong>位置</strong>
          <div className="studio-anchor-grid studio-dots">
            {ANCHOR_GRID.map(({ value, label }) => <button key={value} type="button" aria-label={label} title={label}
              className={'studio-anchor-btn ' + (layer.anchor === value ? 'is-active' : '')}
              onClick={() => update({
                mode: 'single', anchor: value, offset_x_pct: value.includes('left') ? 3 : value.includes('right') ? -3 : 0,
                offset_y_pct: value.includes('top') ? 3 : value.includes('bottom') ? -3 : 0,
              })} />)}
          </div>
          <small className="studio-muted">在画布上拖动元素，拉动四角等比缩放，拉动四边可横向/纵向自由拉缩。</small>
        </>}
      </section>
    </div>
  </aside>
}
