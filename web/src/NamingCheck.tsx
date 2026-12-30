import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { checkSummary, groupTitle, previousProductId, serial, type Group, type Inspection, type Issue, type Row } from './naming'
import type { NamingRule } from './namingRules'
import type { RenamePlan } from './namingRename'

export function ConfirmRename({ plan, onCancel, onConfirm }: {
  plan: RenamePlan; onCancel: () => void; onConfirm: () => void
}) {
  const modal = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = modal.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  const action = plan.reverting ? '恢复原名' : '原路径重命名'
  const [confirmed, setConfirmed] = useState(false)
  const conflicts = plan.pairs.map(({ from, id }) => {
    const old = id && previousProductId(from)
    return !plan.reverting && old && old !== id
  })
  const count = conflicts.filter(Boolean).length
  return <dialog ref={modal} className="nm-confirm" aria-labelledby="nm-confirm-title"
    onCancel={e => { e.preventDefault(); e.stopPropagation(); onCancel() }}
    onDragOver={e => { e.preventDefault(); e.stopPropagation() }}
    onDrop={e => { e.preventDefault(); e.stopPropagation() }}>
    <header>
      <h2 id="nm-confirm-title">确认{action}</h2>
      <p>将在「{plan.folder}」内更改 <strong>{plan.pairs.length}</strong> 个文件名。</p>
      <small>{plan.root ? '每个文件逐字节校验通过后才移除旧文件。请勿同时编辑、移动文件或关闭网页。'
        : '将核对大小和修改时间，直接在原目录改名。遇到重名或文件变动时停止。'}</small>
      {count > 0 && <label className="nm-id-warning"><input type="checkbox" checked={confirmed}
        onChange={event => setConfirmed(event.target.checked)} />我已核对并确认更改 {count} 个文件的原商品 ID</label>}
    </header>
    <ol aria-label="文件改名前后对照" tabIndex={0}>
      {plan.pairs.map(({ from, to, product, id }, i) => <li key={from}>
        {(plan.pairs[i - 1]?.id !== id || plan.pairs[i - 1]?.product !== product) &&
          <b>{product}{id && ' · 商品 ID ' + id}</b>}
        {conflicts[i] && <strong className="nm-id-warning">原商品 ID 与本组不同</strong>}
        <small>{from}</small><span>→ {to}</span>
      </li>)}
    </ol>
    <footer>
      <button type="button" onClick={onCancel}>取消</button>
      <button type="button" className="nm-export" disabled={!!count && !confirmed} onClick={onConfirm}>{plan.reverting ? '确认恢复原名' : '确认替换旧文件名'}</button>
    </footer>
  </dialog>
}

export function CheckReport({ report, onDetails }: { report: Inspection; onDetails?: () => void }) {
  return <section className="nm-report" aria-label="命名检查报告">
    <header><strong>检查汇总</strong>
      {onDetails && <button type="button" className="nm-plain" onClick={onDetails}>查看全部文件名</button>}
    </header>
    <dl>{checkSummary(report).map(({ label, value, bad }) =>
      <div key={label} className={bad ? 'nm-problem' : ''}>
        <dt><b aria-hidden="true">{bad ? '!' : '✓'}</b>{label}</dt>
        <dd>{value}</dd>
      </div>
    )}</dl>
    {!!report.skipped && <p>添加时已跳过 {report.skipped} 个完全相同的副本。</p>}
    {report.requireId && <small>商品 ID 仅核对清单内的对应关系，首次填写请对照商品资料。</small>}
  </section>
}

type CheckProps = {
  rule: NamingRule
  groups: Group[]
  plan: Row[][]
  count: number
  done: number
  issues: Issue[]
  report: Inspection | null
  options: ReactNode
  exportLabel: string
  onClose: () => void
  onExport: () => void
}

export default function NamingCheck({
  rule, groups, plan, count, done, issues, report, options, exportLabel, onClose, onExport,
}: CheckProps) {
  const modal = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = modal.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])

  const problems = useMemo(() => {
    const map = new Map<string, string[]>()
    for (const issue of issues) {
      const key = issue.sequence === undefined ? String(issue.group) : issue.group + '-' + issue.sequence
      const messages = map.get(key) ?? []
      messages.push(issue.message)
      map.set(key, messages)
    }
    return map
  }, [issues])

  const approved = !!report?.approval
  const status = !report ? '正在检查命名' : approved ? '检查通过，可以导出' : '检查未通过，请修改后重新检查'
  let position = 0
  return <dialog ref={modal} className="nm-review" aria-labelledby="nm-review-title"
    onCancel={e => { e.preventDefault(); e.stopPropagation(); onClose() }}
    onDragOver={e => { e.preventDefault(); e.stopPropagation() }}
    onDrop={e => { e.preventDefault(); e.stopPropagation() }}>
    <header className="nm-review-header">
      <h2 id="nm-review-title">命名检查</h2>
      <span>已检查 {done} / {count} 个文件</span>
      <button type="button" className="nm-close" aria-label="关闭命名检查" onClick={onClose}>×</button>
    </header>
    <progress className="nm-review-progress" aria-label="命名检查进度" value={done} max={count} />
    <div className="nm-review-body">
      <div className="nm-review-list" role="region" aria-label="全部导出文件名" tabIndex={0}>
        {plan.map((rows, index) => {
          const groupIssues = problems.get(String(index))
          return <section key={index}>
            <h3><span>{serial(index + 1)}</span>{groupTitle(groups[index], index, rule)}<small>{rows.length} 个文件</small></h3>
            {groupIssues?.map(message => <p className="nm-review-error" key={message}>{message}</p>)}
            <ol>{rows.map(row => {
              const number = ++position
              const errors = problems.get(index + '-' + row.sequence)
              const failed = !!groupIssues || !!errors
              const pending = number > done
              const label = pending ? '待检查' : failed ? '需核对' : '检查通过'
              return <li key={row.sequence} className={pending ? 'is-pending' : failed ? 'is-failed' : 'is-passed'}>
                <span className="nm-review-name">{row.name}</span>
                <b role="img" aria-label={label}>{pending ? '·' : failed ? '!' : '✓'}</b>
                {!pending && errors?.map(message => <p key={message}>{message}</p>)}
              </li>
            })}</ol>
          </section>
        })}
      </div>
      <aside className="nm-review-summary">
        {report ? <CheckReport report={report} /> : <p>正在逐个核对文件，完成后显示检查汇总。</p>}
      </aside>
    </div>
    <footer className="nm-review-footer">
      <div className="nm-review-decision">
        <strong className={report && !approved ? 'nm-problem' : ''} role="status">{status}</strong>
        {report && !approved
          ? <button type="button" className="nm-plain" onClick={() => {
            modal.current?.querySelector('.nm-review-error, .is-failed')?.scrollIntoView({ block: 'center' })
          }}>定位首个问题</button>
          : approved && options}
      </div>
      <button type="button" onClick={onClose}>{report ? '返回清单' : '后台检查'}</button>
      <button type="button" className="nm-export" disabled={!approved} onClick={onExport}>{exportLabel}</button>
    </footer>
  </dialog>
}
