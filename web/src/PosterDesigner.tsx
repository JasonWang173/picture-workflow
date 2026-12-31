import {
  ArrowDown, ArrowLeft, ArrowUp, Bookmark, BookmarkPlus, Check, Copy, Files, ImagePlus, Layers3, LockKeyhole,
  Plus, Redo2, RotateCcw, Shapes, Sparkles, Stamp, Trash2, Type, Undo2, Upload, X,
} from 'lucide-react'
import {
  useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type ReactNode,
} from 'react'
import {
  applyPresetToPage, createPageFromPreset, createPosterHistory, createPosterPage, deletePosterPage, duplicatePosterPage, insertPosterPage,
  movePosterPage, pageToStudioRecipe, POSTER_COLORS, POSTER_MAX_IMAGES, POSTER_MAX_TEXTS, POSTER_SIZE_PRESETS,
  updatePosterPage, type PosterDocument, type PosterPage, type PosterPatch,
} from './posterDesigner.ts'
import {
  canRedo, canUndo, clamp, fontLayers, nextLayerZ, type LayerStack, createDefaultText, createDefaultWatermark, moveStudioLayer,
  pushHistory, redoHistory, replaceHistoryPresent, undoHistory, type TextLayer, type WatermarkLayer,
} from './studioRecipe'
import { MAX_SHAPES } from './studioShapes'
import { useStudioDrawing } from './StudioDrawingCanvas'
import { StudioShapePanel } from './StudioShapePanel'
import { StudioTextLibrary } from './StudioTextLibrary'
import { isTextEntryElement, nudgeLayer, watermarkHeight, type LayerPatch } from './studioTransform'
import { validateCanvasDimensions, type CanvasHitBox, type StudioFontInfo } from './studioCanvas'
import type { StudioLimits } from './studioPreflight'
import type { FontState } from './studioFonts'
import type { PosterPresetRecord, StudioLogoRecord } from './studioRequest'
import type { TemplateStudioProps } from './TemplateStudio'
import { StudioLayers } from './StudioLayers'
import { StudioTextPanel } from './StudioTextPanel'
import { StudioWatermarkPanel } from './StudioWatermarkPanel'
import { PosterBatchPanel, emptyBatchDraft, type BatchDraft, type QueuedSticker } from './PosterBatchPanel'
import {
  batchPeers, DEFAULT_BATCH_SLOT, generateBatchStickerPages, generateBatchTextPages, mergeGeneratedPages,
  POSTER_BATCH_MAX_ITEMS, slotFromHitBox, syncBatchPlacementToGroup, type PosterBatchSlot,
} from './posterBatch'
import { PosterCanvas, PosterThumbnail, type CheckerTone } from './PosterCanvas'
import { PosterExport } from './PosterExport'
import { ImageLibrary, PhotoPanel, PresetDialog, PresetPanel, SwitchTabs, type BackgroundImage, type ReferencePhoto } from './PosterLibrary'
import { usePosterImages, usePosterPresets } from './usePosterPresets'

interface Props extends TemplateStudioProps {
  modes: (busy: boolean) => ReactNode
  limits?: StudioLimits
  fonts: StudioFontInfo[]
  defaultFontId: string
  loadFont: (font: StudioFontInfo) => void
  fontStates: Record<string, FontState>
  logos: StudioLogoRecord[]
  saveLogo: (file: File, category?: string) => Promise<StudioLogoRecord>
  removeLogo: (logo: StudioLogoRecord) => Promise<string | undefined>
}

const tools = [
  ['页面', Files], ['预设', Bookmark], ['批量套版', Sparkles], ['添加', ImagePlus], ['画图', Shapes], ['水印', Stamp], ['文字', Type], ['图层', Layers3],
] as const
type Tool = typeof tools[number][0]
type LocalAsset = { key: string; url: string; name: string }

function CanvasProperties({ page, update, photo, onColor }: {
  page: PosterPage; update: (patch: PosterPatch) => void; photo: ReactNode; onColor: (background: string) => void
}) {
  const [tab, setTab] = useState(page.backgroundImage ? 1 : 0)
  const [draft, setDraft] = useState({ width: String(page.width), height: String(page.height) })
  const [issue, setIssue] = useState('')
  useLayoutEffect(() => {
    setDraft({ width: String(page.width), height: String(page.height) })
    setIssue('')
  }, [page.width, page.height])
  const transparent = page.background === 'transparent'
  function resize(width: number, height: number) {
    const error = !Number.isInteger(width) || !Number.isInteger(height) ? '请填写整数宽高'
      : validateCanvasDimensions(width, height)
    setIssue(error ?? '')
    if (error) return
    setDraft({ width: String(width), height: String(height) })
    if (width !== page.width || height !== page.height) update({ width, height })
  }
  return <aside className="poster-properties" aria-label="画布属性">
    <h3>画布</h3>
    <section>
      <h4>画布尺寸</h4>
      <div className="poster-dimensions">
        {(['width', 'height'] as const).map(field => <label key={field}>
          {field === 'width' ? '宽 (px)' : '高 (px)'}
          <input type="number" min={64} max={4096} step={1} value={draft[field]} aria-invalid={!!issue}
            onChange={e => setDraft({ ...draft, [field]: e.target.value })}
            onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
            onBlur={() => resize(Number(draft.width), Number(draft.height))} />
        </label>)}
      </div>
      {issue && <small className="poster-error" role="alert">{issue}</small>}
      <div className="poster-presets">
        {POSTER_SIZE_PRESETS.map(({ width, height, label }) => <button key={label} type="button"
          aria-pressed={width === page.width && height === page.height} onClick={() => resize(width, height)}>
          <i style={{ aspectRatio: width / height, height: width > height ? 14 : 22 }} />
          <span>{label}<small>{width} × {height}</small></span>
        </button>)}
      </div>
    </section>
    <section>
      <h4>画布背景</h4>
      <SwitchTabs labels={['颜色', '图片']} active={tab} choose={setTab} />
      {tab ? photo : <div className="poster-color-panel">
        <div className="studio-field-row"><span>当前背景色</span>
          <button type="button" className="poster-reset" onClick={() => onColor('#FFFFFF')}>
            <RotateCcw size={13} />恢复默认白底</button>
        </div>
        <div className="poster-background">
          <i className={transparent ? 'poster-checker' : ''} style={{ backgroundColor: page.background }} />
          {transparent ? '透明底' : page.background}
        </div>
        <span>推荐颜色</span>
        <div className="poster-colors">
          {POSTER_COLORS.map(({ value, label }) => <button type="button" key={value} aria-label={label}
            title={label} aria-pressed={value === page.background} onClick={() => onColor(value)}
            className={value === 'transparent' ? 'poster-checker' : ''} style={{ backgroundColor: value }}>
            {value === page.background && <Check size={16} strokeWidth={3} />}
          </button>)}
        </div>
      </div>}
    </section>
  </aside>
}

const checkerKey = 'poster-designer.checker-tone'

function readCheckerTone(): CheckerTone {
  try {
    const tone = localStorage.getItem(checkerKey)
    if (tone === 'light' || tone === 'dark') return tone
  } catch { /* Storage can be disabled. */ }
  return 'medium'
}

export default function PosterDesigner(props: Props) {
  const { open, onClose, modes, fonts, fontStates, defaultFontId, loadFont, logos, limits } = props
  const [history, setHistory] = useState(createPosterHistory)
  const { pages, activeId } = history.present
  const index = pages.findIndex(p => p.id === activeId)
  const page = pages[index]
  const recipe = pageToStudioRecipe(page)
  const selectedBox = useRef<CanvasHitBox | null>(null)
  const [dropping, setDropping] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const text = page.texts.find(layer => layer.id === selected)
  const image = page.watermarks.find(layer => layer.id === selected)
  const shape = page.shapes.find(layer => layer.id === selected)
  const layer = text ?? image ?? shape
  const [tool, setTool] = useState<Tool>('页面')
  const hitBoxes = useRef<CanvasHitBox[]>([])
  const [batchStickers, setBatchStickers] = useState<QueuedSticker[]>([])
  const [batch, setBatch] = useState<BatchDraft>(emptyBatchDraft)
  const batchOpen = tool === '批量套版'
  const queueDrops = batchOpen && batch.mode === 'stickers'
  useEffect(() => {
    setBatch(old => ({ ...emptyBatchDraft, mode: old.mode, text: old.text }))
  }, [activeId, page.presetId])
  const [properties, setProperties] = useState(true)
  const [snapping, setSnapping] = useState(true)
  const [checkerTone, setCheckerTone] = useState<CheckerTone>(readCheckerTone)
  function chooseChecker(tone: CheckerTone) {
    setCheckerTone(tone)
    try { localStorage.setItem(checkerKey, tone) } catch { /* Keep this editor's preference in memory. */ }
  }
  const [exporting, setExporting] = useState(false)
  const [loading, setLoading] = useState(false)
  const busy = loading || exporting
  const [error, setError] = useState('')
  const [library, setLibrary] = useState(false)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const [reference, setReference] = useState<ReferencePhoto>()
  const [assets, setAssets] = useState<LocalAsset[]>([])
  const files = useRef(new Map<string, File>())
  const urls = useRef(new Set<string>())
  const [images, setImages] = useState(new Map<string, HTMLImageElement>())
  const libraryInput = useRef<HTMLInputElement>(null)
  const referenceInput = useRef<HTMLInputElement>(null)
  const { presets, issue, savedId, storeImage, savePreset, removePreset } = usePosterPresets(open, logos, files.current, props.saveLogo)
  usePosterImages(open, pages, presets, logos, images, setImages, reference?.image.logoId)
  const watermarks = useMemo(() => logos.filter(logo => logo.category !== 'poster_asset'), [logos])
  const resources = useMemo(() => ({ logoImages: images, fonts, defaultFontId }), [images, fonts, defaultFontId, fontStates])
  const root = useRef<HTMLDivElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const logoInput = useRef<HTMLInputElement>(null)
  const replaceInput = useRef<HTMLInputElement>(null)
  const slider = useRef<'start' | 'moving' | null>(null)
  const activeCard = useRef<HTMLDivElement>(null)
  const canText = page.texts.length < POSTER_MAX_TEXTS
  const canImage = page.watermarks.length < POSTER_MAX_IMAGES
  const canPage = pages.length < (limits?.max_files ?? 1000)
  const top = nextLayerZ(page)
  const canDraw = page.shapes.length < MAX_SHAPES
  const drawing = useStudioDrawing({
    active: open && tool === '画图' && !busy, target: activeId, recipe, width: page.width, height: page.height,
    canAdd: canDraw, select, insert: item => patchPage({ shapes: [...page.shapes, item] }),
  })

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(''), 2600)
    return () => window.clearTimeout(timer)
  }, [notice])
  useLayoutEffect(() => {
    if (open) root.current?.focus({ preventScroll: true })
    slider.current = null
    setDropping(false)
  }, [open])
  useEffect(() => {
    if (open && tool === '页面') activeCard.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [open, tool, activeId, index])
  useEffect(() => {
    if (!open) return
    const needed = new Set([...pages, ...presets].flatMap(p => fontLayers(p).map(t => t.font_id || defaultFontId)))
    for (const font of fonts) {
      if (needed.has(font.id) && !fontStates[font.id]) loadFont(font)
    }
  }, [open, pages, presets, fonts, defaultFontId, fontStates, loadFont])
  useEffect(() => {
    // A deleted cloud logo must not remain visible from the preview cache.
    const ids = new Set(logos.map(l => 'logo:' + l.id))
    setReference(prev => prev?.image.logoId && !ids.has('logo:' + prev.image.logoId) ? undefined : prev)
    setImages(old => {
      const next = new Map<string, HTMLImageElement>()
      for (const [key, img] of old) {
        if (key.startsWith('temp:') || ids.has(key)) next.set(key, img)
        else if (urls.current.delete(img.src)) URL.revokeObjectURL(img.src)
      }
      return next.size === old.size ? old : next
    })
  }, [logos])
  useEffect(() => {
    // A removed thumbnail can still be needed for export, undo or redo on any page.
    if (files.current.size <= assets.length) return
    const keep = new Set(assets.map(asset => asset.key))
    for (const item of batchStickers) if (!item.logoId) keep.add(item.assetKey)
    if (reference?.image.assetKey) keep.add(reference.image.assetKey)
    for (const doc of [...history.past, history.present, ...history.future]) {
      for (const p of doc.pages) {
        if (p.backgroundImage?.assetKey) keep.add(p.backgroundImage.assetKey)
        for (const wm of p.watermarks) if (wm.source_type === 'temp') keep.add(wm.asset_key)
      }
    }
    const expired = [...files.current.keys()].filter(key => !keep.has(key))
    if (!expired.length) return
    for (const key of expired) {
      const url = images.get('temp:' + key)?.src
      if (url && urls.current.delete(url)) URL.revokeObjectURL(url)
      files.current.delete(key)
    }
    setImages(prev => {
      const next = new Map(prev)
      for (const key of expired) next.delete('temp:' + key)
      return next
    })
  }, [assets, history, images, reference, batchStickers])
  useEffect(() => {
    const owned = urls.current
    return () => { for (const url of owned) URL.revokeObjectURL(url) }
  }, [])

  function select(id: string | null) {
    setSelected(id)
    // On narrow screens the properties pane replaces the batch controls.
    setProperties(id !== null || (!batchOpen && tool !== '画图'))
  }
  function commit(next: PosterDocument, merge = false) {
    setError('')
    setHistory(h => merge ? replaceHistoryPresent(h, next) : pushHistory(h, next))
  }
  function patchPage(patch: PosterPatch, merge = false) {
    if (patch.background === page.background && Object.keys(patch).length === 1) return
    commit({ pages: updatePosterPage(pages, activeId, patch), activeId }, merge)
  }
  function change(id: string, patch: LayerPatch, merge = slider.current === 'moving') {
    if (slider.current) slider.current = 'moving'
    const existing = [...page.texts, ...page.watermarks, ...page.shapes].find(l => l.id === id)
    if (!existing || (existing.locked && patch.locked !== false)) return
    if ('variant' in existing) {
      patchPage({ shapes: page.shapes.map(s => s.id === id ? { ...s, ...patch } : s) }, merge)
    } else if ('content' in existing) {
      patchPage({ texts: page.texts.map(t => t.id === id ? { ...t, ...patch } : t) }, merge)
    } else {
      patchPage({ watermarks: page.watermarks.map(w => w.id === id ? { ...w, ...patch } : w) }, merge)
    }
  }
  function remove(id: string) {
    if ([...page.texts, ...page.watermarks, ...page.shapes].some(l => l.id === id && l.locked)) return
    patchPage({ texts: page.texts.filter(t => t.id !== id), watermarks: page.watermarks.filter(w => w.id !== id),
      shapes: page.shapes.filter(s => s.id !== id) })
    if (id === selected) select(null)
  }
  function moveLayer(kind: LayerStack, id: string, step: 1 | -1) {
    const next = moveStudioLayer({ recipe, overrides: {} }, null, false, kind, id, step).recipe
    if (next !== recipe) patchPage({ texts: next.texts, watermarks: next.watermarks, shapes: next.shapes })
  }
  function travel(redo: boolean) {
    setError('')
    setNotice('')
    setHistory(redo ? redoHistory : undoHistory)
  }
  useEffect(() => {
    if (!open || busy) return
    function keydown(e: KeyboardEvent) {
      const el = e.target
      if (e.isComposing || e.defaultPrevented || root.current?.querySelector('dialog[open]') ||
        isTextEntryElement(el) || (el instanceof HTMLElement && el.closest('dialog'))) return
      const key = e.key.toLowerCase()
      if ((e.ctrlKey || e.metaKey) && (key === 'z' || key === 'y')) {
        travel(key === 'y' || e.shiftKey)
      } else if ((key === 'delete' || key === 'backspace') && layer && !layer.locked) {
        remove(layer.id)
      } else if (key.startsWith('arrow') && !e.ctrlKey && !e.metaKey && !e.altKey && layer && !layer.locked) {
        const box = selectedBox.current
        if (!box || box.id !== layer.id) return
        const step = e.shiftKey ? 10 : 1
        const dx = key === 'arrowleft' ? -step : key === 'arrowright' ? step : 0
        const dy = key === 'arrowup' ? -step : key === 'arrowdown' ? step : 0
        change(layer.id, nudgeLayer(box, page.width, page.height, dx, dy), false)
      } else if (key === 'escape') {
        const menu = root.current?.querySelector('details[open]')
        if (menu) menu.removeAttribute('open')
        else select(null)
      } else return
      e.preventDefault()
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  })

  function newPage(copy?: PosterPage) {
    if (!canPage) return
    const next = copy ? duplicatePosterPage(copy) : createPosterPage({
      width: page.width, height: page.height, index: pages.length + 1,
    })
    commit(insertPosterPage(pages, copy?.id ?? activeId, next))
    select(null)
    setTool('页面')
  }
  function removePage(id: string) {
    if (pages.length < 2) return
    commit(deletePosterPage(pages, activeId, id))
    if (id === activeId) select(null)
  }
  function addText(copy?: TextLayer) {
    if (!canText) return
    const font = fonts.find(f => f.id === 'noto-sans-sc-regular')?.id || defaultFontId
    const next = createDefaultText({ font_id: font, font_size_pct: 7, ...copy, id: crypto.randomUUID(), z_index: top,
      offset_y_pct: copy ? shifted(copy.offset_y_pct) : 0 })
    patchPage({ texts: [...page.texts, next] })
    select(next.id)
  }
  function shifted(offset: number) {
    return clamp(offset + (offset > 0 ? -6 : 6), -100, 100)
  }
  function addImages(layers: Partial<WatermarkLayer>[]) {
    if (!layers.length || page.watermarks.length + layers.length > POSTER_MAX_IMAGES) {
      setError('每页最多 16 个图片或水印图层')
      return
    }
    const added = layers.map((wm, i) => {
      const offset = clamp((i - (layers.length - 1) / 2) * 4, -30, 30)
      return createDefaultWatermark({
        anchor: 'center', opacity: 1, scale_pct: wm.source_type === 'temp' ? 45 : 22,
        ...wm, id: crypto.randomUUID(), z_index: top + i * 10,
        offset_x_pct: wm.offset_x_pct ?? offset, offset_y_pct: wm.offset_y_pct ?? offset,
      })
    })
    patchPage({ watermarks: [...page.watermarks, ...added] })
    select(added[added.length - 1].id)
  }
  async function withLoading(action: () => Promise<void>) {
    setLoading(true)
    setError('')
    try { await action() }
    catch (err) { setError(err instanceof Error ? err.message : '素材操作失败') }
    finally { setLoading(false) }
  }
  type UploadTarget = 'local' | 'logo' | 'replace' | 'library' | 'reference' | 'batch'
  function supported(file: File) {
    return /\.(png|jpe?g|webp)$/i.test(file.name) && (!file.type || /^image\/(png|jpeg|webp)$/.test(file.type))
  }
  function upload(e: ChangeEvent<HTMLInputElement>, target: UploadTarget) {
    const inputs = Array.from(e.target.files ?? [])
    e.target.value = ''
    addFiles(inputs, target)
  }
  function handleDrag(e: DragEvent<HTMLDivElement>) {
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    const blocked = busy || !open || !!root.current?.querySelector('dialog[open]')
    if (e.type === 'dragleave') {
      if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setDropping(false)
      return
    }
    if (e.type !== 'drop') {
      e.dataTransfer.dropEffect = blocked ? 'none' : 'copy'
      setDropping(!blocked)
      return
    }
    setDropping(false)
    if (blocked) return
    const files = Array.from(e.dataTransfer.files)
    if (queueDrops) { enqueue(files); return }
    const images = files.filter(supported)
    if (!images.length) { setError('请拖入 PNG、JPG 或 WebP 图片'); return }
    setLibrary(false)
    setTool('添加')
    addFiles(images, 'local', files.length - images.length)
  }
  function addFiles(inputs: File[], target: UploadTarget, skipped = 0) {
    if (!inputs.length || busy) return
    void withLoading(async () => {
      if ((target === 'logo' || target === 'local') && inputs.length + page.watermarks.length > POSTER_MAX_IMAGES) {
        throw new Error('每页最多 16 个图片或水印图层，请减少选择数量')
      }
      const additions: LocalAsset[] = []
      const loaded = new Map<string, HTMLImageElement>()
      const pending: string[] = []
      try {
        for (const file of inputs) {
          if (!supported(file)) {
            throw new Error('请选择 PNG、JPG 或 WebP 图片')
          }
          const limit = target === 'reference' ? limits?.max_file_bytes : limits?.max_logo_bytes
          if (!file.size || file.size > Math.min(20 * 1024 * 1024, limit ?? Infinity)) {
            throw new Error('请上传非空图片，单张不超过 20 MB')
          }
          const url = URL.createObjectURL(file)
          pending.push(url)
          const img = new Image()
          await new Promise<void>((resolve, reject) => {
            img.onload = () => resolve()
            img.onerror = () => reject(new Error('无法读取图片，请检查文件是否损坏'))
            img.src = url
          })
          const maxPixels = limits?.max_pixels ?? 24_000_000
          if (img.naturalWidth * img.naturalHeight > maxPixels) {
            throw new Error('单张图片不能超过 ' + maxPixels / 10000 + ' 万像素')
          }
          try { await img.decode() } catch { throw new Error('无法读取图片，请检查文件是否损坏') }
          if (target === 'library') {
            await props.saveLogo(file, 'poster_asset')
            URL.revokeObjectURL(pending.pop()!)
          } else if (target === 'logo') {
            const logo = await props.saveLogo(file)
            loaded.set('logo:' + logo.id, img)
            addImages([{ source_type: 'logo', logo_id: logo.id }])
            const tempUrl = pending.pop()!
            urls.current.add(tempUrl)
          } else {
            const key = crypto.randomUUID()
            additions.push({ key, url, name: file.name })
            loaded.set('temp:' + key, img)
          }
        }
        for (const url of pending) urls.current.add(url)
        for (const [i, asset] of additions.entries()) files.current.set(asset.key, inputs[i])
        setImages(prev => new Map([...prev, ...loaded]))
        if (target === 'batch') {
          const queued = additions.map(({ key, name, url }) => {
            const { naturalWidth, naturalHeight } = loaded.get('temp:' + key)!
            return { assetKey: key, url, name, naturalWidth, naturalHeight }
          })
          setBatchStickers(prev => [...prev, ...queued])
          if (skipped) setNotice('已加入 ' + queued.length + ' 张贴纸，跳过 ' + skipped + ' 个不支持的文件')
          return
        }
        if (target === 'logo') return
        if (target === 'library') {
          setNotice('已存入图片库 ' + inputs.length + ' 张')
          return
        }
        if (target === 'reference') {
          choosePhoto({ sourceType: 'temp', assetKey: additions[0].key })
          return
        }
        setAssets(prev => [...prev, ...additions])
        if (target === 'replace' && image) {
          change(image.id, { source_type: 'temp', asset_key: additions[0].key, logo_id: '', enabled: true })
        } else {
          addImages(additions.map(a => ({ source_type: 'temp', asset_key: a.key })))
          if (skipped) setError('已跳过 ' + skipped + ' 个不支持的文件，仅支持 PNG、JPG 和 WebP')
        }
      } catch (err) {
        for (const url of pending) URL.revokeObjectURL(url)
        throw err
      }
    })
  }
  function placeLogo(logo: StudioLogoRecord, img: HTMLImageElement, scale = 22) {
    if (!img.naturalWidth) { setError('水印图片尚未就绪，请稍后重试'); return }
    setImages(prev => new Map(prev).set('logo:' + logo.id, img))
    addImages([{ source_type: 'logo', logo_id: logo.id, scale_pct: scale }])
  }

  // Reference photos live outside the document and never flow into exports unless explicitly included.
  function matchesReference(src: BackgroundImage) {
    return reference && src.sourceType === reference.image.sourceType &&
      src.logoId === reference.image.logoId && src.assetKey === reference.image.assetKey
  }
  function currentPhoto(p: PosterPage): ReferencePhoto | undefined {
    if (p.backgroundImage) return { image: p.backgroundImage, pageId: p.id, visible: true,
      all: !!reference?.all && !!matchesReference(p.backgroundImage) }
    if (reference?.all || reference?.pageId === p.id) return reference
  }
  function resolvePhoto(photo?: ReferencePhoto) {
    const src = photo?.image
    if (src) return images.get(src.sourceType === 'logo' ? 'logo:' + src.logoId : 'temp:' + src.assetKey)
  }
  function visibleBackdrop(p: PosterPage) {
    const photo = currentPhoto(p)
    return photo?.visible ? resolvePhoto(photo) : undefined
  }
  function choosePhoto(image: BackgroundImage) {
    setReference({ image, pageId: activeId, visible: true, all: reference?.all ?? true })
    if (page.backgroundImage) patchPage({ backgroundImage: undefined })
  }
  const photo = currentPhoto(page)
  const photoName = photo?.image.assetKey ? files.current.get(photo.image.assetKey)?.name
    : logos.find(l => l.id === photo?.image.logoId)?.name
  const togglePhoto = () => { if (photo) setReference({ ...photo, visible: !photo.visible }) }
  function applyPreset(p: PosterPresetRecord, insert: boolean) {
    if (insert && !canPage) return
    commit(insert ? insertPosterPage(pages, activeId, createPageFromPreset(p, pages.length + 1))
      : { pages: pages.map(item => item === page ? applyPresetToPage(page, p) : item), activeId })
    setSelected(null)
  }
  function deletePreset(p: PosterPresetRecord) {
    if (!window.confirm('确定删除海报预设「' + p.name + '」吗？已创建的页面会保留。')) return
    void withLoading(async () => { await removePreset(p.id); setNotice('已删除预设') })
  }
  const draftSlot = page.batchSlot ?? DEFAULT_BATCH_SLOT
  const replacing = batch.mode === 'stickers' ? batch.watermarkId : undefined
  const showSlot = batchOpen && batch.showSlot && (queueDrops || !batch.textId)
  const masterLike = !page.batchGroupId && (!!page.presetId || !!page.batchSlot || !!replacing ||
    (!page.backgroundImage && (page.background === 'transparent' || (!page.texts.length && !page.watermarks.length && !page.shapes.length))))
  const replaceMaster = batch.replaceMaster ?? masterLike
  const peers = selected && selected === page.batchTargetLayerId && !layer?.locked
    ? batchPeers(pages, page) : []
  function updateBatch(patch: Partial<BatchDraft>) {
    setBatch(prev => ({ ...prev, ...patch }))
  }
  function updateSlot(slot: PosterBatchSlot, merge = slider.current === 'moving') {
    if (page.batchSlot && (Object.keys(slot) as (keyof PosterBatchSlot)[]).every(key => slot[key] === draftSlot[key])) return
    patchPage({ batchSlot: slot }, merge)
    if (slider.current) slider.current = 'moving'
  }
  function targetSlot(id: string) {
    const box = hitBoxes.current.find(b => b.id === id && b.kind === 'watermark' && !b.locked)
    return box && slotFromHitBox(page.width, page.height, box, draftSlot.fit_mode)
  }
  function chooseTarget(id: string) {
    if (id) {
      const slot = targetSlot(id)
      if (!slot) { setError('请等待图片加载，或重新选择可见的单张贴纸'); return }
      updateSlot(slot)
    }
    updateBatch({ watermarkId: id })
  }
  function enqueue(inputs: File[]) {
    const valid = inputs.filter(supported)
    if (!valid.length) { setError('已跳过 ' + inputs.length + ' 个文件，请选择 PNG、JPG 或 WebP 图片'); return }
    if (valid.length + batchStickers.length > POSTER_BATCH_MAX_ITEMS) {
      setError('待套版贴纸最多 50 张，请减少选择数量')
      return
    }
    addFiles(valid, 'batch', inputs.length - valid.length)
  }
  function enqueueLogo(logo: StudioLogoRecord, img: HTMLImageElement) {
    if (batchStickers.some(s => s.logoId === logo.id)) { setNotice('这张图片已在队列中'); return }
    if (batchStickers.length >= POSTER_BATCH_MAX_ITEMS) { setError('待套版贴纸最多 50 张'); return }
    if (!img.naturalWidth) { setError('图片尚未就绪，请稍后重试'); return }
    setError('')
    setImages(prev => new Map(prev).set('logo:' + logo.id, img))
    setBatchStickers(prev => [...prev, { logoId: logo.id, assetKey: 'logo:' + logo.id, name: logo.name,
      naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight, url: logo.file_url }])
  }
  function generateBatch() {
    try {
      const stickers = batch.mode === 'stickers'
      if (stickers && batchStickers.some(s => s.logoId && !logos.some(l => l.id === s.logoId))) {
        throw new Error('队列中的图片库素材已删除，请移除后重新选择')
      }
      const slot = replacing ? targetSlot(replacing) : draftSlot
      if (!slot) throw new Error('原贴纸已失效，请重新选择要替换的图层')
      const generated = stickers
        ? generateBatchStickerPages(page, batchStickers, slot, batch.watermarkId)
        : generateBatchTextPages(page, batch.text, batch.textId, slot)
      commit(mergeGeneratedPages(pages, activeId, generated, replaceMaster, limits?.max_files))
      if (stickers) setBatchStickers([])
      else updateBatch({ text: '' })
      setTool('页面')
      setSelected(null)
      setProperties(false)
      setNotice('已生成 ' + generated.length + ' 页模板，点击任意页即可微调，完成后点右上角「导出到模板图」')
    } catch (err) { setError(err instanceof Error ? err.message : '批量套版失败') }
  }
  function syncPlacement() {
    const box = selectedBox.current
    if (!box || box.id !== page.batchTargetLayerId) { setError('请先选中可见的批量图层'); return }
    try {
      const next = syncBatchPlacementToGroup(pages, page, box, w =>
        images.get(w.source_type === 'temp' ? 'temp:' + w.asset_key : 'logo:' + w.logo_id))
      if (next === pages) return
      commit({ pages: next, activeId })
      setNotice('已同步到本批其余 ' + peers.length + ' 页，可撤销')
    } catch (err) { setError(err instanceof Error ? err.message : '同步位置失败') }
  }
  const close = () => select(null)
  const formats = 'image/png,image/jpeg,image/webp'
  const missing = image?.source_type === 'logo' && !logos.some(l => l.id === image.logo_id)
  const endSlide = () => { slider.current = null }
  return <div className={'poster-designer' + (dropping ? ' is-dropping' : '')} ref={root} tabIndex={-1} hidden={!open} data-batch-drop={queueDrops || undefined}
    onDragEnter={handleDrag} onDragOver={handleDrag} onDragLeave={handleDrag} onDrop={handleDrag}>
    {open && <>
      <header className="poster-top">
        <div className="studio-topbar-left">
          <button type="button" className="studio-back-btn" disabled={busy} onClick={onClose} title="返回海报合成">
            <ArrowLeft size={17} /><span>海报合成</span>
          </button>
          <h2 className="studio-title">模板工坊</h2>
          {modes(busy)}
        </div>
        <div className="poster-undo">
          <button type="button" className="studio-icon" title="撤销 (Ctrl+Z)" disabled={busy || !canUndo(history)}
            onClick={() => travel(false)}><Undo2 size={17} /></button>
          <button type="button" className="studio-icon" title="重做 (Ctrl+Y)" disabled={busy || !canRedo(history)}
            onClick={() => travel(true)}><Redo2 size={17} /></button>
        </div>
        <PosterExport {...props} pages={pages} index={index} files={files.current} busy={busy} setExporting={setExporting} />
        {notice && !loading && !error && <div className="poster-notice" role="status">{notice}</div>}
        {loading && <div className="poster-notice" role="status">正在处理素材…</div>}
        {error && <div className="poster-notice" role="alert">{error}
          <button type="button" aria-label="关闭错误" onClick={() => setError('')}><X size={16} /></button>
        </div>}
      </header>
      {saving && <PresetDialog page={page} original={presets.find(p => p.id === page.presetId)}
        close={() => setSaving(false)} save={async (name, description, overwrite) => {
          const patch = await savePreset(page, name, description, overwrite)
          patchPage(patch, true)
          setNotice(overwrite ? '预设已更新' : '预设已保存')
        }} />}
      <div className={'poster-body' + (properties ? ' show-properties' : '')} inert={busy}
        onPointerDownCapture={e => { slider.current = e.target instanceof HTMLInputElement && e.target.type === 'range' ? 'start' : null }}
        onPointerUpCapture={endSlide} onPointerCancelCapture={endSlide} onLostPointerCapture={endSlide}>
        <input hidden type="file" ref={libraryInput} accept={formats} multiple aria-label="上传到图片库" onChange={e => upload(e, 'library')} />
        <input hidden type="file" ref={referenceInput} accept={formats} aria-label="上传示例商品图" onChange={e => upload(e, 'reference')} />
        <input hidden type="file" ref={fileInput} accept={formats} multiple aria-label="本地图片" onChange={e => upload(e, 'local')} />
        <input hidden type="file" ref={logoInput} accept={formats} aria-label="保存水印" onChange={e => upload(e, 'logo')} />
        <input hidden type="file" ref={replaceInput} accept={formats} aria-label="替换图层图片" onChange={e => upload(e, 'replace')} />
        <nav className="poster-tools" aria-label="海报工具">
          {tools.map(([name, Icon]) => <button key={name} type="button" aria-pressed={tool === name}
            onClick={() => {
              if (name === '批量套版' && !batchOpen) updateBatch({ showSlot: true })
              setTool(name)
              setProperties(false)
            }}><Icon size={21} />{name}</button>)}
          <button type="button" className="poster-mobile-properties" aria-pressed={properties}
            onClick={() => setProperties(true)}>属性</button>
        </nav>
        <aside className="poster-drawer" key={tool} aria-label={tool}>
          {tool === '页面' && <>
            <button type="button" className="poster-add" disabled={!canPage} onClick={() => newPage()}><Plus size={17} />新增</button>
            <div className="poster-pages">
              {pages.map((item, i) => <div className="poster-card" key={item.id} ref={activeId === item.id ? activeCard : null}>
                <button type="button" className="poster-thumb" aria-current={item.id === activeId ? 'page' : undefined}
                  aria-label={'第 ' + (i + 1) + ' 页'} onClick={() => {
                    setHistory(h => replaceHistoryPresent(h, { pages, activeId: item.id }))
                    select(null)
                  }}>
                  <PosterThumbnail page={item} resources={resources} checkerTone={checkerTone}
                    backdropImage={visibleBackdrop(item)} />
                  <span>{i + 1}</span>
                  {item.batchGroupId && <strong className="poster-batch-name" title={item.name}>{item.name}</strong>}
                </button>
                <div className="poster-card-actions">
                  <button type="button" title="复制" disabled={!canPage} onClick={() => newPage(item)}><Copy size={15} /></button>
                  <button type="button" title="上移" disabled={!i}
                    onClick={() => commit({ pages: movePosterPage(pages, item.id, -1), activeId })}><ArrowUp size={15} /></button>
                  <button type="button" title="下移" disabled={i === pages.length - 1}
                    onClick={() => commit({ pages: movePosterPage(pages, item.id, 1), activeId })}><ArrowDown size={15} /></button>
                  <button type="button" title="删除" disabled={pages.length === 1} onClick={() => removePage(item.id)}><Trash2 size={15} /></button>
                </div>
              </div>)}
            </div>
          </>}
          {batchOpen && <PosterBatchPanel page={page} draft={batch} stickers={batchStickers} replaceMaster={replaceMaster}
            presets={presets} logos={logos} update={updateBatch} updateSlot={updateSlot} chooseTarget={chooseTarget}
            choosePreset={p => {
              updateBatch({ watermarkId: undefined, textId: undefined, replaceMaster: undefined })
              applyPreset(p, false)
            }}
            upload={enqueue} pick={enqueueLogo} generate={generateBatch}
            remove={key => setBatchStickers(prev => key ? prev.filter(s => s.assetKey !== key) : [])} />}
          {tool === '预设' && <PresetPanel presets={presets} issue={issue} logos={logos} resources={resources} checkerTone={checkerTone}
            canPage={canPage} save={() => setSaving(true)} apply={applyPreset} remove={deletePreset} />}
          {tool === '添加' && <SwitchTabs labels={['上传图片', '图片库']} active={Number(library)} choose={n => setLibrary(!!n)} />}
          {tool === '添加' && library && <>
            <button type="button" className="poster-add" onClick={() => libraryInput.current?.click()}>
              <Upload size={16} />上传到图片库</button>
            <ImageLibrary logos={logos} disabled={!canImage} pick={(l, img) => placeLogo(l, img, 45)}
              remove={logo => void withLoading(async () => { await props.removeLogo(logo) })} />
          </>}
          {tool === '添加' && !library && <>
            <button type="button" className="poster-add" disabled={!canImage} onClick={() => fileInput.current?.click()}>
              <Upload size={16} />上传本地图片</button>
            <small>支持多选 JPG、PNG、WebP，单张不超过 20 MB。</small>
            <h4>本次已上传</h4>
            <div className="poster-gallery">
              {assets.map(asset => {
                const saved = !!savedId(asset.key)
                return <div className="poster-gallery-item" key={asset.key}>
                  <button type="button" className="poster-gallery-thumb" title={asset.name} disabled={!canImage}
                    onClick={() => addImages([{ source_type: 'temp', asset_key: asset.key }])}>
                    <img draggable={false} src={asset.url} alt={asset.name} loading="lazy" />
                  </button>
                  <button type="button" className="poster-gallery-save" disabled={saved}
                    title={saved ? '已入库' : '存入图片库'}
                    aria-label={(saved ? '已入库 ' : '存入图片库 ') + asset.name}
                    onClick={() => void withLoading(async () => { await storeImage(asset.key); setNotice('已存入图片库') })}>
                    {saved ? <Check size={14} /> : <BookmarkPlus size={14} />}
                  </button>
                  <button type="button" className="poster-gallery-delete" aria-label={'移除素材 ' + asset.name}
                    title="从列表移除，保留画布图层" onClick={() => setAssets(prev => prev.filter(a => a.key !== asset.key))}>
                    <X size={14} />
                  </button>
                </div>
              })}
            </div>
          </>}
          {tool === '水印' && <>
            <button type="button" className="poster-add" disabled={!canImage} onClick={() => logoInput.current?.click()}>
              <Upload size={16} />上传保存到水印库</button>
            <h4>水印库</h4>
            {!watermarks.length && <small>上传后可在海报设计和图片批处理中重复使用。</small>}
            <div className="poster-gallery">
              {watermarks.map(logo => <div key={logo.id} className="poster-gallery-item">
                <button type="button" className="poster-gallery-thumb" title={logo.name} disabled={!canImage}
                  onClick={e => placeLogo(logo, e.currentTarget.querySelector('img')!)}>
                  <img draggable={false} src={logo.file_url} alt={logo.name} loading="lazy" />
                </button>
                <button type="button" className="poster-gallery-delete" aria-label={'删除水印 ' + logo.name} title="从水印库删除"
                  onClick={() => void withLoading(async () => { await props.removeLogo(logo) })}><Trash2 size={14} /></button>
              </div>)}
            </div>
          </>}
          {tool === '画图' && drawing.panel}
          {tool === '文字' && <>
            <button type="button" className="poster-add" disabled={!canText} onClick={() => addText()}><Plus size={16} />添加文字</button>
            <h4>本页文字</h4>
            {page.texts.map(t => <button type="button" key={t.id} className="poster-text-row"
              onClick={() => select(t.id)} aria-pressed={selected === t.id}>
              <Type size={16} /><span>{t.content || '空文字'}</span>{t.locked && <LockKeyhole size={14} />}
            </button>)}
            {!canText && <small>每页最多 24 个文字图层</small>}
            <StudioTextLibrary selected={text} fonts={fonts} disabled={!canText}
              add={item => {
                patchPage({ texts: [...page.texts, { ...item, z_index: top }] })
                select(item.id)
              }}
              fill={content => { if (text) change(text.id, { content }) }} />
          </>}
          {(tool === '添加' || tool === '水印') && !canImage && <small>每页最多 16 个图片或水印图层</small>}
          {tool === '图层' && <StudioLayers recipe={recipe} local poster snap={snapping}
            toggle={() => setSnapping(s => !s)} select={(_, id) => select(id)} lock={(_, id, locked) => change(id, { locked })}
            toggleVisible={(_, id, enabled) => change(id, { enabled })} remove={(_, id) => remove(id)}
            move={moveLayer} />}
        </aside>
        <PosterCanvas key={page.id} page={page} resources={resources} selected={selected} selectedBox={selectedBox} select={select}
          hitBoxes={hitBoxes} drawingOverlay={drawing.overlay} drawingHint={drawing.hint}
          batchSlotOverlay={showSlot ? draftSlot : null} batchTargetId={replacing}
          onChangeBatchSlot={showSlot && !replacing ? updateSlot : undefined}
          batchPreviewSticker={queueDrops ? batchStickers[0] : null}
          checkerTone={checkerTone} chooseChecker={chooseChecker}
          backdropImage={visibleBackdrop(page)}
          toggleBackdrop={photo && !page.backgroundImage ? togglePhoto : undefined}
          change={change} snap={snapping} pageNumber={index + 1} count={pages.length}
          actions={<>
            <button type="button" title="复制本页" disabled={!canPage} onClick={() => newPage(page)}><Copy size={17} /></button>
            <button type="button" title="新增空白页" disabled={!canPage} onClick={() => newPage()}><Plus size={19} /></button>
            <button type="button" title="删除当前页" disabled={pages.length === 1} onClick={() => removePage(activeId)}><Trash2 size={17} /></button>
          </>} />
        <div className="poster-context">
          {!!peers.length && layer && <div className="poster-batch-sync">
            <strong>同批套版微调</strong>
            <button type="button" onClick={syncPlacement}>把当前位置/大小同步到本批其余 {peers.length} 页</button>
          </div>}
          {layer?.locked ? <div className="poster-locked"><LockKeyhole size={20} />此图层已锁定
            <button type="button" className="studio-btn" onClick={() => change(layer.id, { locked: false })}>解锁</button>
            <button type="button" className="studio-icon" title="关闭" onClick={close}><X size={16} /></button>
          </div> : shape ? <StudioShapePanel key={shape.id} layer={shape} width={page.width} height={page.height}
            fonts={fonts} update={(patch, merge) => change(shape.id, patch, merge)} close={close}
            move={step => moveLayer('shapes', shape.id, step)} remove={() => remove(shape.id)}
            duplicate={canDraw ? () => drawing.duplicate(shape) : undefined} />
          : text ? <StudioTextPanel key={text.id} layer={text} fonts={fonts} defaultFontId={defaultFontId}
            fontState={fontStates[text.font_id || defaultFontId]} retryFont={loadFont} width={page.width} height={page.height}
            update={patch => change(text.id, patch)} remove={() => remove(text.id)} duplicate={canText ? () => addText(text) : undefined} close={close} />
          : image ? <StudioWatermarkPanel key={image.id} layer={image} missing={!!missing}
            heightPct={watermarkHeight(image, images, page.width, page.height)} remove={() => remove(image.id)}
            update={patch => change(image.id, patch)} replace={() => replaceInput.current?.click()}
            duplicate={canImage ? () => addImages([{ ...image, offset_y_pct: shifted(image.offset_y_pct) }]) : undefined} close={close} />
          : <CanvasProperties key={page.id} page={page} update={patchPage} onColor={background => {
            if (photo) setReference({ ...photo, visible: false })
            patchPage(page.backgroundImage ? { background, backgroundImage: undefined } : { background })
          }} photo={<PhotoPanel page={page} reference={photo} name={photoName ?? '图片已失效'} image={resolvePhoto(photo)}
            logos={logos} upload={() => referenceInput.current?.click()} toggle={togglePhoto} change={setReference}
            pick={(logo, img) => {
              if (!img.naturalWidth) { setError('图片尚未就绪，请稍后重试'); return }
              setImages(prev => new Map(prev).set('logo:' + logo.id, img))
              choosePhoto({ sourceType: 'logo', logoId: logo.id })
            }}
            clear={() => {
              if (photo && matchesReference(photo.image)) setReference(undefined)
              if (page.backgroundImage) patchPage({ backgroundImage: undefined })
            }}
            include={enabled => {
              if (!photo) return
              setReference({ ...photo, visible: true })
              patchPage({ backgroundImage: enabled ? photo.image : undefined })
            }} />} />}
        </div>
      </div>
    </>}
  </div>
}
