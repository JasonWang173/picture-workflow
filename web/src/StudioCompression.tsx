import { ChevronDown, RotateCcw } from 'lucide-react'
import { useRef } from 'react'
import { compressionDraft, createDefaultRecipe, parseCompressionTarget,
  type CompressionConfig, type CompressionDraft, type OutputFormat, type SizeUnit } from './studioRecipe'

export function StudioCompression({ config, change, draft, edit, scope, local, mixedTarget, flexible, open, toggle }: {
  config: CompressionConfig
  change: (patch: Partial<CompressionConfig>) => void
  draft: CompressionDraft
  edit: (draft: CompressionDraft | null, combine?: boolean) => void
  scope: string
  local: boolean
  mixedTarget: boolean
  flexible: boolean
  open: boolean
  toggle: () => void
}) {
  const { value, unit, strategy } = draft
  const kb = parseCompressionTarget(value, unit)
  const typing = useRef(false)
  const option = (mode: CompressionDraft['strategy'], label: string, detail: string) =>
    <label className="studio-compression-option">
      <input type="radio" name="compression-strategy" aria-label={label} checked={strategy === mode}
        disabled={!config.enabled} onClick={() => change({ enabled: true, strategy: mode })} readOnly />
      <span>{label}<small>{detail}</small></span>
    </label>
  return <section className="studio-compression-card" aria-label="图片压缩">
    <div className="studio-section-head">
      <label className="studio-compression-title">
        <input type="checkbox" aria-label="开启图片压缩" checked={config.enabled}
          onChange={e => { edit(null); change({ enabled: e.target.checked }) }} />
        图片压缩
      </label>
      <div className="studio-section-head-right">
        <button className="studio-icon" type="button" title="重置压缩选项" disabled={!config.enabled}
          onClick={() => {
            const { target_kb, strategy } = createDefaultRecipe().compression
            edit(null)
            change({ enabled: true, target_kb, strategy })
            if (!open) toggle()
          }}>
          <RotateCcw size={15} />
        </button>
        <button type="button" className="studio-icon" aria-expanded={open} aria-label={open ? '收起图片压缩' : '展开图片压缩'}
          onClick={toggle}><ChevronDown size={16} /></button>
      </div>
    </div>
    {open && <div className="studio-compression-options">
      {option('clarity', '清晰度优先', '尽量保留文字和画面细节')}
      <div className="studio-limit-row">
        <label htmlFor="studio-compression-limit">{local ? '本图小于' : '每张均小于'}</label>
        <input id="studio-compression-limit" className="studio-input" inputMode={unit === 'KB' ? 'numeric' : 'decimal'}
          disabled={!config.enabled} value={value} aria-invalid={kb === null} aria-describedby="studio-compression-help"
          onFocus={e => { typing.current = false; e.target.select() }}
          onBlur={() => { typing.current = false }}
          onChange={e => {
            const raw = e.target.value
            edit({ ...draft, value: raw }, typing.current)
            if (parseCompressionTarget(raw, unit) !== null) typing.current = e.target === document.activeElement
          }}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && kb !== null) e.currentTarget.blur()
            if (e.key === 'Escape') { typing.current = false; edit(null) }
          }} />
        <select className="studio-select" aria-label="大小单位" disabled={!config.enabled} value={unit}
          onChange={e => {
            const unit = e.target.value as SizeUnit
            edit(kb === null ? { ...draft, unit } : compressionDraft({ ...config, strategy, target_kb: kb }, unit))
          }}>
          <option>KB</option><option>MB</option>
        </select>
      </div>
      <small id="studio-compression-help" className={kb === null ? 'studio-warning-inline' : ''}>
        {!config.enabled ? '压缩已关闭，导出不限制体积。'
          : kb === null ? (unit === 'KB' ? '请输入 10 至 20000 的整数。' : '请输入 0.01 至 20，最多三位小数。')
          : flexible ? '10 KB 至 20 MB · 必要时等比缩小' : '10 KB 至 20 MB · 保持设定尺寸'}
      </small>
      {option('compact', '缩小优先', '在相同上限内进一步减小体积')}
      {!local && mixedTarget && config.enabled && kb !== null && <button type="button" className="studio-btn"
        onClick={() => change({ enabled: true, target_kb: kb })}>统一为本图上限</button>}
    </div>}
    <small role="status">{kb === null && config.enabled ? '上限无效，未应用' : local ? '仅当前图' : scope}</small>
  </section>
}

export function StudioFormat({ config, change, mixed }: {
  mixed: boolean
  config: CompressionConfig
  change: (format: OutputFormat) => void
}) {
  return <details className="studio-file-section">
    <summary>输出格式 · {{ original: '保持原格式', jpeg: 'JPG', png: 'PNG', webp: 'WebP' }[config.output_format]}<ChevronDown size={16} /></summary>
    <div className="studio-field">
      <label className="studio-field-row">输出格式
        <select className="studio-select studio-format" value={config.output_format}
          onChange={e => change(e.target.value as OutputFormat)}>
          <option value="original">保持原格式</option><option value="jpeg">JPG</option>
          <option value="png">PNG</option><option value="webp">WebP</option>
        </select>
      </label>
      {mixed && <button type="button" className="studio-btn"
        onClick={() => change(config.output_format)}>统一为本图格式</button>}
      {config.output_format === 'jpeg' && <small>JPG 会填实透明区域。</small>}
      {config.output_format === 'png' && config.enabled && <small>先无损优化，必要时减少颜色，保留透明度。</small>}
      {config.output_format === 'original' && <small>
        JPG、PNG 和 WebP 保持原编码，JPG 透明补边会填实。其他来源仅可另存为 JPG 或 PNG。
      </small>}
    </div>
  </details>
}
