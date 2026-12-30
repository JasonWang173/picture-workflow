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

const maxGroupBytes = 8 * 1024 ** 2
const maxGroupFiles = 32
type UploadPart = { index: number; file: File }

function uploadGroups(files: File[]) {
  const groups: UploadPart[][] = []
  let group: UploadPart[] = []
  let bytes = 0
  files.forEach((file, i) => {
    if (group.length && (group.length >= maxGroupFiles || bytes + file.size > maxGroupBytes)) {
      groups.push(group)
      group = []
      bytes = 0
    }
    group.push({ file, index: i + 1 })
    bytes += file.size
  })
  if (group.length) groups.push(group)
  return groups
}

function transientUploadFailure(error: unknown) {
  return error instanceof ConversionRequestError
    ? [0, 408, 429, 500, 502, 503, 504].includes(error.status)
    : error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError')
}

export class ConversionTask {
  constructor(public id: string | null = null) {}
  requestedCancel = false
  private uploads = new Set<XMLHttpRequest>()
  private pendingCancel: Promise<void> | null = null

  async upload(files: File[], outputFormat: ConversionFormat | ConversionOptions, onProgress: (value: UploadProgress) => void,
    onReserved?: (id: string) => void, loadFile?: (file: File) => Promise<File>) {
    const reserve = await conversionResponse(await apiFetch('/api/converter/reserve', { method: 'POST', signal: AbortSignal.timeout(15_000) }))
    if (!isJobId(reserve?.id)) throw new Error('服务器未返回有效转换任务')
    this.id = reserve.id
    onReserved?.(reserve.id)
    if (this.requestedCancel) { await this.cancel(); return this.id! }
    const base = `/api/converter/${reserve.id}`
    const options = typeof outputFormat === 'string' ? { format: outputFormat } : outputFormat
    const groups = uploadGroups(files)
    const total = files.reduce((sum, file) => sum + file.size, 0)
    let loaded = 0
    let nextGroup = 0
    let stopped = false
    const sendGroup = async (group: UploadPart[]) => {
      const bytes = group.reduce((sum, part) => sum + part.file.size, 0)
      let reported = 0
      const report = (count: number) => {
        if (this.requestedCancel || stopped || count <= reported) return
        const current = Math.min(count, bytes)
        loaded += current - reported
        reported = current
        onProgress({ loaded, total, preparing: loaded === total })
      }
      let remaining = group
      for (let attempt = 0; !this.requestedCancel && !stopped; attempt++) {
        try {
          if (attempt) {
            const status = await conversionResponse(await apiFetch(`${base}/uploads`, { signal: AbortSignal.timeout(15_000) }))
            const received = new Set<number>(status.received)
            remaining = group.filter(part => !received.has(part.index))
            if (this.requestedCancel || stopped) return
            if (!remaining.length) { report(bytes); return }
          }
          const parts = remaining.map(part => part.file)
          const body = new Blob(loadFile ? await Promise.all(parts.map(loadFile)) : parts)
          if (this.requestedCancel || stopped) return
          const indices = remaining.map(part => part.index).join(',')
          await this.put(`${base}/file-groups?indices=${indices}`, body, n => report(bytes - body.size + n))
          report(bytes)
          return
        } catch (error) {
          if (this.requestedCancel || stopped) return
          const conflict = error instanceof ConversionRequestError && error.status === 409
          if (attempt >= 2 || (!conflict && !transientUploadFailure(error))) throw error
        }
      }
    }
    const worker = async () => {
      while (nextGroup < groups.length && !this.requestedCancel && !stopped) {
        await sendGroup(groups[nextGroup++])
      }
    }
    try {
      onProgress({ loaded, total, preparing: false })
      await this.postUploadStep(`${base}/plan`, JSON.stringify({
        output_format: options.format, quality: options.quality ?? 95, background: options.background ?? '#ffffff',
        files: files.map(file => ({ name: file.name, bytes: file.size })),
      }))
      await Promise.all([worker(), worker()])
      await this.postUploadStep(`${base}/upload-complete`)
    } catch (error) {
      stopped = true
      this.abortUploads()
      if (!this.requestedCancel) throw error
    }
    if (this.pendingCancel) await this.pendingCancel
    return reserve.id
  }

  // These steps are idempotent. A lost response must not reserve a new job
  // or resend the photos when the server already accepted the last group.
  private async postUploadStep(url: string, body?: string) {
    for (let attempt = 0; !this.requestedCancel; attempt++) {
      try {
        await conversionResponse(await apiFetch(url, {
          method: 'POST', signal: AbortSignal.timeout(30_000),
          ...(body && { headers: { 'Content-Type': 'application/json' }, body }),
        }))
        return
      } catch (error) {
        if (attempt >= 2 || !transientUploadFailure(error)) throw error
      }
    }
  }

  private async put(url: string, body: Blob, progress: (bytes: number) => void) {
    const xhr = new XMLHttpRequest()
    this.uploads.add(xhr)
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false
        const fail = (error: Error) => { settled = true; reject(error) }
        xhr.open('PUT', url)
        xhr.responseType = 'json'
        xhr.timeout = 30 * 60 * 1000
        xhr.upload.onprogress = event => { if (!settled) progress(event.loaded) }
        xhr.upload.onload = () => { if (!settled) progress(body.size) }
        xhr.onerror = () => fail(new ConversionRequestError(0, '图片上传时网络中断，请重试'))
        xhr.onabort = () => fail(new Error('上传已取消'))
        xhr.ontimeout = () => fail(new ConversionRequestError(408, '图片上传超时，请重试'))
        xhr.onload = () => {
          if (settled) return
          if (xhr.status < 200 || xhr.status >= 300) {
            fail(new ConversionRequestError(xhr.status, typeof xhr.response?.detail === 'string'
              ? xhr.response.detail : `转换上传失败（${xhr.status}）`))
            return
          }
          settled = true
          resolve()
        }
        sendUpload(xhr, body)
      })
    } finally {
      this.uploads.delete(xhr)
    }
  }

  private abortUploads() {
    for (const xhr of this.uploads) xhr.abort()
  }

  cancel(): Promise<void> {
    this.requestedCancel = true
    this.abortUploads()
    if (!this.id) return Promise.resolve()
    if (this.pendingCancel) return this.pendingCancel
    this.pendingCancel = apiFetch(`/api/converter/${this.id}/cancel`, { method: 'POST', signal: AbortSignal.timeout(15_000) })
      .then(conversionResponse).then(() => undefined).finally(() => { this.pendingCancel = null })
    return this.pendingCancel
  }
}

export type ConversionFormat = 'jpeg' | 'png' | 'webp'
export type ConversionOptions = { format: ConversionFormat; quality?: number; background?: string }

export function dedupeConversionFiles(existing: File[], incoming: File[], nativePath?: (file: File) => string | undefined) {
  const key = (file: File) => nativePath?.(file)?.toLowerCase() || [file.name, file.size, file.lastModified].join('\0')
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
