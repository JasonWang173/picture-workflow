import { useEffect, useState } from 'react'
import { ChevronRight, History, X } from 'lucide-react'
import { fetchStudioBatchStatus, recentBatchIds, type StudioBatchStatus } from './studioRequest'

const names = {
  uploading: '未完成上传', processing: '处理中', cancelling: '取消中',
  cancelled: '已取消', done: '已完成', failed: '未完成',
}

export function StudioRecent({ username, close, restore, hours }: {
  username: string
  close: () => void; restore: (id: string) => void; hours: number
}) {
  const [rows, setRows] = useState<StudioBatchStatus[]>()
  const [error, setError] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    void (async () => {
      const result: StudioBatchStatus[] = []
      for (const id of recentBatchIds(username)) {
        try {
          const row = await fetchStudioBatchStatus(id, controller.signal, undefined, 'summary')
          result.push(row)
        } catch (err) {
          if (controller.signal.aborted) return
          if ((err as { status?: number }).status !== 404) setError(true)
        }
      }
      if (!controller.signal.aborted) setRows(result)
    })()
    return () => controller.abort()
  }, [username])
  return (
    <div className="studio-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) close() }}
      onKeyDown={e => { if (e.key === 'Escape') close() }}>
      <div className="studio-modal" role="dialog" aria-modal="true" aria-label="最近任务">
        <div className="studio-field-row">
          <h3>最近任务</h3>
          <button autoFocus type="button" className="studio-icon" aria-label="关闭最近任务" onClick={close}><X size={17}/></button>
        </div>
        <small>本浏览器最近 8 次任务，成品保留约 {hours} 小时。可找回结果、进度和失败项，未上传的原图需重新选择。</small>
        {error && <div className="studio-warning-box">部分任务暂时无法读取，请稍后重试。</div>}
        {!rows ? '正在读取任务…' : !rows.length ? '暂无可恢复的任务' : rows.map(row =>
          <button type="button" key={row.batch_id} className="studio-recent-row" onClick={() => restore(row.batch_id)}>
            <History size={18} />
            <span><b>{row.name_prefix || '批量处理'} · {row.expected_count} 张</b>
              <small>{row.created_at && new Date(row.created_at).toLocaleString('zh-CN', { hour12: false })} · {names[row.status]}</small>
            </span>
            <span>{row.succeeded} 成功{row.failed > 0 ? ' / ' + row.failed + ' 失败' : ''}</span>
            <ChevronRight size={15} />
          </button>)}
      </div>
    </div>
  )
}
