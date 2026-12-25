import { useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { extension, type Group } from '../naming'
import { buildFilenameSegments, type NamingField, type NamingRule } from '../namingRules'

export default function FilenameAnatomy({ rule, group, sequence, focusedField, errors }: {
  rule: NamingRule; group: Group; sequence: number; focusedField?: NamingField; errors: NamingField[]
}) {
  const [copied, setCopied] = useState('')
  const parts = buildFilenameSegments(rule, {
    ...group, product: group.product || '{商品名称}', creator: group.creator || '{创作者}', id: group.id || '{商品ID}',
  }, sequence, extension(group.sources[0]?.name || 'file.mp4'))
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
      {parts.map(({ kind, text }, index) => {
        const field = kind === 'seq' ? 'startSeq' : kind
        const invalid = errors.some(error => error === field)
        return <span key={index} data-kind={kind}
          className={(field === focusedField ? 'is-focused ' : '') + (invalid ? 'is-invalid' : '')}>{text}</span>
      })}
    </div>
    <div className="nm-fullname" aria-live="polite">{name}</div>
  </section>
}
