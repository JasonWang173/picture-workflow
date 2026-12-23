import { useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, ImageOff, X } from 'lucide-react'
import {
  unwrittenResults, filterResults, formatBytes, overTarget, qualityLabel,
  type ResultFilter, type StudioBatchItemStatus as Item,
} from './studioRequest'

const filters = [['all', '全部'], ['unfinished', '失败 / 取消'], ['over', '体积超限'], ['warnings', '有提示']] as const
const statuses = { done: '完成', failed: '失败', cancelled: '已取消', processing: '处理中', queued: '等待中' }
const pageSize = 12
function ResultInfo({ item }: { item: Item }) {
  return <>
    <small>{formatBytes(item.original_bytes)}{item.output_bytes != null && ' → ' + formatBytes(item.output_bytes)}
      {item.width && item.height ? ' · ' + item.width + '×' + item.height : ''}</small>
    {item.format && <small>{qualityLabel(item.format, item.quality, item.has_alpha, item.subsampling)}
      {item.luma_priority && ' · 亮度优先'}{item.has_override && ' · 已微调'}</small>}
    {item.error && <small className="studio-warning-inline">{item.error}</small>}
    {item.warnings?.map((w, i) => <small key={i} className="studio-warning-inline">{w}</small>)}
  </>
}

function ReviewDialog({ item, name, original, close }: { item: Item; name: string; original?: string; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [source, setSource] = useState(false)
  const [zoom, setZoom] = useState(false)
  const [failed, setFailed] = useState(false)
  const url = source && original ? original : item.output_url!
  useEffect(() => { dialog.current?.showModal() }, [])
  return <dialog ref={dialog} className="studio-review-dialog" aria-label="成品对比" onCancel={close}>
    <div className="studio-review-toolbar">
      <strong>{source ? item.original_name : name}</strong>
      <button type="button" className="studio-btn" disabled={!original}
        aria-pressed={source} onClick={() => { setSource(!source); setFailed(false) }}>
        {original ? source ? '查看成品' : '对比原图' : '原图未关联'}</button>
      <button type="button" className="studio-btn" aria-pressed={zoom} onClick={() => setZoom(!zoom)}>
        {zoom ? '适应窗口' : '100%'}</button>
      <button className="studio-icon" type="button" onClick={close} aria-label="关闭对比"><X size={18}/></button>
    </div>
    <div className={'studio-review-image ' + (zoom ? 'is-full' : '')}>
      {failed ? <span>图片加载失败，请确认成品未过期，或重新关联本地原图。</span>
        : <img key={url} src={url} alt={source ? '本地原图' : '实际导出成品'} onError={() => setFailed(true)}/>}
    </div>
    <div className="studio-review-toolbar"><strong>{source ? '原图' : '成品'}</strong>
      {source ? <small>本地导入图片</small> : <ResultInfo item={item}/>}</div>
  </dialog>
}

function Thumb({ item }: { item: Item }) {
  const [failed, setFailed] = useState(false)
  return item.has_thumbnail && !failed
    ? <img src={item.output_url + '?thumbnail=true'} loading="lazy" alt="" onError={() => setFailed(true)}/>
    : <span>查看成品</span>
}

export function StudioResults({ items, visible, filter, setFilter, selection, setSelection, overwritten, receipts, attempted, busy, source, plannedName, retry, retryUncompressed }: {
  items: Item[]; visible: Item[]; filter: ResultFilter; setFilter: (f: ResultFilter) => void
  selection: Set<number> | null; setSelection: (value: Set<number> | null) => void
  overwritten: Set<number>; busy: boolean; source: (index: number) => string | undefined
  receipts: Map<number, { stage: 'committed' | 'cleanup' | 'verified'; target: string }>
  attempted: Set<number>
  plannedName: (index: number) => string | undefined
  retry: (index: number, current: boolean) => void
  retryUncompressed?: (index: number) => void
}) {
  const [page, setPage] = useState(0)
  const [preview, setPreview] = useState<number | null>(null)
  const current = visible.find(i => i.index === preview && i.status === 'done' && i.output_url)
  const pages = Math.ceil(visible.length / pageSize)
  const at = Math.max(0, Math.min(page, pages - 1))
  const available = unwrittenResults(visible, null, overwritten)
  const displayName = (item: Item) => receipts.get(item.index)?.target || plannedName(item.index)
    || item.output_name || item.original_name
  const toggle = (index: number) => {
    const next = new Set(selection)
    if (next.has(index)) next.delete(index)
    else next.add(index)
    setSelection(next)
  }
  return <>
    <div className="studio-review-toolbar">
      {filters.map(([key, label]) =>
        <button key={key} type="button" className="studio-btn" aria-pressed={filter === key} disabled={busy}
          onClick={() => {
            if (filter === key) return
            setPage(0)
            setFilter(key)
            setSelection(selection === null ? null : new Set())
          }}>{label} {filterResults(items, key).length}</button>)}
      {available.length > 0 && <button type="button" className="studio-btn" disabled={busy}
        onClick={() => setSelection(selection?.size === available.length ? new Set() : new Set(available.map(i => i.index)))}>
        {selection?.size === available.length ? '清空勾选' : '全选筛选结果'}</button>}
    </div>
    {!visible.length && <p>暂无符合条件的图片</p>}
    <div className="studio-result-grid">
      {visible.slice(at * pageSize, (at + 1) * pageSize).map(item => {
        const done = item.status === 'done' && !!item.output_url && !overTarget(item)
        const receipt = receipts.get(item.index)
        const name = displayName(item)
        return <article key={item.index} className={selection?.has(item.index) ? 'is-chosen' : ''}>
          {done ? <button type="button" className="studio-result-thumb" aria-label={'查看成品 ' + name} onClick={() => setPreview(item.index)}>
            <Thumb item={item}/></button> : <div className="studio-result-thumb"><ImageOff size={20}/>{overTarget(item) ? '体积超限' : statuses[item.status]}</div>}
          <label title={name}>
            {done && !receipt && <input type="checkbox" disabled={busy} checked={!!selection?.has(item.index)}
              aria-label={'选择成品 ' + name} onChange={() => toggle(item.index)}/>}
            <span>{item.index}. {name}</span>
          </label>
          {receipt ? <small className={receipt.stage === 'verified' ? 'studio-success' : 'studio-warning-inline'}>
            {{ verified: '已验证', committed: '已提交待核', cleanup: '新图已验证，旧图待清理' }[receipt.stage]}
          </small> : attempted.has(item.index) && <small className="studio-warning-inline">未写入</small>}
          {overTarget(item) && <small className="studio-warning-inline">体积超限</small>}
          <ResultInfo item={item}/>
          {(item.status === 'failed' || item.status === 'cancelled') && <div className="studio-review-toolbar">
            {retryUncompressed && item.status === 'failed' && overTarget(item) &&
              <button type="button" className="studio-btn studio-retry-unlimited" disabled={busy}
                onClick={() => retryUncompressed(item.index)}>不限体积重试</button>}
            <button type="button" className="studio-btn" disabled={busy} onClick={() => retry(item.index, false)}>按原设置重试</button>
            {source(item.index) && <button type="button" className="studio-btn" disabled={busy}
              onClick={() => retry(item.index, true)}>按当前设置重试</button>}
          </div>}
        </article>
      })}
    </div>
    {pages > 1 && <div className="studio-review-toolbar">
      <button type="button" className="studio-btn" disabled={!at} onClick={() => setPage(at - 1)}><ChevronLeft size={15}/>上一页</button>
      第 {at + 1} / {pages} 页
      <button type="button" className="studio-btn" disabled={at + 1 >= pages} onClick={() => setPage(at + 1)}>下一页<ChevronRight size={15}/></button>
    </div>}
    {current && <ReviewDialog item={current} name={displayName(current)} original={source(current.index)} close={() => setPreview(null)}/>}
  </>
}
