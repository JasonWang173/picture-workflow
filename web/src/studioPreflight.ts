import { apiFetch } from './authEvents'
import { resolveCanvasDimensions, validateCanvasDimensions } from './studioCanvas'
import { fontLayers, hasCutout, mergeRecipeOverride, patchRecipeForRetry, withoutCompressionLimit, type StudioEditState, type StudioRecipe } from './studioRecipe'

export interface StudioLimits {
  max_files: number
  max_file_bytes: number
  max_batch_bytes: number
  max_pixels: number
  max_logo_bytes: number
  formats: string[]
  retention_hours: number
}

export interface SourceSize { width: number; height: number }
export type QueueSource = { uid: string; file: File; name: string; url: string }
export type Issue = { uid: string; name: string; reason: string }
export interface PreflightResult {
  issues: Issue[]
  error?: string
  usable: number
  flattenCount?: number
  hasCutout?: boolean
  solidCount?: number
  opaquePngCount?: number
}

const formats: Record<string, string> = {
  jpg: 'JPEG', jpeg: 'JPEG', png: 'PNG', webp: 'WEBP', gif: 'GIF', bmp: 'BMP',
  tif: 'TIFF', tiff: 'TIFF', heic: 'HEIF', heif: 'HEIF', avif: 'AVIF',
  jfif: 'JPEG', jpe: 'JPEG', jp2: 'JPEG2000', j2k: 'JPEG2000', ico: 'ICO', dib: 'DIB',
  dds: 'DDS', pcx: 'PCX', ppm: 'PPM', psd: 'PSD', tga: 'TGA',
}
export const supportedStudioExtensions = Object.keys(formats).map(ext => '.' + ext)
export function importIssue(file: File, limits?: StudioLimits) {
  const extension = (file.name.includes('.') ? file.name.split('.').pop()?.toLowerCase() : file.type?.split('/')[1]) || ''
  const format = Object.prototype.hasOwnProperty.call(formats, extension) ? formats[extension] : undefined
  if (!format || file.type === 'image/svg+xml' || (limits && !limits.formats.includes(format))) return '不支持此格式'
  if (!file.size) return '空文件'
  if (limits && file.size > limits.max_file_bytes) return '超过单图大小上限'
  return ''
}

// VP8X stores the alpha flag at bit 4, lossless VP8L at bit 28 of its size word.
// Read only the header for naming, never a full image or canvas pixel buffer.
export async function webpHasAlpha(file: File): Promise<boolean> {
  if (!isWebp(file)) return false
  const bytes = new Uint8Array(await file.slice(0, 25).arrayBuffer())
  const chunk = String.fromCharCode(...bytes.slice(12, 16))
  return chunk === 'VP8X' ? !!(bytes[20] & 16) : chunk === 'VP8L' && !!(bytes[24] & 16)
}

// A channel may be fully opaque. Only the rendered file determines actual coverage.
const alphaHeaders = new WeakMap<File, boolean>()
const isWebp = (file: File) => file.type === 'image/webp' || /\.webp$/i.test(file.name)
const isPng = (file: File) => file.type === 'image/png' || /\.png$/i.test(file.name)
export async function mayHaveAlpha(file: File): Promise<boolean> {
  const cached = alphaHeaders.get(file)
  if (cached !== undefined) return cached
  let possible = false
  if (isPng(file)) {
    possible = true // A truncated/unknown header must never trigger a JPG suggestion.
    const view = new DataView(await file.slice(0, 65536).arrayBuffer())
    if (view.byteLength >= 33 && view.getUint32(0) === 0x89504e47) {
      const type = view.getUint8(25)
      if (type === 0 || type === 2 || type === 3) {
        // Look for palette/colour-key transparency before IDAT. A long metadata
        // chunk can put tRNS beyond the bounded read, so err on the safe side.
        for (let pos = 33; pos + 8 <= view.byteLength; pos += 12 + view.getUint32(pos)) {
          const tag = view.getUint32(pos + 4)
          if (tag === 0x74524e53) break // tRNS
          if (tag === 0x49444154) { possible = false; break } // IDAT
        }
      }
    }
  } else if (isWebp(file)) possible = await webpHasAlpha(file)
  alphaHeaders.set(file, possible)
  return possible
}

// Hidden file-export choices must not flatten a template or change an opaque image's format.
// Original PNG already preserves alpha. Transparent padding and WebP alpha need PNG explicitly.
export async function workbenchSubmission(queue: QueueSource[], editor: StudioEditState, signal: AbortSignal) {
  const unlimited = withoutCompressionLimit(editor.recipe, editor.overrides)
  const state = patchRecipeForRetry(unlimited.recipe, unlimited.overrides, {
    output_format: 'original', preserve_format: true,
  })
  for (const { uid, file } of queue) {
    signal.throwIfAborted()
    const override = state.overrides[uid]
    const crop = { ...state.recipe.resize_crop, ...override?.resize_crop }
    const padded = crop.enabled && crop.mode !== 'original' && crop.fit === 'contain' && crop.background_color === 'transparent'
    const cutout = hasCutout(override?.shapes ? mergeRecipeOverride(state.recipe, override) : state.recipe)
    if (cutout || padded || (isWebp(file) && await mayHaveAlpha(file).catch(() => true))) {
      state.overrides[uid] = { ...override, compression: {
        ...override?.compression, enabled: false, output_format: 'png', preserve_format: false,
      } }
    }
  }
  return state
}

export function sizeIssue(size: SourceSize, recipe: StudioRecipe, maxPixels: number) {
  if (!size.width || !size.height) return '无法识别图片尺寸'
  if (size.width * size.height > maxPixels) return `原图超过 ${maxPixels / 10000} 万像素`
  const rc = recipe.resize_crop
  if (!rc.enabled || rc.mode === 'original') return ''
  const dims = resolveCanvasDimensions(size.width, size.height, rc)
  return validateCanvasDimensions(dims.canvasW, dims.canvasH) || ''
}

const dimensions = new WeakMap<File, SourceSize>()
async function inspectSource(source: QueueSource, signal: AbortSignal) {
  const cached = dimensions.get(source.file)
  if (cached) return cached
  const size = await new Promise<SourceSize>((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight })
    img.onerror = () => reject(new Error('无法读取图片，请检查格式或文件是否损坏'))
    img.src = source.url
  }).catch(async err => {
    // Browsers without HEIF/TIFF decoders can still use the server renderer.
    if (!/\.(heic|heif|avif|tiff?|jpe|jp2|j2k|dds|dib|pcx|ppm|psd|tga)$/i.test(source.name)) throw err
    const response = await apiFetch('/api/studio/preflight/header', {
      method: 'POST', body: source.file.slice(0, 128 * 1024), signal,
    })
    if (!response.ok) throw err
    return await response.json() as SourceSize
  })
  dimensions.set(source.file, size)
  return size
}

export function usedAssetKeys(recipe: StudioRecipe): string[] {
  return recipe.watermarks.filter(w => w.enabled && w.source_type === 'temp' && w.asset_key).map(w => w.asset_key)
}

async function checkSettings(groups: Map<string, Set<string>>, compression: StudioRecipe['compression'], signal: AbortSignal,
  cutout?: StudioRecipe['shapes'][number]) {
  const missing = new Map<string, Set<string>>()
  const unavailable = new Set<string>()
  // A single request normally covers the batch, even for repeated slogans.
  const packet: Record<string, string> = Object.create(null)
  let size = 0
  let checkedOutput = false
  async function flush() {
    if (checkedOutput && !Object.keys(packet).length) return
    const response = await apiFetch('/api/studio/preflight', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ glyphs: packet, compression, ...(cutout && { shapes: [cutout] }) }), signal,
    })
    if (!response.ok) {
      const problem = await response.json().catch(() => ({}))
      throw new Error(problem.detail || '输出设置和字体预检失败，请稍后重试')
    }
    const data: { missing: Record<string, string[]>; unavailable: string[]; has_cutout?: boolean
      compression: StudioRecipe['compression']; target_bytes: number | null } = await response.json()
    if (cutout && !data.has_cutout) throw new Error('服务器未确认透明挖空支持，请更新服务后重试')
    const expected = { preserve_format: false, ...compression }
    if (data.target_bytes !== (compression.enabled ? compression.target_kb * 1000 : null)
      || Object.entries(expected).some(([key, value]) => data.compression?.[key as keyof typeof expected] !== value)) {
      throw new Error('压缩设置与服务器预检不一致，请刷新后重试')
    }
    checkedOutput = true
    for (const [key, chars] of Object.entries(data.missing)) {
      missing.set(key, new Set([...(missing.get(key) || []), ...chars]))
    }
    for (const key of data.unavailable) unavailable.add(key)
    for (const key of Object.keys(packet)) delete packet[key]
    size = 0
  }
  for (const [key, chars] of groups) {
    const list = [...chars]
    for (let i = 0; i < Math.max(list.length, 1); i += 1024) {
      const chunk = list.slice(i, i + 1024).join('')
      if (key in packet || size + chunk.length > 2048 || Object.keys(packet).length >= 32) await flush()
      packet[key] = chunk
      size += chunk.length
    }
  }
  await flush()
  return { missing, unavailable }
}

export async function preflightBatch(
  queue: QueueSource[], state: StudioEditState, limits: StudioLimits, temp: Map<string, File>,
  logos: Set<string>, signal: AbortSignal, progress: (done: number) => void, defaultFontId = '',
  checkOriginal?: (sources: QueueSource[]) => string, pngSuggestions: 'limited' | 'all' = 'all',
): Promise<PreflightResult> {
  const problems = new Map<string, string>()
  const groups = new Map<string, Set<string>>()
  const outputs = new Map<string, StudioRecipe['compression']>()
  const recipeFor = (uid: string) => state.overrides[uid] ? mergeRecipeOverride(state.recipe, state.overrides[uid]) : state.recipe
  let cutout: StudioRecipe['shapes'][number] | undefined
  for (const source of queue) {
    const recipe = recipeFor(source.uid)
    outputs.set(JSON.stringify(recipe.compression), recipe.compression)
    // Check cutout support once, without uploading full brush paths for every source.
    cutout ??= recipe.shapes?.find(s => hasCutout({ shapes: [s] }))
    for (const layer of fontLayers(recipe)) {
      const fontId = layer.font_id || defaultFontId
      if (!fontId) continue
      const chars = groups.get(fontId) || new Set<string>()
      for (const ch of layer.content) if (ch.codePointAt(0)! >= 128 && ch.trim()) chars.add(ch)
      groups.set(fontId, chars)
    }
  }
  // Validate every distinct effective output once, with only one glyph scan.
  const [first = state.recipe.compression, ...others] = outputs.values()
  const { missing, unavailable } = await checkSettings(groups, first, signal, cutout)
  for (const output of others) {
    signal.throwIfAborted()
    await checkSettings(new Map(), output, signal)
  }
  const used = new Set<string>()
  let bytes = 0
  let flattenCount = 0
  let solidCount = 0
  let opaquePngCount = 0
  let cursor = 0
  let done = 0
  const worker = async () => {
    while (cursor < queue.length && !signal.aborted) {
      const source = queue[cursor++]
      const recipe = recipeFor(source.uid)
      let reason = importIssue(source.file, limits)
      if (recipe.texts.length > 24 || recipe.watermarks.length > 16) reason ||= '请精简图层，每张最多 24 个文字和 16 个水印'
      if (recipe.shapes?.length > 24) reason ||= '每张图片最多 24 个图形'
      if (checkOriginal) reason ||= checkOriginal([source])
      for (const layer of fontLayers(recipe)) {
        const fontId = layer.font_id || defaultFontId
        if (unavailable.has(fontId)) reason ||= '字体不可用，请更换字体'
        const absent = missing.get(fontId)
        if (absent) {
          const chars = [...new Set([...layer.content].filter(ch => absent.has(ch)))]
          if (chars.length) reason ||= '字体缺少「' + chars.slice(0, 8).join('') + '」，请修改文字或改用思源黑体'
        }
      }
      const keys = usedAssetKeys(recipe)
      if (recipe.watermarks.some(w => w.enabled && w.source_type === 'temp' && !temp.has(w.asset_key))) {
        reason ||= '请重新选择临时水印'
      }
      if (keys.some(key => (temp.get(key)?.size ?? 0) > limits.max_logo_bytes)) reason ||= '临时水印文件过大'
      if (recipe.watermarks.some(w => w.enabled && w.source_type === 'logo' && !logos.has(w.logo_id))) {
        reason ||= '公共 Logo 已删除，请更换或隐藏'
      }
      if (!reason) {
        try {
          reason = sizeIssue(await inspectSource(source, signal), recipe, limits.max_pixels)
          const rc = recipe.resize_crop
          const padded = rc.enabled && rc.mode !== 'original' && rc.fit === 'contain'
          const solid = padded && rc.background_color !== 'transparent'
          const { output_format, enabled } = recipe.compression
          const erase = hasCutout(recipe)
          if (!reason && !erase && isPng(source.file) && (output_format === 'png' || output_format === 'original')
            && (!padded || solid) && (enabled || (pngSuggestions === 'all' && source.file.size >= 400_000)) && !await mayHaveAlpha(source.file)) {
            opaquePngCount++
          }
          const jpeg = recipe.compression.output_format === 'jpeg'
            || (!erase && recipe.compression.output_format === 'original' && !!recipe.compression.preserve_format
              && /\.(jpe?g|jpe|jfif)$/i.test(source.file.name))
          if (!reason && (jpeg || solid)) {
            if (jpeg && (erase || (padded && !solid))) flattenCount++
            else if (await mayHaveAlpha(source.file)) {
              if (solid) solidCount++
              else flattenCount++
            }
          }
        } catch (err) {
          if (signal.aborted) return
          reason = err instanceof Error ? err.message : '图片无法读取'
        }
      }
      if (reason) problems.set(source.uid, reason)
      else {
        bytes += source.file.size
        for (const key of keys) used.add(key)
      }
      done++
      if (done % 10 === 0 || done === queue.length) progress(done)
    }
  }
  await Promise.all([worker(), worker()])
  for (const key of used) bytes += temp.get(key)!.size
  const issues = queue.filter(q => problems.has(q.uid)).map(q => ({ uid: q.uid, name: q.name, reason: problems.get(q.uid)! }))
  const usable = queue.length - issues.length
  const error = usable > limits.max_files ? `每批最多 ${limits.max_files} 张，请分批处理`
    : bytes > limits.max_batch_bytes ? '整批图片与水印合计超过上传上限，请分批处理' : undefined
  return { issues, usable, error, ...(cutout && { hasCutout: true }), ...(flattenCount ? { flattenCount } : {}), ...(solidCount ? { solidCount } : {}),
    ...(opaquePngCount ? { opaquePngCount } : {}) }
}
