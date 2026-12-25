import { apiFetch } from './authEvents'
import { useState } from 'react'
import type { BatchProgress } from './ProcessingProgress'
import { taskResponse } from './taskRecovery'

export function templateStopState(batch: BatchProgress, index: number) {
  const counts = batch.templateDone
  if (!batch.batchId || !counts || counts.length < 2 || index < 1 || index > counts.length) return null
  if (batch.stoppedTemplates?.includes(index)) return 'stopped'
  if (batch.status !== 'processing' || batch.phase === 'waiting_upload' ||
      index < (batch.templateIndex ?? 1) || counts[index - 1] >= batch.total / counts.length) return 'finished'
  return 'active'
}

// The lightbox pins one specific preview, even while the carousel keeps moving.
export function TemplateStop({ batch, index, signal }: {
  batch: BatchProgress; index: number; signal: AbortSignal
}) {
  const [state, setState] = useState<'idle' | 'sending' | 'requested'>('idle')
  const [error, setError] = useState('')
  const availability = templateStopState(batch, index)
  if (!availability) return null
  if (availability !== 'active') return <span className="template-stop-status" role="status">
    {availability === 'stopped' ? '已停止该模板' : '该模板已处理完'}
  </span>
  const stop = async () => {
    if (state !== 'idle' || signal.aborted) return
    if (!window.confirm(`停止模板 ${index} 的后续合成？已完成的图片会保留，其他模板继续合成。`)) return
    setState('sending')
    setError('')
    try {
      const response = await apiFetch(`/api/batches/${batch.batchId}/templates/${index}/stop`, {
        method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      })
      const result = await taskResponse<{ requested: boolean; template_index: number }>(response)
      if (!result.requested || result.template_index !== index) throw new Error()
      setState('requested')
    } catch {
      if (!signal.aborted) {
        setState('idle')
        setError('未确认，请重试')
      }
    }
  }
  return <div className="template-stop">
    <button className="toolbar-button" type="button" disabled={state !== 'idle'} onClick={() => void stop()}>
      {state === 'idle' ? '停止该模板' : state === 'sending' ? '正在停止…' : '已请求停止'}
    </button>
    {error && <small role="alert">{error}</small>}
  </div>
}
