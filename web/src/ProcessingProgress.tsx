import type { SubmissionProgress } from './compositionRequest'

export type BatchProgress = {
  done: number
  total: number
  batchId?: string
  templateDone?: number[]
  stoppedTemplates?: number[]
  stoppedCount?: number
  status?: string
  templateIndex?: number
  templateCount?: number
  templateName?: string
  phase?: 'previews' | 'waiting_upload' | 'composing'
}

export function progressStage(submission: SubmissionProgress | null) {
  return submission?.stage || 'composing'
}

function bytes(value: number) {
  return value >= 1024 * 1024 ? `${(value / (1024 * 1024)).toFixed(1)} MB` : `${Math.round(value / 1024)} KB`
}

export function ProcessingProgress({ submission, batch, templateOnly, cancelling = false, onCancel }: { submission: SubmissionProgress | null; batch: BatchProgress | null; templateOnly: boolean; cancelling?: boolean; onCancel?: () => void }) {
  // Only the render target changes. Never count skipped work as completed,
  // or reduce the upload byte total shared by all templates.
  if (batch?.stoppedCount) batch = { ...batch, total: batch.total - batch.stoppedCount }
  const stage = progressStage(submission)
  const current = stage === 'uploading' ? 0 : stage === 'preparing' ? 1 : 2
  const percentage = stage === 'uploading' && submission?.total
    ? Math.min(100, Math.floor((submission.loaded / submission.total) * 100))
    : stage === 'composing' && batch?.total
      ? Math.min(100, Math.floor((batch.done / batch.total) * 100))
      : null
  const title = cancelling ? '正在取消任务…' : stage === 'uploading' ? `正在上传图片${percentage === null ? '' : ` ${percentage}%`}`
    : stage === 'preparing' ? '服务器准备任务'
      : batch?.status === 'done' ? '合成完成，正在读取结果'
        : batch?.status === 'queued' ? '任务已创建，等待开始合成'
          : `正在合成 ${batch?.done || 0} / ${batch?.total || 1} 张`
  const hint = cancelling ? '正在停止处理并释放资源，已完成的图片会保留' : stage === 'uploading' ? '优先上传首张商品和模板生成预览，其余图片继续上传，请保持页面打开'
    : stage === 'preparing' ? '图片已上传，正在确认素材，合成会自动继续'
      : batch?.status === 'queued' ? '正在等待可用的处理资源'
        : templateOnly ? '按模板顺序输出空白模板'
          : batch?.phase === 'previews' ? '优先合成每个模板的第一张商品图，完成后自动继续剩余图片'
            : '正在按模板顺序合成剩余商品图，最终结果按模板和商品顺序排列'
  return (
    <div className="batch-progress" role="status">
      <ol className="processing-steps" aria-label="处理阶段">
        {['上传图片', '准备任务', '合成图片'].map((label, index) => (
          <li key={label} className={index === current ? 'is-current' : index < current ? 'is-complete' : ''} aria-current={index === current ? 'step' : undefined}><span>{index < current ? '✓' : index + 1}</span>{label}</li>
        ))}
      </ol>
      <span className="batch-progress-icon" aria-hidden="true">↻</span>
      <strong>{title}</strong>
      <div className={`batch-progress-bar ${percentage === null ? 'is-indeterminate' : ''}`} role="progressbar" aria-label={stage === 'uploading' ? '图片上传进度' : stage === 'preparing' ? '服务器准备任务' : '合成进度'} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percentage ?? undefined}>
        <i style={percentage === null ? undefined : { width: `${percentage}%` }} />
      </div>
      {stage === 'uploading' && submission && <span className="upload-byte-count">已发送 {bytes(submission.loaded)}{submission.total === null ? '' : ` / ${bytes(submission.total)}`}</span>}
      {submission && batch?.status === 'processing' && <>
        <strong>{batch.phase === 'waiting_upload' ? '图片处理完成，正在确认上传'
          : batch.phase === 'composing' ? `同时合成图片 · 已处理 ${batch.done} / ${batch.total} 张`
            : `同时合成首张效果 · 已处理 ${batch.done} / ${batch.templateCount || 1} 个模板`}</strong>
        <div className="batch-progress-bar" role="progressbar" aria-label="合成进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={batch.total ? Math.floor(batch.done / batch.total * 100) : 0}>
          <i style={{ width: `${batch.total ? batch.done / batch.total * 100 : 0}%` }} />
        </div>
        <span>合成总进度 {batch.done} / {batch.total} 张</span>
      </>}
      {stage === 'composing' && batch?.phase !== 'previews' && batch?.templateIndex && <span>正在处理第 {batch.templateIndex} / {batch.templateCount} 个模板：{batch.templateName}</span>}
      {!!batch?.stoppedCount && <span className="template-stop-status">已停止 {batch.stoppedTemplates?.length} 个模板，跳过 {batch.stoppedCount} 张，已完成的图片会保留</span>}
      <span>{hint}</span>
      {submission?.message && <span>{submission.message}</span>}
      {onCancel && <button className="toolbar-button cancel-task-button" type="button" disabled={cancelling} onClick={onCancel}>{cancelling ? '正在取消…' : '取消任务'}</button>}
    </div>
  )
}
