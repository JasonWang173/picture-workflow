import { accountRequest, apiFetch, authExpired, expiredMessage, getConfirmedTabUser, sessionChange,
  setConfirmedTabUser, setWorkspaceActive, type Account, type Session } from './authEvents'
import { ChangeEvent, DragEvent, Fragment, KeyboardEvent, lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { CompositionTask, type SubmissionProgress } from './compositionRequest'
import { ProcessingProgress, type BatchProgress } from './ProcessingProgress'
import { TemplatePreviewCarousel, type TemplatePreview } from './TemplatePreviewCarousel'
import { TemplateStop } from './TemplateStop'
import { IdleHistoryWall } from './IdleHistoryWall'
import { clearCachedGallery } from './idleGallery'
import { ProductSelection } from './productSelection'
import { fingerprint } from './namingFiles'
import type { StudioWorkbenchImportResult, WorkbenchMergeStrategy, WorkbenchTarget } from './studioRequest'
import { AccountControls } from './AccountControls'
import { DesktopDownloadButton } from './DesktopDownloadButton'
import { clearDesktopGrants } from './desktopBridge'
import { LoginScreen, SessionLoading } from './LoginScreen'
import { composeBlocker, firstOutputFilename } from './compositionGuidance'
import { dayIdentity } from './compositionArchiveFolders'
import { clearArchiveQueries, startArchiveSync, warmArchiveHistory } from './archiveQueries'
import { checkArchiveResponse, updateArchiveRecords, type ArchiveEntry } from './compositionArchiveStore'
import { followTask, taskResponse, TaskRequestError, loadRecentComposition, autoRestoreComposition, saveRecentComposition, forgetRecentComposition,
  loadRecentExport, saveRecentExport, forgetRecentExport, type RecentComposition, type RecentExport } from './taskRecovery'
import { ExportProgress, type ExportState } from './ExportProgress'

const PhotoConverter = lazy(() => import('./PhotoConverter').then(m => ({ default: m.PhotoConverter })))
const NamingTool = lazy(() => import('./NamingTool'))
const TemplateStudio = lazy(() => import('./TemplateStudio'))
const CompositionArchive = lazy(() => import('./CompositionArchive'))

type Mode = 'auto' | 'overlay' | 'cutout' | 'template_replace'
type TemplateMode = 'auto' | 'overlay' | 'cutout'
type Asset = { file: File; url: string; templateMode?: TemplateMode; libraryId?: string }
type BatchImage = { id: string; name: string; url: string; template_index: number; template_name: string; product_index: number; product_name: string }
type BatchSkipped = { template_index: number; template_name: string; product_index: number; product_name: string; error: string }
type CompositionStatus = {
  status: string; done: number; total: number; images?: BatchImage[]; skipped?: BatchSkipped[]
  template_done?: number[]; stopped_templates?: number[]; stopped_count?: number
  current_template_index?: number; template_count?: number; current_template_name?: string
  previews?: TemplatePreview[]; phase?: 'previews' | 'waiting_upload' | 'composing'
  download_url: string; error?: string | null; mode?: Mode; size?: string; upload_complete?: boolean
}
type LightboxImage = { url: string; name: string; kind?: 'result' | 'template'; liveTemplate?: number }
type TemplateRecord = { id: string; name: string; url: string; thumb_url?: string; source?: string; created_at?: string; size?: number }
type SlotRect = { x: number; y: number; w: number; h: number }

type IconName = 'arrow' | 'download' | 'image' | 'spark' | 'upload' | 'close' | 'check' | 'refresh' | 'zoom' | 'library' | 'search'

function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  const common = { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true }
  const paths: Record<IconName, React.ReactNode> = {
    arrow: <><path d="M5 12h13" /><path d="m13 6 6 6-6 6" /></>,
    download: <><path d="M12 3v12" /><path d="m7 10 5 5 5-5" /><path d="M5 20h14" /></>,
    image: <><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="8.5" cy="9" r="1.4" /><path d="m4 17 5-5 3.5 3.5 2.5-2.5 5 5" /></>,
    spark: <><path d="m12 3 1.35 5.65L19 10l-5.65 1.35L12 17l-1.35-5.65L5 10l5.65-1.35L12 3Z" /><path d="m19 16 .55 2.45L22 19l-2.45.55L19 22l-.55-2.45L16 19l2.45-.55L19 16Z" /></>,
    upload: <><path d="M12 16V4" /><path d="m7 9 5-5 5 5" /><path d="M5 20h14" /></>,
    close: <><path d="m6 6 12 12" /><path d="m18 6-12 12" /></>,
    check: <path d="m5 12 4 4L19 6" />,
    refresh: <><path d="M20 11a8 8 0 0 0-14.5-4L4 9" /><path d="M4 4v5h5" /><path d="M4 13a8 8 0 0 0 14.5 4L20 15" /><path d="M20 20v-5h-5" /></>,
    zoom: <><path d="M8 3H3v5" /><path d="M16 3h5v5" /><path d="M8 21H3v-5" /><path d="M21 16v5h-5" /></>,
    library: <><path d="M4 5h16" /><path d="M4 12h16" /><path d="M4 19h16" /><path d="M7 5v14" /><path d="M17 5v14" /></>,
    search: <><circle cx="11" cy="11" r="6" /><path d="m16 16 4 4" /></>,
  }
  return <svg {...common}>{paths[name]}</svg>
}

function makeAsset(file: File): Asset {
  return { file, url: URL.createObjectURL(file) }
}

function releaseAsset(asset: Asset | null) {
  if (asset) URL.revokeObjectURL(asset.url)
}

function isCompositionImage(asset: Asset) {
  return /[^.].*\.(?:jpe?g|png|webp)$/is.test(asset.file.name)
}

function AssetDrop({
  number,
  title,
  hint,
  assets,
  accept,
  allowFolder = false,
  multiple = false,
  onPickFromLibrary,
  onChange,
  onClear,
}: {
  number: string
  title: string
  hint: string
  assets: Asset[]
  accept: string
  allowFolder?: boolean
  multiple?: boolean
  onPickFromLibrary?: () => void
  onChange: (files: File[]) => void
  onClear: () => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const hasAssets = assets.length > 0

  const choose = () => inputRef.current?.click()
  const chooseFolder = () => folderInputRef.current?.click()
  const handleInput = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files || []).filter((file) => file.type.startsWith('image/'))
    if (files.length) onChange(allowFolder || multiple ? files : [files[0]])
    event.target.value = ''
  }
  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragging(false)
    const files = Array.from(event.dataTransfer.files || []).filter((file) => file.type.startsWith('image/'))
    if (files.length) onChange(allowFolder || multiple ? files : [files[0]])
  }
  const handleKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      choose()
    }
  }

  return (
    <div className="asset-block">
      <div className="asset-heading">
        <span className="step-number">{number}</span>
        <div>
          <strong>{title}</strong>
          <span>{hint}</span>
        </div>
      </div>
      <div
        className={`drop-zone ${dragging ? 'is-dragging' : ''} ${hasAssets ? 'has-assets' : ''}`}
        onClick={hasAssets ? undefined : choose}
        onDragEnter={(event) => { event.preventDefault(); setDragging(true) }}
        onDragOver={(event) => event.preventDefault()}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
        onKeyDown={hasAssets ? undefined : handleKey}
        role={hasAssets ? undefined : 'button'}
        tabIndex={hasAssets ? -1 : 0}
      >
        <input ref={inputRef} type="file" accept={accept} multiple={allowFolder || multiple} onChange={handleInput} hidden />
        {allowFolder && <input ref={folderInputRef} type="file" accept={accept} multiple {...{ webkitdirectory: '', directory: '' }} onChange={handleInput} hidden />}
        {hasAssets ? (
          <>
            <div className={`asset-grid ${assets.length === 1 ? 'single' : ''}`}>
              {assets.slice(0, 6).map((asset) => <img key={asset.url} src={asset.url} alt={`${title}预览`} />)}
              {assets.length > 6 && <span className="asset-overflow">+{assets.length - 6}</span>}
            </div>
            <div className="asset-meta">
              <span className="asset-status"><Icon name="check" size={13} /> {allowFolder || multiple ? `${assets.length} 张图片已载入` : '已载入'}</span>
              <span className="asset-name" title={assets[0].file.name}>{allowFolder || multiple ? '按添加顺序处理' : assets[0].file.name}</span>
              {onPickFromLibrary && (
                <button type="button" className="asset-meta-pick" onClick={(event) => { event.stopPropagation(); onPickFromLibrary() }}>
                  <Icon name="library" size={11} /> {multiple ? '添加模板 · 从模板库选择' : '换模板 · 从模板库选择'}
                </button>
              )}
              {(allowFolder || multiple) && (
                <span className="asset-meta-add">
                  <button type="button" onClick={(event) => { event.stopPropagation(); choose() }}>继续加图片</button>
                  {allowFolder && <button type="button" onClick={(event) => { event.stopPropagation(); chooseFolder() }}>继续加文件夹</button>}
                </span>
              )}
            </div>
            <button className="icon-button asset-remove" type="button" onClick={(event) => { event.stopPropagation(); onClear() }} aria-label={`移除${title}`}>
              <Icon name="close" size={15} />
            </button>
          </>
        ) : (
          <div className="drop-prompt">
            <span className="upload-mark"><Icon name="upload" size={20} /></span>
            <div>
              <strong>{allowFolder ? '拖入图片，或选择图片 / 文件夹' : '拖入图片，或点击选择'}</strong>
              <span>{allowFolder ? '可多次累加选择图片 / 文件夹 · 合成后下载 ZIP' : 'PNG / JPG / WEBP · 最大 200 MB'}</span>
              {(allowFolder || onPickFromLibrary) && <div className="drop-actions">
                {allowFolder && <>
                  <button type="button" className="drop-choice" onClick={(event) => { event.stopPropagation(); choose() }}>选择图片</button>
                  <button type="button" className="drop-choice" onClick={(event) => { event.stopPropagation(); chooseFolder() }}>选择文件夹</button>
                </>}
                {onPickFromLibrary && (
                  <button type="button" className="drop-choice" onClick={(event) => { event.stopPropagation(); onPickFromLibrary() }}>
                    <Icon name="library" size={12} /> 从模板库选择
                  </button>
                )}
              </div>}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

export function searchTemplates<T extends { name: string }>(templates: T[], query: string): T[] {
  const normalize = (value: string) => value.normalize('NFKC').toLowerCase()
  const keywords = normalize(query).trim().split(/\s+/u).filter(Boolean)
  if (!keywords.length) return templates
  return templates.filter(({ name }) => {
    const searchableName = normalize(name)
    return keywords.every((keyword) => searchableName.includes(keyword))
  })
}

function useTemplateSearch(templates: TemplateRecord[]) {
  const [query, setQuery] = useState('')
  const resultsRef = useRef<HTMLDivElement>(null)
  const results = useMemo(() => searchTemplates(templates, query), [templates, query])
  const updateQuery = (value: string) => {
    setQuery(value)
    if (resultsRef.current) resultsRef.current.scrollTop = 0
  }
  return { query, updateQuery, results, resultsRef }
}

function TemplateSearch({ query, onChange, count }: { query: string; onChange: (value: string) => void; count: number }) {
  const inputRef = useRef<HTMLInputElement>(null)
  const clear = () => { onChange(''); inputRef.current?.focus() }
  const handleKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Escape') return
    if (event.nativeEvent.isComposing) { event.stopPropagation(); return }
    if (query) { event.preventDefault(); event.stopPropagation(); clear() }
  }
  return (
    <div className="template-search" role="search" aria-label="模板名称搜索">
      <div className="template-search-field">
        <Icon name="search" size={15} />
        <input ref={inputRef} type="search" value={query} onChange={(event) => onChange(event.target.value)} onKeyDown={handleKey}
          aria-label="搜索模板名称" placeholder="搜索模板名称" autoComplete="off" />
        {query && <button type="button" onClick={clear} aria-label="清空模板搜索"><Icon name="close" size={14} /></button>}
      </div>
      {!!query.trim() && <p className="template-search-count" role="status">找到 {count} 个模板</p>}
    </div>
  )
}

export function TemplateLibrary({
  templates,
  selectedIds,
  loading,
  busy,
  notice,
  onUpload,
  onSelect,
  onPreview,
  onDelete,
  onRefresh,
}: {
  templates: TemplateRecord[]
  selectedIds: string[]
  loading: boolean
  busy: boolean
  notice: string
  onUpload: (files: File[]) => void
  onSelect: (template: TemplateRecord) => void
  onPreview: (template: TemplateRecord) => void
  onDelete: (template: TemplateRecord) => void
  onRefresh?: () => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const search = useTemplateSearch(templates)
  const handleInput = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files || []).filter((file) => file.type.startsWith('image/'))
    if (files.length) onUpload(files)
    event.target.value = ''
  }
  return (
    <section className="template-library" aria-label="模板库">
      <div className="library-heading">
        <div className="library-title"><span className="library-icon"><Icon name="library" size={15} /></span><div><strong>模板库</strong><small>{loading ? '正在读取模板…' : `${templates.length} 个模板 · 点图预览 · 点圆圈选择`}</small></div></div>
        <>
          <input ref={inputRef} type="file" accept="image/png,image/jpeg,image/webp" multiple onChange={handleInput} hidden />
          {onRefresh && <button className="library-upload" type="button" disabled={busy || loading} onClick={onRefresh} aria-label="刷新模板库"><Icon name="refresh" size={13} /></button>}
          <button className="library-upload" type="button" disabled={busy} onClick={() => inputRef.current?.click()}><Icon name="upload" size={13} /> {busy ? '保存中' : '上传模板'}</button>
        </>
      </div>
      {notice && <p className="library-notice"><Icon name="check" size={11} /> {notice}</p>}
      {(templates.length > 0 || search.query) && <TemplateSearch query={search.query} onChange={search.updateQuery} count={search.results.length} />}
      {search.results.length ? (
        <div ref={search.resultsRef} className="template-grid" role="region" aria-label="可上下滚动的模板列表" tabIndex={0}>
          {search.results.map((item) => (
            <article className={`template-card ${selectedIds.includes(item.id) ? 'is-selected' : ''}`} key={item.id}>
              <button className="template-card-preview" type="button" onClick={() => onPreview(item)} aria-label={`预览模板 ${item.name}`}>
                <img className={item.source === 'template_studio' ? 'studio-template-thumb' : undefined} src={item.thumb_url || item.url} alt={item.name} loading="lazy" />
                <span className="template-card-preview-hint"><Icon name="zoom" size={12} /> 预览</span>
              </button>
              <button className="template-card-check" type="button" disabled={busy || selectedIds.includes(item.id)} onClick={() => onSelect(item)} aria-pressed={selectedIds.includes(item.id)} aria-label={selectedIds.includes(item.id) ? `模板 ${item.name} 已在队列中` : `选择模板 ${item.name}`}><Icon name="check" size={11} /></button>
              <div className="template-card-meta"><strong title={item.name}>{item.name}</strong><small>{selectedIds.includes(item.id) ? '已在队列中' : item.source === 'template_replace' ? '模板替换生成 · 可勾选' : item.source === 'template_studio' ? '模板工坊生成 · 可勾选' : '已上传模板 · 可勾选'}</small></div>
              <button className="template-card-delete" type="button" onClick={() => onDelete(item)} aria-label={`删除模板 ${item.name}`}><Icon name="close" size={12} /></button>
            </article>
          ))}
        </div>
      ) : search.query.trim() ? (
        <p className="template-search-empty">没有匹配的模板，试试其他关键词。</p>
      ) : (
        <button className="template-library-empty" type="button" onClick={() => inputRef.current?.click()}>
          <Icon name="upload" size={16} /><span>上传常用模板，之后可直接选择使用</span>
        </button>
      )}
    </section>
  )
}

export function TemplatePickerModal({
  templates,
  selectedIds,
  loading,
  busy,
  notice,
  error,
  onPick,
  onPreview,
  onUpload,
  onClose,
}: {
  templates: TemplateRecord[]
  selectedIds: string[]
  loading: boolean
  busy: boolean
  notice: string
  error: string
  onPick: (templates: TemplateRecord[]) => Promise<boolean>
  onPreview: (template: TemplateRecord) => void
  onUpload: (files: File[]) => void
  onClose: () => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [pendingIds, setPendingIds] = useState<string[]>([])
  const search = useTemplateSearch(templates)
  const togglePick = (id: string) => setPendingIds((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id])
  const addSelected = async () => {
    const records = pendingIds.map((id) => templates.find((item) => item.id === id)).filter((item): item is TemplateRecord => Boolean(item))
    if (records.length && await onPick(records)) onClose()
  }
  const handleInput = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files || []).filter((file) => file.type.startsWith('image/'))
    if (files.length) onUpload(files)
    event.target.value = ''
  }
  return (
    <div className="lightbox template-picker" role="dialog" aria-modal="true" aria-label="从模板库选择模板" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div className="lightbox-panel picker-panel">
        <div className="lightbox-bar">
          <div>
            <span className="section-label">TEMPLATE LIBRARY</span>
            <strong>{loading ? '正在读取模板…' : `多选模板，按点击顺序添加 · 共 ${templates.length} 个`}</strong>
          </div>
          <div className="picker-actions">
            <input ref={inputRef} type="file" accept="image/png,image/jpeg,image/webp" multiple onChange={handleInput} hidden />
            <button className="library-upload" type="button" disabled={busy} onClick={() => inputRef.current?.click()}><Icon name="upload" size={13} /> {busy ? '保存中' : '上传模板'}</button>
            <button className="lightbox-close" type="button" onClick={onClose} aria-label="关闭模板选择器"><Icon name="close" size={19} /></button>
          </div>
        </div>
        {error ? <p className="picker-message is-error">{error}</p> : notice ? <p className="picker-message">{notice}</p> : null}
        {(templates.length > 0 || search.query) && <TemplateSearch query={search.query} onChange={search.updateQuery} count={search.results.length} />}
        <div ref={search.resultsRef} className="picker-stage">
          {search.results.length ? (
            <div className="picker-grid">
              {search.results.map((item) => (
                <article className={`template-card ${selectedIds.includes(item.id) || pendingIds.includes(item.id) ? 'is-selected' : ''}`} key={item.id}>
                  <button className="template-card-preview" type="button" onClick={() => onPreview(item)} aria-label={`预览模板 ${item.name}`}>
                    <img className={item.source === 'template_studio' ? 'studio-template-thumb' : undefined} src={item.thumb_url || item.url} alt={item.name} loading="lazy" />
                    <span className="template-card-preview-hint"><Icon name="zoom" size={12} /> 预览</span>
                  </button>
                  <button className="template-card-check" type="button" disabled={busy || selectedIds.includes(item.id)} onClick={() => togglePick(item.id)} aria-pressed={selectedIds.includes(item.id) || pendingIds.includes(item.id)} aria-label={selectedIds.includes(item.id) ? `模板 ${item.name} 已在队列中` : `${pendingIds.includes(item.id) ? '取消选择' : '选择'}模板 ${item.name}`}><Icon name="check" size={11} /></button>
                  <div className="template-card-meta"><strong title={item.name}>{item.name}</strong><small>{selectedIds.includes(item.id) ? '已在队列中' : pendingIds.includes(item.id) ? `已选 · 第 ${pendingIds.indexOf(item.id) + 1} 个` : item.source === 'template_replace' ? '模板替换生成' : '已上传模板'}</small></div>
                </article>
              ))}
            </div>
          ) : search.query.trim() ? (
            <p className="template-search-empty">没有匹配的模板，试试其他关键词。</p>
          ) : (
            <button className="template-library-empty picker-empty" type="button" onClick={() => inputRef.current?.click()}>
              <Icon name="upload" size={16} /><span>模板库还是空的 · 点击上传常用模板</span>
            </button>
          )}
        </div>
        <div className="picker-footer"><span>已选择 {pendingIds.length} 个模板</span><button className="drop-choice slot-confirm" type="button" disabled={busy || !pendingIds.length} onClick={addSelected}>{busy ? '正在添加…' : '添加所选模板'}</button></div>
      </div>
    </div>
  )
}

type SlotDragMode = 'new' | 'move' | 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'

const SLOT_HANDLES: { id: SlotDragMode; left: string; top: string; cursor: string }[] = [
  { id: 'nw', left: '0%', top: '0%', cursor: 'nwse-resize' },
  { id: 'n', left: '50%', top: '0%', cursor: 'ns-resize' },
  { id: 'ne', left: '100%', top: '0%', cursor: 'nesw-resize' },
  { id: 'e', left: '100%', top: '50%', cursor: 'ew-resize' },
  { id: 'se', left: '100%', top: '100%', cursor: 'nwse-resize' },
  { id: 's', left: '50%', top: '100%', cursor: 'ns-resize' },
  { id: 'sw', left: '0%', top: '100%', cursor: 'nesw-resize' },
  { id: 'w', left: '0%', top: '50%', cursor: 'ew-resize' },
]

const clamp01 = (value: number) => Math.min(1, Math.max(0, value))

function SlotEditorModal({
  imageUrl,
  imageName,
  initial,
  action,
  onConfirm,
  onClose,
}: {
  imageUrl: string
  imageName: string
  initial: SlotRect | null
  action: 'clear' | 'place'
  onConfirm: (rect: SlotRect) => void
  onClose: () => void
}) {
  const [rect, setRect] = useState<SlotRect | null>(initial)
  const stageRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ mode: SlotDragMode; start: { x: number; y: number }; origin: SlotRect } | null>(null)

  const toNorm = (event: React.PointerEvent) => {
    const box = stageRef.current?.getBoundingClientRect()
    if (!box || box.width === 0 || box.height === 0) return null
    return {
      x: clamp01((event.clientX - box.left) / box.width),
      y: clamp01((event.clientY - box.top) / box.height),
    }
  }
  const beginDrag = (mode: SlotDragMode, event: React.PointerEvent) => {
    const point = toNorm(event)
    if (!point) return
    event.preventDefault()
    stageRef.current?.setPointerCapture(event.pointerId)
    dragRef.current = { mode, start: point, origin: rect ?? { x: point.x, y: point.y, w: 0, h: 0 } }
    if (mode === 'new') setRect({ x: point.x, y: point.y, w: 0, h: 0 })
  }
  const handleDown = (event: React.PointerEvent) => {
    const point = toNorm(event)
    if (!point) return
    const inside = rect !== null && point.x >= rect.x && point.x <= rect.x + rect.w && point.y >= rect.y && point.y <= rect.y + rect.h
    beginDrag(inside ? 'move' : 'new', event)
  }
  const handleMove = (event: React.PointerEvent) => {
    const drag = dragRef.current
    if (!drag) return
    const point = toNorm(event)
    if (!point) return
    const { mode, start, origin } = drag
    if (mode === 'new') {
      setRect({ x: Math.min(start.x, point.x), y: Math.min(start.y, point.y), w: Math.abs(point.x - start.x), h: Math.abs(point.y - start.y) })
      return
    }
    if (mode === 'move') {
      const w = Math.min(origin.w, 1)
      const h = Math.min(origin.h, 1)
      setRect({ x: clamp01(Math.min(origin.x + point.x - start.x, 1 - w)), y: clamp01(Math.min(origin.y + point.y - start.y, 1 - h)), w, h })
      return
    }
    let x0 = origin.x
    let y0 = origin.y
    let x1 = origin.x + origin.w
    let y1 = origin.y + origin.h
    if (mode.includes('w')) x0 = point.x
    if (mode.includes('e')) x1 = point.x
    if (mode.includes('n')) y0 = point.y
    if (mode.includes('s')) y1 = point.y
    if (x1 - x0 < 0.02) { if (mode.includes('w')) x0 = x1 - 0.02; else x1 = x0 + 0.02 }
    if (y1 - y0 < 0.02) { if (mode.includes('n')) y0 = y1 - 0.02; else y1 = y0 + 0.02 }
    x0 = clamp01(x0); x1 = clamp01(x1); y0 = clamp01(y0); y1 = clamp01(y1)
    if (x1 - x0 < 0.02) x1 = Math.min(1, x0 + 0.02)
    if (y1 - y0 < 0.02) y1 = Math.min(1, y0 + 0.02)
    setRect({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 })
  }
  const handleUp = () => {
    const drag = dragRef.current
    dragRef.current = null
    if (drag?.mode === 'new') setRect((current) => (current && (current.w < 0.02 || current.h < 0.02) ? null : current))
  }
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
      event.preventDefault()
      const step = event.shiftKey ? 0.002 : 0.01
      setRect((current) => {
        if (!current) return current
        const { w, h } = current
        let { x, y } = current
        if (event.key === 'ArrowLeft') x = clamp01(Math.min(x - step, 1 - w))
        if (event.key === 'ArrowRight') x = clamp01(Math.min(x + step, 1 - w))
        if (event.key === 'ArrowUp') y = clamp01(Math.min(y - step, 1 - h))
        if (event.key === 'ArrowDown') y = clamp01(Math.min(y + step, 1 - h))
        return { x, y, w, h }
      })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  const usable = rect !== null && rect.w >= 0.02 && rect.h >= 0.02
  return (
    <div className="lightbox slot-editor" role="dialog" aria-modal="true" aria-label="手动框选商品区域" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div className="lightbox-panel picker-panel">
        <div className="lightbox-bar">
          <div>
            <span className="section-label">MANUAL SLOT</span>
            <strong>框选商品图片区 · {imageName}</strong>
          </div>
          <button className="lightbox-close" type="button" onClick={onClose} aria-label="关闭框选">
            <Icon name="close" size={19} />
          </button>
        </div>
        <div className="slot-editor-stage">
          <div
            ref={stageRef}
            className="slot-stage"
            onPointerDown={handleDown}
            onPointerMove={handleMove}
            onPointerUp={handleUp}
            onPointerCancel={handleUp}
          >
            <img src={imageUrl} alt="模板框选预览" draggable={false} />
            {rect && (
              <span
                className="slot-rect"
                style={{ left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.w * 100}%`, height: `${rect.h * 100}%` }}
                onPointerDown={(event) => { event.stopPropagation(); beginDrag('move', event) }}
              >
                {SLOT_HANDLES.map((handle) => (
                  <span
                    key={handle.id}
                    className="slot-handle"
                    style={{ left: handle.left, top: handle.top, cursor: handle.cursor }}
                    onPointerDown={(event) => { event.stopPropagation(); beginDrag(handle.id, event) }}
                  />
                ))}
              </span>
            )}
          </div>
        </div>
        <div className="slot-editor-actions">
          <span>{usable && rect
            ? `已框选 ${Math.round(rect.w * 100)}% × ${Math.round(rect.h * 100)}% · 框内拖动移动 · 拖手柄缩放 · 方向键微调 · ${action === 'place' ? '仅在框内放置商品图' : '仅精确清除框内区域'}`
            : '在空白处拖拽画框；画好后可拖动框内移动、拖角点/边手柄缩放'}</span>
          <div className="picker-actions">
            <button className="library-upload" type="button" onClick={onClose}>取消</button>
            <button className="library-upload slot-confirm" type="button" disabled={!usable} onClick={() => rect && onConfirm(rect)}>使用此区域</button>
          </div>
        </div>
      </div>
    </div>
  )
}

function beijingDay() {
  return dayIdentity(new Date().toISOString()).key
}

function FilenameExample({ username, size, total, productName }: {
  username: string | null; size: string; total: number; productName: string | null
}) {
  const [day, setDay] = useState(beijingDay)
  useEffect(() => {
    const refresh = () => setDay(beijingDay())
    const nextMidnight = Date.parse(day + 'T00:00:00+08:00') + 86_400_000
    const timer = window.setTimeout(refresh, Math.max(0, nextMidnight - Date.now()))
    document.addEventListener('visibilitychange', refresh)
    return () => { window.clearTimeout(timer); document.removeEventListener('visibilitychange', refresh) }
  }, [day])
  return <p className="filename-example">首张文件名示例 <code>{firstOutputFilename(day, username, size, total, productName)}</code></p>
}

// A new window can inherit a copy of its opener's sessionStorage. Only a reload
// of the existing document should inherit that tab's confirmed identity.
const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
if (navigation && navigation.type !== 'reload') setConfirmedTabUser(null)

function App() {
  const [session, setSession] = useState<Session>()
  const [notice, setNotice] = useState('')
  const username = useRef<string | undefined>(undefined)
  const revision = useRef(0)

  function applySession(next: Session, message = '') {
    revision.current++
    setConfirmedTabUser(next.account?.username ?? null)
    if (username.current !== next.account?.username) {
      setWorkspaceActive(!!next.account)
      clearArchiveQueries(true)
      clearCachedGallery()
      void clearDesktopGrants()
    }
    username.current = next.account?.username
    setSession(next)
    setNotice(message)
  }

  function changeSession(next: Session, message?: string) {
    applySession(next, message)
    try { localStorage.setItem(sessionChange, String(Date.now())) } catch { /* Recheck when visible. */ }
  }

  useEffect(() => {
    let disposed = false
    setWorkspaceActive(false)
    const check = async (initial = false) => {
      const version = ++revision.current
      try {
        const data = await accountRequest('session')
        if (disposed || version !== revision.current) return
        const confirmed = initial ? getConfirmedTabUser() : username.current
        if (data.account && confirmed === data.account.username) {
          applySession(data)
          return
        }
        // A cookie belongs to the browser. It cannot confirm a choice in this tab.
        const chooser = { account: null, remembered_accounts: data.remembered_accounts }
        if (confirmed) {
          applySession(chooser, data.account ? '当前浏览器已切换账号，请重新选择要进入的账号' : expiredMessage)
        } else {
          setConfirmedTabUser(null)
          setSession(chooser)
        }
      } catch {
        if (!disposed && version === revision.current && !username.current) {
          applySession({ account: null }, '暂时无法确认登录状态，请检查网络后重试')
        }
      }
    }
    // Skip React StrictMode's discarded first effect without sending a second GET.
    queueMicrotask(() => { if (!disposed) void check(true) })
    const storage = (event: StorageEvent) => { if (event.key === sessionChange) void check() }
    const visible = () => { if (document.visibilityState === 'visible') void check() }
    const restored = (event: PageTransitionEvent) => { if (event.persisted) void check() }
    const expired = (event: Event) => {
      applySession({ account: null }, (event as CustomEvent).detail || expiredMessage)
      void check()
    }
    window.addEventListener(authExpired, expired)
    window.addEventListener('storage', storage)
    window.addEventListener('pageshow', restored)
    document.addEventListener('visibilitychange', visible)
    return () => {
      disposed = true
      setWorkspaceActive(false)
      window.removeEventListener(authExpired, expired)
      window.removeEventListener('storage', storage)
      window.removeEventListener('pageshow', restored)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [])

  if (!session) return <SessionLoading />
  if (!session.account) return <LoginScreen notice={notice} onSuccess={changeSession}
    rememberedAccounts={session.remembered_accounts ?? []}
    onUpdateRemembered={(accounts, message) => changeSession({ account: null, remembered_accounts: accounts }, message)} />
  return <WorkbenchApp key={session.account.username} account={session.account} session={session} onChange={changeSession} />
}

function WorkbenchApp({ account, session, onChange }: {
  account: Account; session: Session; onChange: (session: Session, notice?: string) => void
}) {
  const [products, setProducts] = useState<Asset[]>([])
  const [productChecking, setProductChecking] = useState(false)
  const [productNotice, setProductNotice] = useState('')
  const [templateAssets, setTemplateAssets] = useState<Asset[]>([])
  const template = templateAssets[0] || null
  const [mode, setMode] = useState<Mode>('auto')
  const [size, setSize] = useState('1080x1920')
  const [preserveLogo, setPreserveLogo] = useState(true)
  const [resultUrl, setResultUrl] = useState<string | null>(null)
  const [singleResult, setSingleResult] = useState<BatchImage | null>(null)
  const [resultBatchId, setResultBatchId] = useState<string | null>(null)
  const [archiveOpen, setArchiveOpen] = useState(() => window.location.hash === '#space-station')
  const archiveEntry = useRef<HTMLButtonElement>(null)
  const [namingOpen, setNamingOpen] = useState<boolean | null>(() => window.location.hash === '#naming-tool' ? true : null)
  const namingEntry = useRef<HTMLButtonElement>(null)
  const [accountOpen, setAccountOpen] = useState(false)
  const [converterOpen, setConverterOpen] = useState(() => window.location.hash === '#photo-converter')
  const converterEntry = useRef<HTMLButtonElement>(null)
  const converterCritical = useRef(false)
  const closeConverter = () => {
    if (window.location.hash === '#photo-converter') history.replaceState(null, '', location.pathname + location.search)
    setConverterOpen(false)
    requestAnimationFrame(() => converterEntry.current?.focus())
  }
  const [studioOpen, setStudioOpen] = useState<boolean | null>(() =>
    typeof window !== 'undefined' && window.location.hash === '#template-studio' ? true : null)
  const studioEntry = useRef<HTMLButtonElement>(null)
  const pendingStudioNotice = useRef('')
  useEffect(() => {
    const syncHash = () => {
      if (converterCritical.current && location.hash !== '#photo-converter') {
        history.replaceState(null, '', '#photo-converter')
        return
      }
      setConverterOpen(location.hash === '#photo-converter')
      setStudioOpen(current => window.location.hash === '#template-studio' ? true : current === null ? null : false)
      setArchiveOpen(window.location.hash === '#space-station')
      setNamingOpen(current => window.location.hash === '#naming-tool' ? true : current === null ? null : false)
    }
    window.addEventListener('hashchange', syncHash)
    return () => window.removeEventListener('hashchange', syncHash)
  }, [])
  const closeArchive = () => {
    setArchiveOpen(false)
    if (window.location.hash === '#space-station') {
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
    }
    requestAnimationFrame(() => archiveEntry.current?.focus({ preventScroll: true }))
  }
  const closeStudio = () => {
    setStudioOpen(false)
    if (window.location.hash === '#template-studio') {
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
    }
  }
  const closeNaming = () => {
    setNamingOpen(false)
    if (window.location.hash === '#naming-tool') {
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
    }
  }
  useEffect(() => {
    if (namingOpen === false && !window.location.hash) namingEntry.current?.focus({ preventScroll: true })
  }, [namingOpen])
  const [resultAction, setResultAction] = useState('')
  const [resultNotice, setResultNotice] = useState('')
  const [batchImages, setBatchImages] = useState<BatchImage[]>([])
  const [resultPage, setResultPage] = useState(0)
  const [batchSkipped, setBatchSkipped] = useState<BatchSkipped[]>([])
  const [batchProgress, setBatchProgress] = useState<BatchProgress | null>(null)
  const [templatePreviews, setTemplatePreviews] = useState<TemplatePreview[]>([])
  const [submissionProgress, setSubmissionProgress] = useState<SubmissionProgress | null>(null)
  const [selectedBatchIds, setSelectedBatchIds] = useState<string[]>([])
  const [batchDownloadUrl, setBatchDownloadUrl] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  useEffect(() => { if (!loading) return startArchiveSync() }, [loading])
  const [cancelling, setCancelling] = useState(false)
  const [taskCancelled, setTaskCancelled] = useState(false)
  const activeTaskRef = useRef<CompositionTask | null>(null)
  const taskPollRef = useRef<AbortController | null>(null)
  const [recentTask, setRecentTask] = useState(() => loadRecentComposition(account.username))
  const [connectionNotice, setConnectionNotice] = useState('')
  const [uploadRecoveryNotice, setUploadRecoveryNotice] = useState('')
  const [exportState, setExportState] = useState<ExportState | null>(null)
  const [exportConnection, setExportConnection] = useState('')
  const exportRef = useRef<RecentExport | null>(loadRecentExport(account.username))
  const exportPollRef = useRef<AbortController | null>(null)
  const [error, setError] = useState('')
  const [lastMode, setLastMode] = useState<Mode | null>(null)
  const [lastSize, setLastSize] = useState<string | null>(null)
  const [demoAvailable, setDemoAvailable] = useState(false)
  const [lightbox, setLightbox] = useState<LightboxImage | null>(null)
  useEffect(() => {
    void warmArchiveHistory()
  }, [])
  const [templates, setTemplates] = useState<TemplateRecord[]>([])
  const [libraryLoading, setLibraryLoading] = useState(true)
  const [libraryBusy, setLibraryBusy] = useState(false)
  const [libraryNotice, setLibraryNotice] = useState('')
  const [pickerOpen, setPickerOpen] = useState(false)
  const [manualSlot, setManualSlot] = useState<SlotRect | null>(null)
  const [slotEditorOpen, setSlotEditorOpen] = useState(false)
  const [resultSavedName, setResultSavedName] = useState<string | null>(null)
  const productSelectionRef = useRef<ProductSelection | null>(null)
  if (!productSelectionRef.current) productSelectionRef.current = new ProductSelection()
  const productSelection = productSelectionRef.current
  const mountedRef = useRef(true)
  const productsRef = useRef<Asset[]>([])
  const templateRef = useRef<Asset[]>([])
  const resultRef = useRef<string | null>(null)
  const noticeTimerRef = useRef<number | null>(null)

  useEffect(() => { templateRef.current = templateAssets }, [templateAssets])
  useEffect(() => { resultRef.current = resultUrl }, [resultUrl])
  const flashNotice = (message: string) => {
    setLibraryNotice(message)
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = window.setTimeout(() => setLibraryNotice(''), 3600)
  }
  useEffect(() => {
    if (studioOpen !== false) return
    studioEntry.current?.focus({ preventScroll: true })
    if (pendingStudioNotice.current) {
      flashNotice(pendingStudioNotice.current)
      pendingStudioNotice.current = ''
    }
  }, [studioOpen])
  const templateRetryRef = useRef<number | undefined>(undefined)
  const loadTemplates = async (force = false, attempt = 0): Promise<boolean> => {
    window.clearTimeout(templateRetryRef.current)
    try {
      const response = await apiFetch(`/api/templates${force ? '?refresh=true' : ''}`, { signal: AbortSignal.timeout(20_000) })
      if (!response.ok) {
        let message = '模板库读取失败'
        try { const payload = await response.json(); message = payload.detail || message } catch { /* response may not be JSON */ }
        if (response.status === 503 && attempt < 3) {
          flashNotice('模板目录正在同步，稍后自动重试')
          templateRetryRef.current = window.setTimeout(() => { void loadTemplates(false, attempt + 1) }, 3000)
          return false
        }
        throw new Error(message)
      }
      const payload = await response.json() as { templates?: TemplateRecord[]; stale?: boolean }
      setTemplates(payload.templates || [])
      setError('')
      if (payload.stale) flashNotice('已显示上次成功加载的模板，可稍后点击刷新更新')
      return true
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '模板库读取失败')
      return false
    } finally {
      setLibraryLoading(false)
    }
  }
  useEffect(() => { void loadTemplates(); return () => window.clearTimeout(templateRetryRef.current) }, [])
  useEffect(() => {
    if (namingOpen || accountOpen || (!lightbox && !pickerOpen && !slotEditorOpen && !archiveOpen && !converterOpen && !studioOpen)) return
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (!converterOpen && !archiveOpen && event.key === 'Escape') {
        if (lightbox) setLightbox(null)
        else if (slotEditorOpen) setSlotEditorOpen(false)
        else if (pickerOpen) setPickerOpen(false)
      }
    }
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.body.style.overflow = previousOverflow
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [lightbox, pickerOpen, slotEditorOpen, archiveOpen, converterOpen, studioOpen, accountOpen, namingOpen])
  useEffect(() => {
    apiFetch('/api/demo-available')
      .then((response) => response.ok ? response.json() : { available: false })
      .then((payload: { available: boolean }) => setDemoAvailable(payload.available))
      .catch(() => setDemoAvailable(false))
  }, [])
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      taskPollRef.current?.abort()
      exportPollRef.current?.abort()
      activeTaskRef.current?.dispose()
      productSelectionRef.current?.clear()
      productsRef.current.forEach(releaseAsset)
      templateRef.current.forEach(releaseAsset)
      if (resultRef.current) URL.revokeObjectURL(resultRef.current)
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current)
    }
  }, [])

  const resetResult = () => {
    setTaskCancelled(false)
    setResultUrl((previous) => { if (previous) URL.revokeObjectURL(previous); return null })
    setBatchImages([])
    setResultPage(0)
    setSingleResult(null)
    setResultBatchId(null)
    setResultNotice('')
    setBatchSkipped([])
    setBatchProgress(null)
    setTemplatePreviews([])
    setSelectedBatchIds([])
    setBatchDownloadUrl(null)
    setLightbox(null)
    setLastSize(null)
    setResultSavedName(null)
    setExportState(null)
    setExportConnection('')
    if (!exportPollRef.current && exportRef.current) {
      forgetRecentExport(exportRef.current.ticket, account.username)
      exportRef.current = null
    }
  }
  const appendProducts = async (files: File[], replace = false) => {
    if (loading || !files.length) return
    // Check a replacement independently so a failed decode cannot destroy a usable queue.
    const selection = replace ? new ProductSelection() : productSelection
    const version = productSelection.version
    const active = () => mountedRef.current && productSelectionRef.current === productSelection && productSelection.version === version
    setError('')
    setProductChecking(true)
    try {
      const result = await selection.append(files, (checked, total) => {
        if (active()) setProductNotice(`正在检查重复图片 ${checked} / ${total}…`)
      })
      if (!active() || result.cancelled) return
      if (result.added.length) {
        const added = result.added.map(makeAsset)
        if (replace) {
          productSelection.clear()
          productSelectionRef.current = selection
          productsRef.current.forEach(releaseAsset)
        }
        const next = replace ? added : [...productsRef.current, ...added]
        productsRef.current = next
        setProducts(next)
        resetResult()
      }
      setProductNotice(`本次新增 ${result.added.length} 张${result.duplicates ? `，已自动去除 ${result.duplicates} 张重复图片` : ''}；现有 ${productsRef.current.length} 张商品图${result.failed.length ? `。${result.failed.length} 张图片读取失败或超过像素限制，未添加` : ''}`)
      return result
    } catch {
      if (active()) setError('商品图检查失败，请重新选择图片')
    } finally {
      if (mountedRef.current && productSelectionRef.current === selection) setProductChecking(selection.pending > 0)
      else if (active()) setProductChecking(productSelection.pending > 0)
    }
  }
  const replaceTemplates = (files: File[]) => {
    const next = files.map(makeAsset)
    templateRef.current.forEach(releaseAsset)
    templateRef.current = next
    setTemplateAssets(next)
    setManualSlot(null)
    setError('')
    resetResult()
  }
  const appendTemplates = (files: File[]) => {
    if (loading) return
    const added = files.map(makeAsset)
    const next = [...templateRef.current, ...added]
    templateRef.current = next
    setTemplateAssets(next)
    setManualSlot(null)
    setError('')
    resetResult()
  }
  const handleImportFromStudio = async (
    target: WorkbenchTarget, files: File[], strategy: WorkbenchMergeStrategy,
  ): Promise<StudioWorkbenchImportResult> => {
    if (loading || productChecking || productSelection.pending) throw new Error('主页面正在执行合成任务，暂不可导入')
    if (!files.length) throw new Error('没有可导入的成品')
    const replace = strategy === 'replace'
    const current = target === 'products' ? productsRef.current.length : templateRef.current.length
    const result = { target, strategy, requested: files.length, added: files.length, duplicates: 0, failed: 0,
      total: (replace ? 0 : current) + files.length, modeSwitched: false }
    if (target === 'products') {
      if ((replace ? 0 : current) + files.length > 1000) throw new Error('主页面该队列最多 1000 张，请减少勾选或选择替换')
      const checked = await appendProducts(files, replace)
      if (!checked) throw new Error('商品图检查中断，请重新导入')
      if (!checked.added.length && checked.failed.length === files.length) throw new Error('商品图全部读取失败或超过像素限制，已保留原队列')
      if (mode === 'template_replace') chooseMode('auto')
      return { ...result, added: checked.added.length, duplicates: checked.duplicates, failed: checked.failed.length,
        total: productsRef.current.length, modeSwitched: mode === 'template_replace' }
    }
    if (replace) {
      if (files.length > 1000) throw new Error('主页面该队列最多 1000 张，请减少勾选或选择替换')
      replaceTemplates(files)
      pendingStudioNotice.current = `已从模板工坊替换导入 ${files.length} 张模板图，本次待合成共 ${files.length} 张`
      flashNotice(pendingStudioNotice.current)
      return { ...result, added: files.length, duplicates: 0, total: files.length }
    }
    const existingHashes = new Set(await Promise.all(templateRef.current.map(asset => fingerprint(asset.file))))
    const fresh: File[] = []
    let duplicates = 0
    for (const file of files) {
      const hash = await fingerprint(file)
      if (existingHashes.has(hash)) {
        duplicates += 1
        continue
      }
      fresh.push(file)
    }
    const nextTotal = templateRef.current.length + fresh.length
    if (nextTotal > 1000) throw new Error('主页面该队列最多 1000 张，请减少勾选或选择替换')
    if (fresh.length) appendTemplates(fresh)
    pendingStudioNotice.current = fresh.length
      ? `已从模板工坊导入 ${fresh.length} 张模板图${duplicates ? `（已自动去重 ${duplicates} 张）` : ''}，本次待合成共 ${nextTotal} 张`
      : `所选 ${duplicates} 张模板图已在待合成列表中，未重复添加（共 ${nextTotal} 张）`
    flashNotice(pendingStudioNotice.current)
    return { ...result, added: fresh.length, duplicates, total: nextTotal }
  }
  const removeTemplate = (index: number) => {
    releaseAsset(templateAssets[index])
    setTemplateAssets(templateAssets.filter((_, i) => i !== index))
    setManualSlot(null)
    resetResult()
  }
  const setTemplateMode = (url: string, templateMode: TemplateMode) => {
    setTemplateAssets((current) => current.map((asset) => asset.url === url ? { ...asset, templateMode } : asset))
    resetResult()
  }
  const clearProducts = () => { productSelection.clear(); productsRef.current.forEach(releaseAsset); productsRef.current = []; setProducts([]); setProductChecking(false); setProductNotice(''); resetResult() }
  const clearTemplate = () => { templateAssets.forEach(releaseAsset); setTemplateAssets([]); setManualSlot(null); resetResult() }
  const chooseMode = (nextMode: Mode) => {
    if (nextMode !== mode) setManualSlot(null)
    setMode(nextMode)
    setError('')
    resetResult()
  }

  const uploadTemplates = async (files: File[]) => {
    setLibraryBusy(true)
    setError('')
    try {
      for (const file of files) {
        const body = new FormData()
        body.append('template', file)
        body.append('name', file.name.replace(/\.[^.]+$/, '') || '未命名模板')
        body.append('source', 'upload')
        const response = await apiFetch('/api/templates', { method: 'POST', body })
        if (!response.ok) {
          let message = '模板保存失败'
          try { const payload = await response.json(); message = payload.detail || message } catch { /* response may not be JSON */ }
          throw new Error(message)
        }
      }
      await loadTemplates()
      flashNotice(files.length > 1 ? `已上传 ${files.length} 个模板` : `已上传模板“${files[0].name.replace(/\.[^.]+$/, '')}”`)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '模板保存失败')
    } finally {
      setLibraryBusy(false)
    }
  }

  const pickFromLibrary = async (items: TemplateRecord[]): Promise<boolean> => {
    const existing = new Set(templateAssets.map((asset) => asset.libraryId).filter(Boolean))
    const fresh = items.filter((item) => !existing.has(item.id))
    if (!fresh.length) return true
    setLibraryBusy(true)
    setError('')
    try {
      const files = await Promise.all(fresh.map(async (item) => {
        const response = await apiFetch(item.url)
        if (!response.ok) throw new Error(`模板“${item.name}”读取失败`)
        const blob = await response.blob()
        const suffix = blob.type === 'image/png' ? '.png' : blob.type === 'image/webp' ? '.webp' : '.jpg'
        return new File([blob], `${item.name}${suffix}`, { type: blob.type || 'image/jpeg' })
      }))
      setTemplateAssets((current) => [...current, ...files.map((file, index) => ({ ...makeAsset(file), libraryId: fresh[index].id }))])
      setManualSlot(null)
      resetResult()
      flashNotice(`已按选择顺序添加 ${fresh.length} 个模板`)
      return true
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '模板读取失败')
      return false
    } finally {
      setLibraryBusy(false)
    }
  }

  const deleteLibraryTemplate = async (item: TemplateRecord) => {
    if (!window.confirm(`确定从模板库删除“${item.name}”吗？`)) return
    setLibraryBusy(true)
    setError('')
    try {
      const response = await apiFetch(`/api/templates/${item.id}`, { method: 'DELETE' })
      if (!response.ok) throw new Error('模板删除失败')
      await loadTemplates()
      flashNotice(`已删除“${item.name}”`)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '模板删除失败')
    } finally {
      setLibraryBusy(false)
    }
  }

  const saveResultToLibrary = async () => {
    if (!resultUrl || resultSavedName) return
    const originalName = template?.file.name.replace(/\.[^.]+$/, '') || '模板'
    const defaultName = `${originalName}-空白模板`
    const requested = window.prompt('存入模板库 · 给模板起个名字', defaultName)
    if (requested === null) return
    const cleanName = requested.trim().slice(0, 80) || defaultName
    setLibraryBusy(true)
    setError('')
    try {
      const blobResponse = await apiFetch(resultUrl)
      if (!blobResponse.ok) throw new Error('结果图片已过期或无法读取，请重新生成')
      const blob = await blobResponse.blob()
      if (!blob.size || (blob.type && !blob.type.startsWith('image/'))) throw new Error('结果图片格式无效，请重新生成')
      const body = new FormData()
      body.append('template', new File([blob], `${cleanName}.jpg`, { type: 'image/jpeg' }))
      body.append('name', cleanName)
      body.append('source', 'template_replace')
      const response = await apiFetch('/api/templates', { method: 'POST', body })
      if (!response.ok) throw new Error('生成模板保存失败')
      await loadTemplates()
      setResultSavedName(cleanName)
      flashNotice(`已存入模板库：${cleanName}`)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '生成模板保存失败')
    } finally {
      setLibraryBusy(false)
    }
  }

  const loadDemo = async () => {
    setError('')
    try {
      const [productResponse, templateResponse] = await Promise.all([
        apiFetch('/api/demo-assets/product'),
        apiFetch('/api/demo-assets/template'),
      ])
      if (!productResponse.ok || !templateResponse.ok) throw new Error('示例素材不可用')
      const [productBlob, templateBlob] = await Promise.all([productResponse.blob(), templateResponse.blob()])
      await appendProducts([new File([productBlob], '商品示例.png', { type: productBlob.type })], true)
      replaceTemplates([new File([templateBlob], '模板示例.jpg', { type: templateBlob.type })])
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '加载示例失败')
    }
  }

  const cancelComposition = () => {
    if (!activeTaskRef.current) return
    setCancelling(true)
    setError('')
    activeTaskRef.current.cancel()
  }

  const followComposition = async (saved: RecentComposition, controller: AbortController, recovering = false) => {
    const signal = controller.signal
    if (recovering) {
      // Idempotent: if the final upload acknowledgement was lost, finish it;
      // never infer that missing browser files were successfully transferred.
      const reconnected = await followTask(() => apiFetch(`/api/batches/${saved.id}/reconnect`, {
        method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      }).then(response => taskResponse<{ ready_to_start: boolean }>(response)), () => true, () => {}, setConnectionNotice, signal)
      if (reconnected.ready_to_start) await followTask(() => apiFetch(`/api/batches/${saved.id}/start`, {
        method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      }).then(taskResponse), () => true, () => {}, setConnectionNotice, signal)
    }
    const status = await followTask<CompositionStatus>(async () => {
      const response = await apiFetch(`/api/batches/${saved.id}/status?summary=true`, { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) })
      const next = await taskResponse<CompositionStatus>(response)
      if (!['uploading', 'queued', 'processing', 'cancelling', 'cancelled', 'done', 'failed'].includes(next.status)) throw new TaskRequestError(502, '任务状态异常')
      return next
    }, next => ['done', 'failed', 'cancelled'].includes(next.status), next => {
      setBatchProgress({ done: next.done, total: next.total, status: next.status, templateIndex: next.current_template_index,
        batchId: saved.id, templateDone: next.template_done, stoppedTemplates: next.stopped_templates, stoppedCount: next.stopped_count,
        templateCount: next.template_count, templateName: next.current_template_name, phase: next.phase })
      if (next.previews) setTemplatePreviews(next.previews)
      if (recovering) {
        const incomplete = next.upload_complete === false && !['done', 'failed', 'cancelled'].includes(next.status)
        setUploadRecoveryNotice(incomplete ? '上次上传尚未完成。若原上传页面仍打开，请等待它继续；若已关闭，可取消任务保留已完成图片，再重新选择素材上传。' : '')
        setSubmissionProgress(incomplete ? { stage: 'uploading', loaded: 0, total: null } : null)
      }
    }, setConnectionNotice, signal)
    const images = status.images || []
    const completedTask = { ...saved, finished: true }
    saveRecentComposition(completedTask, account.username)
    setRecentTask(completedTask)
    setResultBatchId(saved.id)
    setLastMode(status.mode || saved.mode)
    setLastSize(status.size || saved.size)
    setBatchSkipped(status.skipped || [])
    const batch = status.total > 1
    if (batch) {
      setBatchImages(images)
      setSelectedBatchIds(images.map(image => image.id))
      setBatchDownloadUrl(status.download_url || null)
    } else if (images.length) {
      // The original URL is already a protected, full-quality JPEG. No extra
      // fetch/blob copy is necessary to restore the preview after a refresh.
      setResultUrl(images[0].url)
      setSingleResult(images[0])
    }
    if (status.status === 'cancelled') {
      setTaskCancelled(true)
      setError(activeTaskRef.current?.uploadFailure || '')
      setResultNotice(images.length ? `任务已停止，已保留完成的 ${images.length} 张图片，可以重新选择图片合成。` : '任务已停止，可以重新选择图片合成。')
    } else if (status.status === 'failed' || !images.length) {
      setError(status.error || '没有图片合成成功，请检查模板与商品图')
      if (images.length) setResultNotice(`已保留完成的 ${images.length} 张图片，可以查看和下载。`)
    } else if (status.stopped_count) {
      setResultNotice(`已停止 ${status.stopped_templates?.length} 个模板，跳过 ${status.stopped_count} 张。已保留 ${images.length} 张成品。`)
    } else if (recovering) setResultNotice(`已恢复上次合成的 ${images.length} 张图片。`)
  }

  const finishFollowing = (controller: AbortController) => {
    if (!mountedRef.current || taskPollRef.current !== controller) return
    activeTaskRef.current?.dispose()
    activeTaskRef.current = null
    taskPollRef.current = null
    setCancelling(false)
    setSubmissionProgress(null)
    setBatchProgress(null)
    setConnectionNotice('')
    setUploadRecoveryNotice('')
    setLoading(false)
  }

  const recoveryError = (cause: unknown, saved?: RecentComposition) => {
    if (cause instanceof TaskRequestError && [404, 410].includes(cause.status) && saved) {
      forgetRecentComposition(saved.id, account.username)
      setRecentTask(null)
      setError('上次任务已过期，或当前浏览器已无法访问该任务。')
    } else setError(cause instanceof Error ? cause.message : '读取任务失败，可点击恢复上次合成重试')
  }

  const restoreComposition = async (saved: RecentComposition) => {
    if (activeTaskRef.current) return
    resetResult()
    setLoading(true)
    setError('')
    setMode(saved.mode)
    setBatchProgress({ done: 0, total: saved.total, status: 'queued' })
    const controller = new AbortController()
    taskPollRef.current = controller
    const task = new CompositionTask(message => {
      if (activeTaskRef.current === task) { setError(message); setCancelling(false) }
    }, { batch_id: saved.id, total: saved.total, status_url: `/api/batches/${saved.id}/status` })
    activeTaskRef.current = task
    try { await followComposition(saved, controller, true) }
    catch (cause) { if (!controller.signal.aborted && mountedRef.current) recoveryError(cause, saved) }
    finally { finishFollowing(controller) }
  }

  useEffect(() => {
    // The timeout makes StrictMode's mount/unmount probe side-effect free.
    const timer = window.setTimeout(() => {
      const saved = autoRestoreComposition(account.username)
      if (saved && !activeTaskRef.current) void restoreComposition(saved)
      const pending = loadRecentExport(account.username)
      if (pending) void runExport(pending)
    }, 0)
    return () => window.clearTimeout(timer)
  }, [])

  const templateOnly = mode === 'template_replace'
  const usableProducts = useMemo(() => products.filter(isCompositionImage), [products])
  const invalidTemplate = templateAssets.some(asset => !isCompositionImage(asset))
  const outputCount = templateAssets.length * (templateOnly ? 1 : usableProducts.length)
  const blockedReason = composeBlocker({
    templateOnly, templateCount: templateAssets.length, invalidTemplate, productCount: products.length,
    usableProductCount: usableProducts.length, checkingProducts: productChecking, composing: loading, libraryBusy, resultAction,
  })
  let composeLabel = outputCount > 1 ? `批量合成 ${outputCount} 张` : '合成海报'
  if (templateOnly) composeLabel = outputCount ? `生成 ${outputCount} 张空白模板` : '生成空白模板'
  const compose = async () => {
    if (blockedReason) return
    resetResult()
    setLoading(true)
    setCancelling(false)
    setError('')
    setSubmissionProgress({ stage: 'uploading', loaded: 0, total: null })
    const controller = new AbortController()
    taskPollRef.current = controller
    let saved: RecentComposition | undefined
    try {
      const body = new FormData()
      if (!templateOnly) usableProducts.forEach((asset) => body.append('products', asset.file))
      templateAssets.forEach((asset) => body.append('templates', asset.file))
      if (mode === 'auto') body.append('template_modes', JSON.stringify(templateAssets.map((asset) => asset.templateMode || 'auto')))
      body.append('mode', mode)
      body.append('size', size)
      body.append('outline', '0.78')
      body.append('preserve_logo_pill', String(preserveLogo))
      body.append('quality', '100')
      if ((mode === 'template_replace' || mode === 'cutout') && templateAssets.length === 1 && manualSlot) {
        body.append('slot', `${manualSlot.x.toFixed(4)},${manualSlot.y.toFixed(4)},${manualSlot.w.toFixed(4)},${manualSlot.h.toFixed(4)}`)
      }
      // A one-image task also uses the asynchronous API so its processing stage
      // is real server progress, while keeping the single-result preview.
      const task = new CompositionTask((message) => { if (activeTaskRef.current !== task) return; setError(message); setCancelling(false) })
      activeTaskRef.current = task
      const payload = await task.beginProgressive(body, setSubmissionProgress)
      if (controller.signal.aborted || !mountedRef.current) { task.dispose(); return }
      saved = { id: payload.batch_id, total: payload.total, mode, size }
      if (payload.total > 0) { saveRecentComposition(saved, account.username); setRecentTask(saved) }
      setBatchProgress({ done: 0, total: payload.total, status: 'uploading' })
      await followComposition(saved, controller)
    } catch (cause) {
      if (!controller.signal.aborted && mountedRef.current) recoveryError(cause, saved)
    } finally {
      finishFollowing(controller)
    }
  }

  const hasBatch = batchImages.length > 0
  const resultPageSize = 60
  const resultPageCount = Math.max(1, Math.ceil(batchImages.length / resultPageSize))
  const visibleResultPage = Math.min(resultPage, resultPageCount - 1)
  const visibleBatchImages = batchImages.slice(visibleResultPage * resultPageSize, (visibleResultPage + 1) * resultPageSize)
  const selectedBatchSet = new Set(selectedBatchIds)
  const displaySize = lastSize || size
  const [displayWidth, displayHeight] = displaySize.split('x').map(Number)
  const isLandscape = displayWidth > displayHeight
  const allBatchSelected = hasBatch && selectedBatchIds.length === batchImages.length
  const selectedDownloadUrl = batchDownloadUrl && selectedBatchIds.length
    ? batchDownloadUrl
    : null
  const selectAllBatch = () => setSelectedBatchIds(batchImages.map((image) => image.id))
  const clearBatchSelection = () => setSelectedBatchIds([])
  const toggleBatchSelection = (id: string) => {
    setSelectedBatchIds((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id])
  }

  const downloadResult = async (image: BatchImage) => {
    if (!resultBatchId || resultAction) return
    setResultAction(image.id)
    setResultNotice('')
    try {
      const response = await apiFetch(`/api/batches/${resultBatchId}/images/${image.id}/download`)
      await checkArchiveResponse(response, '下载失败，请重试')
      const record = response.headers.get('X-Composition-Record')
      if (record) updateArchiveRecords([JSON.parse(decodeURIComponent(record)) as ArchiveEntry])
      const url = URL.createObjectURL(await response.blob())
      const link = document.createElement('a')
      link.href = url
      link.download = image.name
      link.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      setResultNotice('已存入合成记录')
    } catch (cause) {
      setResultNotice(cause instanceof Error ? cause.message : '下载失败，请重试')
    } finally {
      setResultAction('')
    }
  }

  const startZipDownload = (state: ExportState) => {
    if (!state.url || !/^\/api\/batches\/[a-f0-9]{12}\/downloads\/[a-f0-9]{32}$/.test(state.url)) return
    const link = document.createElement('a')
    link.href = state.url
    link.download = state.filename || 'food-composites.zip'
    link.click()
  }

  const runExport = async (job: RecentExport, retry = false) => {
    if (exportPollRef.current) return
    if (retry) job = { ...job, retryOf: job.attempt || job.ticket, attempt: crypto.randomUUID().replace(/-/g, '') }
    const controller = new AbortController()
    exportPollRef.current = controller
    exportRef.current = job
    saveRecentExport(job, account.username)
    setResultAction('zip')
    setResultNotice('')
    setExportConnection('')
    setExportState({ stage: 'queued', done: 0, total: job.ids?.length || 0, bytes_done: 0, bytes_total: 0 })
    const signal = controller.signal
    const acceptAttempt = (state: ExportState) => {
      if (state.attempt && /^[a-f0-9]{32}$/.test(state.attempt) && (state.attempt !== job.attempt || job.retryOf)) {
        job = { ...job, attempt: state.attempt, retryOf: undefined }
        exportRef.current = job
        saveRecentExport(job, account.username)
      }
    }
    try {
      // Both the download and each explicit retry have stable IDs. Replaying
      // a lost response never launches another ZIP/OSS attempt.
      await followTask(() => apiFetch(`/api/batches/${job.batch}/exports`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: job.ticket, ids: job.ids,
          retry: !!job.retryOf, attempt: job.attempt || job.ticket, retry_of: job.retryOf }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      }).then(response => taskResponse<ExportState>(response)), () => true, acceptAttempt, setExportConnection, signal)
      const ready = await followTask<ExportState>(async () => {
        const value = await taskResponse<ExportState>(await apiFetch(`/api/batches/${job.batch}/exports/${job.ticket}`, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        }))
        if (!['queued', 'preparing', 'packing', 'archiving', 'ready', 'failed'].includes(value.stage)) throw new TaskRequestError(502, '导出状态异常')
        return value
      }, state => ['ready', 'failed'].includes(state.stage), state => { acceptAttempt(state); setExportState(state) }, setExportConnection, signal)
      if (ready.stage === 'ready') {
        updateArchiveRecords(ready.items || [])
        forgetRecentExport(job.ticket, account.username)
        startZipDownload(ready)
        setResultNotice('已存入合成记录，已请求浏览器开始下载。')
      }
    } catch (cause) {
      if (!signal.aborted && mountedRef.current) {
        setExportState({ stage: 'failed', done: 0, total: 0, bytes_done: 0, bytes_total: 0,
          error: cause instanceof Error ? cause.message : '导出未完成，请重试' })
        if (cause instanceof TaskRequestError && [404, 410].includes(cause.status)) forgetRecentExport(job.ticket, account.username)
      }
    } finally {
      if (mountedRef.current && exportPollRef.current === controller) {
        exportPollRef.current = null
        setResultAction('')
      }
    }
  }

  const downloadResults = (_url: string, _name: string, ids?: string[]) => {
    if (resultAction || !resultBatchId) return
    void runExport({ batch: resultBatchId, ticket: crypto.randomUUID().replace(/-/g, ''), ...(ids ? { ids } : {}) })
  }

  const trashResult = async (image: BatchImage) => {
    if (!resultBatchId || resultAction) return
    setResultAction(image.id)
    setResultNotice('')
    try {
      const response = await apiFetch(`/api/batches/${resultBatchId}/images/${image.id}`, { method: 'DELETE' })
      await checkArchiveResponse(response, '移入回收站失败，请重试')
      const { item } = await response.json() as { item: ArchiveEntry }
      updateArchiveRecords([item])
      if (singleResult?.id === image.id) {
        setResultUrl((previous) => { if (previous) URL.revokeObjectURL(previous); return null })
        setSingleResult(null)
        setResultSavedName(null)
      } else {
        setBatchImages((current) => current.filter((item) => item.id !== image.id))
        setSelectedBatchIds((current) => current.filter((id) => id !== image.id))
      }
      setResultNotice('已移入回收站，可在合成空间站恢复')
    } catch (cause) {
      setResultNotice(cause instanceof Error ? cause.message : '移入回收站失败，请重试')
    } finally {
      setResultAction('')
    }
  }

  const moveSpot = (event: React.PointerEvent<HTMLElement>) => {
    if (event.pointerType !== 'mouse') return
    const el = event.currentTarget
    const rect = el.getBoundingClientRect()
    el.style.setProperty('--spot-x', `${Math.round(event.clientX - rect.left)}px`)
    el.style.setProperty('--spot-y', `${Math.round(event.clientY - rect.top)}px`)
  }

  return (
    <>
    <main className="app-shell" inert={!!studioOpen || archiveOpen || !!namingOpen || converterOpen}>
      <header className="topbar">
        <a className="brand" href="#workbench" aria-label="Frame Food 首页" onClick={(event) => {
          event.preventDefault()
          setStudioOpen(false); setArchiveOpen(false); setNamingOpen(false); setConverterOpen(false)
          if (window.location.hash) window.history.replaceState(null, '', window.location.pathname + window.location.search)
        }}>
          <span className="brand-mark"><Icon name="spark" size={16} /></span>
          <span>FRAME<span>/</span>FOOD</span>
        </a>
        <div className="topbar-right">
          <button ref={studioEntry} className="toolbar-button studio-entry" type="button" onClick={() => {
            setStudioOpen(true)
            window.location.hash = 'template-studio'
          }}>模板工坊</button>
          <button className="toolbar-button" type="button" ref={namingEntry} onClick={() => {
            setNamingOpen(true)
            window.location.hash = 'naming-tool'
          }}>命名器</button>
          <button className="toolbar-button" type="button" ref={converterEntry} onClick={() => { setConverterOpen(true); window.location.hash = "photo-converter" }}>照片格式转换</button>
          <button ref={archiveEntry} className="toolbar-button archive-entry" type="button" onClick={() => {
            setArchiveOpen(true)
            window.location.hash = 'space-station'
          }}>合成空间站</button>
          <DesktopDownloadButton />
          <AccountControls account={account} session={session} onChange={onChange} open={accountOpen} setOpen={setAccountOpen} />
          <span className="engine-status"><i /> Python compositor</span>
          <span className="version">v0.1</span>
        </div>
      </header>

      <section className="intro-row">
        <div>
          <p className="eyebrow">PRODUCT PHOTO STUDIO</p>
          <h1>把一张食物图，<br /><em>变成可以投放的海报。</em></h1>
        </div>
        <p className="intro-copy">上传一批商品图和多个模板，智能判断每张模板的合成方式，按顺序生成海报。</p>
      </section>

      <section className="workspace" aria-label="图片合成工作台">
        <aside className="control-panel"><fieldset className="control-fields" disabled={loading || libraryBusy || !!resultAction}>
          <div className="panel-heading">
            <div><span className="section-label">01 / 工作流</span><h2>{mode === 'template_replace' ? '先制作空白模板' : '合成商品海报'}</h2></div>
            {demoAvailable && <button className="text-button" type="button" onClick={loadDemo}><Icon name="spark" size={14} /> 试用示例</button>}
          </div>
          <TemplateLibrary templates={templates} selectedIds={templateAssets.flatMap((asset) => asset.libraryId ? [asset.libraryId] : [])} loading={libraryLoading} busy={libraryBusy} notice={libraryNotice} onUpload={uploadTemplates} onSelect={(item) => { void pickFromLibrary([item]) }} onPreview={(item) => setLightbox({ url: item.url, name: item.name, kind: 'template' })} onDelete={deleteLibraryTemplate} onRefresh={() => { void loadTemplates(true) }} />
          <div className="library-divider" />
          <AssetDrop number="01" title="商品图" hint="支持多选与文件夹 · 自动去除重复图片" assets={products} allowFolder accept="image/png,image/jpeg,image/webp" onChange={appendProducts} onClear={clearProducts} />
          {productNotice && <p className={`product-notice ${productChecking ? 'is-checking' : ''}`} role="status">{productChecking && <span className="button-loader" />}{productNotice}</p>}
          {mode === 'template_replace' && <p className="template-mode-note">模板替换只清除每张模板原有的商品区，已上传的商品图会保留供其他合成模式使用。</p>}
          {(mode === 'template_replace' || mode === 'cutout') && template && templateAssets.length === 1 && (
            <div className="slot-row">
              <button className="drop-choice" type="button" onClick={() => setSlotEditorOpen(true)}>
                <Icon name="zoom" size={12} /> {manualSlot ? '重新框选商品区' : '手动框选商品区'}
              </button>
              {manualSlot ? (
                <>
                  <span className="slot-chip">已框选 {Math.round(manualSlot.w * 100)}% × {Math.round(manualSlot.h * 100)}%</span>
                  <button className="slot-clear" type="button" onClick={() => { setManualSlot(null); resetResult() }}>清除，恢复自动识别</button>
                </>
              ) : (
                <span className="slot-hint-inline">{mode === 'cutout' ? '绿幕难以区分时，可手动指定商品图放置范围' : '自动识别不准时，可手动框选；系统只清除框内区域，不改动框外内容'}</span>
              )}
            </div>
          )}
          <AssetDrop number="02" title="模板图" hint="可多次添加 · 按添加顺序处理" assets={templateAssets} multiple accept="image/png,image/jpeg,image/webp" onPickFromLibrary={() => setPickerOpen(true)} onChange={appendTemplates} onClear={clearTemplate} />
          {templateAssets.length > 0 && <ol className={`template-order ${mode === 'auto' ? 'has-mode-select' : ''}`} aria-label="模板处理顺序">{templateAssets.map((asset, index) => <li key={asset.url}><span>{index + 1}</span><strong title={asset.file.name}>{asset.file.name}</strong>{mode === 'auto' && <select className="template-mode-select" aria-label={`模板 ${index + 1} 的合成方式`} value={asset.templateMode || 'auto'} onChange={(event) => setTemplateMode(asset.url, event.target.value as TemplateMode)}><option value="auto">智能判断</option><option value="cutout">主体抠图</option><option value="overlay">模板叠加</option></select>}<button type="button" onClick={() => removeTemplate(index)} aria-label={`移除模板 ${asset.file.name}`}><Icon name="close" size={13} /></button></li>)}</ol>}
          {mode === 'template_replace' && templateAssets.length > 1 && <p className="template-mode-note">多张模板将依次自动识别商品区并各生成一张空白模板；手动框选适用于单张模板。</p>}

          <div className="settings-divider" />
          <div className="panel-heading compact"><div><span className="section-label">02 / 输出</span><h2>合成方式</h2></div></div>
          <div className="mode-list" role="radiogroup" aria-label="合成方式">
            {([
              ['template_replace', '1 · 模板替换', '自动扣掉商品图，生成绿色占位模板'],
              ['cutout', '2 · 主体抠图合成', '上传商品图 + 空白模板，按比例嵌入'],
              ['auto', '智能判断 · 推荐', '逐个识别模板；也可为每张模板指定方式'],
              ['overlay', '模板叠加', '保留 PNG 透明层，叠加 Logo 与文案'],
            ] as [Mode, string, string][]).map(([value, label, description]) => (
              <button key={value} className={`mode-option workflow-option ${mode === value ? 'is-selected' : ''}`} type="button" role="radio" aria-checked={mode === value} onClick={() => chooseMode(value)}>
                <span className="radio-dot" /><span><strong>{label}</strong><small>{description}</small></span>
              </button>
            ))}
          </div>
          <div className="settings-row">
            <label htmlFor="canvas-size">画布尺寸</label>
            <select id="canvas-size" value={size} onChange={(event) => setSize(event.target.value)}>
              <option value="1080x1920">1080 × 1920 · 竖版</option>
              <option value="1280x720">1280 × 720 · 横版</option>
            </select>
          </div>
          <label className="switch-row">
            <span><strong>补强 Logo 白色胶囊</strong><small>透明 PNG 保留原设计；普通模板可自动补底</small></span>
            <input type="checkbox" checked={preserveLogo} onChange={(event) => setPreserveLogo(event.target.checked)} />
            <span className="switch-ui" aria-hidden="true"><i /></span>
          </label>
          {error && <div className="error-message" role="alert">{error}</div>}
          <div className="compose-guidance" id="compose-guidance" role="status" aria-atomic="true">
            <p className="compose-identity">以 {account.username} 合成</p>
            {blockedReason ? <p>{blockedReason}</p> : <>
              {!templateOnly && products.length > usableProducts.length && <p>将跳过 {products.length - usableProducts.length} 张不支持格式的商品图。</p>}
              <FilenameExample username={account.username} size={size} total={outputCount}
                productName={templateOnly ? null : usableProducts[0].file.name} />
            </>}
          </div>
          <button className="compose-button" type="button" disabled={!!blockedReason} aria-describedby="compose-guidance" onClick={compose}>
            {loading ? <><span className="button-loader" /> {submissionProgress?.stage === 'uploading' ? '正在上传' : submissionProgress?.stage === 'preparing' ? '准备任务中' : '正在合成'}</> : <>{composeLabel} <Icon name="arrow" size={18} /></>}
          </button>
          <p className="privacy-note"><span className="lock-dot" /> 下载或移入回收站的成品在合成空间站保留 7 天</p>
        </fieldset>
          {loading && <button className="toolbar-button cancel-task-button control-cancel-button" type="button" disabled={cancelling} onClick={cancelComposition} aria-label="取消当前合成任务">{cancelling ? '正在取消任务…' : '取消任务'}</button>}
        </aside>

        <section className={`preview-panel ${resultUrl || hasBatch ? 'has-result' : ''}`} aria-live="polite">
          <div className="preview-topline">
            <div><span className="section-label">03 / 预览</span><h2>{loading ? cancelling ? '正在取消任务' : submissionProgress?.stage === 'uploading' ? '正在上传图片' : submissionProgress?.stage === 'preparing' ? '服务器准备任务' : '正在合成' : taskCancelled ? '任务已取消' : resultUrl ? '合成完成' : hasBatch ? '批量合成完成' : '结果会出现在这里'}</h2></div>
            {(resultUrl || hasBatch) && <span className="result-badge"><Icon name="check" size={13} /> READY</span>}
          </div>
          <div className={`preview-stage ${loading && templatePreviews.length ? 'has-live-previews' : ''} ${!loading && !resultUrl && !hasBatch ? 'has-idle-wall' : ''}`}>
            {loading ? (
              <div className="composition-live-stage">
                <TemplatePreviewCarousel images={templatePreviews} templateCount={batchProgress?.templateCount || templateAssets.length}
                  canStop={!!batchProgress?.templateDone && !cancelling}
                  onPreview={image => setLightbox({ url: image.url, liveTemplate: image.template_index, name: `模板 ${image.template_index} · ${image.template_name} · 商品 ${image.product_index} · 合成预览` })} />
                <ProcessingProgress submission={submissionProgress} batch={batchProgress} templateOnly={mode === 'template_replace'} cancelling={cancelling || batchProgress?.status === 'cancelling'} onCancel={cancelComposition} />
                {connectionNotice && <p className="task-recovery-notice" role="status">{connectionNotice}</p>}
                {uploadRecoveryNotice && <p className="task-recovery-notice" role="status">{uploadRecoveryNotice}</p>}
              </div>
            ) : resultUrl ? (
              <button className="result-preview-button" type="button" onClick={() => setLightbox({ url: resultUrl, name: singleResult?.name || '合成海报.jpg' })} aria-label="点击放大查看合成海报">
                <img className="result-image" src={resultUrl} alt="合成后的海报" />
                <span className="preview-zoom-hint"><Icon name="zoom" size={14} /> 点击放大</span>
              </button>
            ) : hasBatch ? (
              <div className="batch-preview">
                <div className="batch-toolbar">
                  <div className="batch-summary"><strong>{batchImages.length} 张合成图</strong><span>已选 {selectedBatchIds.length} 张</span></div>
                  <div className="batch-toolbar-actions">
                    <button type="button" className="toolbar-button" onClick={selectAllBatch} disabled={allBatchSelected}>全选</button>
                    <button type="button" className="toolbar-button" onClick={clearBatchSelection} disabled={!selectedBatchIds.length}>取消全选</button>
                  </div>
                </div>
                {batchSkipped.length > 0 && <div className="batch-skipped" role="alert"><strong>{batchSkipped.length} 张合成失败，其他图片已保留：</strong>{batchSkipped.map((item) => <div key={`${item.template_index}-${item.product_index}`}>模板 {item.template_index}「{item.template_name}」{lastMode === 'template_replace' ? '' : ` · 商品 ${item.product_index}「${item.product_name}」`}：{item.error}</div>)}</div>}
                <div className={`batch-grid ${isLandscape ? 'is-landscape' : 'is-portrait'}`}>
                  {visibleBatchImages.map((image, pageIndex) => {
                    const index = visibleResultPage * resultPageSize + pageIndex
                    const selected = selectedBatchSet.has(image.id)
                    return (
                      <Fragment key={image.id}>
                      {(pageIndex === 0 || batchImages[index - 1].template_index !== image.template_index) && <div className="batch-group-title">模板 {image.template_index} · {image.template_name}</div>}
                      <article className={`batch-card ${selected ? 'is-selected' : ''}`}>
                        <label className="batch-check" aria-label={`${selected ? '取消选择' : '选择'} ${image.name}`}>
                          <input type="checkbox" checked={selected} onChange={() => toggleBatchSelection(image.id)} />
                          <span><Icon name="check" size={12} /></span>
                        </label>
                        <button className="batch-image-button" type="button" onClick={() => setLightbox({ url: image.url, name: image.name })} aria-label={`放大查看 ${image.name}`}>
                          <img src={image.url} alt={`${index + 1} ${image.name}`} loading="lazy" decoding="async" />
                          <span className="preview-zoom-hint"><Icon name="zoom" size={13} /></span>
                        </button>
                        <div className="batch-card-meta">
                          <span>{String(index + 1).padStart(2, '0')}</span>
                          <span title={`模板 ${image.template_index}：${image.template_name} · 商品 ${image.product_index}：${image.product_name}`}>模板 {image.template_index} · {image.template_name}<br />{lastMode === 'template_replace' ? '空白模板' : `商品 ${image.product_index} · ${image.product_name}`}</span>
                          <div className="result-card-buttons">
                            <button type="button" disabled={!!resultAction} onClick={() => void downloadResult(image)} aria-label={`下载 ${image.name}`}><Icon name="download" size={14} /></button>
                            <button type="button" disabled={!!resultAction} onClick={() => void trashResult(image)} aria-label={`移入回收站 ${image.name}`}><Icon name="close" size={14} /></button>
                          </div>
                        </div>
                      </article>
                      </Fragment>
                    )
                  })}
                </div>
                {resultPageCount > 1 && <div className="batch-pagination">
                  <button type="button" className="toolbar-button" disabled={visibleResultPage === 0} onClick={() => setResultPage(visibleResultPage - 1)}>上一页</button>
                  <span>第 {visibleResultPage + 1} / {resultPageCount} 页 · 每页 {resultPageSize} 张 · 全选与下载包含全部页</span>
                  <button type="button" className="toolbar-button" disabled={visibleResultPage + 1 >= resultPageCount} onClick={() => setResultPage(visibleResultPage + 1)}>下一页</button>
                </div>}
              </div>
            ) : (
              <IdleHistoryWall paused={!!lightbox || accountOpen || archiveOpen || converterOpen || !!studioOpen || !!namingOpen || pickerOpen || slotEditorOpen} onPreview={setLightbox} />
            )}
          </div>
          {resultUrl ? (
            <div className="result-actions">
              <div><span className="result-caption">输出尺寸</span><strong>{displaySize.replace('x', ' × ')} px · JPG <span className="size-limit">&lt;300KB</span> · {lastMode === 'auto' ? '智能判断' : lastMode === 'overlay' ? '模板叠加 · Logo/文字' : lastMode === 'template_replace' ? '模板替换 · 绿色占位模板' : '主体抠图 · 区域替换'}</strong></div>
              <div className="result-download-actions">{lastMode === 'template_replace' && (resultSavedName
                ? <span className="download-button save-template-button is-saved"><Icon name="check" size={15} /> 已存入模板库</span>
                : <button className="download-button save-template-button" type="button" disabled={libraryBusy} onClick={saveResultToLibrary}><Icon name="library" size={15} /> {libraryBusy ? '保存中' : '存入模板库'}</button>)}
                {singleResult && <><button className="toolbar-button" type="button" disabled={!!resultAction} onClick={() => void trashResult(singleResult)}>移入回收站</button><button className="download-button" type="button" disabled={!!resultAction} onClick={() => void downloadResult(singleResult)}><Icon name="download" size={16} /> 下载 JPG</button></>}
              </div>
            </div>
          ) : hasBatch ? (
            <div className="result-actions">
              <div><span className="result-caption">批量输出</span><strong>{displaySize.replace('x', ' × ')} px · {batchImages.length} 张 JPG · 单张 &lt;300KB</strong></div>
              <div className="batch-download-actions">
                <button className="download-button" type="button" disabled={!selectedDownloadUrl || !!resultAction} onClick={() => { if (selectedDownloadUrl) void downloadResults(selectedDownloadUrl, 'food-composites-selected.zip', selectedBatchIds) }}><Icon name="download" size={16} /> 下载选中</button>
                <button className="download-button download-button-secondary" type="button" disabled={!batchDownloadUrl || !!resultAction} onClick={() => { if (batchDownloadUrl) void downloadResults(batchDownloadUrl, 'food-composites.zip') }}><Icon name="download" size={16} /> 下载全部</button>
              </div>
            </div>
          ) : (
              <div className="preview-footnote"><span>TIP</span> {mode === 'cutout' ? '主体抠图会识别绿色占位区，只替换该区域，商品原图按比例高清嵌入。' : mode === 'overlay' ? '模板叠加优先使用 PNG 原生透明层；没有透明层时才识别边缘连通底色。商品图按比例铺满，不拉伸变形。' : mode === 'template_replace' ? '模板替换无需商品素材：只清除模板里的商品图片区，输出绿色占位模板。自动识别不准时用“手动框选商品区”精确选区，系统仅清除框内区域，框外保持原样。' : '智能判断会分别识别每张模板，自动选择主体抠图或模板叠加；识别不理想时可在模板列表中指定方式。'}</div>
          )}
          {exportState && <ExportProgress state={exportState} connection={exportConnection}
            onRetry={() => { if (exportRef.current) void runExport(exportRef.current, true) }} onDownload={() => startZipDownload(exportState)} />}
          {!loading && !resultAction && recentTask && <button className="toolbar-button recover-task-button" onClick={() => void restoreComposition(recentTask)}>恢复上次合成</button>}
          {resultNotice && <p className="archive-result-notice" role="status">{resultNotice}</p>}
        </section>
      </section>
      <footer className="footer"><span>FRAME/FOOD</span><span>Built for fast food campaigns · 本地图片工作流</span></footer>
      {pickerOpen && (
        <TemplatePickerModal
          templates={templates}
          selectedIds={templateAssets.flatMap((asset) => asset.libraryId ? [asset.libraryId] : [])}
          loading={libraryLoading}
          busy={libraryBusy}
          notice={libraryNotice}
          error={error}
          onPick={pickFromLibrary}
          onPreview={(item) => setLightbox({ url: item.url, name: item.name, kind: 'template' })}
          onUpload={uploadTemplates}
          onClose={() => setPickerOpen(false)}
        />
      )}
      {slotEditorOpen && template && (
        <SlotEditorModal
          imageUrl={template.url}
          imageName={template.file.name}
          initial={manualSlot}
          action={mode === 'cutout' ? 'place' : 'clear'}
          onConfirm={(next) => { setManualSlot(next); setSlotEditorOpen(false); setError(''); resetResult() }}
          onClose={() => setSlotEditorOpen(false)}
        />
      )}
      {lightbox && (
        <div className={`lightbox image-lightbox${pickerOpen || archiveOpen ? ' is-stacked' : ''}`} role="dialog" aria-modal="true" aria-label={lightbox.kind === 'template' ? '模板放大预览' : '合成图放大预览'} onMouseDown={(event) => { if (event.target === event.currentTarget) setLightbox(null) }}>
          <div className="lightbox-panel">
            <div className={`lightbox-bar${lightbox.liveTemplate ? ' live-template-bar' : ''}`}>
              <div><span className="section-label">{lightbox.kind === 'template' ? 'TEMPLATE PREVIEW' : 'DETAIL PREVIEW'}</span><strong>{lightbox.name}</strong></div>
              {lightbox.liveTemplate && loading && !cancelling && batchProgress?.status === 'processing' && taskPollRef.current &&
                <TemplateStop key={lightbox.url} batch={batchProgress} index={lightbox.liveTemplate} signal={taskPollRef.current.signal} />}
              <button className="lightbox-close" type="button" onClick={() => setLightbox(null)} aria-label="关闭放大预览"><Icon name="close" size={19} /></button>
            </div>
            <div className="lightbox-stage"><img src={lightbox.url} alt={`放大查看 ${lightbox.name}`} /></div>
          </div>
        </div>
      )}
    </main>
    {converterOpen && <Suspense fallback={<div role="status">正在打开照片格式转换器…</div>}>
      <PhotoConverter account={account} onClose={closeConverter} criticalRef={converterCritical}
        workbenchBusy={loading || productChecking}
        onImportToWorkbench={async (target, files) => {
          const result = await handleImportFromStudio(target, files, 'append')
          pendingStudioNotice.current = ''
          flashNotice(`已从转换器导入 ${result.added} 张${target === 'products' ? '商品图' : '模板图'}，队列共 ${result.total} 张`)
          closeConverter()
        }} />
    </Suspense>}
    {namingOpen !== null && <Suspense fallback={<button onClick={closeNaming}>正在打开命名器…</button>}>
      <NamingTool account={account} open={namingOpen} onClose={closeNaming} />
    </Suspense>}
    {archiveOpen && <Suspense fallback={<button aria-label="关闭合成空间站" onClick={closeArchive}>正在打开合成空间站…</button>}>
      <CompositionArchive account={account} onClose={closeArchive} />
    </Suspense>}
    {studioOpen !== null && <Suspense fallback={null}>
      <TemplateStudio account={account} open={studioOpen} onClose={closeStudio} workbenchBusy={loading || productChecking}
        workbenchProductCount={products.length} workbenchTemplateCount={templateAssets.length}
        onImportFromStudio={handleImportFromStudio} />
    </Suspense>}
    </>
  )
}

export default App
