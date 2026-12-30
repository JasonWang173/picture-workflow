import { useState } from 'react'
import { blockTone } from './tokenTone'
import { ArrowLeft, ArrowRight, Plus, Sparkles, Trash2 } from 'lucide-react'
import { beijingDay, blankGroup } from '../naming'
import {
  buildFilenameSegments, formatRuleDate, smartParseExample, type BlockJoiner, type FieldCharset,
  type NamingBlock, type RuleFields,
} from '../namingRules'

type Kind = NamingBlock['kind']
const labels = {
  fixed: '固定文字', field: '手动输入项', creator: '创作者', date: '日期', seq: '序号', original: '原文件名',
}
const joiners: BlockJoiner[] = ['-', '_', '+', '']

export function blockCaption(block: NamingBlock): string {
  switch (block.kind) {
    case 'fixed': return block.text || '输入文字'
    case 'field': return '{' + (block.label || '字段名称') + '}'
    case 'creator': return '{创作者}'
    case 'date': return formatRuleDate(beijingDay(), block.format)
    case 'seq': return '1'.padStart(block.pad, '0')
    case 'original': return '{原文件名}'
  }
}

// Each new manual field has its own key, even across different pasted examples.
function newId() {
  return 'b' + Array.from(crypto.getRandomValues(new Uint32Array(3)), n => n.toString(36)).join('')
}

function changeKind(block: NamingBlock, kind: Kind): NamingBlock {
  const { joiner } = block
  const id = (block.id === 'product' || block.id === 'id') ? newId() : block.id
  const base = { id, joiner }
  switch (kind) {
    case 'fixed': return { ...base, kind, text: block.kind === 'field' ? block.label : '' }
    case 'field': return { ...base, kind, label: '', charset: 'alnum_cn', group_by: false }
    case 'date': return { ...base, kind, format: 'YYYYMMDD' }
    case 'seq': return { ...base, kind, pad: 2 }
    case 'original': case 'creator': return { ...base, kind }
  }
}

function FormPreview({ blocks, username }: { blocks: NamingBlock[]; username: string }) {
  const fields = blocks.filter(b => b.kind === 'field')
  const inputs = blocks.flatMap(b => b.kind === 'field' ? [b.label || '未命名字段'] : b.kind === 'creator' ? ['创作者'] : [])
  const values = Object.fromEntries(fields.map(b => [b.id, b.charset === 'digits' ? '1234' :
    b.charset === 'alnum' ? 'A1' : b.label || '输入内容']))
  const group = { ...blankGroup(username), date: beijingDay(), values }
  return <div className="nm-form-preview" aria-live="polite">
    <strong>使用时的表单</strong>
    <p>{inputs.length ? inputs.join(' · ') : '无需填写表单，拖入文件即可批量改名'}</p>
    {['.mp4', '.jpg'].map((ext, i) => {
      const number = '0' + (i + 1)
      const name = buildFilenameSegments({ blocks }, group, i + 1, ext, '原文件名' + number + ext)
        .map(s => s.text).join('')
      return <div key={ext}><b>{number}</b><span>{name}</span></div>
    })}
  </div>
}

export default function RuleBuilder({ initial, username, editing, busy, error, onSave }: {
  initial: RuleFields; username: string; editing: boolean; busy: boolean; error: string
  onSave: (data: RuleFields, select: boolean) => void
}) {
  const [name, setName] = useState(initial.name)
  const [blocks, setBlocks] = useState(initial.blocks)
  const [example, setExample] = useState('')
  const [selected, setSelected] = useState(0)
  const [hint, setHint] = useState('')
  const block = blocks[selected]

  function parse() {
    const next = smartParseExample(example)
    if (!next.length) return setHint('请先粘贴完整的示例文件名。')
    if (next.length > 20) return setHint('拆解结果超过 20 块，请缩短示例后重试。')
    setBlocks(next.map(b => ({ ...b, id: newId() })))
    setSelected(0)
    setHint('')
  }

  function replace(next: NamingBlock) {
    setHint('')
    setBlocks(blocks.map(b => b.id === next.id ? next : b))
  }
  function append() {
    setBlocks([...blocks, { id: newId(), kind: 'fixed', text: '', joiner: blocks.length ? '-' : '' }])
    setSelected(blocks.length)
    setHint('')
  }
  function move(offset: number) {
    const target = selected + offset
    const next = blocks.slice()
    // Keep the connector at each boundary, including the empty first one.
    next[selected] = { ...blocks[target], joiner: block.joiner }
    next[target] = { ...block, joiner: blocks[target].joiner }
    setBlocks(next)
    setSelected(target)
  }
  function remove() {
    const next = blocks.filter(b => b !== block)
    if (next.length) next[0] = { ...next[0], joiner: '' }
    setBlocks(next)
    setSelected(Math.max(0, Math.min(selected, next.length - 1)))
    setHint('')
  }
  function blocked(kind: Kind) {
    const count = blocks.filter(b => b.kind === kind && b !== block).length
    if (kind === 'field') return count >= 6 ? '最多添加 6 个手动输入项' : ''
    if (kind !== 'fixed' && count) return labels[kind] + '已在其他积木中使用'
    return ''
  }
  function submit(select: boolean) {
    if (!name) return setHint('请填写规则名称。')
    if (!blocks.length) return setHint('请先拆解示例或追加积木。')
    const incomplete = blocks.findIndex(b => (b.kind === 'fixed' && !b.text) || (b.kind === 'field' && !b.label))
    if (incomplete >= 0) {
      setSelected(incomplete)
      return setHint('请补全第 ' + (incomplete + 1) + ' 块的文字或字段名称。')
    }
    setHint('')
    onSave({ name, blocks }, select)
  }

  return <fieldset disabled={busy} className="nm-builder">
    <div className="nm-section"><h3>{editing ? '编辑规则' : '新建规则'}</h3><small>{blocks.length} / 20 块</small></div>
    <label>规则名称<input value={name} placeholder="为这条规则命名" onChange={e => setName(e.target.value)}/></label>
    <div className="nm-parse">
      <input aria-label="示例文件名" value={example} placeholder="粘贴一条完整示例文件名，含或不含后缀均可"
        onChange={e => setExample(e.target.value)} onKeyDown={e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); parse() }
        }}/>
      <button type="button" onClick={parse}><Sparkles size={15}/>智能拆成积木</button>
    </div>
    <div className="nm-chain" aria-label="规则积木">
      {blocks.map((b, i) => <div className="nm-link" key={b.id}>
        {i > 0 && <button type="button" className="nm-join" aria-label={'切换第 ' + (i + 1) + ' 块前的分隔符'}
          title="点击切换分隔符" onClick={() => replace({ ...b, joiner: joiners[(joiners.indexOf(b.joiner) + 1) % joiners.length] })}>
          {b.joiner || '无'}</button>}
        <button type="button" className="nm-block" data-kind={b.kind} data-tone={blockTone(b, blocks)} aria-pressed={i === selected}
          onClick={() => { setSelected(i); setHint('') }}>
          <small>{labels[b.kind]}</small><strong>{blockCaption(b)}</strong>
        </button>
      </div>)}
      <button type="button" className="nm-append" disabled={blocks.length >= 20} onClick={append}><Plus size={14}/>追加积木</button>
    </div>
    {block ? <div className="nm-inspector">
      <div className="nm-section"><strong>第 {selected + 1} 块</strong><small>点击积木间的圆点切换分隔符</small></div>
      <div className="nm-choices" aria-label="积木类型">
        {(Object.keys(labels) as Kind[]).map(kind => {
          const reason = blocked(kind)
          return <button key={kind} type="button" aria-pressed={block.kind === kind}
            disabled={!!reason} title={reason} onClick={() => { if (kind !== block.kind) replace(changeKind(block, kind)) }}>
            {labels[kind]}</button>
        })}
      </div>
      {(Object.keys(labels) as Kind[]).some(kind => blocked(kind)) &&
        <small>灰色选项已在其他积木使用或达到数量上限。</small>}
      {block.kind === 'fixed' && <label>固定内容<input value={block.text} placeholder="最多 60 个字符"
        onChange={e => replace({ ...block, text: e.target.value })}/></label>}
      {block.kind === 'field' && <>
        <div className="nm-field-properties">
          <label>字段名称<input value={block.label} placeholder="使用时显示的标题" onChange={e => replace({ ...block, label: e.target.value })}/></label>
          <label>允许字符<select value={block.charset} onChange={e => replace({ ...block, charset: e.target.value as FieldCharset })}>
            <option value="alnum_cn">中英文+数字</option><option value="digits">仅数字</option><option value="alnum">仅字母+数字</option>
          </select></label>
        </div>
        <label className="nm-inline"><input type="checkbox" checked={!!block.group_by}
          onChange={e => replace({ ...block, group_by: e.target.checked })}/>作为序号分组依据</label>
      </>}
      {block.kind === 'date' && <div className="nm-choices" aria-label="日期格式">
        {(['YYYYMMDD', 'YYMMDD', 'MMDD', 'YYYY-MM-DD'] as const).map(format =>
          <button key={format} aria-pressed={format === block.format} onClick={() => replace({ ...block, format })}>{format}</button>)}
      </div>}
      {block.kind === 'seq' && <div className="nm-choices" aria-label="序号位数">
        {([1, 2, 3, 4] as const).map(pad =>
          <button key={pad} aria-pressed={pad === block.pad} onClick={() => replace({ ...block, pad })}>{pad} 位</button>)}
      </div>}
      {block.kind === 'creator' && <p>自动填入登录账号，加入清单前可手动修改。</p>}
      {block.kind === 'original' && <p>使用每个原文件的名称，原扩展名统一放在末尾。</p>}
      <div className="nm-choices nm-reorder">
        <button disabled={!selected} onClick={() => move(-1)}><ArrowLeft size={14}/>左移</button>
        <button disabled={selected === blocks.length - 1} onClick={() => move(1)}>右移<ArrowRight size={14}/></button>
        <button onClick={remove}><Trash2 size={14}/>删除此块</button>
      </div>
    </div> : <small>先拆解一条文件名，或从第一块固定文字开始。</small>}
    {blocks.length > 0 && <FormPreview blocks={blocks} username={username}/>}
    {(hint || error) && <p role="alert">{hint || error}</p>}
    <div className="nm-actions">
      <button type="button" onClick={() => submit(false)}>保存规则</button>
      <button type="button" className="nm-export" onClick={() => submit(true)}>保存并使用</button>
    </div>
  </fieldset>
}
