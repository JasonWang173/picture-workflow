import { apiFetch } from './authEvents'
import { desktopWrite, getDesktopBridge, isDesktopApp } from './desktopBridge'
/**
 * Template Studio HTTP API client, streaming batch uploader/poller,
 * and batch downloads. Local originals are handled separately in studioFiles.
 */

import { usedAssetKeys } from './studioPreflight'
import { fetchStudioOutput, fileError, overTarget, outputFileFormat, withStudioWriteLock, writeStudioFile } from './studioFiles'
import { fingerprint } from './namingFiles'
import type { PosterBatchSlot } from './posterBatch'
import type { ShapeLayer } from './studioShapes'
import type { SavedStyle } from './studioStyles'
import type { StudioFontInfo } from './studioCanvas'
import { mergeRecipeOverride, normalizeRecipe, pruneEmptyOverride, renderedFormat, type ImageOverride, type StudioRecipe, type TextLayer, type WatermarkLayer } from './studioRecipe'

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
  has_thumbnail?: boolean
  target_kb?: number | null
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

export function qualityRisks(item: StudioBatchItemStatus, overwrite = false): string[] {
  const reasons = (item.warnings ?? []).filter(message => /裁切|失真|放大超过|透明区域已填充|透明挖空|量化颜色|按比例缩小/.test(message))
  if (item.format === 'jpeg' && item.quality != null && item.quality < 80 && !reasons.some(v => v.includes('失真'))) {
    reasons.push('压缩较强，文字或细节可能模糊。')
  }
  if (overwrite && item.original_width && item.original_height && item.width && item.height &&
      (item.width < item.original_width || item.height < item.original_height)) {
    reasons.push('画面尺寸缩小，原有细节可能丢失。')
  }
  return reasons
}

export type ResultFilter = 'all' | 'unfinished' | 'over' | 'warnings'

export { previewStudioFilename } from './studioFiles'
export { overTarget }

export function filterResults(items: StudioBatchItemStatus[], filter: ResultFilter) {
  if (filter === 'unfinished') return items.filter(i => i.status === 'failed' || i.status === 'cancelled')
  if (filter === 'over') return items.filter(overTarget)
  if (filter === 'warnings') return items.filter(i => i.warnings?.length)
  return items
}

export function exportableResults(visible: StudioBatchItemStatus[], selection: Set<number> | null) {
  return visible.filter(i => i.status === 'done' && i.output_url && !overTarget(i) && (selection === null || selection.has(i.index)))
}

export function unwrittenResults(visible: StudioBatchItemStatus[], selection: Set<number> | null, committed: ReadonlySet<number>) {
  return exportableResults(visible, selection).filter(item => !committed.has(item.index))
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
}

export type WorkbenchTarget = 'products' | 'templates'
export type WorkbenchMergeStrategy = 'append' | 'replace'

export interface StudioWorkbenchImportResult {
  target: WorkbenchTarget
  strategy: WorkbenchMergeStrategy
  requested: number
  added: number
  duplicates: number
  failed: number
  total: number
  modeSwitched: boolean
}

export interface StudioHandoffSkipped {
  index: number
  name: string
  reason: string
}

export interface StudioHandoffFilesResult {
  files: File[]
  skipped: StudioHandoffSkipped[]
}

interface HandoffOptions {
  signal?: AbortSignal
  concurrency?: number
  onProgress?: (completed: number, eligibleTotal: number) => void
  plannedName?: (item: StudioBatchItemStatus) => string | undefined
  fetch?: typeof fetch
}

// Retain the encoded bytes, including PNG transparency, and the user's selection order.
export async function fetchStudioResultsAsFiles(
  batch: StudioBatchStatus, indices: readonly number[], options: HandoffOptions = {},
): Promise<StudioHandoffFilesResult> {
  const { signal, plannedName, onProgress, concurrency = 4, fetch: request = fetch } = options
  const abortError = () => new DOMException('已取消导入', 'AbortError')
  const check = () => { if (signal?.aborted) throw abortError() }
  check()
  const rows = new Map(batch.items.map(item => [item.index, item]))
  const unique = [...new Set(indices)]
  const slots: (File | StudioHandoffSkipped)[] = new Array(unique.length)
  const eligible: Array<{ position: number; item: StudioBatchItemStatus; url: string; name: string; type: string }> = []
  unique.forEach((index, position) => {
    const item = rows.get(index)
    const name = item?.output_name || (item && plannedName?.(item)) || item?.original_name || `图片 ${index}`
    const skip = (reason: string) => { slots[position] = { index, name, reason } }
    if (item?.status !== 'done' || !item.output_url) return skip('未完成')
    if (overTarget(item)) return skip('体积超限')
    const raw = item.format?.toLowerCase() || name.match(/\.(jpe?g|png|webp)$/i)?.[1].toLowerCase()
    const format = raw === 'jpg' ? 'jpeg' : raw
    if (format !== 'jpeg' && format !== 'png' && format !== 'webp') return skip('格式不支持主页面合成')
    const stem = name.split(/[\\/]/).pop()?.replace(/\.[^.]*$/, '').trim() || `image_${index}`
    eligible.push({ item, position, url: item.output_url, name: stem + '.' + (format === 'jpeg' ? 'jpg' : format), type: 'image/' + format })
  })

  let cursor = 0
  let completed = 0
  const worker = async () => {
    while (cursor < eligible.length) {
      check()
      const { item, url, name, type, position } = eligible[cursor++]
      try {
        const blob = await withTransientRetry(async () => {
          const response = await request(url, { signal, credentials: 'same-origin', mode: 'same-origin', cache: 'no-store' })
          check()
          if (!response.ok) {
            const reason = response.status === 404 ? '成品已过期或不存在' : `读取失败（HTTP ${response.status}）`
            throw new StudioApiError(response.status, reason, retryAfterSeconds(response))
          }
          return response.blob()
        }, signal)
        check()
        if (!blob.size) throw new Error('成品为空')
        if (item.output_bytes != null && blob.size !== item.output_bytes) throw new Error('成品大小与记录不符')
        const mime = blob.type.split(';')[0].replace(/^image\/jpg$/, 'image/jpeg')
        if (mime && mime !== type && mime !== 'application/octet-stream') throw new Error('成品格式与记录不符')
        slots[position] = new File([blob], name, { type })
      } catch (error) {
        check()
        if (error instanceof Error && error.name === 'AbortError') throw error
        slots[position] = { index: item.index, name, reason: error instanceof Error && !(error instanceof TypeError)
          ? error.message : '网络异常，成品读取失败' }
      }
      onProgress?.(++completed, eligible.length)
    }
  }
  const limit = Number.isFinite(concurrency) ? Math.max(1, Math.floor(concurrency)) : 4
  const workers = Promise.all(Array.from({ length: Math.min(eligible.length, limit) }, worker))
  // Some transports do not interrupt blob reads on abort. Do not wait for them to commit a partial selection.
  let onAbort: (() => void) | undefined
  try {
    if (signal) {
      await Promise.race([workers, new Promise<never>((_, reject) => {
        onAbort = () => reject(abortError())
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) onAbort()
      })])
    } else await workers
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  }
  check()
  const result: StudioHandoffFilesResult = { files: [], skipped: [] }
  for (const value of slots) {
    if (value instanceof File) result.files.push(value)
    else result.skipped.push(value)
  }
  return result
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

function retryAfterSeconds(response: Response) {
  const raw = response.headers?.get('Retry-After')?.trim()
  if (!raw) return undefined
  const seconds = Number.isFinite(Number(raw)) ? Number(raw) : (Date.parse(raw) - Date.now()) / 1000
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined
}

function transient(error: unknown) {
  return error instanceof TypeError ||
    (error instanceof StudioApiError && [429, 502, 503, 504].includes(error.status))
}

const backoff = [500, 1200]
function waitForRetry(error: unknown, attempt: number, signal?: AbortSignal) {
  const seconds = error instanceof StudioApiError ? error.retryAfterSec : undefined
  return sleep(seconds == null ? backoff[attempt] : Math.min(3000, seconds * 1000), signal)
}

async function withTransientRetry<T>(send: () => Promise<T>, signal?: AbortSignal, retries = backoff.length): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    try {
      return await send()
    } catch (error) {
      signal?.throwIfAborted()
      if (!transient(error) || attempt >= retries) throw error
      await waitForRetry(error, attempt, signal)
    }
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
  return new StudioApiError(response.status, detail, retryAfterSeconds(response))
}

async function readJson<T>(response: Response, fallbackError: string): Promise<T> {
  if (!response.ok) throw await parseError(response, fallbackError)
  return (await response.json()) as T
}

export function qualityLabel(format: string | null, quality: number | null, hasAlpha?: boolean | null, subsampling?: number | null) {
  if (format === 'png' || format === 'webp') {
    const label = format === 'png' ? (quality === 100 ? 'PNG 无损' : 'PNG 量化')
      : quality === 100 ? 'WebP 无损' : quality ? 'WebP · Q' + quality : 'WebP'
    return hasAlpha == null ? label : label + (hasAlpha ? ' · 含透明区域' : ' · 全图不透明')
  }
  if (format !== 'jpeg') return ''
  const chroma = subsampling != null ? ['4:4:4', '4:2:2', '4:2:0'][subsampling] : ''
  return ['JPG', quality && 'Q' + quality, chroma].filter(Boolean).join(' · ')
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—'
  // Target limits on both renderers are decimal KB (300 KB = 300,000 bytes).
  if (bytes >= 1_000_000) return `${Math.floor(bytes / 1000) / 1000} MB`
  // Preserve all bytes, including results just below the exclusive limit.
  if (bytes >= 1000) return `${bytes / 1000} KB`
  return `${bytes} B`
}

// ---------------------------------------------------------------------------
// Fonts, Logos, Recipes
// ---------------------------------------------------------------------------

export async function fetchStudioFonts(signal?: AbortSignal): Promise<{ fonts: StudioFontInfo[]; default_font_id: string }> {
  const response = await apiFetch('/api/studio/fonts', { signal })
  return readJson(response, '读取内置字体列表失败')
}

export async function fetchStudioLogos(category?: string, signal?: AbortSignal): Promise<StudioLogoRecord[]> {
  const query = category ? `?category=${encodeURIComponent(category)}` : ''
  const response = await apiFetch(`/api/studio/logos${query}`, { signal })
  const data = await readJson<{ logos: StudioLogoRecord[] }>(response, '读取公共 Logo 库失败')
  return data.logos || []
}

export async function uploadStudioLogo(file: File, options?: { name?: string; category?: string }): Promise<StudioLogoRecord> {
  const body = new FormData()
  body.append('file', file)
  if (options?.name) body.append('name', options.name)
  if (options?.category) body.append('category', options.category)
  const response = await apiFetch('/api/studio/logos', { method: 'POST', body })
  return readJson(response, '上传 Logo 失败')
}

export async function deleteStudioLogo(logoId: string, options?: { force?: boolean }): Promise<void> {
  const query = options?.force ? '?force=true' : ''
  const response = await apiFetch(`/api/studio/logos/${encodeURIComponent(logoId)}${query}`, { method: 'DELETE' })
  await readJson(response, '删除 Logo 失败')
}

export type StudioSnippetStyle = SavedStyle['style'] & Pick<TextLayer, 'align' | 'line_height'>
export interface StudioTextSnippet {
  id: string
  title: string
  content: string
  category: string
  style: StudioSnippetStyle
  created_by: string
  created_at: string
  updated_at: string
  usage_count: number
}

type SnippetFields = Pick<StudioTextSnippet, 'title' | 'category' | 'content' | 'style'>
const snippetPath = '/api/studio/text-snippets'

export async function fetchStudioTextSnippets(filters: { query?: string; category?: string } = {}, signal?: AbortSignal) {
  const search = new URLSearchParams()
  if (filters.query) search.set('query', filters.query)
  if (filters.category) search.set('category', filters.category)
  const url = search.size ? snippetPath + '?' + search : snippetPath
  const data = await readJson<{ snippets: StudioTextSnippet[] }>(await apiFetch(url, { signal }), '获取团队文字库失败')
  return data.snippets ?? []
}

export async function createStudioTextSnippet(payload: SnippetFields): Promise<StudioTextSnippet> {
  return readJson(await apiFetch(snippetPath, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  }), '保存文案失败')
}

export async function updateStudioTextSnippet(id: string,
  payload: Partial<SnippetFields> & { expected_updated_at: string }): Promise<StudioTextSnippet> {
  return readJson(await apiFetch(snippetPath + '/' + encodeURIComponent(id), {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  }), '更新文案失败')
}

export async function deleteStudioTextSnippet(id: string, expectedUpdatedAt?: string): Promise<void> {
  const version = expectedUpdatedAt ? '?expected_updated_at=' + encodeURIComponent(expectedUpdatedAt) : ''
  const response = await apiFetch(snippetPath + '/' + encodeURIComponent(id) + version, { method: 'DELETE' })
  await readJson(response, '删除文案失败')
}

export interface PosterPresetRecord {
  batch_slot?: PosterBatchSlot | null
  id: string
  name: string
  description: string
  width: number
  height: number
  background: 'transparent' | string
  watermarks: WatermarkLayer[]
  texts: TextLayer[]
  shapes: ShapeLayer[]
  created_by: string
  created_at: string
  updated_at: string
}

type PresetFields = Pick<PosterPresetRecord, 'name' | 'width' | 'height'>
  & Partial<Pick<PosterPresetRecord, 'description' | 'background' | 'watermarks' | 'texts' | 'shapes' | 'batch_slot'>>

const presetPath = '/api/studio/poster-presets'

function withPresetShapes(record: PosterPresetRecord): PosterPresetRecord {
  return { ...record, shapes: record.shapes ?? [] }
}

export async function fetchPosterPresets(signal?: AbortSignal): Promise<PosterPresetRecord[]> {
  const data = await readJson<{ presets: PosterPresetRecord[] }>(await apiFetch(presetPath, { signal }), '读取海报预设失败')
  return (data.presets ?? []).map(withPresetShapes)
}

export async function createPosterPreset(payload: PresetFields): Promise<PosterPresetRecord> {
  return withPresetShapes(await readJson(await apiFetch(presetPath, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  }), '保存海报预设失败'))
}

export async function updatePosterPreset(id: string, payload: Partial<PresetFields> & {
  expected_updated_at?: string
}): Promise<PosterPresetRecord> {
  return withPresetShapes(await readJson(await apiFetch(presetPath + '/' + encodeURIComponent(id), {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  }), '更新海报预设失败'))
}

export async function deletePosterPreset(id: string): Promise<void> {
  await readJson(await apiFetch(presetPath + '/' + encodeURIComponent(id), { method: 'DELETE' }), '删除海报预设失败')
}

export async function fetchStudioRecipes(businessTag?: string, signal?: AbortSignal): Promise<StudioRecipeRecord[]> {
  const query = businessTag ? `?business_tag=${encodeURIComponent(businessTag)}` : ''
  const response = await apiFetch(`/api/studio/recipes${query}`, { signal })
  const data = await readJson<{ recipes: StudioRecipeRecord[] }>(response, '读取团队配方库失败')
  return (data.recipes || []).map((rec) => ({ ...rec, recipe: normalizeRecipe(rec.recipe) }))
}

export async function createStudioRecipe(payload: {
  name: string
  description?: string
  business_tag?: string
  recipe: StudioRecipe
}): Promise<StudioRecipeRecord> {
  const response = await apiFetch('/api/studio/recipes', {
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
  const response = await apiFetch(`/api/studio/recipes/${encodeURIComponent(recipeId)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const rec = await readJson<StudioRecipeRecord>(response, '更新配方失败')
  return { ...rec, recipe: normalizeRecipe(rec.recipe) }
}

export async function deleteStudioRecipe(recipeId: string): Promise<void> {
  const response = await apiFetch(`/api/studio/recipes/${encodeURIComponent(recipeId)}`, { method: 'DELETE' })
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
  const effective = mergeRecipeOverride(params.recipe, cleanOverride)
  const keys = [...new Set(usedAssetKeys(effective))]
  if (keys.length) {
    for (const key of keys) {
      const file = params.tempWatermarks?.get(key)
      if (!file) throw new Error('请重新选择临时水印')
      body.append('watermark_files', file)
    }
    body.append('watermark_keys', JSON.stringify(keys))
  }
  const response = await apiFetch('/api/studio/preview', {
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
    target_kb?: number | null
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
  const config = effective.compression
  if (!blob.size || bytes !== blob.size || (config.enabled && blob.size >= config.target_kb * 1000)) {
    throw new Error('预览文件大小异常或体积超限，请重新处理')
  }
  const originalBytes = Number(meta.original_bytes ?? response.headers.get('X-Studio-Original-Bytes') ?? params.file.size)
  const format = String(meta.format ?? response.headers.get('X-Studio-Format') ?? '')
  const requested = renderedFormat(effective)
  const sourceFormat = requested === 'original' && config.preserve_format
    ? (await detectedImageFormat(params.file)) || outputFileFormat(params.file.name) : null
  const expectedFormat = requested === 'original' ? sourceFormat : requested
  if (originalBytes !== params.file.size || !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0
    || !['jpeg', 'png', 'webp'].includes(format) || (expectedFormat && format !== expectedFormat)
    || (meta.target_kb !== undefined && meta.target_kb !== (config.enabled ? config.target_kb : null))) {
    throw new Error('预览与当前图片或输出设置不一致，请重新处理')
  }
  const qualityRaw = meta.quality ?? response.headers.get('X-Studio-Quality')
  return {
    blob,
    url: URL.createObjectURL(blob),
    width,
    height,
    format,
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

async function detectedImageFormat(file: Blob): Promise<'jpeg' | 'png' | 'webp' | null> {
  try {
    const head = new Uint8Array(await file.slice(0, 12).arrayBuffer())
    if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg'
    if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return 'png'
    if (head.length >= 12 && head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46
      && head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50) return 'webp'
  } catch { /* fall back to filename */ }
  return null
}

export async function createStudioBatch(params: {
  recipe: StudioRecipe
  expectedCount: number
  namePrefix?: string
  namingMode?: 'original' | 'sequence'
  sequenceStart?: number
  autoProcess?: boolean
  signal?: AbortSignal
}): Promise<StudioBatchStatus> {
  const body = JSON.stringify({
    recipe: params.recipe,
    expected_count: params.expectedCount,
    name_prefix: params.namePrefix || '',
    naming_mode: params.namingMode || 'original',
    sequence_start: params.sequenceStart ?? 1,
    auto_process: params.autoProcess ?? true,
  })
  return withTransientRetry(async () => {
    const response = await apiFetch('/api/studio/batches', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: params.signal,
    })
    return readJson<StudioBatchStatus>(response, '创建批处理任务失败')
  }, params.signal, 1)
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
  const url = `/api/studio/batches/${encodeURIComponent(batchId)}/assets${retry ? '?retry=1' : ''}`
  await withTransientRetry(async () => {
    const response = await apiFetch(url, { method: 'POST', body, signal })
    await readJson(response, '上传临时水印失败')
  }, signal)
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
  const response = await apiFetch(`/api/studio/batches/${encodeURIComponent(batchId)}/items/${index}`, {
    method: 'PUT',
    body,
    signal,
  })
  await readJson(response, `上传第 ${index} 张图片失败`)
}

export async function startStudioBatch(batchId: string, signal?: AbortSignal): Promise<StudioBatchStatus> {
  return withTransientRetry(async () => {
    const response = await apiFetch(`/api/studio/batches/${encodeURIComponent(batchId)}/start`, { method: 'POST', signal })
    return readJson<StudioBatchStatus>(response, '启动批处理任务失败')
  }, signal)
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
  const response = await apiFetch(`/api/studio/batches/${encodeURIComponent(batchId)}${query}`, { signal })
  const update = await readJson<StudioBatchStatus>(response, '读取批处理进度失败')
  return mergeProgress(previous, update)
}

function recentBatchKey(username: string) {
  return username ? 'studio.recent.v1:' + username : 'studio.recent.v1'
}

export function recentBatchIds(username = ''): string[] {
  try {
    const ids = JSON.parse(localStorage.getItem(recentBatchKey(username)) || '[]')
    return Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && /^[0-9a-f]{16}$/.test(id)).slice(0, 8) : []
  } catch { return [] }
}

export function rememberBatch(id: string, username = '') {
  try {
    // The server re-checks workspace and account. Never cache names, images or recipes here.
    localStorage.setItem(recentBatchKey(username), JSON.stringify([id, ...recentBatchIds(username).filter(key => key !== id)].slice(0, 8)))
  } catch { /* Storage may be disabled. The current batch remains accessible in memory. */ }
}

export async function retryStudioItems(batchId: string, indices: number[], signal: AbortSignal,
  settings?: { recipe: StudioRecipe; overrides: Record<number, ImageOverride> } | { retry_output: 'unlimited' | 'jpeg' }) {
  const response = await apiFetch(`/api/studio/batches/${encodeURIComponent(batchId)}/retry`, {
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
  const response = await apiFetch(`/api/studio/batches/${encodeURIComponent(batchId)}/items/${index}/retry`, {
    method: 'POST',
    headers: hasOverrideArg ? { 'Content-Type': 'application/json' } : undefined,
    body: hasOverrideArg ? JSON.stringify({ override: clean ?? {} }) : undefined,
  })
  await readJson(response, `重试第 ${index} 张图片失败`)
}

export async function cancelStudioBatch(batchId: string): Promise<StudioBatchStatus | { status: string }> {
  const response = await apiFetch(`/api/studio/batches/${encodeURIComponent(batchId)}/cancel`, { method: 'POST' })
  return readJson(response, '取消批处理任务失败')
}

export interface StudioQueueUploadItem {
  file: File
  trackOriginal?: boolean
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
  let previous: StudioBatchStatus | undefined
  let delay = 600
  while (true) {
    if (signal?.aborted) throw new DOMException('已取消', 'AbortError')
    const status: StudioBatchStatus = await withTransientRetry(
      () => fetchStudioBatchStatus(batchId, signal, previous), signal,
    )
    signal?.throwIfAborted()
    if (!previous || !status.revision || previous.revision !== status.revision) {
      onUpdate(status)
      delay = status.total > 100 ? 1200 : 600
    } else delay = Math.min(3000, delay + 400)
    previous = status
    if (['done', 'failed', 'cancelled'].includes(status.status)) return status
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
  onAssetProgress?: (uploaded: number, total: number) => void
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

  const stopIncompleteBatch = async () => {
    if (signal?.aborted) return // The UI owns an explicit user cancellation.
    const stopped = await cancelStudioBatch(batchId).catch(() => undefined)
    const snapshot = stopped && 'items' in stopped
      ? stopped : await fetchStudioBatchStatus(batchId, signal).catch(() => undefined)
    if (!snapshot || signal?.aborted) return
    params.onStatusUpdate?.(snapshot)
    if (snapshot.status === 'cancelling') {
      await pollStudioBatchUntilFinished(batchId, st => params.onStatusUpdate?.(st), signal).catch(() => undefined)
    }
  }

  // Share the same two lanes and abort signal across both upload phases.
  const concurrency = Math.max(1, Math.min(2, Math.floor(params.concurrency ?? 2) || 1))
  const uploadAbort = new AbortController()
  const onExternalAbort = () => uploadAbort.abort()
  signal?.addEventListener('abort', onExternalAbort, { once: true })
  if (signal?.aborted) onExternalAbort()

  const uploadAssets = async () => {
    const needed = new Set<string>()
    for (const item of items) {
      const effective = item.override ? mergeRecipeOverride(recipe, item.override) : recipe
      for (const key of usedAssetKeys(effective)) needed.add(key)
    }
    const keys = needed.values()
    let uploaded = 0
    const lane = async () => {
      for (const key of keys) {
        uploadAbort.signal.throwIfAborted()
        const file = tempWatermarks?.get(key)
        if (!file) throw new Error('请重新选择临时水印')
        await uploadStudioBatchAsset(batchId, key, file, uploadAbort.signal)
        uploadAbort.signal.throwIfAborted()
        params.onAssetProgress?.(++uploaded, needed.size)
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, needed.size) }, lane))
  }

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
        const status = err instanceof StudioApiError ? err.status : 0
        const retryable = transient(err)
        if ((retryable && status !== 429) || (attempt > 0 && status === 409)) {
          // A proxy can lose the response after the server committed this file.
          const live = await fetchStudioBatchStatus(batchId, uploadAbort.signal).catch(() => undefined)
          const row = live?.items.find(item => item.index === idx + 1)
          if (row && row.original_bytes === entry.file.size && row.original_name === entry.file.name) return
          if (row || live?.upload_complete || uploadAbort.signal.aborted) throw err
        }
        if (!retryable || attempt >= backoff.length) {
          throw new Error(`第 ${idx + 1} 张「${entry.file.name}」上传失败。\n${err instanceof Error ? err.message : '请检查网络连接'}`)
        }
        await waitForRetry(err, attempt, uploadAbort.signal)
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
      // Cache a bounded, in-memory identity of the uploaded bytes for a later overwrite.
      if (entry.trackOriginal) await fingerprint(entry.file)
      await uploadWithTransientRetry(idx, entry)
      uploadedCount += 1
      params.onUploadProgress?.(uploadedCount, items.length)
      const now = Date.now()
      if (now - lastPollAt > 900) {
        lastPollAt = now
        try {
          const live = await fetchStudioBatchStatus(batchId, uploadAbort.signal, lastStatus)
          if (uploadAbort.signal.aborted) return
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
    await uploadAssets()
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker))
  } catch (err) {
    const externalCancel = uploadAbort.signal.aborted && !signal?.aborted
      && (err instanceof Error && err.name === 'AbortError')
    if (!externalCancel) {
      uploadAbort.abort()
      await stopIncompleteBatch()
      throw err
    }
  } finally {
    signal?.removeEventListener('abort', onExternalAbort)
  }
  if (signal?.aborted) throw new DOMException('已取消', 'AbortError')

  if (uploadAbort.signal.aborted) return pollStudioBatchUntilFinished(batchId, st => params.onStatusUpdate?.(st), signal)
  const started = await startStudioBatch(batchId, signal)
  params.onStatusUpdate?.(started)
  if (['done', 'failed', 'cancelled'].includes(started.status)) {
    return started
  }
  return pollStudioBatchUntilFinished(batchId, (st) => params.onStatusUpdate?.(st), signal)
}

// ---------------------------------------------------------------------------
// ZIP and non-destructive writes to a user-selected directory
// ---------------------------------------------------------------------------

function zipUrl(batchId: string, indices?: number[]) {
  const query = indices?.length ? `?indices=${indices.join(',')}` : ''
  return `/api/studio/batches/${encodeURIComponent(batchId)}/download${query}`
}

function saveDownload(url: string, name: string) {
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.appendChild(link)
  link.click()
  link.remove()
}

export function triggerStudioZipDownload(batchId: string, indices?: number[]): void {
  if (indices && !indices.length) return
  saveDownload(zipUrl(batchId, indices), `template-studio-${batchId.slice(0, 6)}.zip`)
}

export async function downloadStudioZip(batch: StudioBatchStatus, indices?: number[], signal?: AbortSignal) {
  if (indices && !indices.length) return
  const selected = indices && new Set(indices)
  if (batch.items.some(item => (!selected || selected.has(item.index)) && overTarget(item))) {
    throw new Error('包含体积超限的图片，请重新处理或仅选择合格成品')
  }
  const bytes = batch.items.reduce((sum, item) =>
    item.status === 'done' && (!selected || selected.has(item.index)) ? sum + (item.output_bytes || Infinity) : sum, 0)
  const url = zipUrl(batch.batch_id, indices)
  // Let the browser stream large archives directly to disk after validation.
  const large = bytes > 32 * 1024 * 1024
  const response = await apiFetch(large ? url + (url.includes('?') ? '&' : '?') + 'check=true' : url, { signal })
  if (!response.ok) throw await parseError(response, '打包失败，请稍后重试')
  if (large) {
    if (response.status !== 204) throw new Error('下载校验失败，请刷新页面后重试')
    triggerStudioZipDownload(batch.batch_id, indices)
    return
  }
  if (!response.headers.get('Content-Type')?.includes('application/zip')) throw new Error('未能获取 ZIP，请刷新页面重试')
  const name = response.headers.get('Content-Disposition')?.match(/filename\*=UTF-8''([^;]+)/i)?.[1]
  const blob = await response.blob()
  if (!blob.size || signal?.aborted) throw new Error('下载中断，请重试')
  const blobUrl = URL.createObjectURL(blob)
  try {
    saveDownload(blobUrl, name ? decodeURIComponent(name) : `template-studio-${batch.batch_id.slice(0, 6)}.zip`)
  } finally {
    globalThis.setTimeout(() => URL.revokeObjectURL(blobUrl), 30000)
  }
}

export function canExportToLocalFolder(): boolean {
  return isDesktopApp() || (typeof window !== 'undefined' && typeof (window as Window & { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function')
}

export type LocalExportDirectory = FileSystemDirectoryHandle | { dirPath: string; dirName: string }

/**
 * Open the browser File System Access directory picker immediately inside a user
 * click gesture so transient user activation is never lost across async batch runs.
 */
export async function pickLocalExportDirectory(): Promise<LocalExportDirectory> {
  const desktop = getDesktopBridge()
  if (desktop) {
    const folder = await desktop.pickExportDirectory({ title: '选择批处理成品的保存文件夹' })
    if (!folder) throw new DOMException('已取消', 'AbortError')
    return folder
  }
  const browser = (typeof window !== 'undefined' ? window : undefined) as
    | (Window & { showDirectoryPicker?: (opts: { mode: 'readwrite' }) => Promise<FileSystemDirectoryHandle> })
    | undefined
  if (!browser?.showDirectoryPicker) {
    throw new Error('当前浏览器不支持直接写入本地文件夹，请改用「下载 ZIP」或在桌面端 Chrome / Edge 中打开。')
  }
  return browser.showDirectoryPicker({ mode: 'readwrite' })
}

async function resolveNonOverwritingFileHandle(
  folder: FileSystemDirectoryHandle,
  desiredName: string,
  usedNames: Set<string>,
): Promise<{ filename: string; handle: FileSystemFileHandle }> {
  if (!desiredName || /[\\/\x00-\x1f]/.test(desiredName) || desiredName === '.' || desiredName === '..') {
    throw new Error('成品文件名无效')
  }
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
    if ((await handle.getFile()).size !== 0) continue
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
    parentDir?: LocalExportDirectory
    pickDirectory?: () => Promise<LocalExportDirectory>
  },
): Promise<LocalFolderExportResult> {
  const selectedSet = options?.indices ? new Set(options.indices) : null
  const targets = exportableResults(batch.items, selectedSet)
  if (!targets.length) throw new Error('没有可导出的已完成图片')

  const folder = options?.parentDir
    ? options.parentDir
    : options?.pickDirectory
      ? await options.pickDirectory()
      : await pickLocalExportDirectory()
  const usedNames = new Set<string>()
  const failed: Array<{ index: number; name: string; reason: string }> = []
  let succeeded = 0

  for (let i = 0; i < targets.length; i += 1) {
    if (options?.signal?.aborted) throw new DOMException('已取消', 'AbortError')
    const item = targets[i]
    const desiredName = item.output_name || `studio_${String(item.index).padStart(3, '0')}.${item.format === 'jpeg' ? 'jpg' : item.format}`
    let finalName = desiredName

    try {
      const blob = await fetchStudioOutput(batch.batch_id, item, options?.signal)
      await withStudioWriteLock(async () => {
        options?.signal?.throwIfAborted()
        if ('dirPath' in folder) {
          // A batch provides a filename, never a subdirectory or executable.
          if (/[\\/]/.test(desiredName) || outputFileFormat(desiredName) !== item.format) {
            throw new Error('成品文件名无效')
          }
          await desktopWrite(folder.dirPath, desiredName, blob, 'rename')
          return
        }
        const resolved = await resolveNonOverwritingFileHandle(folder, desiredName, usedNames)
        finalName = resolved.filename
        const empty = async () => {
          if ((await resolved.handle.getFile()).size !== 0) throw new Error('目标文件已被占用')
        }
        try {
          await writeStudioFile(resolved.handle, blob, options?.signal, empty)
        } catch (err) {
          // Remove only our failed, still-empty placeholder. Preserve any subsequent change.
          try {
            const current = await folder.getFileHandle(finalName)
            if (await current.isSameEntry(resolved.handle) && !(await current.getFile()).size) {
              await folder.removeEntry(finalName)
            }
          } catch { /* Directory access may have been revoked. */ }
          throw err
        }
      })
      succeeded += 1
    } catch (err) {
      if (options?.signal?.aborted) throw err
      failed.push({
        index: item.index,
        name: finalName,
        reason: fileError(err),
      })
    }
    options?.onProgress?.(i + 1, targets.length)
  }

  return { folderName: 'dirPath' in folder ? folder.dirName : folder.name, succeeded, failed }
}
