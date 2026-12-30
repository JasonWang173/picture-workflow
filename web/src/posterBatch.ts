import { computeRotatedBounds, inverseAnchorOffset, resolveWatermarkSize, snapLayer, type CanvasHitBox } from './studioCanvas'
import { clamp, createDefaultText, createDefaultWatermark, round2, type WatermarkLayer } from './studioRecipe'
import { duplicatePosterPage, POSTER_MAX_IMAGES, POSTER_MAX_TEXTS, type PosterDocument, type PosterPage } from './posterDesigner.ts'

export type BatchFitMode = 'contain' | 'width'
export type BatchSlotHandle = 'nw' | 'ne' | 'sw' | 'se' | 'n' | 's' | 'w' | 'e'
export interface PosterBatchSlot {
  x_pct: number
  y_pct: number
  w_pct: number
  h_pct: number
  fit_mode: BatchFitMode
}
export interface BatchStickerInput {
  assetKey: string
  logoId?: string
  name: string
  naturalWidth: number
  naturalHeight: number
}

export const DEFAULT_BATCH_SLOT: PosterBatchSlot = { x_pct: 11, y_pct: 11, w_pct: 78, h_pct: 22, fit_mode: 'contain' }
export const POSTER_BATCH_MAX_ITEMS = 50

const MIN_SLOT_PCT = 5

export function normalizeSlot(slot: PosterBatchSlot): PosterBatchSlot {
  const w_pct = round2(clamp(slot.w_pct, MIN_SLOT_PCT, 100))
  const h_pct = round2(clamp(slot.h_pct, MIN_SLOT_PCT, 100))
  return { w_pct, h_pct, fit_mode: slot.fit_mode,
    x_pct: round2(clamp(slot.x_pct, 0, 100 - w_pct)),
    y_pct: round2(clamp(slot.y_pct, 0, 100 - h_pct)) }
}

// Both transforms use total pointer displacement from the original slot, in output pixels.
export function moveBatchSlot(slot: PosterBatchSlot, canvasW: number, canvasH: number, dxPx: number, dyPx: number,
  options: { snap?: boolean; altKey?: boolean; others?: CanvasHitBox[]; threshold?: number } = {}) {
  const w = slot.w_pct * canvasW / 100, h = slot.h_pct * canvasH / 100
  let x = clamp(slot.x_pct * canvasW / 100 + dxPx, 0, canvasW - w)
  let y = clamp(slot.y_pct * canvasH / 100 + dyPx, 0, canvasH - h)
  let guides: { x?: number; y?: number } = {}
  if (options.snap && !options.altKey) {
    const box: CanvasHitBox = { id: '__batch_slot__', kind: 'watermark', x, y, w, h, anchor: 'center', rotation: 0 }
    const aligned = snapLayer(box, options.others ?? [], canvasW, canvasH, options.threshold ?? 5)
    x = clamp(aligned.x, 0, canvasW - w)
    y = clamp(aligned.y, 0, canvasH - h)
    guides = aligned.guides
  }
  return { slot: normalizeSlot({ ...slot, x_pct: x * 100 / canvasW, y_pct: y * 100 / canvasH }), guides }
}

export function resizeBatchSlot(slot: PosterBatchSlot, canvasW: number, canvasH: number, handle: BatchSlotHandle,
  dxPx: number, dyPx: number, keepAspect = false): PosterBatchSlot {
  const sx = handle.includes('w') ? -1 : handle.includes('e') ? 1 : 0
  const sy = handle.includes('n') ? -1 : handle.includes('s') ? 1 : 0
  const { x_pct: x, y_pct: y, w_pct: w, h_pct: h } = slot
  const maxW = sx < 0 ? x + w : 100 - x
  const maxH = sy < 0 ? y + h : 100 - y
  let width = clamp(w + sx * dxPx * 100 / canvasW, MIN_SLOT_PCT, maxW)
  let height = clamp(h + sy * dyPx * 100 / canvasH, MIN_SLOT_PCT, maxH)
  if (keepAspect && sx && sy) {
    // Project onto the original pixel diagonal, just like a corner drag on a layer.
    const pxW = w * canvasW / 100, pxH = h * canvasH / 100
    const ratio = 1 + (sx * dxPx * pxW + sy * dyPx * pxH) / (pxW ** 2 + pxH ** 2)
    const factor = clamp(ratio, Math.max(MIN_SLOT_PCT / w, MIN_SLOT_PCT / h), Math.min(maxW / w, maxH / h))
    width = w * factor
    height = h * factor
  }
  // Round dimensions first so half-step rounding never shifts the opposite edge.
  const w_pct = round2(width), h_pct = round2(height)
  return normalizeSlot({ ...slot, w_pct, h_pct,
    x_pct: sx < 0 ? x + w - w_pct : x, y_pct: sy < 0 ? y + h - h_pct : y })
}

export function slotFromHitBox(canvasW: number, canvasH: number, box: CanvasHitBox,
  fit_mode: BatchFitMode = 'contain'): PosterBatchSlot {
  const bounds = computeRotatedBounds(box.w, box.h, box.rotation ?? 0)
  const w_pct = clamp(bounds.width * 100 / canvasW, MIN_SLOT_PCT, 100)
  const h_pct = clamp(bounds.height * 100 / canvasH, MIN_SLOT_PCT, 100)
  return normalizeSlot({ w_pct, h_pct, fit_mode,
    x_pct: (box.x + box.w / 2) * 100 / canvasW - w_pct / 2,
    y_pct: (box.y + box.h / 2) * 100 / canvasH - h_pct / 2 })
}

export function fitStickerToSlot(canvasW: number, canvasH: number, slot: PosterBatchSlot,
  naturalWidth: number, naturalHeight: number) {
  if (![canvasW, canvasH, naturalWidth, naturalHeight].every(n => Number.isFinite(n) && n > 0)) {
    throw new Error('图片尺寸无效，请重新选择贴纸')
  }
  const slotW = canvasW * slot.w_pct / 100
  const slotH = canvasH * slot.h_pct / 100
  const cx = canvasW * slot.x_pct / 100 + slotW / 2
  const cy = canvasH * slot.y_pct / 100 + slotH / 2
  const maxH = slot.fit_mode === 'width' ? canvasH * .92 : slotH
  const factor = Math.min(slotW / naturalWidth, maxH / naturalHeight)
  // Both the browser and Pillow call the canvas-width scale base "width".
  const scale_base = 'width' as const
  let scale_pct = round2(clamp(naturalWidth * factor * 100 / canvasW, 1, 200))
  const size = () => resolveWatermarkSize(canvasW, canvasH, naturalWidth, naturalHeight, scale_pct, scale_base, null)
  let actual = size()
  // Rounding the width first can add several pixels to a tall sticker.
  if (actual.targetH > Math.ceil(maxH) || actual.targetW > Math.ceil(slotW)) {
    scale_pct = round2(clamp(Math.floor(naturalWidth * factor) * 100 / canvasW, 1, 200))
    actual = size()
  }
  const { targetW, targetH } = actual
  if (targetH > Math.max(4, Math.ceil(maxH)) || targetW > Math.max(4, Math.ceil(slotW))) {
    throw new Error('贴纸过窄，无法在最小缩放比例下完整放入，请加高槽位或更换贴纸')
  }
  // Width mode may be taller than the slot. Move only far enough to keep the
  // whole sticker visible. Clamp before inverting to avoid a one-pixel clipped edge.
  const offsets = inverseAnchorOffset(canvasW, canvasH, targetW, targetH, 'center',
    clamp(cx - targetW / 2, 0, canvasW - targetW), clamp(cy - targetH / 2, 0, canvasH - targetH), 0, 'watermark')
  return { anchor: 'center' as const, scale_base, scale_pct, scale_y_pct: null, ...offsets,
    rotation: 0, opacity: 1, enabled: true, locked: false }
}

function checkCount(count: number) {
  if (!count) throw new Error('请先添加贴纸或输入文案')
  if (count > POSTER_BATCH_MAX_ITEMS) throw new Error('一次最多生成 50 页，请分批处理')
}

function topIndex(page: PosterPage) {
  return Math.max(0, ...page.watermarks.map(w => w.z_index ?? 0), ...page.texts.map(t => t.z_index ?? 1000)) + 10
}

function copyMaster(master: PosterPage, batchGroupId: string, slot: PosterBatchSlot, name: string) {
  const copy = duplicatePosterPage(master)
  return { ...copy, name: Array.from(name).slice(0, 40).join(''), batchGroupId, batchSlot: { ...slot } }
}

export function generateBatchStickerPages(master: PosterPage, stickers: BatchStickerInput[],
  slot = master.batchSlot ?? DEFAULT_BATCH_SLOT, replaceWatermarkId?: string): PosterPage[] {
  checkCount(stickers.length)
  const index = master.watermarks.findIndex(w => w.id === replaceWatermarkId)
  const target = master.watermarks[index]
  if (replaceWatermarkId && (!target || target.locked)) throw new Error('待替换的图片已删除或锁定，请重新选择')
  if (!target && master.watermarks.length >= POSTER_MAX_IMAGES) throw new Error('每页最多 16 个图片或水印图层，请选择已有贴纸替换')
  const group = crypto.randomUUID()
  return stickers.map(input => {
    const page = copyMaster(master, group, slot, input.name.replace(/\.[^.]+$/, '') || input.name)
    const stamp = createDefaultWatermark({
      ...fitStickerToSlot(page.width, page.height, slot, input.naturalWidth, input.naturalHeight),
      id: crypto.randomUUID(), z_index: target ? target.z_index : topIndex(master), opacity: target?.opacity ?? 1,
      source_type: input.logoId ? 'logo' : 'temp', logo_id: input.logoId ?? '', asset_key: input.logoId ? '' : input.assetKey,
    })
    if (target) page.watermarks[index] = stamp
    else page.watermarks.push(stamp)
    return { ...page, batchTargetLayerId: stamp.id }
  })
}

export function batchTextLines(raw: string): string[] {
  return raw.split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean)
}

export function generateBatchTextPages(master: PosterPage, raw: string, replaceTextId?: string,
  slot = master.batchSlot ?? DEFAULT_BATCH_SLOT): PosterPage[] {
  const lines = batchTextLines(raw)
  checkCount(lines.length)
  if (lines.some(line => Array.from(line).length > 500)) throw new Error('每行文案最多 500 个字')
  const index = master.texts.findIndex(t => t.id === replaceTextId)
  const target = master.texts[index]
  if (replaceTextId && (!target || target.locked)) throw new Error('待替换的文字已删除或锁定，请重新选择')
  if (!target && master.texts.length >= POSTER_MAX_TEXTS) throw new Error('每页最多 24 个文字图层，请选择已有文字替换')
  const group = crypto.randomUUID()
  return lines.map(content => {
    const page = copyMaster(master, group, slot, content)
    const layer = target ? page.texts[index] : createDefaultText({
      id: crypto.randomUUID(), z_index: topIndex(master), max_width_pct: Math.max(10, slot.w_pct),
      offset_x_pct: round2(slot.x_pct + slot.w_pct / 2 - 50),
      offset_y_pct: round2(slot.y_pct + slot.h_pct / 2 - 50),
    })
    layer.content = content
    layer.enabled = true
    if (!target) page.texts.push(layer)
    return { ...page, batchTargetLayerId: layer.id }
  })
}

export function mergeGeneratedPages(pages: PosterPage[], activeId: string, generated: PosterPage[],
  replaceMaster: boolean, maxPages = 1000): PosterDocument {
  checkCount(generated.length)
  const index = pages.findIndex(p => p.id === activeId)
  if (index < 0) throw new Error('母版页不存在，请重新选择')
  const next = pages.slice()
  next.splice(replaceMaster ? index : index + 1, Number(replaceMaster), ...generated)
  if (next.length > maxPages) throw new Error('页面总数不能超过 ' + maxPages + ' 页，请减少数量')
  return { pages: next, activeId: generated[0].id }
}

export function batchPeers(pages: PosterPage[], source: PosterPage) {
  if (!source.batchGroupId || !source.batchTargetLayerId) return []
  const text = source.texts.some(t => t.id === source.batchTargetLayerId)
  if (!text && !source.watermarks.some(w => w.id === source.batchTargetLayerId)) return []
  return pages.filter(p => p.id !== source.id && p.batchGroupId === source.batchGroupId &&
    (text ? p.texts : p.watermarks).some(layer => layer.id === p.batchTargetLayerId && !layer.locked))
}

export function syncBatchPlacementToGroup(pages: PosterPage[], source: PosterPage, box: CanvasHitBox,
  dimensions: (wm: WatermarkLayer) => { naturalWidth: number; naturalHeight: number } | undefined): PosterPage[] {
  if (box.id !== source.batchTargetLayerId || box.locked) return pages
  const peers = new Set(batchPeers(pages, source))
  if (!peers.size) return pages
  const sourceWatermark = source.watermarks.find(w => w.id === box.id)
  const slotBox = sourceWatermark && box.rotation
    ? { ...box, x: box.x, y: box.y, w: box.w, h: box.h, rotation: 0 }
    : box
  const slot = slotFromHitBox(source.width, source.height, slotBox, source.batchSlot?.fit_mode)
  const text = source.texts.find(t => t.id === box.id)
  return pages.map(page => {
    if (page.id === source.id) return { ...page, batchSlot: slot }
    if (!peers.has(page)) return page
    if (text) {
      const { anchor, offset_x_pct, offset_y_pct, font_size_pct, font_size_base, stretch_x, stretch_y, max_width_pct, rotation } = text
      const texts = page.texts.map(t => t.id !== page.batchTargetLayerId ? t : { ...t,
        anchor, offset_x_pct, offset_y_pct, font_size_pct, font_size_base, stretch_x, stretch_y, max_width_pct, rotation })
      return { ...page, batchSlot: { ...slot }, texts }
    }
    const targetRotation = sourceWatermark?.rotation
    const watermarks = page.watermarks.map(w => {
      if (w.id !== page.batchTargetLayerId) return w
      const img = dimensions(w)
      if (!img) throw new Error('同批贴纸尚未加载或已失效，请检查图片后重试')
      const fit = fitStickerToSlot(page.width, page.height, slot, img.naturalWidth, img.naturalHeight)
      return { ...w, ...fit, opacity: w.opacity, rotation: targetRotation ?? w.rotation, enabled: w.enabled, locked: w.locked }
    })
    return { ...page, batchSlot: { ...slot }, watermarks }
  })
}
