import {
  ArrowDown, ArrowLeft, ArrowUp, Check, Copy, Files, ImagePlus, Layers3, LockKeyhole,
  Plus, Redo2, RotateCcw, Stamp, Trash2, Type, Undo2, Upload, X,
} from 'lucide-react'
import {
  useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type ReactNode,
} from 'react'
import {
  createPosterHistory, createPosterPage, deletePosterPage, duplicatePosterPage, insertPosterPage,
  movePosterPage, pageToStudioRecipe, POSTER_COLORS, POSTER_MAX_IMAGES, POSTER_MAX_TEXTS, POSTER_SIZE_PRESETS,
  updatePosterPage, type PosterDocument, type PosterPage, type PosterPatch,
} from './posterDesigner.ts'
import {
  canRedo, canUndo, clamp, createDefaultText, createDefaultWatermark, moveStudioLayer,
  pushHistory, redoHistory, replaceHistoryPresent, undoHistory, type TextLayer, type WatermarkLayer,
} from './studioRecipe'
import { isTextEntryElement, nudgeLayer, watermarkHeight } from './studioTransform'
import { validateCanvasDimensions, type CanvasHitBox, type StudioFontInfo } from './studioCanvas'
import type { StudioLimits } from './studioPreflight'
import type { FontState } from './studioFonts'
import type { StudioLogoRecord } from './studioRequest'
import type { TemplateStudioProps } from './TemplateStudio'
import { StudioLayers } from './StudioLayers'
import { StudioTextPanel } from './StudioTextPanel'
import { StudioWatermarkPanel } from './StudioWatermarkPanel'
import { PosterCanvas, PosterThumbnail } from './PosterCanvas'
import { PosterExport } from './PosterExport'

interface Props extends TemplateStudioProps {
  modes: (busy: boolean) => ReactNode
  limits?: StudioLimits
  fonts: StudioFontInfo[]
  defaultFontId: string
  loadFont: (font: StudioFontInfo) => void
  fontStates: Record<string, FontState>
  logos: StudioLogoRecord[]
  saveLogo: (file: File) => Promise<StudioLogoRecord>
  removeLogo: (logo: StudioLogoRecord) => Promise<string | undefined>
}

const tools = [
  ['页面', Files], ['添加', ImagePlus], ['水印', Stamp], ['文字', Type], ['图层', Layers3],
] as const
type Tool = typeof tools[number][0]
type LocalAsset = { key: string; url: string; name: string }

function CanvasProperties({ page, update }: { page: PosterPage; update: (patch: PosterPatch) => void }) {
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
      <div className="studio-field-row"><span>当前背景色</span>
        <button type="button" className="poster-reset" onClick={() => update({ background: '#FFFFFF' })}>
          <RotateCcw size={13} />恢复默认白底</button>
      </div>
      <div className="poster-background">
        <i className={transparent ? 'poster-checker' : ''} style={{ backgroundColor: page.background }} />
        {transparent ? '透明底' : page.background}
      </div>
      <span>推荐颜色</span>
      <div className="poster-colors">
        {POSTER_COLORS.map(({ value, label }) => <button type="button" key={value} aria-label={label}
          title={label} aria-pressed={value === page.background} onClick={() => update({ background: value })}
          className={value === 'transparent' ? 'poster-checker' : ''} style={{ backgroundColor: value }}>
          {value === page.background && <Check size={16} strokeWidth={3} />}
        </button>)}
      </div>
    </section>
  </aside>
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
  const layer = text ?? image
  const [tool, setTool] = useState<Tool>('页面')
  const [properties, setProperties] = useState(true)
  const [snapping, setSnapping] = useState(true)
  const [exporting, setExporting] = useState(false)
  const [loading, setLoading] = useState(false)
  const busy = loading || exporting
  const [error, setError] = useState('')
  const [assets, setAssets] = useState<LocalAsset[]>([])
  const files = useRef(new Map<string, File>())
  const urls = useRef(new Set<string>())
  const [images, setImages] = useState(new Map<string, HTMLImageElement>())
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
  const top = Math.max(0, ...page.texts.map(l => l.z_index ?? 1000), ...page.watermarks.map(l => l.z_index ?? 0)) + 10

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
    const needed = new Set(pages.flatMap(p => p.texts.filter(t => t.enabled).map(t => t.font_id || defaultFontId)))
    for (const font of fonts) {
      if (needed.has(font.id) && !fontStates[font.id]) loadFont(font)
    }
  }, [open, pages, fonts, defaultFontId, fontStates, loadFont])
  useEffect(() => {
    // A deleted cloud logo must not remain visible from the preview cache.
    const ids = new Set(logos.map(l => 'logo:' + l.id))
    setImages(old => {
      const next = new Map([...old].filter(([key]) => key.startsWith('temp:') || ids.has(key)))
      return next.size === old.size ? old : next
    })
  }, [logos])
  useEffect(() => {
    // A removed thumbnail can still be needed for export, undo or redo on any page.
    if (files.current.size <= assets.length) return
    const keep = new Set(assets.map(asset => asset.key))
    for (const doc of [...history.past, history.present, ...history.future]) {
      for (const p of doc.pages) {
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
  }, [assets, history, images])
  useEffect(() => {
    const owned = urls.current
    return () => { for (const url of owned) URL.revokeObjectURL(url) }
  }, [])

  function select(id: string | null) {
    setSelected(id)
    setProperties(true)
  }
  function commit(next: PosterDocument, merge = false) {
    setError('')
    setHistory(h => merge ? replaceHistoryPresent(h, next) : pushHistory(h, next))
  }
  function patchPage(patch: PosterPatch, merge = false) {
    if (patch.background === page.background && Object.keys(patch).length === 1) return
    commit({ pages: updatePosterPage(pages, activeId, patch), activeId }, merge)
  }
  function change(id: string, patch: Partial<TextLayer & WatermarkLayer>, merge = slider.current === 'moving') {
    if (slider.current) slider.current = 'moving'
    const existing = [...page.texts, ...page.watermarks].find(l => l.id === id)
    if (!existing || (existing.locked && patch.locked !== false)) return
    if (page.texts.includes(existing as TextLayer)) {
      patchPage({ texts: page.texts.map(t => t.id === id ? { ...t, ...patch } : t) }, merge)
    } else {
      patchPage({ watermarks: page.watermarks.map(w => w.id === id ? { ...w, ...patch } : w) }, merge)
    }
  }
  function remove(id: string) {
    if ([...page.texts, ...page.watermarks].some(l => l.id === id && l.locked)) return
    patchPage({ texts: page.texts.filter(t => t.id !== id), watermarks: page.watermarks.filter(w => w.id !== id) })
    if (id === selected) select(null)
  }
  function travel(redo: boolean) {
    setError('')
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
  type UploadTarget = 'local' | 'logo' | 'replace'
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
    const images = files.filter(supported)
    if (!images.length) { setError('请拖入 PNG、JPG 或 WebP 图片'); return }
    setTool('添加')
    addFiles(images, 'local', files.length - images.length)
  }
  function addFiles(inputs: File[], target: UploadTarget, skipped = 0) {
    if (!inputs.length || busy) return
    void withLoading(async () => {
      if (target !== 'replace' && inputs.length + page.watermarks.length > POSTER_MAX_IMAGES) {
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
          if (!file.size || file.size > Math.min(20 * 1024 * 1024, limits?.max_logo_bytes ?? Infinity)) {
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
          if (target === 'logo') {
            const logo = await props.saveLogo(file)
            loaded.set('logo:' + logo.id, img)
            addImages([{ source_type: 'logo', logo_id: logo.id }])
          } else {
            const key = crypto.randomUUID()
            additions.push({ key, url, name: file.name })
            loaded.set('temp:' + key, img)
          }
        }
        for (const url of pending) urls.current.add(url)
        for (const [i, asset] of additions.entries()) files.current.set(asset.key, inputs[i])
        setImages(prev => new Map([...prev, ...loaded]))
        if (target === 'logo') return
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
  function placeLogo(logo: StudioLogoRecord, img: HTMLImageElement) {
    if (!img.naturalWidth) { setError('水印图片尚未就绪，请稍后重试'); return }
    setImages(prev => new Map(prev).set('logo:' + logo.id, img))
    addImages([{ source_type: 'logo', logo_id: logo.id }])
  }
  const close = () => select(null)
  const formats = 'image/png,image/jpeg,image/webp'
  const missing = image?.source_type === 'logo' && !logos.some(l => l.id === image.logo_id)
  const endSlide = () => { slider.current = null }
  return <div className={'poster-designer' + (dropping ? ' is-dropping' : '')} ref={root} tabIndex={-1} hidden={!open}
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
        {loading && <div className="poster-notice" role="status">正在处理素材…</div>}
        {error && <div className="poster-notice" role="alert">{error}
          <button type="button" aria-label="关闭错误" onClick={() => setError('')}><X size={16} /></button>
        </div>}
      </header>
      <div className={'poster-body' + (properties ? ' show-properties' : '')} inert={busy}
        onPointerDownCapture={e => { slider.current = e.target instanceof HTMLInputElement && e.target.type === 'range' ? 'start' : null }}
        onPointerUpCapture={endSlide} onPointerCancelCapture={endSlide} onLostPointerCapture={endSlide}>
        <input hidden type="file" ref={fileInput} accept={formats} multiple aria-label="本地图片" onChange={e => upload(e, 'local')} />
        <input hidden type="file" ref={logoInput} accept={formats} aria-label="保存水印" onChange={e => upload(e, 'logo')} />
        <input hidden type="file" ref={replaceInput} accept={formats} aria-label="替换图层图片" onChange={e => upload(e, 'replace')} />
        <nav className="poster-tools" aria-label="海报工具">
          {tools.map(([name, Icon]) => <button key={name} type="button" aria-pressed={tool === name}
            onClick={() => { setTool(name); setProperties(false) }}><Icon size={21} />{name}</button>)}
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
                  <PosterThumbnail page={item} resources={resources} />
                  <span>{i + 1}</span>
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
          {tool === '添加' && <>
            <button type="button" className="poster-add" disabled={!canImage} onClick={() => fileInput.current?.click()}>
              <Upload size={16} />上传本地图片</button>
            <small>支持多选 JPG、PNG、WebP，单张不超过 20 MB。</small>
            <h4>本次已添加的图片</h4>
            <div className="poster-gallery">
              {assets.map(asset => <div className="poster-gallery-item" key={asset.key}>
                <button type="button" className="poster-gallery-thumb" title={asset.name} disabled={!canImage}
                  onClick={() => addImages([{ source_type: 'temp', asset_key: asset.key }])}>
                  <img draggable={false} src={asset.url} alt={asset.name} loading="lazy" />
                </button>
                <button type="button" className="poster-gallery-delete" aria-label={'移除素材 ' + asset.name}
                  title="从列表移除，保留画布图层" onClick={() => setAssets(prev => prev.filter(a => a.key !== asset.key))}>
                  <X size={14} />
                </button>
              </div>)}
            </div>
          </>}
          {tool === '水印' && <>
            <button type="button" className="poster-add" disabled={!canImage} onClick={() => logoInput.current?.click()}>
              <Upload size={16} />上传保存到水印库</button>
            <h4>水印库</h4>
            {!logos.length && <small>上传后可在海报设计和图片批处理中重复使用。</small>}
            <div className="poster-gallery">
              {logos.map(logo => <div key={logo.id} className="poster-gallery-item">
                <button type="button" className="poster-gallery-thumb" title={logo.name} disabled={!canImage}
                  onClick={e => placeLogo(logo, e.currentTarget.querySelector('img')!)}>
                  <img draggable={false} src={logo.file_url} alt={logo.name} loading="lazy" />
                </button>
                <button type="button" className="poster-gallery-delete" aria-label={'删除水印 ' + logo.name} title="从水印库删除"
                  onClick={() => void withLoading(async () => { await props.removeLogo(logo) })}><Trash2 size={14} /></button>
              </div>)}
            </div>
          </>}
          {tool === '文字' && <>
            <button type="button" className="poster-add" disabled={!canText} onClick={() => addText()}><Plus size={16} />添加文字</button>
            <h4>本页文字</h4>
            {page.texts.map(t => <button type="button" key={t.id} className="poster-text-row"
              onClick={() => select(t.id)} aria-pressed={selected === t.id}>
              <Type size={16} /><span>{t.content || '空文字'}</span>{t.locked && <LockKeyhole size={14} />}
            </button>)}
            {!canText && <small>每页最多 24 个文字图层</small>}
          </>}
          {(tool === '添加' || tool === '水印') && !canImage && <small>每页最多 16 个图片或水印图层</small>}
          {tool === '图层' && <StudioLayers recipe={recipe} local poster snap={snapping}
            toggle={() => setSnapping(s => !s)} select={(_, id) => select(id)} lock={(_, id, locked) => change(id, { locked })}
            toggleVisible={(_, id, enabled) => change(id, { enabled })} remove={(_, id) => remove(id)}
            move={(kind, id, step) => {
              const next = moveStudioLayer({ recipe, overrides: {} }, null, false, kind, id, step).recipe
              patchPage({ texts: next.texts, watermarks: next.watermarks })
            }} />}
        </aside>
        <PosterCanvas key={page.id} page={page} resources={resources} selected={selected} selectedBox={selectedBox} select={select}
          change={change} snap={snapping} pageNumber={index + 1} count={pages.length}
          actions={<>
            <button type="button" title="复制本页" disabled={!canPage} onClick={() => newPage(page)}><Copy size={17} /></button>
            <button type="button" title="新增空白页" disabled={!canPage} onClick={() => newPage()}><Plus size={19} /></button>
            <button type="button" title="删除当前页" disabled={pages.length === 1} onClick={() => removePage(activeId)}><Trash2 size={17} /></button>
          </>} />
        <div className="poster-context">
          {layer?.locked ? <div className="poster-locked"><LockKeyhole size={20} />此图层已锁定
            <button type="button" className="studio-btn" onClick={() => change(layer.id, { locked: false })}>解锁</button>
            <button type="button" className="studio-icon" title="关闭" onClick={close}><X size={16} /></button>
          </div> : text ? <StudioTextPanel key={text.id} layer={text} fonts={fonts} defaultFontId={defaultFontId}
            fontState={fontStates[text.font_id || defaultFontId]} retryFont={loadFont} width={page.width} height={page.height}
            update={patch => change(text.id, patch)} remove={() => remove(text.id)} duplicate={canText ? () => addText(text) : undefined} close={close} />
          : image ? <StudioWatermarkPanel key={image.id} layer={image} missing={!!missing}
            heightPct={watermarkHeight(image, images, page.width, page.height)} remove={() => remove(image.id)}
            update={patch => change(image.id, patch)} replace={() => replaceInput.current?.click()}
            duplicate={canImage ? () => addImages([{ ...image, offset_y_pct: shifted(image.offset_y_pct) }]) : undefined} close={close} />
          : <CanvasProperties key={page.id} page={page} update={patchPage} />}
        </div>
      </div>
    </>}
  </div>
}
