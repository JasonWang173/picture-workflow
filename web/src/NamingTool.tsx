import type { Account } from './authEvents'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  acceptMedia, beijingDay, blankGroup, buildPlan, collectFiles, emptySession, extension, fieldProblems, filename,
  inspect, namingType, pending, previewRows, relink, remember, restore, serial,
  stage, type Group, type Inspection, type Issue, type MediaInput, type Row, type Session,
} from './naming'
import NamingCheck, { CheckReport, ConfirmRename } from './NamingCheck'
import { exportApproved, PartialExportError, reconnectFailures, type Retry } from './namingExport'
import { originalRoot, prepareRename, prepareUndo, type RenamePlan, type Undo } from './namingRename'
import NamingFolderPicker from './NamingFolderPicker'
import {
  canPickFolder, droppedMedia, folderItems, listLegacyFiles, listMedia, pickFolder as pickSourceFolder,
  selectedMedia, type FolderListing,
} from './namingFolders'

function sizeLabel(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  const i = Math.min(4, Math.floor(Math.log(bytes) / Math.log(1024)))
  return (bytes / 1024 ** i).toFixed(1) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][i]
}

function TagIcon() {
  return <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
    <path d="M3 4h9l9 9-8 8-10-10z"/><circle cx="8" cy="9" r="1.4" />
  </svg>
}

function Names({ rows, remove }: { rows: Row[]; remove?: (index: number) => void }) {
  return <ol className="nm-names">{rows.map((row, index) =>
    <li key={index}>
      <b>{serial(row.sequence)}</b>
      <div><small>{row.source.file ? '' : '待关联 · '}{row.source.name}</small><span>{row.name}</span></div>
      {remove && <button type="button" aria-label={`移除 ${row.source.name}`} onClick={() => remove(index)}>×</button>}
    </li>)}</ol>
}

function GroupDetails({ rows }: { rows: Row[] }) {
  const [expanded, setExpanded] = useState(false)
  if (!rows.length) return null
  return <details onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>{rows.length} 个文件 · 序号 {serial(rows[0].sequence)}{rows.length > 1 && '–' + serial(rows[rows.length - 1].sequence)} · 查看明细</summary>
    {expanded && <Names rows={rows} />}
  </details>
}

function nextDayDelay() {
  return 86400000 - (Date.now() + 8 * 3600000) % 86400000 + 30
}

export default function NamingTool({ account, open, onClose }: { account: Account; open: boolean; onClose: () => void }) {
  const [session, setSession] = useState<Session>(() => restore(account.username))
  const [today, setToday] = useState(beijingDay)
  const [busy, setBusy] = useState('')
  const [progress, setProgress] = useState(0)
  const [progressTotal, setProgressTotal] = useState(0)
  const [report, setReport] = useState<Inspection | null>(null)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [liveIssues, setLiveIssues] = useState<Issue[]>([])
  const [retry, setRetry] = useState<Retry>()
  const [verify, setVerify] = useState(false)
  const [inPlaceChoice, setInPlace] = useState<boolean>()
  const [folder, setFolder] = useState<FolderListing>()
  const [folderOpen, setFolderOpen] = useState(false)
  const [verifiedRoot, setVerifiedRoot] = useState<FileSystemDirectoryHandle>()
  const [plan, setPlan] = useState<RenamePlan>()
  const [undo, setUndo] = useState<Undo>()
  const retryFiles = useRef<HTMLInputElement>(null)
  const approval = report?.approval ?? null
  const root = originalRoot(approval?.rows ?? []) ?? verifiedRoot
  const inPlace = inPlaceChoice ?? !!root
  const issues = report?.issues ?? []
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [memoryOK, setMemoryOK] = useState(true)
  const [drag, setDrag] = useState(false)
  const modal = useRef<HTMLDialogElement>(null)
  const productInput = useRef<HTMLInputElement>(null)
  const pickFiles = useRef<HTMLInputElement>(null)
  const pickFolder = useRef<HTMLInputElement>(null)
  const matchFiles = useRef<HTMLInputElement>(null)
  const matchFolder = useRef<HTMLInputElement>(null)
  const { groups, draft, editing } = session
  const saved = useMemo(() => buildPlan(groups), [groups])
  const history = useMemo(() => new Map(groups.map(g => [g.product, g.id])), [groups])
  const items = useMemo(() => folderOpen && folder ? folderItems(folder, session) : [], [folderOpen, folder, session])

  useEffect(() => {
    if (!open) return
    const dialog = modal.current!
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    dialog.showModal()
    let timer: number
    const syncDay = () => {
      setToday(beijingDay())
      window.clearTimeout(timer)
      timer = window.setTimeout(syncDay, nextDayDelay())
    }
    syncDay()
    document.addEventListener('visibilitychange', syncDay)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', syncDay)
      document.body.style.overflow = overflow
      dialog.close()
    }
  }, [open])

  useEffect(() => {
    if (!busy) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [busy])

  useEffect(() => {
    if (open && report && !reviewOpen && !plan) modal.current?.querySelector(retry ? '.nm-failures' : '.nm-report')?.scrollIntoView({ block: 'nearest' })
  }, [report, open, retry, reviewOpen, plan])

  if (!open) return null

  const count = groups.reduce((sum, g) => sum + g.sources.length, 0)
  const bytes = groups.reduce((sum, g) => g.sources.reduce((total, s) => total + s.size, sum), 0)
  const missing = [...groups, draft].some(g => g.sources.some(s => !s.file))
  const day = draft.date || today
  const previous = groups.slice(0, editing ?? groups.length).reduce((n, g) => n + (draft.id === g.id ? g.sources.length : 0), 0)
  const current = { ...draft, date: day }
  const problems = fieldProblems(draft)
  const errorInFields = problems[0]?.message
  const invalid = problems.filter(p => draft[p.field])
  function fieldState(field: 'product' | 'creator' | 'id') {
    return invalid.some(p => p.field === field)
      ? { 'aria-invalid': true, 'aria-describedby': 'nm-error-' + field } : {}
  }
  const hasInput = pending(session)
  const hasPreview = !!(draft.product && draft.creator && draft.id)
  const checked = approval?.session === session
  const draftRows = previewRows(current, editing ?? groups.length, previous)
  const quantity = `${history.size} 个商品 · ${count} 个文件 · ${sizeLabel(bytes)}`

  function change(next: Session) {
    if (busy || plan) return
    if (!next.type) setFolder(undefined)
    setVerifiedRoot(undefined)
    setUndo(undefined)
    setInPlace(undefined)
    setReviewOpen(false)
    setReport(null)
    setRetry(undefined)
    setError('')
    setNotice('')
    setSession(next)
    setMemoryOK(remember(next, account.username))
  }

  function update(values: Partial<Group>) {
    change({ ...session, draft: { ...draft, ...values } })
  }

  function focusProduct() {
    window.requestAnimationFrame(() => {
      productInput.current?.focus()
      productInput.current?.scrollIntoView({ block: 'nearest' })
    })
  }

  function start(action: string, total: number) {
    setBusy(action)
    setProgress(0)
    setProgressTotal(total)
    setNotice('')
    setError('')
  }

  async function addFiles(files: MediaInput[]) {
    if (busy || !files.length) return
    if (!session.type || errorInFields) {
      setError(session.type ? errorInFields : '请先选择命名类型')
      return
    }
    start('核对文件内容', files.length)
    try {
      const { added, duplicates, invalid } = await collectFiles(session, files, setProgress)
      if (added.length || duplicates.length) change({
        ...session, draft: { ...draft, sources: [...draft.sources, ...added] },
        skippedDuplicates: (session.skippedDuplicates ?? 0) + duplicates.length,
      })
      if (duplicates.length) setNotice(`已添加 ${added.length} 个，跳过 ${duplicates.length} 个完全重复的文件。${duplicates[0]}。`)
      if (invalid.length) setError(`未添加 ${invalid.length} 个空文件、不可读或不支持的文件（${invalid[0]}）。导入文件夹请点「选择文件夹」。`)
    } catch { setError('读取文件失败，请重新选择。') }
    finally { setBusy('') }
  }

  async function browseFolder(reconnect = false, chooseAnother = false) {
    if (busy || plan || folderOpen) return
    const previous = chooseAnother || reconnect ? undefined : folder
    if (!previous && !canPickFolder()) {
      const input = reconnect ? matchFolder : pickFolder
      input.current?.click()
      return
    }
    start('读取文件夹', 0)
    try {
      const listing = previous && !previous.root ? previous
        : await listMedia(previous?.root ?? await pickSourceFolder('read'), session)
      setFolder(listing)
      if (reconnect) {
        const files = await selectedMedia(listing, [...listing.entries.keys()])
        await reconnectFiles(files)
      } else setFolderOpen(true)
    } catch (err) {
      if (!(err instanceof Error && err.name === 'AbortError')) setError('无法读取该文件夹，请检查权限或重新选择。')
    } finally { setBusy('') }
  }

  async function addFromFolder(paths: string[]) {
    if (!folder || busy || !paths.length) return
    const available = new Set(items.filter(item => !item.usedBy).map(item => item.path))
    if (paths.some(path => !available.has(path))) return
    setFolderOpen(false)
    start('读取所选文件', 0)
    try { await addFiles(await selectedMedia(folder, paths)) }
    catch { setError('所选文件已移动或无法读取，未添加，请重新选择。') }
    finally { setBusy('') }
  }

  async function drop(data: DataTransfer) {
    if (busy || plan || folderOpen || reviewOpen) return
    if (!session.type || errorInFields) {
      setError(session.type ? errorInFields : '请先选择命名类型')
      return
    }
    start('读取拖入的文件', 0)
    try {
      const result = await droppedMedia(data, folder?.root ?? verifiedRoot)
      if (Array.isArray(result)) await addFiles(result)
      else {
        setFolder(await listMedia(result, session))
        setFolderOpen(true)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取失败，请重新选择。')
    } finally { setBusy('') }
  }

  function stageGroup() {
    if (errorInFields || !draft.sources.length) return
    const next = stage(session, beijingDay(), account.username)
    change(next)
    setNotice(`已${editing === null ? '暂存' : '更新'}「${draft.product}」的 ${draft.sources.length} 个文件。可继续添加商品或检查全部命名。`)
    focusProduct()
  }

  async function reconnectFiles(files: MediaInput[]) {
    if (busy || !files.length) return
    start('核对原文件', files.length)
    try {
      if (retry) {
        const result = await reconnectFailures(retry, files, setProgress)
        if (result.matched && report) {
          const approved = result.retry.approval
          setUndo(undefined)
          setSession(approved.session)
          setMemoryOK(remember(approved.session, account.username))
          setReport({ ...report, approval: approved })
        }
        setRetry(result.retry)
        setNotice(`已重新关联 ${result.matched} 个失败项。仅接受文件名与内容一致的原文件。`)
      } else {
        const next = await relink(session, files, setProgress)
        change(next)
        const left = [...next.groups.filter((_, i) => i !== next.editing), next.draft]
          .reduce((n, g) => n + g.sources.filter(s => !s.file).length, 0)
        setNotice(left ? `仍有 ${left} 个文件待关联。无法唯一匹配时请编辑该组，移除失效项后重新添加。` : '原文件已关联，请重新检查命名。')
      }
    } catch { setError('关联失败，请重新选择原文件。') }
    finally { setBusy('') }
  }

  function reconnect(input: HTMLInputElement) {
    const files = Array.from(input.files || [])
    input.value = ''
    void reconnectFiles(files)
  }

  function editGroup(index: number) {
    if (hasInput && !window.confirm('有尚未暂存的修改。放弃这些修改并编辑所选商品？')) return
    change({ ...session, editing: index, draft: groups[index] })
    focusProduct()
  }

  function removeGroup(index: number) {
    if (!window.confirm(`从清单移除第 ${index + 1} 组「${groups[index].product}」？原文件不受影响。`)) return
    change({ ...session, groups: groups.filter((_, n) => n !== index) })
  }

  async function checkAll() {
    if (busy || !count || hasInput) return
    if (retry && !window.confirm('重新检查将结束本次失败重试。再次导出会处理全部文件。继续吗？')) return
    start('检查', count)
    setRetry(undefined)
    setReport(null)
    setLiveIssues([])
    setReviewOpen(true)
    let lastUpdate = 0
    try {
      const result = await inspect(session, (done, issues) => {
        // Publish completed rows together to avoid re-rendering a long list for each file.
        const now = performance.now()
        if (done !== 1 && now - lastUpdate < 50) return
        lastUpdate = now
        setProgress(done)
        setLiveIssues(issues.slice())
      })
      setProgress(result.count)
      setReport(result)
    } catch {
      setReviewOpen(false)
      setError('检查中断，请确认原文件仍可访问后重试。')
    } finally { setBusy('') }
  }

  async function chooseOriginal(revert?: Undo) {
    if (busy || retry || plan || (!revert && !checked)) return
    setReviewOpen(false)
    start(revert ? '核对撤销清单' : '核对原文件夹', revert?.jobs.length ?? count)
    try {
      const pending = revert
        ? await prepareUndo(session, revert, setProgress)
        : await prepareRename(session, approval, setProgress, root ? async () => root : undefined)
      if (!revert) setVerifiedRoot(pending.root)
      if (pending.pairs.length) setPlan(pending)
      else setNotice('所有文件名已经符合要求，没有修改文件。')
    } catch (reason) {
      if (reason instanceof Error && reason.name === 'AbortError') setNotice('已取消选择，未修改文件。')
      else setError(reason instanceof Error ? reason.message : '无法核对原文件夹。')
    } finally { setBusy('') }
  }

  async function applyRename() {
    if (!plan || busy) return
    setPlan(undefined)
    const action = plan.reverting ? '恢复原名' : '原路径重命名'
    start(action + '并逐字节校验', plan.pairs.length)
    try {
      const result = await plan.apply(session, setProgress)
      setUndo(result.undo)
      setReport(null)
      setVerifiedRoot(undefined)
      setInPlace(undefined)
      if (result.completed) {
        setSession(result.session)
        setMemoryOK(remember(result.session, account.username))
      }
      if (result.error) {
        setError(`${action}已停止，完成 ${result.completed} / ${plan.pairs.length} 个。 ${result.error}`)
      } else {
        setNotice(`「${plan.folder}」已${plan.reverting ? '恢复' : '重命名'} ${result.completed} 个文件，逐字节校验全部一致。`)
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '操作中断，请检查原文件夹。')
      setReport(null)
    } finally { setBusy('') }
  }

  async function exportFiles() {
    if (!checked || busy) return
    if (inPlace && !retry) return chooseOriginal()
    setReviewOpen(false)
    start(verify ? '导出并逐字节校验' : '导出', retry?.failures.length ?? count)
    try {
      const folder = await exportApproved(session, approval, setProgress, undefined, verify, retry)
      setRetry(undefined)
      setNotice(`已导出 ${count} 个文件至「${folder}」。${verify ? '逐字节校验全部一致。' : '文件大小核对一致。'}原文件已保留。`)
    } catch (reason) {
      if (reason instanceof PartialExportError) {
        setRetry(reason.retry)
        setError(reason.message)
      } else if (reason instanceof Error && reason.name === 'AbortError') {
        setNotice('已取消选择保存位置，清单仍保留。')
      } else {
        setError(reason instanceof Error ? reason.message : '无法写入文件夹，请检查权限。')
        setReport(null)
        setRetry(undefined)
      }
    } finally { setBusy('') }
  }

  const exportLabel = !inPlace ? '确认一键导出' : root ? '核对原路径改名' : '选择原文件夹'
  const exportOptions = <div className="nm-export-options">
    <div role="radiogroup" aria-label="导出方式">
      <label><input type="radio" name="nm-destination" checked={!inPlace} disabled={!!busy}
        onChange={() => setInPlace(false)} />新建文件夹</label>
      <label><input type="radio" name="nm-destination" checked={inPlace} disabled={!!busy}
        onChange={() => setInPlace(true)} />原路径重命名</label>
    </div>
    {inPlace ? <small className="nm-source-hint" title={root?.name}>
      {root ? `原文件夹 · ${root.name}` : '请选择存放这批文件的原文件夹'} · 重名时停止
    </small>
      : <label className="nm-verify"><input type="checkbox" checked={verify} disabled={!!busy}
        onChange={e => setVerify(e.target.checked)} />导出后逐字节校验 <small>保留原文件</small></label>}
  </div>
  const close = () => { if (!busy && !plan && !folderOpen) { setDrag(false); onClose() } }
  return <dialog ref={modal} className={`nm-dialog${session.type ? '' : ' nm-intro'}`}
    aria-labelledby="nm-title" onCancel={e => { e.preventDefault(); close() }}
    onDragOver={e => { e.preventDefault(); if (!busy) setDrag(true) }}
    onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrag(false) }}
    onDrop={e => { e.preventDefault(); setDrag(false); void drop(e.dataTransfer) }}>
    <header className="nm-header">
      <span className="nm-mark"><TagIcon /></span>
      <h2 id="nm-title">命名器</h2>
      <span className="nm-local">{account.username} · 仅在本机处理</span>
      <button type="button" className="nm-close" onClick={close} disabled={!!busy} aria-label="关闭命名器">×</button>
    </header>
    {!session.type ? <div className="nm-choose">
      <h3>选择命名类型</h3>
      <button className="nm-rule" onClick={() => { change({ ...session, type: namingType, draft: blankGroup(account.username) }); focusProduct() }}>
        <span><strong>{namingType}</strong><small>按商品分别编号，保留文件原格式</small></span>
        <b aria-hidden="true">→</b>
      </button>
      <p>填写商品名称、创作者和商品 ID 后，即可预览完整文件名。</p>
      {error && <p role="alert">{error}</p>}
    </div> : <>
      <div className="nm-body">
        <fieldset className="nm-editor" disabled={!!busy}>
          <div className="nm-section"><h3>{editing === null ? '添加商品' : `编辑第 ${editing + 1} 组`}</h3>
            <span className="nm-rule-name">{namingType}</span>
          </div>
          <div className="nm-fields" onPaste={event => {
            // Single-line inputs silently strip CR/LF before onChange.
            const text = event.clipboardData.getData('text/plain')
            const at = text.search(/[\r\n]/)
            if (at === -1) return
            event.preventDefault()
            setError(`粘贴内容第 ${Array.from(text.slice(0, at)).length + 1} 位有换行符，未粘贴。请复制单行文字。`)
          }}>
            <label>商品名称
              <input ref={productInput} list="nm-products" value={draft.product} placeholder="例如 洁柔抽纸" autoComplete="off" {...fieldState('product')}
                onChange={e => {
                  const product = e.target.value
                  const known = history.get(product)
                  const old = history.get(draft.product)
                  update({ product, id: known ?? (draft.id === old ? '' : draft.id) })
                }} />
              <datalist id="nm-products">{[...history].map(([name, id]) => <option key={name} value={name}>{id}</option>)}</datalist>
            </label>
            <label>创作者<input value={draft.creator} placeholder={`例如 ${account.username}`} autoComplete="off" {...fieldState('creator')}
              onChange={e => update({ creator: e.target.value })}/></label>
            <label>商品 ID<input value={draft.id} inputMode="numeric" placeholder="输入商品数字 ID" autoComplete="off" {...fieldState('id')}
              onChange={e => update({ id: e.target.value })}/></label>
          </div>
          <div className="nm-guidance" aria-live="polite">
            {invalid.length ? invalid.map(p =>
              <p key={p.field} id={'nm-error-' + p.field} className="nm-field-error">{p.message}</p>)
              : <small>{hasInput && errorInFields ? errorInFields : '请勿输入空格或符号，商品 ID 仅用数字 0–9。'}</small>}
          </div>
          <div className="nm-preview">
            <div><span>命名预览</span><small>北京时间 · {day}</small></div>
            <strong aria-live="polite">{hasPreview ? filename(current, previous + 1,
              extension(draft.sources[0]?.name || '示例.mp4')) : '填写上方三项信息后显示完整文件名'}</strong>
            <small>{draft.sources.length ? '按添加顺序编号，保留每个文件的原后缀' : '暂以 .mp4 为例，添加文件后以原后缀为准'}</small>
          </div>
          <div className={`nm-drop${drag ? ' is-dragging' : ''}`}>
            <strong>拖入视频或图片</strong>
            <div>
              <button type="button" disabled={!!errorInFields} onClick={() => pickFiles.current?.click()}>选择文件</button>
              <button type="button" disabled={!!errorInFields} onClick={() => void browseFolder()}>{folder ? '从原文件夹选取' : '选择文件夹'}</button>
            </div>
            {folder && <div className="nm-source">
              <small title={folder.name}>{folder.name}</small>
              <button type="button" className="nm-plain" disabled={!!errorInFields} onClick={() => void browseFolder(false, true)}>更换文件夹</button>
            </div>}
            <input ref={pickFiles} type="file" multiple hidden accept={acceptMedia}
              onChange={e => { addFiles(Array.from(e.target.files || [])); e.target.value = '' }} />
            <input ref={pickFolder} type="file" multiple hidden {...{ webkitdirectory: '', directory: '' }}
              onChange={e => {
                const files = Array.from(e.target.files || [])
                e.target.value = ''
                if (files.length) { setFolder(listLegacyFiles(files)); setFolderOpen(true) }
              }} />
          </div>
          {draftRows.length > 0 && <><p className="nm-subtitle">本组 {draftRows.length} 个文件 · 原名与新名称</p>
            <Names rows={draftRows} remove={index => update({ sources: draft.sources.filter((_, n) => n !== index) })} /></>}
          <div className="nm-actions">
            {hasInput && <button onClick={() => {
              if (draft.sources.length && !window.confirm('放弃本组未暂存的修改？')) return
              const creator = editing === null && draft.creator ? draft.creator : account.username
              change({ ...session, editing: null, draft: blankGroup(creator) })
            }}>{editing === null ? '清除本组' : '取消编辑'}</button>}
            <button className="nm-stage" disabled={!!errorInFields || !draft.sources.length} onClick={stageGroup}>
              {editing === null ? '确认命名并暂存' : '保存修改'}</button>
          </div>
        </fieldset>
        <section className="nm-queue" aria-label="待导出清单">
          <div className="nm-section">
            <h3>待导出清单 <span>{groups.length} 组</span></h3>
            <button className="nm-plain" disabled={!!busy} onClick={() => {
              if (window.confirm('清空本次任务？暂存的命名、文件关联和未保存的输入都会移除，电脑里的文件不会删除。')) change(emptySession(account.username))
            }}>清空本次任务</button>
          </div>
          {retry && <section className="nm-failures" aria-label="导出失败明细">
            <strong>待重试 · {retry.failures.length} 个文件</strong>
            <small>成功项已保留在「{retry.folder.name}」。修改清单或刷新会结束本次重试。</small>
            <ol>{retry.failures.map(({ row, reason }) => <li key={row.name}>
              <b>第 {row.group + 1} 组 · {row.source.name}</b><span>{reason}</span>
            </li>)}</ol>
            <button disabled={!!busy} onClick={() => retryFiles.current?.click()}>重新关联失败的原文件</button>
            <input ref={retryFiles} type="file" multiple hidden accept={acceptMedia} onChange={e => void reconnect(e.target)} />
          </section>}
          {report && <CheckReport report={report} onDetails={!retry && !busy ? () => setReviewOpen(true) : undefined} />}
          {missing && <div className="nm-relink">
            <span>清单已恢复。请重新选择原文件，系统会核对文件内容并按原顺序关联。</span>
            <button disabled={!!busy} onClick={() => matchFiles.current?.click()}>重新关联原文件</button>
            <button disabled={!!busy} onClick={() => void browseFolder(true)}>关联文件夹</button>
            <input hidden type="file" multiple ref={matchFiles} accept={acceptMedia} onChange={e => reconnect(e.target)} />
            <input hidden type="file" multiple ref={matchFolder} {...{ webkitdirectory: '', directory: '' }} onChange={e => reconnect(e.target)} />
          </div>}
          {!groups.length ? <div className="nm-empty">
            <span aria-hidden="true"><TagIcon /></span>
            <strong>暂存的商品将显示在这里</strong>
            <p>每个商品从 01 开始编号，同一商品继续编号。<br />全部暂存后，检查命名再一起导出。</p>
          </div> : <div className="nm-groups">{groups.map((g, index) => {
            const rows = saved[index]
            const messages = issues.filter(i => i.group === index)
            return <article className={`nm-group${messages.length ? ' nm-invalid' : ''}${editing === index ? ' nm-editing' : ''}`} key={index}>
              <div className="nm-group-head">
                <b>{serial(index + 1)}</b>
                <div><strong>{g.product}</strong><small>{g.creator} · ID {g.id} · {g.date}</small></div>
                <button className="nm-plain" disabled={!!busy || index === editing} onClick={() => editGroup(index)}>{editing === index ? '编辑中' : '编辑'}</button>
                <button className="nm-plain" disabled={!!busy || editing !== null} onClick={() => removeGroup(index)}>移除</button>
              </div>
              {[...new Set(messages.map(m => m.message))].map(message => <p key={message} className="nm-field-error">{message}</p>)}
              <GroupDetails rows={rows} />
            </article>
          })}</div>}
        </section>
      </div>
      <footer className="nm-footer">
        <div aria-live="polite">
          {!memoryOK && <p role="alert">浏览器无法保存本次清单，刷新网页将丢失文件关联。</p>}
          {error && <p role="alert">{error}</p>}
          {notice && <p className="nm-notice">{notice}</p>}
          {busy && <div className="nm-progress"><span>正在{busy}{progressTotal > 0 ? ` ${progress} / ${progressTotal}` : '…'}</span>
            <progress value={progressTotal ? progress : undefined} max={progressTotal || 1}/></div>}
          {!busy && checked && !retry && !notice && !error && <p className="nm-notice">✓ 检查通过，可以导出</p>}
          {!busy && !!issues.length && <p role="alert">检查未通过 · {issues.length} 项问题。{issues[0].group >= 0 && `第 ${issues[0].group + 1} 组 · `}{issues[0].message}</p>}
        </div>
        {undo && !retry && !busy && <div className="nm-undo">
          <button type="button" onClick={() => void chooseOriginal(undo)}>撤销本次改名（{undo.jobs.length}）</button>
          <small>修改清单或刷新页面前可撤销</small>
        </div>}
        <div className="nm-bottom">
          <div><strong>{quantity}</strong>
            {checked && !retry && !reviewOpen ? exportOptions
              : <small>{hasInput ? '有未暂存的内容，请先保存或清除本组' : retry ? '仅重试失败项，原文件夹和序号不变' : '检查通过后可选择新建文件夹或原路径重命名'}</small>}
          </div>
          {busy === '检查' ? <button className="nm-check" onClick={() => setReviewOpen(true)}>查看检查进度</button>
            : <button disabled={!!busy || !count || hasInput} className="nm-check" onClick={() => void checkAll()}>检查全部命名</button>}
          <button disabled={!!busy || !checked} className="nm-export" onClick={() => void exportFiles()}>{retry ? `仅重试失败项（${retry.failures.length}）` : exportLabel}</button>
        </div>
      </footer>
      {folderOpen && folder && <NamingFolderPicker folder={folder.name} product={draft.product} id={draft.id}
        items={items} onCancel={() => setFolderOpen(false)} onAdd={paths => void addFromFolder(paths)} />}
      {reviewOpen && <NamingCheck groups={groups} plan={saved} count={count}
        done={report?.count ?? progress} issues={report?.issues ?? liveIssues} report={report}
        options={exportOptions} exportLabel={exportLabel} onClose={() => setReviewOpen(false)} onExport={() => void exportFiles()} />}
      {plan && <ConfirmRename plan={plan} onCancel={() => { setPlan(undefined); setNotice('已取消，未修改文件。') }}
        onConfirm={() => void applyRename()} />}
    </>}
  </dialog>
}
