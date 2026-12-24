import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, Download, FileArchive, ImageDown, LayoutTemplate, PackagePlus, RotateCw, X } from 'lucide-react'
import { buildPosterBatchSubmission, type PosterPage } from './posterDesigner.ts'
import {
  cancelStudioBatch, downloadStudioZip, fetchStudioResultsAsFiles, runStreamingStudioBatch,
  pollStudioBatchUntilFinished, retryStudioItems,
  type StudioBatchStatus, type StudioLogoRecord, type WorkbenchMergeStrategy, type WorkbenchTarget,
} from './studioRequest'
import type { TemplateStudioProps } from './TemplateStudio'
import type { StudioLimits } from './studioPreflight'

type Destination = WorkbenchTarget | 'png' | 'zip'
type Recovery = {
  batchId: string
  failedIndices: number[]
  destination: Destination
  strategy: WorkbenchMergeStrategy
  names: string[]
  snapshotKey: PosterPage[]
}

function readableError(message?: string | null) {
  if (!message?.trim()) return '页面未能生成，请重试'
  return /BrokenProcessPool|process pool|terminated abruptly/i.test(message)
    ? '服务端图片渲染进程意外中断，请重试' : message
}

type Options = TemplateStudioProps & {
  pages: PosterPage[]; index: number; defaultFontId: string; logos: StudioLogoRecord[]; limits?: StudioLimits
  files: Map<string, File>; busy: boolean; setExporting: (value: boolean) => void
}

const label = (target: WorkbenchTarget) => target === 'templates' ? '模板图' : '商品图'
function destinationIssue(props: Options, target: WorkbenchTarget, total: number, strategy: WorkbenchMergeStrategy) {
  if (!props.onImportFromStudio) return '主页面暂不可用'
  if (props.workbenchBusy) return '主页面正在合成或检查商品图，请稍后再导入'
  const current = (target === 'templates' ? props.workbenchTemplateCount : props.workbenchProductCount) ?? 0
  if (total + (strategy === 'append' ? current : 0) > 1000) return '主页面' + label(target) + '最多 1000 张，请减少页数或选择替换'
  return ''
}

function savePng(file: File, filename: string) {
  const link = document.createElement('a')
  const url = URL.createObjectURL(file)
  link.href = url
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

export function PosterExport(props: Options) {
  const { pages, index, files, defaultFontId, limits, busy, setExporting } = props
  const latest = useRef(props)
  const menu = useRef<HTMLDetailsElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const running = useRef<AbortController | null>(null)
  const [prompt, setPrompt] = useState<WorkbenchTarget>()
  const [single, setSingle] = useState(false)
  const [strategy, setStrategy] = useState<WorkbenchMergeStrategy>('append')
  const [progress, setProgress] = useState<{ text: string; value: number; cancel?: string }>()
  const [notice, setNotice] = useState<{ text: string; error?: boolean; imported?: boolean; recovery?: Recovery }>()
  const recovery = notice?.recovery
  useLayoutEffect(() => {
    // Discard on the first edit, even if undo later restores the same page references.
    if (recovery && recovery.snapshotKey !== pages) setNotice(undefined)
  }, [pages, recovery])
  const existing = (prompt === 'products' ? props.workbenchProductCount : props.workbenchTemplateCount) ?? 0
  const merge = existing ? strategy : 'append'
  const issue = prompt && destinationIssue(props, prompt, single ? 1 : pages.length, merge)
  useLayoutEffect(() => { latest.current = props })
  useLayoutEffect(() => {
    if (!prompt) return
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [prompt])
  useEffect(() => () => { running.current?.abort() }, [])
  useEffect(() => {
    if (!progress) return
    const guard = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener('beforeunload', guard)
    return () => window.removeEventListener('beforeunload', guard)
  }, [!!progress])

  async function run(destination: Destination, current = false, strategy: WorkbenchMergeStrategy = 'append', retry?: Recovery) {
    if (busy || running.current || (retry && retry.snapshotKey !== pages)) return
    const target = destination === 'zip' || destination === 'png' ? null : destination
    const subset = current ? [pages[index]] : pages
    const count = subset.length
    const controller = new AbortController()
    const { signal } = controller
    running.current = controller
    setExporting(true)
    setPrompt(undefined)
    setNotice(undefined)
    const report = (text: string, value: number) => {
      if (!signal.aborted) setProgress({ text, value, cancel: target ? '取消导入' : '取消导出' })
    }
    report(retry ? '正在重试失败页…' : '正在准备页面…', 0)
    let activeBatch: string | undefined
    signal.addEventListener('abort', () => {
      if (activeBatch) void cancelStudioBatch(activeBatch).catch(() => {})
    }, { once: true })
    try {
      const guard = () => {
        signal.throwIfAborted()
        if (latest.current.pages !== pages) throw new Error('页面已修改，请重新导出')
        const problem = target && destinationIssue(latest.current, target, count, strategy)
        if (problem) throw new Error(problem)
      }
      guard()
      if (count > (limits?.max_files ?? 1000)) throw new Error('页面数量超过单批上限，请分批导出')
      let names: string[]
      let batch: StudioBatchStatus
      let assetShare = 0
      const onStatusUpdate = (status: StudioBatchStatus) => {
        const done = status.done || 0
        const ratio = (done + (status.uploaded || 0)) / (count * 2)
        report(`正在生成无损 PNG · ${done} / ${count} 页`, assetShare + ratio * (0.7 - assetShare))
      }
      if (retry) {
        activeBatch = retry.batchId
        names = retry.names
        await retryStudioItems(retry.batchId, retry.failedIndices, signal)
        batch = await pollStudioBatchUntilFinished(retry.batchId, onStatusUpdate, signal)
      } else {
        for (const page of subset) {
          if (page.backgroundImage?.sourceType === 'logo' && !props.logos.some(l => l.id === page.backgroundImage?.logoId)) {
            throw new Error('背景图已从图片库删除，请重新选择图片')
          }
          if (page.watermarks.some(w => w.enabled && w.source_type === 'logo' && !props.logos.some(l => l.id === w.logo_id))) {
            throw new Error('水印库中的图片已删除，请替换或隐藏对应图层')
          }
        }
        const submission = await buildPosterBatchSubmission(subset, files, defaultFontId, signal, current ? index + 1 : 1)
        const bytes = submission.items.reduce((sum, item) => sum + item.file.size, 0)
          + [...submission.tempWatermarks.values()].reduce((sum, file) => sum + file.size, 0)
        if (limits && bytes > limits.max_batch_bytes) throw new Error('贴图与页面总大小超过上限，请分批导出')
        guard()
        names = submission.items.map(item => item.file.name.replace(/\.[^.]+$/, '.png'))
        batch = await runStreamingStudioBatch({
          ...submission, signal, onStatusUpdate,
          onBatchCreated: id => {
            activeBatch = id
            if (signal.aborted) void cancelStudioBatch(id).catch(() => {})
          },
          onAssetProgress: (uploaded, total) => {
            assetShare = 0.2
            report(`正在上传贴图 · ${uploaded} / ${total}`, assetShare * uploaded / total)
          },
        })
      }
      activeBatch = undefined
      guard()
      const failed = batch.items.filter(item => item.status === 'failed')
      const problem = failed[0] ?? batch.items.find(item => item.status !== 'done' || item.format !== 'png')
      if (batch.status !== 'done' || batch.succeeded !== count || batch.items.length !== count || problem) {
        const recoverable = (batch.status === 'done' || batch.status === 'failed') && batch.items.length === count
          && failed.length > 0 && failed.length < count && batch.items.every(item =>
            item.status === 'failed' || (item.status === 'done' && item.format === 'png'))
        setNotice({
          error: true,
          text: problem ? `第 ${current ? index + 1 : problem.index} 页未完成，${readableError(problem.error)}`
            : readableError(batch.error),
          recovery: recoverable ? {
            batchId: batch.batch_id, failedIndices: failed.map(item => item.index),
            destination, strategy, names, snapshotKey: pages,
          } : undefined,
        })
        return
      }
      if (destination === 'zip') {
        report('正在打包 PNG…', 0.85)
        await downloadStudioZip(batch, undefined, signal)
      } else {
        report(`正在读取成品 · 0 / ${count} 页`, 0.7)
        const indices = subset.map((_, i) => i + 1)
        const results = await fetchStudioResultsAsFiles(batch, indices, {
          signal, onProgress: (done, total) => report(`正在读取成品 · ${done} / ${total} 页`, 0.7 + 0.3 * done / total),
        })
        guard()
        if (results.files.length !== count) throw new Error(results.skipped[0]?.reason || '成品不完整，请重试')
        if (target) {
          // Once the workbench starts applying the files it owns the selection.
          setProgress({ text: '正在更新主页面…', value: 1 })
          const result = await latest.current.onImportFromStudio!(target, results.files, strategy)
          const extra = (result.duplicates ? ` · 去重 ${result.duplicates} 张` : '') +
            (result.failed ? ` · 跳过 ${result.failed} 张` : '')
          setNotice({ text: `已导出 ${result.added} 页到主页面「${label(target)}」 · 主页面共 ${result.total} 张` + extra, imported: true })
          return
        }
        savePng(results.files[0], names[0])
      }
      setNotice({ text: destination === 'zip' ? '已开始下载全部页面 ZIP' : '已开始下载当前页 PNG' })
    } catch (err) {
      if (!signal.aborted) setNotice({ text: readableError(err instanceof Error ? err.message : '导出失败，请重试'), error: true })
    } finally {
      running.current = null
      setProgress(undefined)
      setExporting(false)
    }
  }
  function choose(destination: Destination) {
    if (menu.current) menu.current.open = false
    if (recovery) setNotice(undefined)
    if (destination === 'png' || destination === 'zip') return void run(destination, destination === 'png')
    const count = destination === 'templates' ? props.workbenchTemplateCount : props.workbenchProductCount
    if (pages.length === 1 && !count) return void run(destination)
    setSingle(false)
    setStrategy('append')
    setPrompt(destination)
  }
  const blocked = busy || props.workbenchBusy
  return <>
    <div className="poster-export">
      {props.onImportFromStudio && <button type="button" disabled={blocked} onClick={() => choose('templates')}>
        <LayoutTemplate size={16} />导出到模板图</button>}
      <details ref={menu} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false }}
        onKeyDown={e => { if (e.key === 'Escape') e.currentTarget.open = false }}>
        <summary aria-label="更多导出方式">{!props.onImportFromStudio && '下载'}<ChevronDown size={16} /></summary>
        <div>
          {props.onImportFromStudio && <button type="button" disabled={blocked} onClick={() => choose('products')}>
            <PackagePlus size={16} />导出到商品图</button>}
          <button type="button" disabled={busy} onClick={() => choose('png')}><ImageDown size={16} />下载当前页 (PNG)</button>
          <button type="button" disabled={busy} onClick={() => choose('zip')}><FileArchive size={16} />下载全部 (ZIP)</button>
        </div>
      </details>
    </div>
    {progress ? <div className="poster-notice" role="status">
      <Download size={16} />{progress.text}<progress value={progress.value} max={1} />
      {progress.cancel && <button type="button" onClick={() => running.current?.abort()}>{progress.cancel}</button>}
    </div> : notice ? <div className="poster-notice" role={notice.error ? 'alert' : 'status'}>
      <span>{notice.text}</span>
      {recovery && recovery.snapshotKey === pages && <button type="button" className="studio-btn"
        disabled={busy || (!!props.workbenchBusy && (recovery.destination === 'templates' || recovery.destination === 'products'))}
        onClick={() => void run(recovery.destination, false, recovery.strategy, recovery)}>
        <RotateCw size={14} />重试失败页 ({recovery.failedIndices.length})
      </button>}
      {notice.imported && <button type="button" className="poster-return" onClick={props.onClose}>返回主页面合成</button>}
      <button type="button" aria-label="关闭提示" onClick={() => setNotice(undefined)}><X size={16} /></button>
    </div> : props.workbenchBusy && <div className="poster-notice" role="status">主页面正在合成或检查商品图，完成后可导入</div>}
    {prompt && <dialog ref={dialog} className="poster-dialog" aria-label={'导出到' + label(prompt)}
      onCancel={() => setPrompt(undefined)}>
      <header><strong>导出到{label(prompt)}</strong>
        <button type="button" aria-label="取消" onClick={() => setPrompt(undefined)}><X size={18} /></button></header>
      {pages.length > 1 && <fieldset><legend>导出范围</legend>
        <label><input type="radio" name="poster-range" checked={!single} onChange={() => setSingle(false)} />全部 {pages.length} 页</label>
        <label><input type="radio" name="poster-range" checked={single} onChange={() => setSingle(true)} />仅当前第 {index + 1} 页</label>
      </fieldset>}
      {existing > 0 && <fieldset><legend>合并方式</legend>
        <label><input type="radio" name="poster-merge" checked={merge === 'append'} onChange={() => setStrategy('append')} />追加到现有 {existing} 张后面</label>
        <label><input type="radio" name="poster-merge" checked={merge === 'replace'} onChange={() => setStrategy('replace')} />替换现有 {existing} 张</label>
      </fieldset>}
      {issue && <div role="alert" className="studio-warning-box">{issue}</div>}
      <button className="poster-confirm" type="button" disabled={!!issue || busy}
        onClick={() => void run(prompt, single, merge)}>导出到{label(prompt)}</button>
    </dialog>}
  </>
}
