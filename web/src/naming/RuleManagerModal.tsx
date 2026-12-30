import { useLayoutEffect, useRef, useState } from 'react'
import { LockKeyhole, Plus, X } from 'lucide-react'
import { createNamingRule, deleteNamingRule, ruleBlocks, updateNamingRule, type NamingRule, type RuleFields } from '../namingRules'
import RuleBuilder, { blockCaption } from './RuleBuilder'
import { blockTone } from './tokenTone'

export default function RuleManagerModal({ username, rules, activeId, inUse, onChange, onClose }: {
  username: string; rules: NamingRule[]; activeId: string; inUse: boolean
  onChange: (rules: NamingRule[], select?: NamingRule) => void; onClose: () => void
}) {
  const modal = useRef<HTMLDialogElement>(null)
  const [initial, setInitial] = useState<RuleFields>({ name: '', blocks: [] })
  const [version, setVersion] = useState(0)
  const [editing, setEditing] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useLayoutEffect(() => {
    const dialog = modal.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  function edit(rule?: NamingRule, copy = false) {
    setEditing(copy ? '' : rule?.id ?? '')
    const rawBlocks = rule ? ruleBlocks(rule) : []
    const cloned = copy
      ? rawBlocks.map((b, idx) => (b.id === 'product' || b.id === 'id')
        ? { ...b, id: 'b' + Date.now().toString(36) + idx.toString(36) + Math.random().toString(36).slice(2, 6) }
        : { ...b })
      : rawBlocks
    setInitial({ name: copy ? '' : rule?.name ?? '', blocks: cloned })
    setVersion(n => n + 1)
    setError('')
    requestAnimationFrame(() => modal.current?.querySelector<HTMLInputElement>('.nm-builder input')?.focus())
  }
  async function submit(draft: RuleFields, select: boolean) {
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
      <section className="nm-library">
        <div className="nm-section"><h3>规则库 · {rules.length}</h3>
          <button disabled={busy} onClick={() => edit()}><Plus size={15}/>新建空白规则</button></div>
        {rules.map(rule => {
          const locked = rule.id === activeId && inUse
          const blocks = ruleBlocks(rule)
          return <article className="nm-rule-item" key={rule.id}>
            <strong>{rule.name}</strong>
            {rule.builtin && <small><LockKeyhole size={13}/> 内置保护</small>}
            <div className="nm-rule-format">{blocks.map(b => <span key={b.id}>
              {b.joiner}<b data-kind={b.kind} data-tone={blockTone(b, blocks)}>{blockCaption(b)}</b></span>)}</div>
            {locked && !rule.builtin && <small>待导出清单正在使用此规则，切换规则或清空清单后才能修改或删除。</small>}
            <div className="nm-actions">
              {rule.builtin && <button disabled={busy} onClick={() => edit(rule, true)}>以此为蓝本复制新建</button>}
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
      <RuleBuilder key={version} initial={initial} username={username} editing={!!editing}
        busy={busy} error={error} onSave={submit}/>
    </div>
  </dialog>
}
