import { apiFetch } from './authEvents'
import { MAX_SHAPES, type ShapeLayer } from './studioShapes'
import type { PosterBatchSlot } from './posterBatch'
import type { PosterPresetRecord } from './studioRequest'
import { validateCanvasDimensions, type BlankCanvasSpec } from './studioCanvas'
import {
  createDefaultRecipe, createHistory, type ImageOverride, type StudioRecipe, type TextLayer, type WatermarkLayer,
} from './studioRecipe'

export const POSTER_COLORS = [
  { value: 'transparent', label: '透明底' },
  { value: '#FFFFFF', label: '白色' },
  { value: '#000000', label: '黑色' },
  { value: '#E62420', label: '红色' },
  { value: '#F59B42', label: '浅橙' },
  { value: '#EA7023', label: '深橙' },
  { value: '#FCE83A', label: '黄色' },
  { value: '#35C749', label: '绿色' },
  { value: '#5EC6DF', label: '青色' },
  { value: '#346AF5', label: '蓝色' },
  { value: '#7B42E6', label: '紫色' },
] as const

export const POSTER_SIZE_PRESETS = [
  { width: 1080, height: 1920, label: '竖版海报' },
  { width: 1280, height: 720, label: '横版海报' },
  { width: 1080, height: 1080, label: '方图 1:1' },
  { width: 750, height: 1000, label: '竖图 3:4' },
] as const

export type PosterBackground = BlankCanvasSpec['background']
export interface PosterPage extends BlankCanvasSpec {
  id: string
  name: string
  batchSlot?: PosterBatchSlot
  batchGroupId?: string
  batchTargetLayerId?: string
  presetId?: string
  presetUpdatedAt?: string
  shapes: ShapeLayer[]
  texts: TextLayer[]
  watermarks: WatermarkLayer[]
}
export interface PosterDocument { pages: PosterPage[]; activeId: string }
export type PosterPatch = Partial<Omit<PosterPage, 'id'>>
export const POSTER_MAX_TEXTS = 24
export const POSTER_MAX_IMAGES = 16

function checkCanvas({ width, height, background }: BlankCanvasSpec) {
  if (!Number.isInteger(width) || !Number.isInteger(height)) throw new Error('请填写整数宽高')
  const issue = validateCanvasDimensions(width, height)
  if (issue) throw new Error(issue)
  if (background !== 'transparent' && !/^#[0-9a-f]{6}$/i.test(background)) throw new Error('请选择有效背景色')
}

function checkPage(page: PosterPage) {
  checkCanvas(page)
  if (page.shapes?.length > MAX_SHAPES) throw new Error('每页最多 24 个图形')
  if (page.texts.length > POSTER_MAX_TEXTS || page.watermarks.length > POSTER_MAX_IMAGES) {
    throw new Error('每页最多 24 个文字和 16 个图片或水印图层')
  }
}

export function createPosterPage(options: Partial<BlankCanvasSpec> & { index?: number } = {}): PosterPage {
  const { width = 1080, height = 1920, background = '#FFFFFF', index = 1 } = options
  checkCanvas({ width, height, background })
  return { id: crypto.randomUUID(), name: '海报设计-' + String(index).padStart(2, '0'),
    ...(options.backgroundImage && { backgroundImage: { ...options.backgroundImage } }),
    width, height, background, texts: [], watermarks: [], shapes: [] }
}

function copyLayers<T extends TextLayer | WatermarkLayer | ShapeLayer>(layers: T[]) {
  return structuredClone(layers).map(layer => ({ ...layer, id: crypto.randomUUID() }))
}

export function createPageFromPreset(preset: PosterPresetRecord, index: number): PosterPage {
  const { width, height, background } = preset
  const page = createPosterPage({ width, height, background, index })
  return { ...page, presetId: preset.id, presetUpdatedAt: preset.updated_at,
    ...(preset.batch_slot && { batchSlot: { ...preset.batch_slot } }),
    shapes: copyLayers(preset.shapes ?? []), texts: copyLayers(preset.texts), watermarks: copyLayers(preset.watermarks) }
}

export function applyPresetToPage(page: PosterPage, preset: PosterPresetRecord): PosterPage {
  return { ...createPageFromPreset(preset, 1), id: page.id, name: page.name }
}

export function createPosterHistory() {
  const first = createPosterPage()
  return createHistory<PosterDocument>({ pages: [first], activeId: first.id }, 40)
}

export function duplicatePosterPage(page: PosterPage): PosterPage {
  // A manually duplicated page is independent of any earlier batch.
  const { batchGroupId, batchTargetLayerId, ...original } = page
  return { ...original, id: crypto.randomUUID(), name: page.name + ' 副本',
    ...(page.batchSlot && { batchSlot: { ...page.batchSlot } }),
    ...(page.backgroundImage && { backgroundImage: { ...page.backgroundImage } }),
    shapes: copyLayers(page.shapes ?? []), texts: copyLayers(page.texts), watermarks: copyLayers(page.watermarks) }
}

export function insertPosterPage(pages: PosterPage[], after: string, page: PosterPage): PosterDocument {
  const at = pages.findIndex(p => p.id === after) + 1
  return { pages: [...pages.slice(0, at), page, ...pages.slice(at)], activeId: page.id }
}

export function deletePosterPage(pages: PosterPage[], activeId: string, targetId: string): PosterDocument {
  const at = pages.findIndex(p => p.id === targetId)
  if (at < 0 || pages.length === 1) return { pages, activeId }
  const next = pages.filter(p => p.id !== targetId)
  return { pages: next, activeId: activeId === targetId ? next[Math.min(at, next.length - 1)].id : activeId }
}

export function movePosterPage(pages: PosterPage[], id: string, delta: -1 | 1) {
  const at = pages.findIndex(p => p.id === id)
  if (at < 0 || !pages[at + delta]) return pages
  const next = pages.slice()
  next.splice(at + delta, 0, ...next.splice(at, 1))
  return next
}

export function updatePosterPage(pages: PosterPage[], id: string, patch: PosterPatch) {
  return pages.map(page => {
    if (page.id !== id) return page
    const next = { ...page, ...patch }
    checkPage(next)
    return next
  })
}

function posterRecipe(): StudioRecipe {
  const recipe = createDefaultRecipe()
  recipe.compression = { enabled: false, mode: 'target_kb', strategy: 'clarity',
    target_kb: 300, quality: 95, output_format: 'png', preserve_format: false }
  return recipe
}

export function pageToStudioRecipe(page: PosterPage): StudioRecipe {
  return { ...posterRecipe(), shapes: page.shapes ?? [], texts: page.texts, watermarks: page.watermarks }
}

export async function createBlankCanvasPng(width: number, height: number, background: PosterBackground, filename: string) {
  checkCanvas({ width, height, background })
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  try {
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('无法创建画布，请关闭其他图片后重试')
    ctx.clearRect(0, 0, width, height)
    if (background !== 'transparent') {
      ctx.fillStyle = background
      ctx.fillRect(0, 0, width, height)
    }
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
    if (!blob) throw new Error('生成 PNG 失败，请重试')
    return new File([blob], filename, { type: 'image/png' })
  } finally {
    canvas.width = canvas.height = 0
  }
}

export function posterOverride(page: PosterPage, defaultFontId = ''): ImageOverride {
  checkPage(page)
  return {
    ...(page.shapes?.length && { shapes: Object.fromEntries(page.shapes.map(({ id, ...layer }) =>
      [id, { ...layer, ...(layer.category === 'callout' && { callout_font_id: layer.callout_font_id || defaultFontId }), added: true }])) }),
    texts: Object.fromEntries(page.texts.map(({ id, ...layer }) =>
      [id, { ...layer, font_id: layer.font_id || defaultFontId, added: true }])),
    watermarks: Object.fromEntries(page.watermarks.map(({ id, ...layer }) => [id, { ...layer, added: true }])),
  }
}

// Only blank backgrounds are rasterized in the browser. Original stickers and editable
// layers go to the same full-resolution renderer as batch mode. Reuse identical PNGs.
export async function buildPosterBatchSubmission(pages: PosterPage[], tempFiles: Map<string, File>,
  defaultFontId = '', signal?: AbortSignal, firstIndex = 1) {
  if (!pages.length) throw new Error('请选择要导出的页面')
  const tempWatermarks = new Map<string, File>()
  const overrides = pages.map(page => {
    const override = posterOverride(page, defaultFontId)
    for (const wm of page.watermarks) {
      if (!wm.enabled || wm.source_type !== 'temp') continue
      const file = tempFiles.get(wm.asset_key)
      if (!file) throw new Error('贴图已失效，请重新选择本地图片')
      tempWatermarks.set(wm.asset_key, file)
    }
    return override
  })
  const items: { file: File; override: ImageOverride }[] = []
  const blanks = new Map<string, File>()
  const downloaded = new Map<string, Blob>()
  for (const [i, { width, height, background, backgroundImage }] of pages.entries()) {
    signal?.throwIfAborted()
    const page = pages[i]
    const label = page.batchGroupId ? page.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim() : ''
    const basename = '海报设计-' + String(firstIndex + i).padStart(2, '0') + (label ? '-' + label : '')
    if (backgroundImage) {
      const { sourceType, assetKey, logoId } = backgroundImage
      let original: Blob | undefined
      if (sourceType === 'logo' && logoId) {
        original = downloaded.get(logoId)
        if (!original) {
          const response = await apiFetch('/api/studio/logos/' + encodeURIComponent(logoId) + '/file', { signal })
          if (!response.ok) throw new Error('读取图片库背景失败，请重新选择图片')
          original = await response.blob()
          downloaded.set(logoId, original)
        }
      } else if (sourceType === 'temp' && assetKey) {
        original = tempFiles.get(assetKey)
      }
      if (!original?.size) throw new Error('背景图已失效，请重新选择图片')
      const ext = original.type === 'image/jpeg' ? 'jpg' : original.type === 'image/webp' ? 'webp'
        : original.type === 'image/png' ? 'png' : original instanceof File && original.name.split('.').pop()
      if (!ext || !/^(png|jpe?g|webp)$/i.test(ext)) throw new Error('背景图格式无效，请重新选择图片')
      const file = new File([original], basename + '.' + ext, { type: original.type })
      overrides[i].resize_crop = {
        enabled: true, mode: 'custom', width, height, fit: 'cover', offset_x_pct: 0, offset_y_pct: 0,
        ...(background !== 'transparent' ? { background_color: background, composite_background: true } : {}),
      }
      items.push({ file, override: overrides[i] })
      continue
    }
    const key = [width, height, background].join('/')
    const name = basename + '.png'
    const previous = blanks.get(key)
    const file = previous ? new File([previous], name, { type: 'image/png' })
      : await createBlankCanvasPng(width, height, background, name)
    if (!previous) blanks.set(key, file)
    items.push({ file, override: overrides[i] })
  }
  signal?.throwIfAborted()
  return { recipe: posterRecipe(), items, tempWatermarks }
}
