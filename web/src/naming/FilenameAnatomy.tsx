import { useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { extension, type Group } from '../naming'
import { buildFilenameSegments, ruleBlocks, type NamingRule } from '../namingRules'
import { blockTone } from './tokenTone'

const labels = { creator: '创作者', date: '日期', seq: '序号' }

export default function FilenameAnatomy({ rule, group, sequence, focusedField, errors }: {
  rule: NamingRule; group: Group; sequence: number; focusedField?: string; errors: string[]
}) {
  const [copied, setCopied] = useState('')
  const sourceName = group.sources[0]?.name
  const blocks = ruleBlocks(rule)
  const active = blocks.find(b => b.id === focusedField)
  const label = active?.kind === 'field' ? active.label
    : active && active.kind !== 'fixed' && active.kind !== 'original' ? labels[active.kind] : ''
  const parts = buildFilenameSegments(rule, group, sequence, extension(sourceName || 'file.mp4'), sourceName)
    .map(part => {
      if (part.text) return part
      const block = blocks.find(b => b.id === part.blockId)
      return { ...part, text: block?.kind === 'field' ? '{' + block.label + '}' : '{创作者}' }
    })
  const name = parts.map(part => part.text).join('')
  async function copy() {
    try {
      await navigator.clipboard.writeText(name)
      setCopied(name)
    } catch { setCopied('failed') }
    window.setTimeout(() => setCopied(''), 2000)
  }
  return <section className="nm-preview" aria-label="命名预览">
    <div className="nm-section">
      <strong>命名预览</strong>
      <div className="nm-focus-hint" role="status">
        {active && label ? <span className="nm-focus-badge" data-tone={blockTone(active, blocks)} data-invalid={errors.includes(active.id)}>
          <i className="nm-tone-dot" aria-hidden="true"/>正在修改：{label}
        </span> : blocks.some(b => b.kind === 'field' || b.kind === 'creator')
          ? <small>点击下方输入框，对应片段将高亮弹动</small> : null}
      </div>
      <button type="button" className="nm-plain" onClick={copy}>
        {copied === name ? <Check size={15}/> : <Copy size={15}/>}
        {copied === name ? '已复制' : copied === 'failed' ? '请手动复制' : '复制文件名'}
      </button>
    </div>
    <div className={'nm-segments' + (label ? ' has-focus' : '')} aria-hidden="true">
      {parts.map(({ kind, text, blockId }, index) => {
        const block = kind !== 'sep' && kind !== 'ext' ? blocks.find(b => b.id === blockId) : undefined
        const focused = block && block.id === focusedField
        const invalid = block && errors.includes(block.id)
        return <span key={index} data-kind={kind} data-block-id={block?.id} data-tone={block && blockTone(block, blocks)}
          data-wide={text.length > 8 || undefined}
          className={(focused ? 'is-focused ' : '') + (invalid ? 'is-invalid' : '')}>
          <span key={text} className="nm-segment-text">{text}</span>
        </span>
      })}
    </div>
    <div className="nm-fullname" aria-live="polite">{name}</div>
  </section>
}
