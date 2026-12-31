import { apiFetch, type Account } from './authEvents'
import { useEffect, useRef, useState, type ChangeEvent, type DragEvent } from 'react'
import {
  ConversionRequestError, ConversionTask, conversionResponse, forgetRecentConversion, loadRecentConversion, saveRecentConversion,
  dedupeConversionFiles, savingsSummary, type ConversionFormat, type RecentConversion, type UploadProgress,
} from './conversionRequest'

import { useGlassTheme } from './styles/useGlassTheme'
import { getDesktopBridge, isDesktopApp } from './desktopBridge'
import { conversionPath, desktopPhotos, loadPhoto, photoTargets, writePhoto, type PhotoMode, type PhotoTarget } from './desktopConversion'
import type { WorkbenchTarget } from './studioRequest'
import './photoConverter.css'

type Source = { index: number; name: string; width?: number; height?: number; frames?: number; input_format?: string; error?: string }
type Converted = { id: string; name: string; input_name: string; width: number; height: number; input_bytes?: number; bytes: number; frame: number; url: string; download_url: string; warnings: string[] }
type State = { status: string; total: number; done: number; output_format?: ConversionFormat; quality?: number; background?: string; inputs?: Source[]; images?: Converted[]; skipped?: { index: number; name: string; error: string }[]; error?: string }
type Capabilities = { output_formats?: ConversionFormat[]; input_formats: string[]; heif: boolean; max_files: number; max_file_mb: number; max_batch_mb: number }
export const conversionAccept = 'image/*,.heic,.heif,.hif,.jfif,.avif,.tif,.tiff,.bmp,.gif,.webp,.ico,.jp2,.ppm,.pgm,.pbm,.pcx,.tga,.dds,.psd'

function sizeLabel(bytes: number) { return bytes < 1024 ? `${bytes} B` : bytes >= 1024**2 ? `${(bytes/1024**2).toFixed(1)} MB` : `${(bytes/1024).toFixed(1)} KB` }

export function filesFromDrop(transfer: Pick<DataTransfer, 'files' | 'items'>): File[] {
  if (transfer.files.length) return Array.from(transfer.files)
  return Array.from(transfer.items, (item) => item.kind === 'file' ? item.getAsFile() : null)
    .filter((file): file is File => file !== null)
}

export function FrameChoice({ job, source, value, onChange }: { job: string; source: Source; value: number; onChange: (frame: number) => void }) {
  const [draft, setDraft] = useState(value + 1)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState(false)
  const [version, setVersion] = useState(0)
  const choose = (number: number) => {
    const frame = Math.max(1, Math.min(source.frames || 1, Math.round(number || 1)))
    setDraft(frame)
    setLoaded(false)
    setError(false)
    setVersion((value) => value + 1)
    onChange(frame - 1)
  }
  return <article className="cv-card cv-frame">
    <div className="cv-preview">
      {!loaded && !error && <span role="status">正在读取所选帧…</span>}
      {error && <span role="alert">此帧预览失败，可重新输入帧序号并点击预览</span>}
      <img key={`${value}-${version}`} loading="lazy" style={{ opacity: loaded ? 1 : 0 }} src={`/api/converter/${job}/frame/${source.index}/${value}?v=${version}`} alt={`${source.name} 第 ${value+1} 帧预览`} onLoad={() => setLoaded(true)} onError={() => { setError(true); setLoaded(false) }} />
    </div>
    <div><strong title={source.name}>{source.name}</strong><p>{source.input_format} · 共 {source.frames} 帧/页</p>
      <input type="range" aria-label="选择帧或页" min="1" max={source.frames} value={value+1} onChange={e => choose(Number(e.target.value))} />
      <label>帧/页序号 <input type="number" min="1" max={source.frames} value={draft} onChange={(event) => setDraft(Number(event.target.value))} /></label>
      <div className="cv-row">
        <button type="button" disabled={value === 0} onClick={() => choose(value)}>上一帧</button>
        <button type="button" onClick={() => choose(draft)}>预览并选择</button>
        <button type="button" disabled={value + 1 === source.frames} onClick={() => choose(value + 2)}>下一帧</button>
      </div><small>当前选择第 {value + 1} 帧/页；修改序号后请点击“预览并选择”。缩略预览不改变导出尺寸。</small>
    </div>
  </article>
}


function Thumbnail({ file, preview }: { file: File; preview: boolean }) {
  const [url, setUrl] = useState('')
  const container = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!preview || !/\.(jpe?g|jfif|png|gif|webp|bmp|avif|ico)$/i.test(file.name)) return
    let disposed = false, objectUrl = ''
    const show = (image: File) => {
      if (disposed) return
      objectUrl = URL.createObjectURL(image)
      setUrl(objectUrl)
    }
    let observer: IntersectionObserver | undefined
    if (conversionPath(file)) {
      observer = new IntersectionObserver(([entry]) => {
        if (!entry.isIntersecting) return
        observer?.disconnect()
        void loadPhoto(file).then(show).catch(() => { /* A missing preview should not block conversion. */ })
      })
      observer.observe(container.current!)
    } else show(file)
    return () => { disposed = true; observer?.disconnect(); if (objectUrl) URL.revokeObjectURL(objectUrl) }
  }, [file, preview])
  return <div ref={container} className="cv-preview">{preview && url
    ? <img alt="" src={url} onError={() => setUrl('')} />
    : <span>{file.name.split('.').pop()?.toUpperCase()} · 服务端解码</span>}</div>
}

function comparison(input: number, output: number) {
  const { percent } = savingsSummary(input, output)
  if (percent === null) return sizeLabel(output)
  const change = percent < 0 ? '变化 +' : '节省 '
  return `${sizeLabel(input)} → ${sizeLabel(output)}（${change}${Math.abs(percent).toFixed(1)}%）`
}

function Darkroom({ images, index, select }: {
  images: Converted[]; index: number; select: (index: number | null) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [zoom, setZoom] = useState(false)
  const image = images[index]
  const step = (delta: number) => {
    setZoom(false)
    select((index + delta + images.length) % images.length)
  }
  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  return <dialog ref={dialog} className="cv-darkroom" aria-label="原图预览"
    onCancel={() => select(null)} onClick={e => { if (e.target === e.currentTarget) select(null) }}
    onKeyDown={e => {
      if (e.key === 'ArrowLeft') step(-1)
      if (e.key === 'ArrowRight') step(1)
    }}>
    <div className="cv-row">
      <button onClick={() => select(null)}>关闭</button>
      <strong>{image.name} · {index+1} / {images.length}</strong>
      <span>{image.width} × {image.height} · {comparison(image.input_bytes || 0, image.bytes)}</span>
      <button onClick={() => step(-1)}>← 上一张</button><button onClick={() => step(1)}>下一张 →</button>
      <button onClick={() => setZoom(!zoom)}>{zoom ? '适应窗口' : '原尺寸'}</button>
      <a download href={image.download_url}>下载原图</a>
    </div>
    <div className="cv-view" onClick={e => { if (e.target === e.currentTarget) select(null) }}>
      <img className={zoom ? 'original' : ''} src={image.url} alt={image.name} onClick={() => setZoom(!zoom)} />
    </div>
  </dialog>
}

type ConverterProps = {
  account: Account
  onClose: () => void
  criticalRef?: { current: boolean }
  onImportToWorkbench?: (target: WorkbenchTarget, files: File[]) => Promise<void>
  workbenchBusy?: boolean
}

export function PhotoConverter({ account, onClose, criticalRef, workbenchBusy, onImportToWorkbench }: ConverterProps) {
  const { dark, toggleTheme } = useGlassTheme(true)
  const root = useRef<HTMLDivElement>(null)
  const [quality, setQuality] = useState(95)
  const [background, setBackground] = useState('#ffffff')
  const [selected, setSelected] = useState<string[]>([])
  const [active, setActive] = useState<number | null>(null)
  const [importing, setImporting] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [format, setFormat] = useState<ConversionFormat>('jpeg')
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null)
  const [phase, setPhase] = useState('idle')
  const [busy, setBusy] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [upload, setUpload] = useState<UploadProgress | null>(null)
  const [state, setState] = useState<State | null>(null)
  const [sources, setSources] = useState<Source[]>([])
  const [frames, setFrames] = useState<Record<string, number>>({})
  const [results, setResults] = useState<Converted[]>([])
  const [skipped, setSkipped] = useState<State['skipped']>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [packing, setPacking] = useState(false)
  const [localProgress, setLocalProgress] = useState('')
  const [report, setReport] = useState<{
    mode: PhotoMode; done: number; failed: PhotoTarget[]; messages: string[]; lastPath: string
  } | null>(null)
  const [replaced, setReplaced] = useState<string[]>([])
  const uploaded = useRef<{ id: string; files: File[] } | null>(null)
  const [page, setPage] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [recent, setRecent] = useState(() => loadRecentConversion(account.username))
  const taskRef = useRef<ConversionTask | null>(null)
  const resultJobRef = useRef<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const folderRef = useRef<HTMLInputElement>(null)
  const alive = useRef(true)
  const locked = !!taskRef.current || busy || packing || !!importing || !!localProgress
  const selectedIds = new Set(selected)
  const chosen = selected.length ? results.filter(image => selectedIds.has(image.id)) : results
  const targets = isDesktopApp() && uploaded.current?.id === resultJobRef.current
    ? photoTargets(chosen, uploaded.current.files, uploaded.current.id) : []
  const replaceable = targets.filter(target => !replaced.includes(target.image.id))

  useEffect(() => {
    alive.current = true
    void apiFetch('/api/converter/capabilities', { signal: AbortSignal.timeout(15_000) }).then(conversionResponse)
      .then((value: Capabilities) => { if (alive.current) setCapabilities(value) })
      .catch(() => { if (alive.current) setError('转换器配置读取失败，请关闭后重试') })
    return () => { alive.current = false }
  }, [])
  useEffect(() => {
    if (!locked) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [locked])

  const addFiles = (incoming: File[]) => {
    if (locked || !incoming.length) return
    const { added, skippedDuplicates, skippedIgnored } = dedupeConversionFiles(files, incoming, conversionPath)
    if (files.length + added.length > (capabilities?.max_files || 1000)) { setError('超出本批图片数量限制，请分批选择'); return }
    setFiles((previous) => [...previous, ...added])
    setError('')
    const skipped = []
    if (skippedDuplicates > 0) skipped.push(`跳过重复 ${skippedDuplicates} 张`)
    if (skippedIgnored > 0) skipped.push(`忽略杂文件 ${skippedIgnored} 个`)
    setNotice(`已添加 ${added.length} 张照片` + (skipped.length ? ' · ' + skipped.join('，') : ''))
  }
  const pick = async (folder: boolean, dropped?: File[]) => {
    if (locked) return
    if (!isDesktopApp()) {
      if (dropped) addFiles(dropped)
      else (folder ? folderRef : inputRef).current?.click()
      return
    }
    setLocalProgress('正在读取本机素材…')
    try {
      const incoming = await desktopPhotos(folder, dropped)
      if (incoming?.length) addFiles(incoming)
      else if (incoming) setError('未找到支持的图片')
    } catch (cause) { setError(cause instanceof Error ? cause.message : '无法读取本机素材') }
    finally { setLocalProgress('') }
  }
  const choose = (event: ChangeEvent<HTMLInputElement>) => { addFiles(Array.from(event.target.files || [])); event.target.value = '' }
  const dragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    const transfer = event.dataTransfer
    const hasFiles = transfer.types.includes('Files') || Array.from(transfer.items).some((item) => item.kind === 'file')
    transfer.dropEffect = locked || !hasFiles ? 'none' : 'copy'
    setDragging(!locked && hasFiles)
  }
  const dragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) {
      setDragging(false)
    }
  }
  const drop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    setDragging(false)
    if (locked) return
    const incoming = filesFromDrop(event.dataTransfer)
    if (!incoming.length) {
      setError('没有收到照片文件，请从文件夹中拖入照片。')
      return
    }
    void pick(false, incoming)
  }

  const poll = async (id: string) => {
    let failures = 0
    while (alive.current) {
      let next: State
      try { next = await conversionResponse(await apiFetch(`/api/converter/${id}`, { signal: AbortSignal.timeout(15_000) })) as State; failures = 0 }
      catch (cause) {
        if ((cause instanceof ConversionRequestError && cause.status === 404) || ++failures > 6) throw cause
        await new Promise((resolve) => setTimeout(resolve, 1000))
        continue
      }
      if (!alive.current) throw new Error('转换器已关闭')
      setState(next); setPhase(next.status); setUpload(null)
      if (['reserved', 'selecting', 'done', 'failed', 'cancelled'].includes(next.status)) return next
      await new Promise((resolve) => setTimeout(resolve, 750))
    }
    throw new Error('转换器已关闭')
  }
  const finished = (id: string, next: State) => {
    setSelected([]); setActive(null)
    resultJobRef.current = id
    setResults(next.images || []); setSkipped(next.skipped || []); setPage(0)
    setPhase(next.status); taskRef.current = null
    setNotice(next.status === 'cancelled' ? `已取消转换，保留 ${next.images?.length || 0} 张已完成图片` : `已转换 ${next.images?.length || 0} 张图片`)
    if (next.error) setError(next.error)
  }
  const convert = async (id: string, selection: Record<string, number>) => {
    setBusy(true); setError(''); setNotice('')
    await conversionResponse(await apiFetch('/api/converter/start', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, frames: selection }), signal: AbortSignal.timeout(15_000) }))
    setPhase('queued')
    setState((previous) => ({ status: 'queued', done: 0, total: previous?.total || files.length }))
    const next = await poll(id)
    finished(id, next)
  }
  const remember = (value: RecentConversion) => {
    saveRecentConversion(value, account.username)
    setRecent(value)
  }
  const follow = async (id: string, savedFrames: Record<string, number> = {}) => {
    const next = await poll(id)
    if (next.output_format !== 'png') setQuality(next.quality ?? 95)
    if (next.output_format === 'jpeg') setBackground(next.background ?? '#ffffff')
    if (next.output_format) setFormat(next.output_format)
    if (next.status === 'reserved') {
      taskRef.current = null
      forgetRecentConversion(id, account.username)
      setRecent(null)
      setPhase('idle')
      throw new Error('上次上传未完成，请重新选择图片。')
    }
    if (next.status !== 'selecting') { finished(id, next); return }
    const inputs = next.inputs || []
    const selection = Object.fromEntries(inputs.map((source) => {
      const frame = savedFrames[source.index] ?? 0
      return [source.index, frame < (source.frames ?? 1) ? frame : 0]
    }))
    setSources(inputs); setFrames(selection)
    if (inputs.some((source) => !source.error && (source.frames || 1) > 1)) {
      setNotice('检测到动图或多页图片，请预览并选择要导出的帧/页，再确认转换。')
    } else await convert(id, selection)
  }
  const changeFrame = (index: number, frame: number) => {
    if (!taskRef.current?.id) return
    const selection = { ...frames, [index]: frame }
    setFrames(selection)
    remember({ id: taskRef.current.id, frames: selection })
  }
  const restore = async () => {
    if (!recent || busy || localProgress) return
    const saved = loadRecentConversion(account.username) || recent
    setSources([]); setSkipped([])
    taskRef.current = new ConversionTask(saved.id)
    setPhase('restoring'); setBusy(true); setState(null); setError(''); setNotice('')
    try { await follow(saved.id, saved.frames) }
    catch (cause) {
      if (!alive.current) return
      taskRef.current = null
      setPhase('idle')
      if (cause instanceof ConversionRequestError && cause.status === 404) {
        forgetRecentConversion(saved.id, account.username)
        setRecent(null)
        setError('最近一次转换已过期或已无法访问。')
      } else setError(cause instanceof Error ? cause.message : '恢复转换任务失败，请重试')
    } finally { if (alive.current) { setBusy(false); setCancelling(false) } }
  }
  const begin = async () => {
    if (taskRef.current || !capabilities || !files.length) return
    if (files.some((file) => file.size > capabilities.max_file_mb * 1024**2)) { setError(`单张图片不能超过 ${capabilities.max_file_mb} MB`); return }
    if (files.reduce((sum, file) => sum + file.size, 0) > capabilities.max_batch_mb * 1024**2) { setError(`本批文件总大小不能超过 ${capabilities.max_batch_mb} MB`); return }
    setBusy(true); setCancelling(false); setError(''); setNotice(''); setResults([]); setSkipped([]); setSources([]); setPhase('uploading'); setState(null)
    uploaded.current = null
    setReport(null); setReplaced([])
    const task = new ConversionTask()
    taskRef.current = task
    let uploadedToServer = false
    try {
      const id = await task.upload(files, {
        format, quality: format === 'png' ? undefined : quality,
        background: format === 'jpeg' ? background : undefined,
      }, (value) => {
        if (alive.current) { setUpload(value); setPhase(value.preparing ? 'preparing' : 'uploading') }
      }, (id) => {
        if (isDesktopApp()) uploaded.current = { id, files }
        if (alive.current) remember({ id, frames: {} })
      }, isDesktopApp() ? loadPhoto : undefined)
      uploadedToServer = true
      await follow(id)
    } catch (cause) {
      if (alive.current) setError(cause instanceof Error ? cause.message : '转换失败，请重试')
      if (!uploadedToServer) {
        if (task.id) void task.cancel().catch(() => {})
        taskRef.current = null
        if (alive.current) setPhase('idle')
      } else if (!task.id) {
        taskRef.current = null
      }
    } finally { if (alive.current) { setBusy(false); setUpload(null); setCancelling(false) } }
  }
  const resume = async () => {
    if (!taskRef.current?.id) return
    try { await convert(taskRef.current.id, frames) }
    catch (cause) { if (alive.current) setError(cause instanceof Error ? cause.message : '转换失败，请重试') }
    finally { if (alive.current) { setBusy(false); setCancelling(false) } }
  }
  const cancel = async () => {
    const task = taskRef.current
    if (!task) return
    setCancelling(true); setError('')
    try {
      await task.cancel()
      if (!busy && task.id && alive.current) {
        setBusy(true)
        try { finished(task.id, await poll(task.id)) }
        finally { if (alive.current) setBusy(false) }
      }
    } catch { if (alive.current) setError('取消请求未确认，请再次点击取消；任务可能仍在处理') }
    finally { if (alive.current) setCancelling(false) }
  }
  const downloadAll = async () => {
    if (!resultJobRef.current || packing) return
    setPacking(true); setError('')
    try {
      const result = await conversionResponse(await apiFetch(`/api/converter/${resultJobRef.current}/download`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: selected.length ? JSON.stringify({ ids: selected }) : undefined,
      }))
      const link = document.createElement('a'); link.href = result.url; link.download = 'converted-images.zip'; link.click()
    } catch (cause) { setError(cause instanceof Error ? cause.message : '打包失败，请重试') }
    finally { setPacking(false) }
  }

  const writeLocal = async (mode: PhotoMode, batch: PhotoTarget[]) => {
    if (locked || !batch.length) return
    if (mode === 'replace') {
      const list = batch.slice(0, 6).map(item => item.sourcePath + ' → ' + item.targetName).join('\n')
      if (!window.confirm(`确认覆盖 ${batch.length} 张原图？\n\n${list}${batch.length > 6 ? '\n…' : ''}\n\n直接写入原目录，旧原图将移入 Windows 回收站。动图和多页图片只保留所选帧或页。`)) return
    }
    setError(''); setReport(null)
    const failed: PhotoTarget[] = [], messages: string[] = [], completed: PhotoTarget[] = []
    let lastPath = ''
    for (const [index, target] of batch.entries()) {
      if (!alive.current) return
      setLocalProgress(`正在写入 ${index + 1} / ${batch.length} · ${target.targetName}`)
      try {
        const result = await writePhoto(target, mode)
        lastPath = result.targetPath
        if (result.warning) messages.push(target.sourcePath + ' · ' + result.warning)
        completed.push(target)
      } catch (cause) {
        failed.push(target)
        messages.push(target.sourcePath + ' · ' + (cause instanceof Error ? cause.message : '写入失败'))
      }
    }
    if (mode === 'replace' && completed.length) {
      const retired = new Set(completed.map(target => target.original))
      setFiles(current => current.filter(file => !retired.has(file)))
      setReplaced(prev => [...prev, ...completed.map(target => target.image.id)])
    }
    setReport({ mode, done: completed.length, failed, messages, lastPath })
    setLocalProgress('')
  }

  const total = files.reduce((sum, file) => sum + file.size, 0)
  const canClose = !localProgress && !importing && !packing && !(busy && (phase === 'uploading' || phase === 'preparing'))
  const uploading = phase === 'uploading' || phase === 'preparing'
  const percentage = upload?.total ? Math.round(upload.loaded/upload.total*100) : state?.total ? Math.round(state.done/state.total*100) : null
  const titles: Record<string, string> = { uploading: '正在上传图片', preparing: '服务器准备任务', inspecting: '正在识别图片与帧数', queued: '等待转换', processing: '正在转换', cancelling: '正在取消转换', restoring: '正在恢复最近一次转换' }
  const pageCount = Math.max(1, Math.ceil(results.length/36))

  useEffect(() => {
    if (criticalRef) criticalRef.current = !canClose
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && active === null && canClose) onClose()
    }
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('keydown', escape)
      if (criticalRef) criticalRef.current = false
    }
  }, [canClose, active, onClose, criticalRef])

  const send = async (target: WorkbenchTarget) => {
    if (!onImportToWorkbench || locked || workbenchBusy) return
    if (chosen.length > 1000) { setError('单次最多导入 1000 张'); return }
    const controller = new AbortController()
    const batch: File[] = []
    let cursor = 0, done = 0
    setError('')
    setImporting(`正在导入 0 / ${chosen.length}`)
    const worker = async () => {
      while (!controller.signal.aborted && cursor < chosen.length) {
        const index = cursor++
        const image = chosen[index]
        const response = await apiFetch(image.url, { signal: controller.signal })
        if (!response.ok) throw new Error(`无法读取 ${image.name}`)
        const blob = await response.blob()
        batch[index] = new File([blob], image.name, { type: blob.type })
        setImporting(`正在导入 ${++done} / ${chosen.length}`)
      }
    }
    try {
      await Promise.all(Array.from({ length: 4 }, worker))
      await onImportToWorkbench(target, batch)
    } catch (cause) {
      controller.abort()
      setError(cause instanceof Error ? cause.message : '导入失败')
    } finally { setImporting('') }
  }

  const reset = () => {
    uploaded.current = null
    setReport(null); setReplaced([])
    setResults([]); setSelected([]); setActive(null); setFiles([]); setSkipped([])
    setSources([]); setFrames({}); setPhase('idle'); setState(null); setPage(0)
    setNotice(''); setError(''); resultJobRef.current = null
    root.current?.scrollTo({ top: 0 })
  }
  const formats: ConversionFormat[] = capabilities?.output_formats || ['jpeg', 'png']
  const names = { jpeg: 'JPG', png: 'PNG', webp: 'WebP' }
  const inputTotal = results.every(image => image.input_bytes) ? results.reduce((n, image) => n + image.input_bytes!, 0) : 0
  const outputTotal = results.reduce((n, image) => n + image.bytes, 0)
  return <div ref={root} className={`photo-converter-page theme-${dark ? 'dark' : 'light'} ${dragging ? 'is-dragging' : ''}`}
    onDragEnter={dragOver} onDragOver={dragOver} onDragLeave={dragLeave} onDrop={drop}
    onPointerMove={event => {
      if (!matchMedia('(pointer: fine) and (prefers-reduced-motion: no-preference)').matches) return
      const panel = (event.target as HTMLElement).closest<HTMLElement>('.cv-card, .cv-capsule')
      if (!panel) return
      const rect = panel.getBoundingClientRect()
      panel.style.setProperty('--mx', `${event.clientX - rect.left}px`)
      panel.style.setProperty('--my', `${event.clientY - rect.top}px`)
      panel.style.setProperty('--hop', '1')
    }}>
    <div className="cv-lights" aria-hidden="true"><i/><i/><i/></div>
    <div className="cv-shell">
      <header className="cv-row">
        <button className="cv-capsule" disabled={!canClose} onClick={onClose} autoFocus>← 海报合成</button>
        <div className="cv-capsule"><strong>照片格式转换器</strong> · 独立转换 · 不缩放、不裁剪、不主动旋转</div>
        <div className="cv-row cv-capsule">
          {recent && !busy && !packing && !cancelling && phase !== 'selecting' && !results.length &&
            <button onClick={restore}>恢复最近一次转换</button>}
          <button onClick={toggleTheme} aria-label="切换主题">{dark ? '☀ 晨光玻璃' : '◐ 透光黑晶'}</button>
          <b title={account.username}>{account.username.slice(0, 1).toUpperCase()}</b>
        </div>
      </header>
      {localProgress ? <p role="status">{localProgress}</p> : !canClose && <p role="status">请等待{importing ? '导入' : packing ? '打包' : '上传'}完成后再返回海报合成。</p>}
      <div className="cv-columns">
        <section className="cv-card">
          <div className="cv-row"><h2>01　素材</h2><span>{!files.length && !uploaded.current && state?.total ? `已恢复 ${state.total} 张图片的任务` : `${files.length} 张图片 · ${sizeLabel(total)}`}</span></div>
          <div className="cv-drop">
            <svg width="56" height="56" viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <rect x="5" y="8" width="36" height="30" rx="7"/><circle cx="15" cy="17" r="3"/>
              <path d="M6 32l10-8 6 5 9-11 10 10M32 39h13m-6.5-6.5v13"/>
            </svg>
            <h2>{dragging ? '松开即可添加照片' : '将照片拖到这里'}</h2>
            <p>JPG、PNG、WebP、GIF、BMP、TIFF、AVIF{capabilities?.heif && '、HEIC/HEIF'} 等</p>
            <div className="cv-row">
              <button className="cv-primary" disabled={locked} onClick={() => pick(false)}>选择图片</button>
              <button disabled={locked} onClick={() => pick(true)}>选择文件夹</button>
              <button disabled={locked || !files.length} onClick={() => { setFiles([]); setNotice(''); setError('') }}>清空列表</button>
            </div>
            <input type="file" multiple accept={conversionAccept} hidden ref={inputRef} onChange={choose} />
            <input type="file" multiple accept={conversionAccept} hidden {...{ webkitdirectory: '', directory: '' }} ref={folderRef} onChange={choose} />
            <small>{capabilities ? `单图 ≤ ${capabilities.max_file_mb} MB · 单批 ≤ ${capabilities.max_files} 张` : '正在读取支持格式…'}</small>
          </div>
          {notice && <p role="status">{notice}</p>}
          <div className="cv-grid cv-files">{files.map((file, index) =>
            <article key={conversionPath(file) || JSON.stringify([file.name, file.size, file.lastModified])}>
              <Thumbnail file={file} preview={index < 60}/>
              <strong title={conversionPath(file) || file.name}>{file.name}</strong><small>{sizeLabel(file.size)}</small>
              <button aria-label={`移除 ${file.name}`} disabled={locked} onClick={() => setFiles(list => list.filter(item => item !== file))}>×</button>
            </article>)}</div>
        {phase === 'selecting' && !busy && <section className="cv-frames" aria-label="选择转换帧"><h3>选择动图帧 / 图片页</h3><p>单张静态图片按原图转换；动图和多页图片按下面选择的位置转换。</p>
          {sources.filter((source) => !source.error && (source.frames || 1)>1).map((source) => <FrameChoice key={source.index} source={source} job={taskRef.current!.id!} value={frames[source.index] ?? 0} onChange={(frame) => changeFrame(source.index, frame)} />)}
          {sources.filter((source) => source.error).map((source) => <p role="alert" key={source.index}>{source.name}：{source.error}</p>)}
        </section>}

        </section>
        <aside className="cv-card">
          <h2>02　导出设置</h2>
          <fieldset disabled={locked}><legend>输出格式</legend>
            {formats.map(value => <button key={value} aria-pressed={format === value} onClick={() => setFormat(value)}>
              {value === 'jpeg' ? 'JPG / JPEG' : names[value]}</button>)}
          </fieldset>
          <p>{format === 'jpeg' ? 'JPEG 不支持透明背景，透明区域将填充为所选底色。' : format === 'png' ? 'PNG 无损编码，保留透明背景。' : 'WebP 保留透明背景，适合网页展示。'}</p>
          {format !== 'png' && <>
            <fieldset disabled={locked}><legend>画质</legend>
              {[95, 85, 75].map((q, index) => <button key={q} aria-pressed={q === quality} onClick={() => setQuality(q)}>
                {['高清', '均衡', '轻量'][index]} {q}%</button>)}
            </fieldset>
            <p>画质越低，文件通常越小。高清档同格式单帧直接复制。</p>
          </>}
          {format === 'jpeg' && <fieldset disabled={locked}><legend>透明底填充色 · {background}</legend>
            {['#ffffff', '#000000'].map((color, index) => <button key={color} aria-pressed={background === color}
              onClick={() => setBackground(color)}>{index ? '黑底' : '白底'}</button>)}
            <label>自定义 <input type="color" value={background} onChange={e => setBackground(e.target.value)} /></label>
          </fieldset>}
          <p>动图、多页图片可选择帧/页，导出为静态图片。</p>
          {(busy || cancelling) && <div role="status">
            {cancelling ? '正在取消转换' : titles[phase] || '正在处理'} {percentage !== null && `${percentage}%`}
            <label>上传
              <progress max="100" value={phase === 'uploading' ? percentage ?? undefined : 100} />
            </label>
            <label>{phase === 'inspecting' ? '识别' : '转换'}
              <progress max="100" value={uploading ? 0 : percentage ?? undefined} />
            </label>
            {upload?.total ? `${sizeLabel(upload.loaded)} / ${sizeLabel(upload.total)}` :
              state?.total ? `${state.done} / ${state.total} 张` : ''}
          </div>}
          {!taskRef.current && <button className="cv-primary" disabled={!capabilities || !files.length || locked} onClick={begin}>
            开始转换为 {names[format]}（{files.length} 张）</button>}
          {phase === 'selecting' && !busy && taskRef.current && <button className="cv-primary" onClick={resume}>确认所选帧并开始转换</button>}
          {taskRef.current && <button disabled={cancelling} onClick={cancel}>{cancelling ? '正在取消…' : '取消转换'}</button>}
          <p>转换结果单独暂存 7 天，不进入模板库或合成记录。可在同一浏览器恢复最近一次任务。</p>
        </aside>
      </div>
      {error && <p role="alert">{error}</p>}
      {!!skipped?.length && <details><summary>{skipped.length} 张未能转换</summary>
        {skipped.map(item => <p key={item.index}>{item.name}：{item.error}</p>)}</details>}
      {!!results.length && <section className="cv-card">
        <h2>03　转换结果</h2><p>{results.length} 张成功 · {comparison(inputTotal, outputTotal)}</p>
        <div className="cv-row">
          <button disabled={locked} onClick={reset}>继续转换下一批</button>
          {onImportToWorkbench && <>
            <button disabled={locked || workbenchBusy} onClick={() => send('products')}>导入商品图</button>
            <button disabled={locked || workbenchBusy} onClick={() => send('templates')}>导入模板图</button>
          </>}
          <button className="cv-primary" disabled={locked} onClick={downloadAll}>{packing ? '正在打包…' :
            `下载${selected.length ? '所选' : '全部'} ${chosen.length} 张 ZIP`}</button>
          {!!targets.length && <>
            <button disabled={locked || !replaceable.length} onClick={() => writeLocal('replace', replaceable)}>覆盖原图（{replaceable.length} 张）</button>
            <button disabled={locked} onClick={() => writeLocal('save', targets)}>保存到原图目录</button>
          </>}
          <span role="status">{localProgress || importing || (targets.length ? '未勾选时处理全部成品，另存重名时自动编号' : '未勾选时下载或导入全部成品')}</span>
        </div>
        {report && <div role="status">
          <div className="cv-row">
            <strong>已{report.mode === 'save' ? '保存' : '覆盖'} {report.done} 张 · 失败 {report.failed.length} 张</strong>
            {report.lastPath && <button disabled={locked} onClick={() => getDesktopBridge()?.showItemInFolder(report.lastPath).catch(e => setError(e.message))}>打开所在文件夹</button>}
            {!!report.failed.length && <button disabled={locked} onClick={() => writeLocal(report.mode, report.failed)}>重试失败项（{report.failed.length} 张）</button>}
          </div>
          {report.messages.map((message, i) => <p role="alert" key={i}>{message}</p>)}
        </div>}
        <div className="cv-grid">{results.slice(page*36, (page+1)*36).map((image, index) => {
          const { percent } = savingsSummary(image.input_bytes || 0, image.bytes)
          return <article key={image.id}>
            <input type="checkbox" disabled={locked} aria-label={`选择 ${image.name}`} checked={selectedIds.has(image.id)}
              onChange={e => setSelected(e.target.checked ? [...selected, image.id] : selected.filter(id => id !== image.id))}/>
            <button className="cv-preview" onClick={() => setActive(page*36 + index)}>
              <img src={`${image.url}/thumb`} alt={image.input_name} loading="lazy" />
              {percent !== null && <small>{percent < 0 ? '+' : ''}{(-percent).toFixed(1)}%</small>}
            </button>
            <strong title={image.input_name}>{image.input_name}</strong>
            <small>{image.width} × {image.height} · {comparison(image.input_bytes || 0, image.bytes)}</small>
            {image.warnings.map(warning => <small key={warning}>{warning}</small>)}
            <a download href={image.download_url}>下载 {image.name.split('.').pop()?.toUpperCase()}</a>
          </article>
        })}</div>
        {pageCount > 1 && <div className="cv-row">
          <button disabled={!page} onClick={() => setPage(page-1)}>上一页</button>第 {page+1} / {pageCount} 页
          <button disabled={page+1 === pageCount} onClick={() => setPage(page+1)}>下一页</button>
        </div>}
        {active !== null && <Darkroom images={results} index={active} select={setActive}/>}
      </section>}
    </div>
  </div>
}
