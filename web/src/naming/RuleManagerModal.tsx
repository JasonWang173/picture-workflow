import { useLayoutEffect, useRef, useState } from 'react'
import { LockKeyhole, Plus, X } from 'lucide-react'
import { buildFilenameSegments, createNamingRule, deleteNamingRule, updateNamingRule,
  type NamingRule, type RuleFields } from '../namingRules'

const blank: RuleFields = {
  name: '', prefix: '', mid_tag: '', separator: '-', id_separator: '+', seq_pad: 2, require_id: true,
}

function format(rule: RuleFields) {
  const group = { product: '{商品名称}', creator: '{创作者}', date: '{日期}', id: '{商品ID}' }
  return buildFilenameSegments({ ...rule, prefix: rule.prefix || '{前缀}' }, group, 1, '{原后缀}')
    .map(part => part.text).join('')
}

export default function RuleManagerModal({ rules, activeId, inUse, onChange, onClose }: {
  rules: NamingRule[]; activeId: string; inUse: boolean
  onChange: (rules: NamingRule[], select?: NamingRule) => void; onClose: () => void
}) {
  const modal = useRef<HTMLDialogElement>(null)
  const [draft, setDraft] = useState(blank)
  const [editing, setEditing] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useLayoutEffect(() => {
    const dialog = modal.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  function edit(rule?: NamingRule) {
    setEditing(rule?.id ?? '')
    const { name, prefix, mid_tag, separator, id_separator, seq_pad, require_id } = rule ?? blank
    setDraft({ name, prefix, mid_tag, separator, id_separator, seq_pad, require_id })
    setError('')
    modal.current?.querySelector<HTMLInputElement>('input')?.focus()
  }
  async function submit(select: boolean) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const rule = editing ? await updateNamingRule(editing, draft) : await createNamingRule(draft)
      onChange(editing ? rules.map(r => r.id === editing ? rule : r) : [...rules, rule],
        select || activeId === editing ? rule : undefined)
      edit()
      if (select) onClose()
    } catch (err) { setError(err instanceof Error ? err.message : '保存失败') }
    finally { setBusy(false) }
  }
  async function remove(rule: NamingRule) {
    if (busy || rule.builtin || !window.confirm('从团队规则库删除「' + rule.name + '」？')) return
    setBusy(true)
    setError('')
    try {
      await deleteNamingRule(rule.id)
      onChange(rules.filter(r => r.id !== rule.id), activeId === rule.id ? rules[0] : undefined)
      if (editing === rule.id) edit()
    } catch (err) { setError(err instanceof Error ? err.message : '删除失败') }
    finally { setBusy(false) }
  }
  return <dialog ref={modal} className="nm-manager" aria-labelledby="nm-manager-title" aria-busy={busy}
    onCancel={e => { e.preventDefault(); if (!busy) onClose() }}
    onDrop={e => { e.preventDefault(); e.stopPropagation() }} onDragOver={e => { e.preventDefault(); e.stopPropagation() }}>
    <header>
      <h2 id="nm-manager-title">团队命名规则</h2>
      <button className="nm-close" disabled={busy} aria-label="关闭规则管理" onClick={onClose}><X size={18}/></button>
    </header>
    <div className="nm-rule-body">
      <section>
        <div className="nm-section"><h3>规则库 · {rules.length}</h3>
          <button disabled={busy} onClick={() => edit()}><Plus size={15}/>新建规则</button></div>
        {rules.map(rule => {
          const locked = rule.id === activeId && inUse
          return <article className="nm-rule-item" key={rule.id}>
            <strong>{rule.name}</strong>
            {rule.builtin && <small><LockKeyhole size={13}/> 内置保护</small>}
            <p>{format(rule)}</p>
            {locked && !rule.builtin && <small>待导出清单正在使用此规则，切换规则或清空清单后才能修改或删除。</small>}
            <div className="nm-actions">
              {!rule.builtin && <>
                <button disabled={busy || locked} onClick={() => edit(rule)}>编辑</button>
                <button disabled={busy || locked} onClick={() => remove(rule)}>删除</button>
              </>}
              <button disabled={busy || activeId === rule.id} onClick={() => { onChange(rules, rule); onClose() }}>
                {activeId === rule.id ? '当前规则' : '使用规则'}</button>
            </div>
          </article>
        })}
      </section>
      <fieldset disabled={busy}>
        <h3>{editing ? '编辑规则' : '新建规则'}</h3>
        <label>规则名称<input value={draft.name} placeholder="最多 40 个字符" onChange={e => setDraft({ ...draft, name: e.target.value })}/></label>
        <label>固定前缀<input value={draft.prefix} placeholder="最多 60 个字符" onChange={e => setDraft({ ...draft, prefix: e.target.value })}/></label>
        <label>渠道标签<input value={draft.mid_tag} placeholder="可选" onChange={e => setDraft({ ...draft, mid_tag: e.target.value })}/></label>
        <div className="nm-rule-selects">
          <label>分隔符<select value={draft.separator} onChange={e => setDraft({ ...draft, separator: e.target.value as RuleFields['separator'] })}>
            <option>-</option><option>_</option></select></label>
          <label>序号位数<select value={draft.seq_pad} onChange={e => setDraft({ ...draft, seq_pad: Number(e.target.value) as RuleFields['seq_pad'] })}>
            {[2, 3, 4].map(n => <option key={n}>{n}</option>)}</select></label>
          {draft.require_id && <label>ID 分隔符<select value={draft.id_separator} onChange={e => setDraft({ ...draft, id_separator: e.target.value as RuleFields['id_separator'] })}>
            <option>+</option><option>-</option><option>_</option></select></label>}
        </div>
        <label className="nm-inline"><input type="checkbox" checked={draft.require_id}
          onChange={e => setDraft({ ...draft, require_id: e.target.checked })}/>需要商品 ID</label>
        <div className="nm-rule-item"><strong>格式预览</strong><p>{format(draft)}</p></div>
        {error && <p role="alert">{error}</p>}
        <div className="nm-actions">
          <button onClick={() => submit(false)}>保存规则</button>
          <button className="nm-export" onClick={() => submit(true)}>保存并使用</button>
        </div>
      </fieldset>
    </div>
  </dialog>
}
