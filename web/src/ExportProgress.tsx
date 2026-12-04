import type { ArchiveEntry } from './compositionArchiveStore'

export type ExportState = {
  stage: 'queued' | 'preparing' | 'packing' | 'archiving' | 'ready' | 'failed'
  done: number; total: number; bytes_done: number; bytes_total: number
  filename?: string; url?: string; items?: ArchiveEntry[]; error?: string
  failed_stage?: string
  attempt?: string
}
export function ExportProgress({ state, connection, onRetry, onDownload }: {
  state: ExportState; connection: string; onRetry: () => void; onDownload: () => void
}) {
  const labels = { queued: '等待导出', preparing: '正在整理图片', packing: '正在打包 ZIP', archiving: '正在存入合成记录', ready: '导出已准备好', failed: '导出未完成' }
  const phase = state.stage === 'failed' ? state.failed_stage || 'preparing' : state.stage
  const step = ['queued', 'preparing'].includes(phase) ? 0 : phase === 'packing' ? 1 : phase === 'archiving' ? 2 : 3
  const percentage = state.stage === 'packing' && state.bytes_total > 0 ? Math.floor(state.bytes_done / state.bytes_total * 100)
    : state.stage === 'archiving' && state.total > 0 ? Math.floor(state.done / state.total * 100) : state.stage === 'ready' ? 100 : undefined
  return <section className="export-progress" aria-label="图片导出进度">
    <ol className="processing-steps" aria-label="导出阶段">{['整理图片', '打包 ZIP', 'OSS 归档', '开始下载'].map((label, i) =>
      <li key={label} className={i === step ? 'is-current' : i < step ? 'is-complete' : ''}><span>{i < step ? '✓' : i + 1}</span>{label}</li>)}</ol>
    <strong role="status">{labels[state.stage]}{['packing', 'archiving'].includes(state.stage) ? ` · ${state.done} / ${state.total} 张` : ''}</strong>
    {state.stage !== 'failed' && <div key={state.stage} className={`batch-progress-bar ${percentage === undefined ? 'is-indeterminate' : ''}`} role="progressbar" aria-label={labels[state.stage]} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percentage}>
      <i style={percentage === undefined ? undefined : { width: `${Math.max(0, Math.min(100, percentage))}%` }} />
    </div>}
    {state.stage === 'packing' && <span>{(state.bytes_done / 1048576).toFixed(1)} / {(state.bytes_total / 1048576).toFixed(1)} MB · 原图打包</span>}
    {connection && <p role="status">{connection}</p>}
    {state.stage === 'failed' && <><p role="alert">{state.error || '请重试导出，已合成图片仍然保留'}</p><button className="toolbar-button" onClick={onRetry}>重试导出</button></>}
    {state.stage === 'ready' && <><span>已存入合成记录。若浏览器没有开始下载，请点击下方按钮。</span><button className="toolbar-button" onClick={onDownload}>下载 ZIP</button></>}
  </section>
}
