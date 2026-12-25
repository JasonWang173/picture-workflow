import { useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { extension, type Group } from '../naming'
import { buildFilenameSegments, ruleBlocks, type NamingRule } from '../namingRules'

export default function FilenameAnatomy({ rule, group, sequence, focusedField, errors }: {
  rule: NamingRule; group: Group; sequence: number; focusedField?: string; errors: string[]
}) {
  const [copied, setCopied] = useState('')
  const sourceName = group.sources[0]?.name
  const blocks = ruleBlocks(rule)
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
      <button type="button" className="nm-plain" onClick={copy}>
        {copied === name ? <Check size={15}/> : <Copy size={15}/>}
        {copied === name ? '已复制' : copied === 'failed' ? '请手动复制' : '复制文件名'}
      </button>
    </div>
    <div className="nm-segments" aria-hidden="true">
      {parts.map(({ kind, text, blockId }, index) => {
        const field = kind !== 'sep' && kind !== 'ext'
        const focused = field && blockId === focusedField
        const invalid = field && errors.includes(blockId)
        return <span key={index} data-kind={kind} data-block-id={field ? blockId : undefined}
          className={(focused ? 'is-focused ' : '') + (invalid ? 'is-invalid' : '')}>
          <span key={text} className="nm-segment-text">{text}</span>
        </span>
      })}
    </div>
    <div className="nm-fullname" aria-live="polite">{name}</div>
  </section>
}
