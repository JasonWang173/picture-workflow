/**
 * Template Studio HTTP API client, streaming batch uploader/poller,
 * and 3-way export helpers (ZIP, File System Access folder, Shared Template Library).
 */

import { usedAssetKeys } from './studioPreflight'
import type { StudioFontInfo } from './studioCanvas'
import { mergeRecipeOverride, normalizeRecipe, pruneEmptyOverride, type ImageOverride, type StudioRecipe } from './studioRecipe'

export interface StudioLogoRecord {
  id: string
  name: string
  category: string
  storage_key: string
  mime_type: string
  width: number
  height: number
  size_bytes: number
  created_by: string
  created_at: string
  file_url: string
}

export interface StudioRecipeRecord {
  id: string
  name: string
  description: string
  recipe: StudioRecipe
  recipe_json: string
  business_tag: string
  created_by: string
  created_at: string
  updated_at: string
}

export interface StudioPreviewResult {
  blob: Blob
  url: string
  width: number
  height: number
  format: string
  bytes: number
  originalBytes: number
  quality: number | null
  hasAlpha?: boolean
  subsampling?: number | null
  lumaPriority: boolean
  warnings: string[]
}

export interface StudioBatchItemStatus {
  index: number
  status: 'queued' | 'processing' | 'done' | 'failed' | 'cancelled'
  original_name: string
  output_name: string | null
  original_bytes: number
  output_bytes: number | null
  width: number | null
  height: number | null
  original_width?: number | null
  original_height?: number | null
  format: string | null
  quality: number | null
  has_alpha?: boolean | null
  subsampling?: number | null
  luma_priority: boolean | null
  warnings: string[]
  has_override: boolean
  error: string | null
  output_url: string | null
}

export interface StudioBatchStatus {
  revision?: number
  delta?: boolean
  id: string
  batch_id: string
  status: 'uploading' | 'processing' | 'cancelling' | 'done' | 'failed' | 'cancelled'
  upload_complete: boolean
  auto_process: boolean
  expected_count: number
  total: number
  uploaded: number
  done: number
  succeeded: number
  failed: number
  processing: number
  queued: number
  cancelled: number
  name_prefix: string
  naming_mode: 'original' | 'sequence'
  sequence_start?: number
  created_at: string | null
  finished_at: string | null
  error: string | null
  items: StudioBatchItemStatus[]
  status_url: string
  download_url: string
  save_to_templates_url: string
  saved_templates?: Record<string, SaveToTemplatesResponse['templates'][number]>
}

export interface SaveToTemplatesResponse {
  saved_count: number
  template_ids: string[]
  templates: Array<{ id: string; name: string; url: string; thumb_url?: string; source?: string; created_at?: string; size?: number }>
  failed: Array<{ index: number; error: string }>
}

export class StudioApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public retryAfterSec?: number,
  ) {
    super(message)
  }
}

async function parseError(response: Response, fallback: string): Promise<StudioApiError> {
  let detail = fallback
  try {
    const payload = (await response.json()) as { detail?: string }
    if (payload && typeof payload.detail === 'string' && payload.detail.trim()) {
      detail = payload.detail
    }
  } catch {
    // response may not be JSON (e.g. proxy 502 HTML)
  }
  const retryRaw = response.headers.get('Retry-After')
  const retryParsed = retryRaw ? Number(retryRaw) : NaN
  return new StudioApiError(
    response.status,
    detail,
    Number.isFinite(retryParsed) && retryParsed > 0 ? retryParsed : undefined,
  )
}

async function readJson<T>(response: Response, fallbackError: string): Promise<T> {
  if (!response.ok) throw await parseError(response, fallbackError)
  return (await response.json()) as T
}

export function qualityLabel(format: string | null, quality: number | null, hasAlpha?: boolean | null, subsampling?: number | null) {
  if (format === 'png') return hasAlpha == null ? 'PNG 无损' : hasAlpha ? 'PNG 无损 · 含透明区域' : 'PNG 无损 · 全图不透明'
  if (format !== 'jpeg') return ''
  const chroma = subsampling != null ? ['4:4:4', '4:2:2', '4:2:0'][subsampling] : ''
  return ['JPG', quality && 'Q' + quality, chroma].filter(Boolean).join(' · ')
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—'
  // Target limits on both renderers are decimal KB (300 KB = 300,000 bytes).
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(2)} MB`
  if (bytes >= 1000) {
    // Do not round a valid 299,999 byte result up to the strict 300 KB limit.
    const rounded = Number((bytes / 1000).toFixed(1))
    return `${rounded * 1000 > bytes && Number.isInteger(rounded) ? bytes / 1000 : rounded} KB`
  }
  return `${bytes} B`
}

// ---------------------------------------------------------------------------
// Fonts, Logos, Recipes
// ---------------------------------------------------------------------------

export async function fetchStudioFonts(signal?: AbortSignal): Promise<{ fonts: StudioFontInfo[]; default_font_id: string }> {
  const response = await fetch('/api/studio/fonts', { signal })
  return readJson(response, '读取内置字体列表失败')
}

export async function fetchStudioLogos(category?: string, signal?: AbortSignal): Promise<StudioLogoRecord[]> {
  const query = category ? `?category=${encodeURIComponent(category)}` : ''
  const response = await fetch(`/api/studio/logos${query}`, { signal })
  const data = await readJson<{ logos: StudioLogoRecord[] }>(response, '读取公共 Logo 库失败')
  return data.logos || []
}

export async function uploadStudioLogo(file: File, options?: { name?: string; category?: string }): Promise<StudioLogoRecord> {
  const body = new FormData()
  body.append('file', file)
  if (options?.name) body.append('name', options.name)
  if (options?.category) body.append('category', options.category)
  const response = await fetch('/api/studio/logos', { method: 'POST', body })
  return readJson(response, '上传 Logo 失败')
}

export async function deleteStudioLogo(logoId: string, options?: { force?: boolean }): Promise<void> {
  const query = options?.force ? '?force=true' : ''
  const response = await fetch(`/api/studio/logos/${encodeURIComponent(logoId)}${query}`, { method: 'DELETE' })
  await readJson(response, '删除 Logo 失败')
}

export async function fetchStudioRecipes(businessTag?: string, signal?: AbortSignal): Promise<StudioRecipeRecord[]> {
  const query = businessTag ? `?business_tag=${encodeURIComponent(businessTag)}` : ''
  const response = await fetch(`/api/studio/recipes${query}`, { signal })
  const data = await readJson<{ recipes: StudioRecipeRecord[] }>(response, '读取团队配方库失败')
  return (data.recipes || []).map((rec) => ({ ...rec, recipe: normalizeRecipe(rec.recipe) }))
}

export async function createStudioRecipe(payload: {
  name: string
  description?: string
  business_tag?: string
  recipe: StudioRecipe
}): Promise<StudioRecipeRecord> {
  const response = await fetch('/api/studio/recipes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const rec = await readJson<StudioRecipeRecord>(response, '保存配方失败')
  return { ...rec, recipe: normalizeRecipe(rec.recipe) }
}

export async function updateStudioRecipe(
  recipeId: string,
  payload: { name?: string; description?: string; business_tag?: string; recipe?: StudioRecipe; expected_updated_at?: string },
): Promise<StudioRecipeRecord> {
  const response = await fetch(`/api/studio/recipes/${encodeURIComponent(recipeId)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const rec = await readJson<StudioRecipeRecord>(response, '更新配方失败')
  return { ...rec, recipe: normalizeRecipe(rec.recipe) }
}

export async function deleteStudioRecipe(recipeId: string): Promise<void> {
  const response = await fetch(`/api/studio/recipes/${encodeURIComponent(recipeId)}`, { method: 'DELETE' })
  await readJson(response, '删除配方失败')
}

// ---------------------------------------------------------------------------
// Single-Image Precision Server Preview
// ---------------------------------------------------------------------------

export async function requestStudioPreview(params: {
  file: File
  recipe: StudioRecipe
  override?: ImageOverride
  tempWatermarks?: Map<string, File>
  signal?: AbortSignal
}): Promise<StudioPreviewResult> {
  const body = new FormData()
  body.append('image', params.file)
  body.append('recipe', JSON.stringify(params.recipe))
  const cleanOverride = pruneEmptyOverride(params.override)
  if (cleanOverride) {
    body.append('override', JSON.stringify(cleanOverride))
  }
  const keys = [...new Set(usedAssetKeys(mergeRecipeOverride(params.recipe, cleanOverride)))]
  if (keys.length) {
    for (const key of keys) {
      const file = params.tempWatermarks?.get(key)
      if (!file) throw new Error('请重新选择临时水印')
      body.append('watermark_files', file)
    }
    body.append('watermark_keys', JSON.stringify(keys))
  }
  const response = await fetch('/api/studio/preview', {
    method: 'POST',
    body,
    signal: params.signal,
  })
  if (!response.ok) throw await parseError(response, '服务端精准预览生成失败')
  const blob = await response.blob()
  let meta: {
    width?: number
    height?: number
    format?: string
    bytes?: number
    original_bytes?: number
    quality?: number | null
    has_alpha?: boolean
    subsampling?: number | null
    luma_priority?: boolean
    warnings?: string[]
  } = {}
  const rawMeta = response.headers.get('X-Studio-Metadata')
  if (rawMeta) {
    try {
      meta = JSON.parse(decodeURIComponent(rawMeta))
    } catch {
      // fall back to individual headers
    }
  }
  const width = Number(meta.width ?? response.headers.get('X-Studio-Width') ?? 0)
  const height = Number(meta.height ?? response.headers.get('X-Studio-Height') ?? 0)
  const bytes = Number(meta.bytes ?? response.headers.get('X-Studio-Bytes') ?? blob.size)
  const originalBytes = Number(meta.original_bytes ?? response.headers.get('X-Studio-Original-Bytes') ?? params.file.size)
  const qualityRaw = meta.quality ?? response.headers.get('X-Studio-Quality')
  return {
    blob,
    url: URL.createObjectURL(blob),
    width,
    height,
    format: String(meta.format ?? response.headers.get('X-Studio-Format') ?? 'jpeg'),
    bytes,
    originalBytes,
    quality: qualityRaw != null && qualityRaw !== '' ? Number(qualityRaw) : null,
    hasAlpha: meta.has_alpha,
    subsampling: meta.subsampling,
    lumaPriority: Boolean(meta.luma_priority ?? response.headers.get('X-Studio-Luma-Priority') === '1'),
    warnings: Array.isArray(meta.warnings) ? meta.warnings : [],
  }
}

// ---------------------------------------------------------------------------
// Streaming Batch Upload, Polling, Retry & Cancel
// ---------------------------------------------------------------------------

export async function createStudioBatch(params: {
  recipe: StudioRecipe
  expectedCount: number
  namePrefix?: string
  namingMode?: 'original' | 'sequence'
  sequenceStart?: number
  autoProcess?: boolean
  signal?: AbortSignal
}): Promise<StudioBatchStatus> {
  const response = await fetch('/api/studio/batches', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      recipe: params.recipe,
      expected_count: params.expectedCount,
      name_prefix: params.namePrefix || '',
      naming_mode: params.namingMode || 'original',
      sequence_start: params.sequenceStart ?? 1,
      auto_process: params.autoProcess ?? true,
    }),
    signal: params.signal,
  })
  return readJson(response, '创建批处理任务失败')
}

export async function uploadStudioBatchAsset(
  batchId: string,
  assetKey: string,
  file: File,
  signal?: AbortSignal,
  retry = false,
): Promise<void> {
  const body = new FormData()
  body.append('file', file)
  body.append('asset_key', assetKey)
  const response = await fetch(`/api/studio/batches/${encodeURIComponent(batchId)}/assets${retry ? '?retry=1' : ''}`, {
    method: 'POST',
    body,
    signal,
  })
  await readJson(response, '上传临时水印失败')
}

export async function uploadStudioBatchItem(
  batchId: string,
  index: number,
  file: File,
  override?: ImageOverride,
  signal?: AbortSignal,
): Promise<void> {
  const body = new FormData()
  body.append('file', file)
  body.append('filename', file.name)
  const cleanOverride = pruneEmptyOverride(override)
  if (cleanOverride) {
    body.append('override', JSON.stringify(cleanOverride))
  }
  const response = await fetch(`/api/studio/batches/${encodeURIComponent(batchId)}/items/${index}`, {
    method: 'PUT',
    body,
    signal,
  })
  await readJson(response, `上传第 ${index} 张图片失败`)
}

export async function startStudioBatch(batchId: string, signal?: AbortSignal): Promise<StudioBatchStatus> {
  const response = await fetch(`/api/studio/batches/${encodeURIComponent(batchId)}/start`, {
    method: 'POST',
    signal,
  })
  return readJson(response, '启动批处理任务失败')
}

export function mergeProgress(previous: StudioBatchStatus | undefined, update: StudioBatchStatus) {
  if (!update.delta || !previous || update.batch_id !== previous.batch_id) return update
  const rows = new Map(previous.items.map(item => [item.index, item]))
  for (const item of update.items) rows.set(item.index, item)
  return { ...update, delta: false, items: [...rows.values()].sort((a, b) => a.index - b.index) }
}

export async function fetchStudioBatchStatus(
  batchId: string, signal?: AbortSignal, previous?: StudioBatchStatus, mode?: 'summary' | 'restore',
): Promise<StudioBatchStatus> {
  const query = mode ? '?' + mode + '=true' : previous?.revision ? '?since=' + previous.revision : ''
  const response = await fetch(`/api/studio/batches/${encodeURIComponent(batchId)}${query}`, { signal })
  const update = await readJson<StudioBatchStatus>(response, '读取批处理进度失败')
  return mergeProgress(previous, update)
}

export function recentBatchIds(): string[] {
  try {
    const ids = JSON.parse(localStorage.getItem('studio.recent.v1') || '[]')
    return Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && /^[0-9a-f]{16}$/.test(id)).slice(0, 8) : []
  } catch { return [] }
}

export function rememberBatch(id: string) {
  try {
    // The server re-checks workspace and account. Never cache names, images or recipes here.
    localStorage.setItem('studio.recent.v1', JSON.stringify([id, ...recentBatchIds().filter(key => key !== id)].slice(0, 8)))
  } catch { /* Storage may be disabled. The current batch remains accessible in memory. */ }
}

export async function retryStudioItems(batchId: string, indices: number[], signal: AbortSignal,
  settings?: { recipe: StudioRecipe; overrides: Record<number, ImageOverride> }) {
  const response = await fetch(`/api/studio/batches/${encodeURIComponent(batchId)}/retry`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
    body: JSON.stringify({ indices, ...settings }),
  })
  await readJson(response, '重试失败')
}

export async function retryStudioBatchItem(
  batchId: string,
  index: number,
  override?: ImageOverride | null,
): Promise<void> {
  // Distinguish `undefined` (keep server's saved override) from `null` / `{}`
  // (explicitly clear the item's override on the server).
  const hasOverrideArg = override !== undefined
  const clean = override ? pruneEmptyOverride(override) : undefined
  const response = await fetch(`/api/studio/batches/${encodeURIComponent(batchId)}/items/${index}/retry`, {
    method: 'POST',
    headers: hasOverrideArg ? { 'Content-Type': 'application/json' } : undefined,
    body: hasOverrideArg ? JSON.stringify({ override: clean ?? {} }) : undefined,
  })
  await readJson(response, `重试第 ${index} 张图片失败`)
}

export async function cancelStudioBatch(batchId: string): Promise<StudioBatchStatus | { status: string }> {
  const response = await fetch(`/api/studio/batches/${encodeURIComponent(batchId)}/cancel`, { method: 'POST' })
  return readJson(response, '取消批处理任务失败')
}

export interface StudioQueueUploadItem {
  file: File
  override?: ImageOverride
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('已取消', 'AbortError'))
      return
    }
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      globalThis.clearTimeout(timer)
      reject(new DOMException('已取消', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function pollStudioBatchUntilFinished(
  batchId: string,
  onUpdate: (status: StudioBatchStatus) => void,
  signal?: AbortSignal,
): Promise<StudioBatchStatus> {
  let transientFailures = 0
  let previous: StudioBatchStatus | undefined
  let delay = 600
  while (true) {
    if (signal?.aborted) throw new DOMException('已取消', 'AbortError')
    try {
      const status = await fetchStudioBatchStatus(batchId, signal, previous)
      transientFailures = 0
      if (!previous || !status.revision || previous.revision !== status.revision) {
        onUpdate(status)
        delay = status.total > 100 ? 1200 : 600
      } else delay = Math.min(3000, delay + 400)
      previous = status
      if (['done', 'failed', 'cancelled'].includes(status.status)) {
        return status
      }
    } catch (error) {
      if (signal?.aborted) throw error
      if (error instanceof StudioApiError && error.status < 500) throw error
      transientFailures += 1
      if (transientFailures > 8) throw error
    }
    await sleep(typeof document !== 'undefined' && document.hidden ? 5000 : delay, signal)
  }
}

/**
 * End-to-end streaming batch runner:
 * 1. Create batch (`auto_process: true`)
 * 2. Upload any temporary batch watermark files
 * 3. Stream-upload images with concurrency = 2 (protecting 2C/3.5GB server) while polling status
 * 4. Confirm upload completion (`/start`) and poll until terminal state
 */
export async function runStreamingStudioBatch(params: {
  items: StudioQueueUploadItem[]
  recipe: StudioRecipe
  tempWatermarks?: Map<string, File>
  namePrefix?: string
  namingMode?: 'original' | 'sequence'
  sequenceStart?: number
  concurrency?: number
  signal?: AbortSignal
  onBatchCreated?: (batchId: string) => void
  onUploadProgress?: (uploaded: number, total: number) => void
  onStatusUpdate?: (status: StudioBatchStatus) => void
}): Promise<StudioBatchStatus> {
  const { items, recipe, tempWatermarks, namePrefix, namingMode, signal } = params
  if (!items.length) throw new Error('请先导入需要处理的图片')

  const created = await createStudioBatch({
    recipe,
    expectedCount: items.length,
    namePrefix,
    namingMode,
    sequenceStart: params.sequenceStart,
    autoProcess: true,
    signal,
  })
  const batchId = created.batch_id
  params.onBatchCreated?.(batchId)
  params.onStatusUpdate?.(created)

  try {
    const needed = new Set<string>()
    for (const item of items) {
      const effective = item.override ? mergeRecipeOverride(recipe, item.override) : recipe
      for (const key of usedAssetKeys(effective)) needed.add(key)
    }
    for (const key of needed) {
      const file = tempWatermarks?.get(key)
      if (!file) throw new Error('请重新选择临时水印')
      await uploadStudioBatchAsset(batchId, key, file, signal)
    }
  } catch (err) {
    await cancelStudioBatch(batchId).catch(() => {})
    throw err
  }

  // Upload images in bounded concurrency (default 2) so the server processes smoothly while receiving.
  // Link an internal AbortController so any lane error cancels sibling lanes cleanly and avoids half-batches.
  const concurrency = Math.max(1, Math.min(2, params.concurrency ?? 2))
  const uploadAbort = new AbortController()
  const onExternalAbort = () => uploadAbort.abort()
  signal?.addEventListener('abort', onExternalAbort, { once: true })

  let nextCursor = 0
  let uploadedCount = 0
  let lastPollAt = 0
  let lastStatus = created

  const uploadWithTransientRetry = async (idx: number, entry: StudioQueueUploadItem): Promise<void> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await uploadStudioBatchItem(batchId, idx + 1, entry.file, entry.override, uploadAbort.signal)
        return
      } catch (err) {
        if (uploadAbort.signal.aborted || signal?.aborted) throw err
        if (err instanceof StudioApiError && err.status === 429 && attempt < 2) {
          const waitMs = Math.min(2500, Math.max(300, (err.retryAfterSec ?? 1) * 1000))
          await sleep(waitMs, uploadAbort.signal)
          continue
        }
        throw err
      }
    }
  }

  const worker = async () => {
    while (true) {
      if (uploadAbort.signal.aborted || signal?.aborted) return
      const idx = nextCursor
      nextCursor += 1
      if (idx >= items.length) return
      const entry = items[idx]
      await uploadWithTransientRetry(idx, entry)
      uploadedCount += 1
      params.onUploadProgress?.(uploadedCount, items.length)
      const now = Date.now()
      if (now - lastPollAt > 900) {
        lastPollAt = now
        try {
          const live = await fetchStudioBatchStatus(batchId, uploadAbort.signal, lastStatus)
          if (live.revision && lastStatus.revision && live.revision < lastStatus.revision) continue
          lastStatus = live
          params.onStatusUpdate?.(live)
          if (live.status === 'cancelled' || live.status === 'cancelling') {
            uploadAbort.abort()
            return
          }
        } catch {
          // non-fatal during upload
        }
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()))
  } catch (err) {
    uploadAbort.abort()
    if (!signal?.aborted) {
      await cancelStudioBatch(batchId).catch(() => {})
    }
    throw err
  } finally {
    signal?.removeEventListener('abort', onExternalAbort)
  }
  if (signal?.aborted) throw new DOMException('已取消', 'AbortError')

  if (uploadAbort.signal.aborted) return fetchStudioBatchStatus(batchId, signal)
  const started = await startStudioBatch(batchId, signal)
  params.onStatusUpdate?.(started)
  if (['done', 'failed', 'cancelled'].includes(started.status)) {
    return started
  }
  return pollStudioBatchUntilFinished(batchId, (st) => params.onStatusUpdate?.(st), signal)
}

// ---------------------------------------------------------------------------
// 3 Export Modes: ZIP, Local Subfolder (File System Access), Shared Templates
// ---------------------------------------------------------------------------

export function triggerStudioZipDownload(batchId: string, indices?: number[]): void {
  const query = indices && indices.length ? `?indices=${indices.join(',')}` : ''
  const link = document.createElement('a')
  link.href = `/api/studio/batches/${encodeURIComponent(batchId)}/download${query}`
  link.download = `template-studio-${batchId.slice(0, 6)}.zip`
  document.body.appendChild(link)
  link.click()
  link.remove()
}

export function canExportToLocalFolder(): boolean {
  return typeof window !== 'undefined' && typeof (window as Window & { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function'
}

/**
 * Open the browser File System Access directory picker immediately inside a user
 * click gesture so transient user activation is never lost across async batch runs.
 */
export async function pickLocalExportDirectory(): Promise<FileSystemDirectoryHandle> {
  const browser = (typeof window !== 'undefined' ? window : undefined) as
    | (Window & { showDirectoryPicker?: (opts: { mode: 'readwrite' }) => Promise<FileSystemDirectoryHandle> })
    | undefined
  if (!browser?.showDirectoryPicker) {
    throw new Error('当前浏览器不支持直接写入本地文件夹，请改用「下载 ZIP」或在桌面端 Chrome / Edge 中打开。')
  }
  return browser.showDirectoryPicker({ mode: 'readwrite' })
}

export function formatExportSubfolderName(nowMs = Date.now(), suffix?: string): string {
  const bj = new Date(nowMs + 8 * 3600_000)
  const iso = bj.toISOString()
  const day = iso.slice(0, 10).replace(/-/g, '')
  const time = iso.slice(11, 19).replace(/:/g, '')
  const cleanSuffix = suffix ? suffix.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 8) : ''
  return cleanSuffix ? `模板工坊导出_${day}_${time}_${cleanSuffix}` : `模板工坊导出_${day}_${time}`
}

const inFlightExportSubfolders = new WeakMap<FileSystemDirectoryHandle, Set<string>>()

function reserveSubfolderCandidate(parent: FileSystemDirectoryHandle, candidate: string): boolean {
  let set = inFlightExportSubfolders.get(parent)
  if (!set) {
    set = new Set<string>()
    inFlightExportSubfolders.set(parent, set)
  }
  if (set.has(candidate)) return false
  set.add(candidate)
  return true
}

function releaseSubfolderCandidate(parent: FileSystemDirectoryHandle, candidate: string): void {
  inFlightExportSubfolders.get(parent)?.delete(candidate)
}

function randomShortToken(len = 4): string {
  const chars = '0123456789abcdefghijklmnopqrstuvwxyz'
  let out = ''
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const buf = new Uint8Array(len)
    crypto.getRandomValues(buf)
    for (let i = 0; i < len; i += 1) out += chars[buf[i] % chars.length]
    return out
  }
  for (let i = 0; i < len; i += 1) out += chars[Math.floor(Math.random() * chars.length)]
  return out
}

async function createUniqueSubfolder(
  parent: FileSystemDirectoryHandle,
  baseName: string,
): Promise<FileSystemDirectoryHandle> {
  // Always include a 4-char random unique token on the very first attempt so even
  // cross-tab or multi-handle exports in the exact same second never collide.
  for (let n = 1; ; n += 1) {
    const token = randomShortToken(4)
    const candidate = n === 1 ? `${baseName}_${token}` : `${baseName}_${token}_${n}`
    if (!reserveSubfolderCandidate(parent, candidate)) {
      continue
    }
    try {
      await parent.getDirectoryHandle(candidate)
      // Already exists on disk; release reservation and generate a fresh unique name.
      releaseSubfolderCandidate(parent, candidate)
    } catch (error) {
      if (error instanceof Error && error.name === 'NotFoundError') {
        try {
          return await parent.getDirectoryHandle(candidate, { create: true })
        } finally {
          releaseSubfolderCandidate(parent, candidate)
        }
      }
      releaseSubfolderCandidate(parent, candidate)
      if (!(error instanceof Error && error.name === 'TypeMismatchError')) throw error
    }
  }
}

async function resolveNonOverwritingFileHandle(
  folder: FileSystemDirectoryHandle,
  desiredName: string,
  usedNames: Set<string>,
): Promise<{ filename: string; handle: FileSystemFileHandle }> {
  const dot = desiredName.lastIndexOf('.')
  const stem = dot > 0 ? desiredName.slice(0, dot) : desiredName
  const ext = dot > 0 ? desiredName.slice(dot) : ''

  for (let seq = 0; ; seq += 1) {
    const candidate = seq === 0 ? desiredName : `${stem}_${seq}${ext}`
    if (usedNames.has(candidate)) continue
    let existsOnDisk = false
    try {
      await folder.getFileHandle(candidate)
      existsOnDisk = true
    } catch (error) {
      if (!(error instanceof Error && (error.name === 'NotFoundError' || error.name === 'TypeMismatchError'))) {
        throw error
      }
      if (error.name === 'TypeMismatchError') existsOnDisk = true
    }
    if (existsOnDisk) {
      usedNames.add(candidate)
      continue
    }
    usedNames.add(candidate)
    const handle = await folder.getFileHandle(candidate, { create: true })
    return { filename: candidate, handle }
  }
}

export interface LocalFolderExportResult {
  folderName: string
  succeeded: number
  failed: Array<{ index: number; name: string; reason: string }>
}

export async function exportStudioBatchToLocalFolder(
  batch: StudioBatchStatus,
  options?: {
    indices?: number[]
    signal?: AbortSignal
    onProgress?: (written: number, total: number) => void
    parentDir?: FileSystemDirectoryHandle
    pickDirectory?: () => Promise<FileSystemDirectoryHandle>
  },
): Promise<LocalFolderExportResult> {
  const selectedSet = options?.indices ? new Set(options.indices) : null
  const targets = batch.items.filter(
    (it) => it.status === 'done' && it.output_url && (!selectedSet || selectedSet.has(it.index)),
  )
  if (!targets.length) throw new Error('没有可导出的已完成图片')

  const parentDir = options?.parentDir
    ? options.parentDir
    : options?.pickDirectory
      ? await options.pickDirectory()
      : await pickLocalExportDirectory()
  const folder = await createUniqueSubfolder(parentDir, formatExportSubfolderName())

  const usedNames = new Set<string>()
  const failed: Array<{ index: number; name: string; reason: string }> = []
  let succeeded = 0

  for (let i = 0; i < targets.length; i += 1) {
    if (options?.signal?.aborted) throw new DOMException('已取消', 'AbortError')
    const item = targets[i]
    const desiredName = item.output_name || `studio_${String(item.index).padStart(3, '0')}.${item.format === 'png' ? 'png' : 'jpg'}`
    let finalName = desiredName

    try {
      const resp = await fetch(item.output_url!, { signal: options?.signal })
      if (!resp.ok) throw new Error(`拉取成品失败（HTTP ${resp.status}）`)
      const blob = await resp.blob()
      const resolved = await resolveNonOverwritingFileHandle(folder, desiredName, usedNames)
      finalName = resolved.filename
      const writable = await resolved.handle.createWritable()
      try {
        await writable.write(blob)
        await writable.close()
      } catch (writeErr) {
        await writable.abort().catch(() => {})
        throw writeErr
      }
      succeeded += 1
    } catch (err) {
      if (options?.signal?.aborted) throw err
      failed.push({
        index: item.index,
        name: finalName,
        reason: err instanceof Error ? err.message : '写入失败',
      })
    }
    options?.onProgress?.(i + 1, targets.length)
  }

  return { folderName: folder.name, succeeded, failed }
}

export async function saveStudioBatchToTemplates(
  batchId: string,
  options?: { indices?: number[]; namePrefix?: string },
): Promise<SaveToTemplatesResponse> {
  const response = await fetch(`/api/studio/batches/${encodeURIComponent(batchId)}/save-to-templates`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      reuse_saved: true,
      ...(options?.indices ? { indices: options.indices } : {}),
      ...(options?.namePrefix ? { name_prefix: options.namePrefix } : {}),
    }),
  })
  return readJson(response, '存入共享模板库失败')
}

/** Mirror _build_output_filename. The server determines actual transparency after decode. */
export function previewStudioFilename(
  name: string, index: number, total: number, prefix: string, mode: 'original' | 'sequence',
  sequenceStart: number, format: 'jpeg' | 'png' | 'original', transparentPadding = false,
): string {
  const clean = (s: string) => s.replace(/[<>:"/\\|?*\x00-\x1f\x7f]+/g, '_').replace(/^[ ._]+|[ ._]+$/g, '')
  const width = Math.max(3, String(sequenceStart + Math.max(total, 1) - 1).length)
  const seq = String(sequenceStart + index - 1).padStart(width, '0')
  const head = [...clean(prefix.trim())].slice(0, 40).join('')
  const base = name.split(/[\\/]/).pop() || ''
  const stem = [...clean(base.lastIndexOf('.') > 0 ? base.slice(0, base.lastIndexOf('.')) : base)]
    .slice(0, 60).join('').replace(/[ ._]+$/, '') || 'img_' + seq
  const ext = format === 'png' || (format === 'original' && (transparentPadding || /\.png$/i.test(name))) ? '.png' : '.jpg'
  return [head, seq, mode === 'original' ? stem : ''].filter(Boolean).join('_') + ext
}
