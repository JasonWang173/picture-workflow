import { apiFetch, sendUpload } from './authEvents'
import { taskDelay } from './taskRecovery'

export type SubmissionProgress = {
  stage: 'uploading' | 'preparing'
  loaded: number
  total: number | null
  message?: string
}

class UploadRequestError extends Error {
  constructor(message: string, public status = 0) { super(message) }
}

export type BatchSubmission = { batch_id: string; total: number; status_url: string }

export type UploadGroup = { index: number; file: File }[]
export function groupCompositionFiles(files: File[], startIndex = 0): UploadGroup[] {
  const groups: UploadGroup[] = []
  let group: UploadGroup = []
  let bytes = 0
  for (let index = startIndex; index < files.length; index++) {
    const file = files[index]
    if (group.length && (group.length >= 32 || bytes + file.size > 8 * 1024 * 1024)) {
      groups.push(group)
      group = []
      bytes = 0
    }
    group.push({ index: index + 1, file })
    bytes += file.size
  }
  if (group.length) groups.push(group)
  return groups
}

// Separate requests let the server use complete early files while later ones
// are still on the wire. Never re-encode, resize or duplicate an input.
export function uploadCompositionFile(url: string, file: Blob, onBytes: (loaded: number) => void, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest()
    let settled = false
    const finish = (error?: string) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', abort)
      if (error) reject(new UploadRequestError(error, request.status))
      else { onBytes(file.size); resolve() }
    }
    const abort = () => { request.abort(); finish('上传已取消') }
    request.open('PUT', url)
    request.timeout = 30 * 60 * 1000
    request.responseType = 'json'
    request.upload.onprogress = event => { if (!settled) onBytes(Math.min(file.size, event.loaded)) }
    request.onload = () => finish(request.status >= 200 && request.status < 300 ? undefined
      : typeof request.response?.detail === 'string' ? request.response.detail : `图片上传失败（HTTP ${request.status}）`)
    request.onerror = () => finish('图片上传时网络中断，请检查连接后重试')
    request.ontimeout = () => finish('图片上传超时，请重试')
    request.onabort = () => finish('上传已取消')
    if (signal.aborted) { finish('上传已取消'); return }
    signal.addEventListener('abort', abort, { once: true })
    sendUpload(request, file)
  })
}

// Fetch does not expose upload progress. XHR reports bytes actually sent by
// the browser, separately from waiting for the server to create the task.
export function submitComposition(body: FormData, onProgress: (progress: SubmissionProgress) => void, signal?: AbortSignal): Promise<BatchSubmission> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest()
    let loaded = 0
    let total: number | null = null
    let uploaded = false
    let settled = false
    const abort = () => { request.abort(); fail('上传已取消') }
    const fail = (message: string) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', abort)
      reject(new Error(message))
    }
    request.open('POST', '/api/compose-batch')
    request.timeout = 30 * 60 * 1000
    request.responseType = 'json'
    request.upload.onprogress = (event) => {
      if (uploaded || settled) return
      loaded = event.loaded
      total = event.lengthComputable && event.total > 0 ? event.total : null
      onProgress({ stage: 'uploading', loaded, total })
    }
    request.upload.onload = () => {
      if (settled) return
      uploaded = true
      if (total !== null) loaded = total
      onProgress({ stage: 'preparing', loaded, total })
    }
    request.onerror = () => fail('图片上传或任务创建时网络中断，请检查连接后重试')
    request.onabort = () => fail('上传已取消')
    request.ontimeout = () => fail('图片上传或任务创建超时，请重试')
    request.onload = () => {
      if (settled) return
      const payload = request.response
      if (request.status < 200 || request.status >= 300) {
        const detail = payload?.detail
        const message = typeof detail === 'string' ? detail : Array.isArray(detail)
          ? detail.map((item: { msg?: string }) => item.msg || '').filter(Boolean).join('；')
          : ''
        fail(message || `任务创建失败（HTTP ${request.status}），请重试`)
        return
      }
      if (!payload || typeof payload.batch_id !== 'string' || typeof payload.status_url !== 'string' || !Number.isInteger(payload.total) || payload.total < 1) {
        fail('服务器未返回有效的合成任务，请重试')
        return
      }
      settled = true
      signal?.removeEventListener('abort', abort)
      resolve(payload as BatchSubmission)
    }
    onProgress({ stage: 'uploading', loaded, total })
    if (signal?.aborted) { fail('上传已取消'); return }
    signal?.addEventListener('abort', abort, { once: true })
    sendUpload(request, body)
  })
}

// Reserve first so cancellation remains addressable while the multipart POST
// is still uploading or preparing and has not returned a batch ID yet.
export class CompositionTask {
  private upload = new AbortController()
  private batch: BatchSubmission | null = null
  private cancelPending: Promise<void> | null = null
  private disposed = false
  private uploadMessage = ''
  uploadFailure: string | null = null
  cancellationRequested = false

  constructor(private onCancelError: (message: string) => void, batch: BatchSubmission | null = null) { this.batch = batch }

  async beginProgressive(body: FormData, onProgress: (progress: SubmissionProgress | null) => void): Promise<BatchSubmission> {
    const response = await apiFetch('/api/batches/reserve', { method: 'POST', signal: AbortSignal.timeout(15_000) })
    if (!response.ok) throw new Error('任务创建失败，请重试')
    const reserved = await response.json() as BatchSubmission
    if (!/^[a-f0-9]{12}$/.test(reserved.batch_id) || reserved.status_url !== `/api/batches/${reserved.batch_id}/status`) throw new Error('任务创建失败，请重试')
    this.batch = reserved
    if (this.cancellationRequested) { this.cancel(); return reserved }
    const products = body.getAll('products') as File[]
    const templates = body.getAll('templates') as File[]
    const modes: string[] | null = body.has('template_modes') ? JSON.parse(String(body.get('template_modes'))) : null
    const plan = {
      products: products.map(file => ({ name: file.name, bytes: file.size })),
      templates: templates.map((file, index) => ({ name: file.name, bytes: file.size, mode: modes?.[index] || String(body.get('mode') || 'auto') })),
      mode: String(body.get('mode') || 'auto'), size: String(body.get('size') || '1080x1920'),
      outline: Number(body.get('outline') || .78), quality: Number(body.get('quality') || 100),
      preserve_logo_pill: body.get('preserve_logo_pill') !== 'false', slot: body.get('slot'),
    }
    try {
      const payload = await this.post('upload-plan', plan) as BatchSubmission
      if (!Number.isInteger(payload.total) || payload.total < 1 || payload.batch_id !== reserved.batch_id || payload.status_url !== reserved.status_url) throw new Error('服务器未返回有效的上传计划')
      this.batch = payload
      // Intentionally do not await: App starts status polling now, alongside
      // the upload, and receives real previews before all transfers finish.
      void this.transferFiles(products, templates, onProgress).catch(cause => {
        if (this.disposed || this.cancellationRequested) return
        this.uploadFailure = cause instanceof Error ? cause.message : '上传失败，请重试'
        this.cancel()
      })
      return payload
    } catch (cause) {
      if (this.cancellationRequested) { this.cancel(); return reserved }
      this.cancel()
      throw cause
    }
  }

  private async post(action: string, data?: unknown) {
    for (;;) {
      try {
        const response = await apiFetch(`/api/batches/${this.batch!.batch_id}/${action}`, {
          method: 'POST', signal: AbortSignal.any([this.upload.signal, AbortSignal.timeout(30_000)]),
          ...(data === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
        })
        const payload = await response.json().catch(() => null)
        if (!response.ok) throw new UploadRequestError(typeof payload?.detail === 'string' ? payload.detail : `任务请求失败（HTTP ${response.status}）`, response.status)
        if (!payload || typeof payload !== 'object') throw new UploadRequestError('任务响应不完整，正在重连', 502)
        return payload
      } catch (error) {
        // An identical upload plan is idempotent. A different plan is rejected.
        if (!this.retryable(error) || (error instanceof UploadRequestError && error.status === 409)) throw error
        await taskDelay(3000, this.upload.signal)
        if (action === 'start' || action === 'upload-complete') {
          try {
            const response = await apiFetch(`${this.batch!.status_url}?summary=true`, {
              signal: AbortSignal.any([this.upload.signal, AbortSignal.timeout(15000)]),
            })
            if (response.ok) {
              const state = await response.json()
              if ((action === 'start' && state.started) || (action === 'upload-complete' && state.upload_complete)) return state
            }
          } catch { this.upload.signal.throwIfAborted() }
        }
      }
    }
  }

  private retryable(error: unknown) {
    if (this.upload.signal.aborted || this.disposed) return false
    return !(error instanceof UploadRequestError) || error.status === 0 || [408, 409, 429].includes(error.status) || (error.status >= 500 && error.status !== 507)
  }

  private async transferFiles(products: File[], templates: File[], onProgress: (progress: SubmissionProgress | null) => void) {
    const total = [...products, ...templates].reduce((sum, file) => sum + file.size, 0)
    const bytes = new Map<string, number>()
    const report = (progress: SubmissionProgress | null) => { if (!this.disposed && !this.cancellationRequested) onProgress(progress && this.uploadMessage ? { ...progress, message: this.uploadMessage } : progress) }
    const send = async (kind: string, original: UploadGroup) => {
      let group = original
      let completedBytes = 0
      const key = `${kind}/${original[0].index}`
      const count = (loaded: number) => {
        bytes.set(key, completedBytes + loaded)
        report({ stage: 'uploading', loaded: [...bytes.values()].reduce((sum, value) => sum + value, 0), total })
      }
      for (;;) {
        const first = group[0]
        const endpoint = group.length === 1 ? `files/${kind}/${first.index}`
          : `file-groups/${kind}?indices=${group.map(item => item.index).join(',')}`
        // Blob concatenation keeps the original byte streams; no decoding,
        // image recompression or whole-batch ArrayBuffer is needed.
        const body = group.length === 1 ? first.file : new Blob(group.map(item => item.file))
        try {
          await uploadCompositionFile(`/api/batches/${this.batch!.batch_id}/${endpoint}`, body, count, this.upload.signal)
          this.uploadMessage = ''
          return
        } catch (error) {
          if (!this.retryable(error)) throw error
          this.uploadMessage = '上传连接中断，正在自动重试；已收到的图片不会重复上传'
          count(0)
          for (;;) {
            await taskDelay(3000, this.upload.signal)
            try {
              const response = await apiFetch(`/api/batches/${this.batch!.batch_id}/uploads`, { signal: AbortSignal.any([this.upload.signal, AbortSignal.timeout(15000)]) })
              if (!response.ok) throw new UploadRequestError('上传任务已结束或暂时不可用', response.status)
              const received = await response.json() as Record<string, number[]>
              if (!Array.isArray(received[kind])) throw new Error('上传状态不完整')
              // Filter within the original immutable positions, never renumber or overwrite.
              group = original.filter(item => !received[kind].includes(item.index))
              completedBytes = original.filter(item => received[kind].includes(item.index)).reduce((sum, item) => sum + item.file.size, 0)
              count(0)
              break
            } catch (error) {
              if (!this.retryable(error) || (error instanceof UploadRequestError && error.status === 409)) throw error
            }
          }
          this.uploadMessage = ''
          if (!group.length) return
        }
      }
    }
    report({ stage: 'uploading', loaded: 0, total })
    if (products.length) await send('products', [{ index: 1, file: products[0] }])
    await send('templates', [{ index: 1, file: templates[0] }])
    await this.post('start')
    // At most two requests, with a dedicated template lane. Small files share
    // bounded requests; a file larger than 8 MiB still uploads on its own.
    await Promise.all([
      (async () => { for (const group of groupCompositionFiles(templates, 1)) await send('templates', group) })(),
      (async () => { for (const group of groupCompositionFiles(products, 1)) await send('products', group) })(),
    ])
    report({ stage: 'preparing', loaded: total, total })
    await this.post('upload-complete')
    report(null)
  }

  dispose() {
    this.disposed = true
    this.upload.abort()
  }

  async begin(body: FormData, onProgress: (progress: SubmissionProgress) => void) {
    const response = await apiFetch('/api/batches/reserve', { method: 'POST', signal: AbortSignal.timeout(15_000) })
    if (!response.ok) throw new Error('任务创建失败，请重试')
    const reserved = await response.json() as BatchSubmission
    if (!/^[a-f0-9]{12}$/.test(reserved.batch_id) || reserved.status_url !== `/api/batches/${reserved.batch_id}/status`) throw new Error('任务创建失败，请重试')
    this.batch = reserved
    body.set('batch_id', reserved.batch_id)
    if (this.cancellationRequested) { this.cancel(); return reserved }
    try {
      return await submitComposition(body, onProgress, this.upload.signal)
    } catch (cause) {
      if (!this.cancellationRequested) throw cause
      this.cancel()
      return reserved
    }
  }

  cancel() {
    this.cancellationRequested = true
    this.upload.abort()
    if (!this.batch || this.cancelPending) return
    this.cancelPending = apiFetch(`/api/batches/${this.batch.batch_id}/cancel`, { method: 'POST', signal: AbortSignal.timeout(15_000) })
      .then(async (response) => {
        if (!response.ok) throw new Error()
      })
      .catch(() => this.onCancelError('取消请求未确认，请点击“取消任务”重试；任务可能仍在处理'))
      .finally(() => { this.cancelPending = null })
  }
}
