import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { FileArchive, FolderOpen, LayoutTemplate, PackagePlus, Replace } from 'lucide-react'
import {
  accessCounts, authorizeOriginals, bindOriginalFolder, checkOriginalTargets,
  fileError, inspectOriginalAccess, type OriginalAccess, type OriginalTarget, type RootBindings,
} from './studioFiles'
import { canExportToLocalFolder, type WorkbenchMergeStrategy, type WorkbenchTarget } from './studioRequest'

export type ExportIntent = 'overwrite' | 'folder' | 'zip' | 'workbench_products' | 'workbench_templates'

export function workbenchTarget(intent: ExportIntent): WorkbenchTarget | undefined {
  if (intent === 'workbench_products') return 'products'
  if (intent === 'workbench_templates') return 'templates'
}

interface WorkbenchOptions {
  busy: boolean
  productCount: number
  templateCount: number
  maxProducts?: number
  maxTemplates?: number
  strategy: WorkbenchMergeStrategy
  setStrategy: (strategy: WorkbenchMergeStrategy) => void
}

const choices = [
  ['overwrite', Replace, '覆盖原图'], ['folder', FolderOpen, '另存文件夹'], ['zip', FileArchive, '下载 ZIP'],
  ['workbench_products', PackagePlus, '导入商品图'], ['workbench_templates', LayoutTemplate, '导入模板图'],
] as const

export function StudioExport({ intent, select, targets, previous, problem, results, disabled, action, start,
  close, children, resume, workbench, count = targets.length, reviewFirst }: {
  workbench?: WorkbenchOptions; count?: number; reviewFirst?: boolean
  intent: ExportIntent; select: (intent: ExportIntent) => void; targets: OriginalTarget[]
  previous?: RootBindings; problem: string; results: boolean; disabled: boolean; action: string
  start: (bindings?: RootBindings) => Promise<void>; close: () => void; children: ReactNode; resume?: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const controller = useRef<AbortController | null>(null)
  const [access, setAccess] = useState<OriginalAccess>()
  const remembered = useRef<RootBindings>(new Map(previous))
  const [error, setError] = useState('')
  const [progress, setProgress] = useState('')
  const [paused, setPaused] = useState(!!resume)
  const overwrite = intent === 'overwrite'
  const busy = !!progress
  const counts = access && accessCounts(access)
  const needsFolder = access?.needsFolder.length ?? 0
  const denied = access?.groups.filter(g => g.state === 'denied').flatMap(g => g.targets) ?? []
  const target = workbenchTarget(intent)
  const existing = (target === 'products' ? workbench?.productCount : workbench?.templateCount) ?? 0
  const max = (target === 'products' ? workbench?.maxProducts : workbench?.maxTemplates) ?? 1000
  const noun = target === 'products' ? '商品图' : '模板图'
  const append = !existing || workbench?.strategy !== 'replace'
  const excess = count + (append ? existing : 0) - max
  const warning = !target ? '' : !workbench ? '主页面暂不可用' : workbench.busy
    ? '主页面正在执行合成任务，请等待完成后再导入，或改用其他导出方式'
    : excess > 0 ? `主页面${noun}最多 ${max} 张，本次将超出 ${excess} 张。${append && existing && count <= max ? '可选择替换或减少勾选。' : '请减少图片数量。'}` : ''
  const submitLabel = !target ? action : results ? '导入到' + noun : reviewFirst ? '开始处理并检查' : '处理并导入' + noun
  const blocked = !!warning || overwrite && (!access || !targets.length || !!problem || !!counts?.missing || !!counts?.denied)

  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => { controller.current?.abort(); el.close() }
  }, [])
  useLayoutEffect(() => {
    let stale = false
    setAccess(undefined)
    setError('')
    if (!overwrite) return
    // Reading the panel must never open either a picker or a permission prompt.
    void inspectOriginalAccess(targets, remembered.current).then(plan => {
      if (!stale) setAccess(plan)
    }, err => { if (!stale) setError(fileError(err)) })
    return () => { stale = true }
  }, [targets, overwrite])

  const run = async (optional = false) => {
    if (controller.current || (!optional && (disabled || blocked))) return
    const current = new AbortController()
    controller.current = current
    setError('')
    setProgress('正在准备导出…')
    try {
      if (optional && access) {
        await bindOriginalFolder(access, true)
        setAccess({ ...access })
        return
      }
      if (overwrite && access) {
        const bindings = await authorizeOriginals(access, current.signal, setProgress)
        await checkOriginalTargets(targets, bindings, current.signal, setProgress)
        current.signal.throwIfAborted()
        await start(bindings)
      } else await start()
    } catch (err) {
      if (err instanceof Error && err.name === 'SecurityError') {
        setPaused(true)
        setError('浏览器需要新的点击才能继续。已保留授权进度，请点击「继续授权」。')
      } else if (!(err instanceof Error && err.name === 'AbortError')) setError(fileError(err))
      if (access) setAccess({ ...access })
    } finally {
      // Keep strictly verified optional bindings when the naming controls change.
      access?.bindings.forEach((root, file) => remembered.current.set(file, root))
      controller.current = null
      setProgress('')
    }
  }
  return <dialog ref={dialog} className="studio-modal studio-export-modal" aria-label={results ? '导出成品' : '批量保存确认'}
    onCancel={e => { e.preventDefault(); if (!busy) close() }}>
    <div className="studio-field-row"><h3>{results ? '导出成品' : '批量保存确认'}</h3>
      <button type="button" className="studio-btn" disabled={busy} onClick={close}>取消</button></div>
    <fieldset disabled={busy}>
      <div className="studio-export-choices">
        {choices.filter(([value]) => workbench || !workbenchTarget(value)).map(([value, Icon, label]) =>
          <button key={value} type="button" aria-pressed={intent === value}
            className={'studio-export-choice' + (intent === value ? ' is-active' : '')}
            disabled={value === 'folder' && !canExportToLocalFolder()}
            onClick={() => { setError(''); setPaused(false); workbench?.setStrategy('append'); select(value) }}>
            <Icon size={16}/>{label}
          </button>)}
      </div>
      {target && workbench && <div className="studio-handoff-options">
        <strong>主页面 · {noun}　待导入 {count} 张</strong>
        {existing > 0 && <div className="studio-handoff-strategy" role="radiogroup" aria-label="导入方式">
          <label><input type="radio" name="handoff" checked={append}
            onChange={() => workbench.setStrategy('append')} />追加到现有 {existing} 张后面</label>
          <label><input type="radio" name="handoff" checked={!append}
            onChange={() => workbench.setStrategy('replace')} />替换现有 {existing} 张</label>
        </div>}
        <small>{target === 'templates' ? '仅加入主页面本次待合成的模板队列，不会写入云端共享模板库。'
          : '自动去除重复商品图。导入完成后可继续编辑，或返回主页面合成。'}</small>
        {warning && <div role="alert" className="studio-warning-box">{warning}</div>}
      </div>}
      {overwrite && <div className="studio-field studio-access">
        {counts ? <strong role="status">可直接覆盖 {counts.granted} 张 · 需浏览器确认授权 {counts.prompt} 张</strong>
          : !error && <small>正在查询原图权限…</small>}
        {!!counts?.missing && <small className="studio-warning-inline">未关联原文件 {counts.missing} 张，请重新导入或下载副本</small>}
        {denied.length > 0 && <small className="studio-warning-inline">拒绝授权 {denied.length} 张，请重新导入或下载副本</small>}
        {access && [...access.missing, ...denied].map(({ source }, i) =>
          <small key={i}>{source.path || source.file.name} · 未写入</small>)}
        {!!needsFolder && <div className="studio-warning-box">其中 {needsFolder} 张散图因转格式或改名，需要授权所在文件夹才能原地替换并清理旧图。请选择包含它们的目录，无法共同授权时请分批处理。</div>}
        {access?.groups.some(g => g.state === 'prompt') &&
          <small>文件夹按根统一授权，独立文件可能逐张弹窗，超时可继续。</small>}
        {canExportToLocalFolder() && access?.groups.some(g => g.handle.kind === 'file' && g.state === 'prompt') &&
          <button type="button" className="studio-btn" onClick={() => void run(true)}>选一次公共目录加速授权（可选）</button>}
        {problem && <div className="studio-warning-box">{problem}</div>}
        <details><summary>核对原路径与目标名称 · {targets.length} 张</summary>
          <div className="studio-check-list">{targets.map(({ source, targetName }, i) =>
            <div key={i}>{source.path || source.file.name} → {targetName}</div>)}</div>
        </details>
      </div>}
      {children}
    </fieldset>
    {error && <div role="alert" className="studio-warning-box">{error}</div>}
    <div className="studio-modal-actions">
      {busy ? <>
        <small role="status">{progress}</small>
        {overwrite && <button type="button" className="studio-btn" onClick={() => controller.current?.abort()}>停止</button>}
      </> : <button type="button" className={target ? 'studio-btn studio-btn-primary' : 'studio-btn'} disabled={disabled || blocked}
        onClick={() => void run()}>{overwrite && paused ? '继续授权' : submitLabel}</button>}
    </div>
  </dialog>
}
