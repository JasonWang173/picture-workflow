import { useState } from 'react'
import { parseCompressionTarget, type CompressionConfig, type OutputFormat, type SizeUnit } from './studioRecipe'
import { formatBytes, type StudioPreviewResult } from './studioRequest'

export function StudioCompression({ config, change, originalBytes, preview, busy, flexible }: {
  config: CompressionConfig
  change: (patch: Partial<CompressionConfig>) => void
  originalBytes?: number
  preview: StudioPreviewResult | null
  busy: boolean
  flexible: boolean
}) {
  const [unit, setUnit] = useState<SizeUnit>(config.target_kb >= 1000 ? 'MB' : 'KB')
  const [draft, setDraft] = useState<string | null>(null)
  const [restored, setRestored] = useState(false)
  const value = config.target_kb / (unit === 'MB' ? 1000 : 1)
  const next = draft === null ? config.target_kb : parseCompressionTarget(draft, unit)
  const rendered = next === config.target_kb && preview
  return <>
    <div className="studio-seg" role="group" aria-label="压缩策略">
      {([['clarity', '清晰度优先'], ['compact', '缩小优先']] as const).map(([strategy, label]) =>
        <button type="button" key={strategy} disabled={!config.enabled}
          aria-pressed={config.strategy === strategy} className={config.strategy === strategy ? 'is-active' : ''}
          onClick={() => change({ mode: 'target_kb', strategy })}>{label}</button>)}
    </div>
    <div className="studio-field">
      <div className="studio-limit-row">
        <label htmlFor="studio-compression-limit">每张均小于</label>
        <input id="studio-compression-limit" className="studio-input" inputMode={unit === 'KB' ? 'numeric' : 'decimal'}
          disabled={!config.enabled} value={draft ?? value} aria-invalid={next === null}
          aria-describedby="studio-compression-help"
          onFocus={e => { setRestored(false); e.target.select() }}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter') e.currentTarget.blur()
            if (e.key === 'Escape') setDraft(null)
          }}
          onBlur={() => {
            if (next !== null && next !== config.target_kb) change({ target_kb: next })
            setRestored(next === null)
            setDraft(null)
          }} />
        <select className="studio-select" aria-label="大小单位" disabled={!config.enabled} value={unit}
          onChange={e => { setRestored(false); setUnit(e.target.value as SizeUnit) }}>
          <option>KB</option><option>MB</option>
        </select>
      </div>
      <small id="studio-compression-help" className={next === null || restored ? 'studio-warning-inline' : 'studio-muted'}>
        {!config.enabled ? '压缩已关闭，导出不限制体积。'
          : next === null || restored ? (restored ? '已恢复原值。' : '') + (unit === 'KB' ? '请输入 10 至 20000 的整数。' : '请输入 0.01 至 20，最多三位小数。')
          : flexible ? '10 KB 至 20 MB · 必要时按比例缩小' : '10 KB 至 20 MB · 保持设定尺寸'}
      </small>
    </div>
    <div className="studio-compression-sizes" aria-live="polite">
      <span>原图 <strong title={originalBytes != null ? originalBytes + ' 字节' : undefined}>{formatBytes(originalBytes)}</strong></span>
      <span>成品 <strong title={rendered ? rendered.bytes + ' 字节' : undefined}>
        {rendered ? formatBytes(rendered.bytes) : busy ? '渲染中…' : '未渲染'}
      </strong></span>
      {rendered && <small>实际尺寸 {rendered.width} × {rendered.height} px</small>}
    </div>
    <div className="studio-field">
      <label className="studio-field-row">输出格式
        <select className="studio-select studio-format" value={config.output_format}
          onChange={e => change({ output_format: e.target.value as OutputFormat })}>
          <option value="original">原图格式</option><option value="jpeg">JPG</option>
          <option value="png">PNG</option><option value="webp">WebP</option>
        </select>
      </label>
      {config.output_format === 'jpeg' && <small className="studio-muted">JPG 会填实透明区域。</small>}
      {config.output_format === 'png' && config.enabled && <small className="studio-muted">先无损优化，必要时减少颜色，保留透明度。</small>}
    </div>
  </>
}
