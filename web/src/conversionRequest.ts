import { apiFetch, sendUpload } from './authEvents'
export type UploadProgress = { loaded: number; total: number | null; preparing: boolean }
export type RecentConversion = { id: string; frames: Record<string, number> }

const recentKey = (username: string) => 'picture-workflow.recent-conversion.v1' + (username ? ':' + username : '')
const isJobId = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9]{16}$/.test(id)

export function loadRecentConversion(username = ''): RecentConversion | null {
  try {
    const recent = JSON.parse(localStorage.getItem(recentKey(username)) || 'null')
    if (!isJobId(recent?.id)) return null
    if (typeof recent.savedAt === 'number' && Date.now() - recent.savedAt >= 7 * 86400000) return null
    const entries = Object.entries(recent.frames || {}).filter((entry): entry is [string, number] => {
      const [index, frame] = entry
      return /^[1-9]\d{0,3}$/.test(index) && typeof frame === 'number' && Number.isSafeInteger(frame) && frame >= 0
    })
    return { id: recent.id, frames: Object.fromEntries(entries) }
  } catch { return null }
}

export function saveRecentConversion(recent: RecentConversion, username = '') {
  try { localStorage.setItem(recentKey(username), JSON.stringify({ ...recent, savedAt: Date.now() })) } catch { /* Storage may be disabled. */ }
}

export function forgetRecentConversion(id: string, username = '') {
  try { if (loadRecentConversion(username)?.id === id) localStorage.removeItem(recentKey(username)) } catch { /* Storage may be disabled. */ }
}

export class ConversionRequestError extends Error {
  constructor(public readonly status: number, message: string) { super(message) }
}

export async function conversionResponse(response: Response) {
  const payload = await response.json().catch(() => null)
  if (!response.ok) throw new ConversionRequestError(response.status, typeof payload?.detail === 'string' ? payload.detail : `转换请求失败（${response.status}）`)
  return payload
}

export class ConversionTask {
  constructor(public id: string | null = null) {}
  requestedCancel = false
  private uploadRequest: XMLHttpRequest | null = null
  private pendingCancel: Promise<void> | null = null

  async upload(files: File[], outputFormat: ConversionFormat | ConversionOptions, onProgress: (value: UploadProgress) => void, onReserved?: (id: string) => void) {
    const reserve = await conversionResponse(await apiFetch('/api/converter/reserve', { method: 'POST', signal: AbortSignal.timeout(15_000) }))
    if (!isJobId(reserve?.id)) throw new Error('服务器未返回有效转换任务')
    this.id = reserve.id
    onReserved?.(reserve.id)
    if (this.requestedCancel) { await this.cancel(); return this.id! }
    const body = new FormData()
    body.set('job', this.id!)
    const options = typeof outputFormat === 'string' ? { format: outputFormat } : outputFormat
    body.set('output_format', options.format)
    if (options.quality !== undefined) body.set('quality', String(options.quality))
    if (options.background !== undefined) body.set('background', options.background)
    files.forEach((file) => body.append('files', file))
    try {
      await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest()
        this.uploadRequest = xhr
        let settled = false
        let finishedUpload = false
        const fail = (message: string) => { if (!settled) { settled = true; reject(new Error(message)) } }
        xhr.open('POST', '/api/converter/upload')
        xhr.responseType = 'json'
        xhr.timeout = 30 * 60 * 1000
        xhr.upload.onprogress = (event) => {
          if (!settled && !finishedUpload) onProgress({ loaded: event.loaded, total: event.lengthComputable ? event.total : null, preparing: false })
        }
        xhr.upload.onload = () => { if (!settled) { finishedUpload = true; onProgress({ loaded: 0, total: null, preparing: true }) } }
        xhr.onerror = () => fail('图片上传时网络中断，请重试')
        xhr.onabort = () => fail('上传已取消')
        xhr.ontimeout = () => fail('图片上传超时，请重试')
        xhr.onload = () => {
          if (settled) return
          if (xhr.status < 200 || xhr.status >= 300) {
            fail(typeof xhr.response?.detail === 'string' ? xhr.response.detail : `转换上传失败（${xhr.status}）`)
            return
          }
          settled = true
          resolve()
        }
        onProgress({ loaded: 0, total: null, preparing: false })
        sendUpload(xhr, body)
      })
    } catch (error) {
      if (!this.requestedCancel) throw error
      await this.cancel()
    } finally {
      this.uploadRequest = null
    }
    return this.id!
  }

  cancel(): Promise<void> {
    this.requestedCancel = true
    this.uploadRequest?.abort()
    if (!this.id) return Promise.resolve()
    if (this.pendingCancel) return this.pendingCancel
    this.pendingCancel = apiFetch(`/api/converter/${this.id}/cancel`, { method: 'POST', signal: AbortSignal.timeout(15_000) })
      .then(conversionResponse).then(() => undefined).finally(() => { this.pendingCancel = null })
    return this.pendingCancel
  }
}

export type ConversionFormat = 'jpeg' | 'png' | 'webp'
export type ConversionOptions = { format: ConversionFormat; quality?: number; background?: string }

export function dedupeConversionFiles(existing: File[], incoming: File[]) {
  const key = (file: File) => [file.name, file.size, file.lastModified].join('\0')
  const seen = new Set(existing.map(key))
  const added: File[] = []
  let skippedDuplicates = 0, skippedIgnored = 0
  for (const file of incoming) {
    if (!file.size || /^(\.DS_Store|thumbs\.db|desktop\.ini)$|^\._|\.(txt|json|md|pdf|svgz?|docx?|xlsx?|csv|zip|html?)$/i.test(file.name)) {
      skippedIgnored++
    } else if (seen.has(key(file))) {
      skippedDuplicates++
    } else {
      seen.add(key(file))
      added.push(file)
    }
  }
  return { added, skippedDuplicates, skippedIgnored }
}

export function savingsSummary(inputBytes: number, outputBytes: number) {
  const deltaBytes = inputBytes - outputBytes
  return { deltaBytes, percent: inputBytes > 0 ? deltaBytes * 100 / inputBytes : null }
}
