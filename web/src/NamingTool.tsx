import type { Account } from './authEvents'
import { isDesktopApp } from './desktopBridge'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import { ArrowLeft, ArrowDown, ArrowUp, ArrowUpDown, Files, FolderOpen, ListChecks, Moon, Settings2, ShieldCheck, Sun, Tag, X } from 'lucide-react'
import { useGlassTheme } from './styles/useGlassTheme'
import './styles/liquidGlass.css'
import './naming.css'
import './namingGlass.css'
import FilenameAnatomy from './naming/FilenameAnatomy'
import { blockTone } from './naming/tokenTone'
import RuleManagerModal from './naming/RuleManagerModal'
import ProductCatalogStrip from './naming/ProductCatalogStrip'
import { BUILTIN_RULE, fetchNamingRules, formatRuleDate, naturalSortSources, ruleBlocks, ruleFieldValue,
  ruleHasProductIdPair, sanitizeFieldInput, setRuleFieldValue, type NamingRule } from './namingRules'
import {
  acceptMedia, beijingDay, blankGroup, buildPlan, collectFiles, emptySession, fieldProblems, groupTitle,
  inspect, matchesRule, pending, previewRows, productKey, relink, remember, restore, serial,
  stage, type Group, type Inspection, type Issue, type MediaInput, type Row, type Session,
} from './naming'
import NamingCheck, { CheckReport, ConfirmRename } from './NamingCheck'
import { exportApproved, PartialExportError, reconnectFailures, type Retry } from './namingExport'
import { originalRoot, prepareRename, prepareUndo, type RenamePlan, type Undo } from './namingRename'
import NamingFolderPicker from './NamingFolderPicker'
import {
  canPickFolder, droppedMedia, folderItems, listLegacyFiles, listMedia, pickFolder as pickSourceFolder,
  pickNativeFolder, pickNativeMedia, selectedMedia, type FolderListing,
} from './namingFolders'

const pointerLight = window.matchMedia('(pointer: fine) and (prefers-reduced-motion: no-preference)')
const glassPointerHandlers = {
  onPointerMove(event: PointerEvent<HTMLElement>) {
    if (!pointerLight.matches || event.pointerType === 'touch') return
    const el = event.currentTarget
    const rect = el.getBoundingClientRect()
    el.style.setProperty('--mx', Math.round(event.clientX - rect.left) + 'px')
    el.style.setProperty('--my', Math.round(event.clientY - rect.top + el.scrollTop) + 'px')
    el.style.setProperty('--hop', '1')
  },
  onPointerLeave(event: PointerEvent<HTMLElement>) {
    event.currentTarget.style.removeProperty('--hop')
  },
}

function sizeLabel(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  const i = Math.min(4, Math.floor(Math.log(bytes) / Math.log(1024)))
  return (bytes / 1024 ** i).toFixed(1) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][i]
}

function Names({ rows, move, remove }: { rows: Row[]; move?: (index: number, offset: number) => void; remove?: (index: number) => void }) {
  return <ol className="nm-names">{rows.map((row, index) =>
    <li key={index}>
      <b>{serial(row.sequence)}</b>
      <div><small title={row.source.nativePath}>{row.source.file ? '' : '待关联 · '}{row.source.name}</small><span>{row.name}</span></div>
      {move && <>
        <button aria-label={'上移 ' + row.source.name} disabled={!index} onClick={() => move(index, -1)}><ArrowUp size={15}/></button>
        <button aria-label={'下移 ' + row.source.name} disabled={index === rows.length - 1} onClick={() => move(index, 1)}><ArrowDown size={15}/></button>
      </>}
      {remove && <button type="button" aria-label={`移除 ${row.source.name}`} onClick={() => remove(index)}><X size={15}/></button>}
    </li>)}</ol>
}

function GroupDetails({ rows, pad }: { rows: Row[]; pad?: number }) {
  const [expanded, setExpanded] = useState(false)
  if (!rows.length) return null
  return <details onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>{rows.length} 个文件{pad && ' · 序号 ' + String(rows[0].sequence).padStart(pad, '0') +
      (rows.length > 1 ? '–' + String(rows[rows.length - 1].sequence).padStart(pad, '0') : '')} · 查看明细</summary>
    {expanded && <Names rows={rows} />}
  </details>
}

function nextDayDelay() {
  return 86400000 - (Date.now() + 8 * 3600000) % 86400000 + 30
}

export default function NamingTool({ account, open, onClose }: { account: Account; open: boolean; onClose: () => void }) {
  const [session, setSession] = useState<Session>(() => {
    const saved = restore(account.username)
    return { ...saved, type: saved.type || BUILTIN_RULE.name, ruleId: saved.ruleId ?? BUILTIN_RULE.id }
  })
  const { dark, toggleTheme } = useGlassTheme(open)
  const [rules, setRules] = useState<NamingRule[]>([BUILTIN_RULE])
  const [rulesError, setRulesError] = useState('')
  const [loadingRules, setLoadingRules] = useState(true)
  const [managerOpen, setManagerOpen] = useState(false)
  const [focusedField, setFocusedField] = useState<string>()
  const [paste, setPaste] = useState<{ field: string; text: string; at: number }>()
  const [seqText, setSeqText] = useState<string>()
  const selected = rules.find(r => r.id === session.ruleId)
  const rule = selected ?? BUILTIN_RULE
  const blocks = ruleBlocks(rule)
  const pair = ruleHasProductIdPair(rule)
  const inputs = blocks.filter(b => b.kind === 'field' || b.kind === 'creator')
  const date = blocks.find(b => b.kind === 'date')
  const seq = blocks.find(b => b.kind === 'seq')
  const productId = inputs.find(b => b.kind === 'field' && b.id === 'id')
  const unavailable = !selected || !matchesRule(session, selected)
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
  const issues = report?.issues ?? []
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [memoryOK, setMemoryOK] = useState(true)
  const [drag, setDrag] = useState(false)
  const workspace = useRef<HTMLElement>(null)
  const productInput = useRef<HTMLInputElement>(null)
  const pickFiles = useRef<HTMLInputElement>(null)
  const pickFolder = useRef<HTMLInputElement>(null)
  const matchFiles = useRef<HTMLInputElement>(null)
  const matchFolder = useRef<HTMLInputElement>(null)
  const { groups, draft, editing } = session
  const saved = useMemo(() => buildPlan(groups, rule), [groups, rule])
  const root = useMemo(() => originalRoot(saved.flat()) ?? verifiedRoot, [saved, verifiedRoot])
  const desktop = isDesktopApp()
  const inPlace = inPlaceChoice ?? (desktop || !!root)
  const history = useMemo(() => new Map(groups.map(g => [g.product, g.id])), [groups])
  const items = useMemo(() => folderOpen && folder ? folderItems(folder, session, rule) : [], [folderOpen, folder, session, rule])

  useEffect(() => {
    if (!open) return
    let active = true
    setLoadingRules(true)
    setRulesError('')
    fetchNamingRules().then(items => {
      if (!active) return
      const next = [BUILTIN_RULE, ...items.filter(item => item.id !== BUILTIN_RULE.id)]
      setRules(next)
    }).catch(() => { if (active) setRulesError('团队规则暂时无法加载，本机仍可使用内置规则。') })
      .finally(() => { if (active) setLoadingRules(false) })
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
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
      active = false
    }
  }, [open])

  useEffect(() => {
    if (!busy) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [busy])

  useEffect(() => {
    if (open && report && !reviewOpen && !plan) workspace.current?.querySelector(retry ? '.nm-failures' : '.nm-report')?.scrollIntoView({ block: 'nearest' })
  }, [report, open, retry, reviewOpen, plan])

  useLayoutEffect(() => {
    if (!open) return
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
      event.preventDefault()
      const dialog = workspace.current?.querySelector('dialog[open]')
      if (dialog) dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
      else if (!busy) { setDrag(false); onClose() }
    }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [open, busy, onClose])

  if (!open) return null

  const count = groups.reduce((sum, g) => sum + g.sources.length, 0)
  const bytes = groups.reduce((sum, g) => g.sources.reduce((total, s) => total + s.size, sum), 0)
  const missing = [...groups, draft].some(g => g.sources.some(s => !s.file))
  const defaultDay = editing === null ? today : groups[editing].date
  const day = draft.date || defaultDay
  const previous = saved.slice(0, editing ?? groups.length).reduce((n, rows, i) =>
    productKey(groups[i], rule) === productKey(draft, rule) && rows.length ? Math.max(n, rows[rows.length - 1].sequence) : n, 0)
  const current = { ...draft, date: day }
  const problems = fieldProblems(draft, rule)
  const errorInFields = problems[0]?.message
  function rawValue(field: string) {
    if (seq?.id === field) return seqText ?? String(draft.startSeq ?? '')
    if (date?.id === field) return draft.date
    const block = inputs.find(b => b.id === field)
    return block?.kind === 'creator' ? draft.creator : ruleFieldValue(draft, { id: field })
  }
  const invalid = problems.filter(p => rawValue(p.field))
  const errors = invalid.map(p => p.field)
  if (paste) errors.push(paste.field)
  function fieldState(field: string) {
    return {
      'aria-invalid': errors.includes(field),
      'aria-describedby': errors.includes(field) ? 'nm-error-' + field : undefined,
      onFocus: () => setFocusedField(field), onBlur: () => setFocusedField(undefined),
      onPaste: (event: React.ClipboardEvent<HTMLInputElement>) => {
        const text = event.clipboardData.getData('text/plain')
        const at = text.search(/[\r\n]/)
        if (at < 0) return
        event.preventDefault()
        const input = event.currentTarget
        const next = input.value.slice(0, input.selectionStart ?? 0) + text + input.value.slice(input.selectionEnd ?? input.value.length)
        setPaste({ field, text: next, at: Array.from(text.slice(0, at)).length + 1 })
      },
    }
  }
  const hasInput = pending(session, rule) || !!paste
  const checked = approval?.session === session && !unavailable && !paste
  const draftRows = previewRows(current, editing ?? groups.length, previous, rule)
  const sequence = draft.startSeq ?? previous + 1
  const productCount = new Set(groups.map(group => productKey(group, rule))).size
  const quantity = `${pair ? productCount + ' 个商品' : groups.length + ' 组'} · ${count} 个文件 · ${sizeLabel(bytes)}`

  function change(next: Session) {
    if (busy || plan) return
    setPaste(undefined)
    if (next.draft.startSeq === undefined || next.editing !== editing) setSeqText(undefined)
    setVerifiedRoot(undefined)
    setUndo(undefined)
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

  function setField(field: string, value: string) {
    const block = blocks.find(b => b.id === field)
    if (block?.kind === 'seq') {
      setSeqText(value)
      update({ startSeq: !value ? undefined : /^[0-9]{1,4}$/.test(value) ? Number(value) : 0 })
    } else if (block?.kind === 'field') update(setRuleFieldValue(draft, field, value))
    else if (block?.kind === 'date' || block?.kind === 'creator') update({ [block.kind]: value })
  }

  function clean(field: string, raw: string) {
    const block = blocks.find(b => b.id === field)
    if (!block || block.kind === 'fixed' || block.kind === 'original') return
    const charset = block.kind === 'field' ? block.charset : block.kind === 'seq' ? 'startSeq' : block.kind
    setField(field, sanitizeFieldInput(charset, raw))
  }

  function switchRule(next: NamingRule) {
    if (next === selected && !unavailable) return
    if (groups.length && !window.confirm('切换规则会重新生成全部待导出名称，需要再次检查。继续吗？')) return
    change({ ...session, type: next.name, ruleId: next.id, ruleUpdatedAt: next.updated_at })
  }

  function move(index: number, offset: number) {
    const sources = draft.sources.slice()
    const [source] = sources.splice(index, 1)
    sources.splice(index + offset, 0, source)
    update({ sources })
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

  async function browseFiles(reconnect = false) {
    if (busy || plan || folderOpen) return
    if (!desktop) {
      const input = reconnect ? (retry ? retryFiles : matchFiles) : pickFiles
      input.current?.click()
      return
    }
    start('读取所选文件', 0)
    try {
      const files = await pickNativeMedia()
      if (files) await (reconnect ? reconnectFiles(files) : addFiles(files))
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法读取所选文件，请重新选择。')
    } finally { setBusy('') }
  }

  async function browseFolder(reconnect = false, chooseAnother = false) {
    if (busy || plan || folderOpen) return
    const previous = chooseAnother || reconnect ? undefined : folder
    if (!previous && !desktop && !canPickFolder()) {
      const input = reconnect ? matchFolder : pickFolder
      input.current?.click()
      return
    }
    start('读取文件夹', 0)
    try {
      const listing = previous && !previous.root ? previous
        : desktop ? await pickNativeFolder()
        : await listMedia(previous?.root ?? await pickSourceFolder('read'), session)
      if (!listing) return
      setFolder(listing)
      if (reconnect) {
        const files = await selectedMedia(listing, [...listing.entries.keys()])
        await reconnectFiles(files)
      } else setFolderOpen(true)
    } catch (err) {
      if (!(err instanceof Error && err.name === 'AbortError'))
        setError(desktop && err instanceof Error ? err.message : '无法读取该文件夹，请检查权限或重新选择。')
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
    if (busy || plan || folderOpen || reviewOpen || managerOpen) return
    start('读取拖入的文件', 0)
    try {
      const result = await droppedMedia(data, folder?.root ?? verifiedRoot)
      if (Array.isArray(result)) {
        if (desktop && !result.length) setError('没有可用的视频或图片，请重新拖入。')
        else await addFiles(result)
      } else {
        setFolder(await listMedia(result, session))
        setFolderOpen(true)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取失败，请重新选择。')
    } finally { setBusy('') }
  }

  function stageGroup() {
    if (errorInFields || paste || unavailable || !draft.sources.length) return
    const next = stage(session, beijingDay(), account.username, rule)
    change(next)
    setNotice(`已${editing === null ? '暂存' : '更新'}「${groupTitle(draft, editing ?? groups.length, rule)}」的 ${draft.sources.length} 个文件。可继续添加文件或检查全部命名。`)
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
    if (hasInput && !window.confirm('有尚未暂存的修改。放弃这些修改并编辑所选文件组？')) return
    change({ ...session, editing: index, draft: groups[index] })
    focusProduct()
  }

  function removeGroup(index: number) {
    if (!window.confirm(`从清单移除「${groupTitle(groups[index], index, rule)}」？原文件不受影响。`)) return
    change({ ...session, groups: groups.filter((_, n) => n !== index) })
  }

  async function checkAll() {
    if (busy || !count || hasInput || unavailable) return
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
      }, rule)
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
        : await prepareRename(session, approval, setProgress, root ? async () => root : undefined, rule)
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
    start(plan.root ? action + '并逐字节校验' : action, plan.pairs.length)
    try {
      const result = await plan.apply(session, setProgress)
      setUndo(result.undo)
      setReport(null)
      setVerifiedRoot(undefined)
      setInPlace(undefined)
      if (result.completed) {
        if (!plan.root) setFolder(undefined)
        setSession(result.session)
        setMemoryOK(remember(result.session, account.username))
      }
      if (result.error) {
        setError(`${action}已停止，完成 ${result.completed} / ${plan.pairs.length} 个。 ${result.error}`)
      } else {
        const suffix = plan.root ? '，逐字节校验全部一致。' : '。'
        setNotice(`「${plan.folder}」已${plan.reverting ? '恢复' : '重命名'} ${result.completed} 个文件${suffix}`)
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
      const folder = await exportApproved(session, approval, setProgress, undefined, verify, retry, rule)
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

  const exportLabel = inPlace ? (desktop ? '原位重命名' : '核对原路径改名') : '确认一键导出'
  const exportOptions = <div className="nm-export-options">
    <div role="radiogroup" aria-label="导出方式">
      <label><input type="radio" name="nm-destination" checked={inPlace} disabled={!!busy}
        onChange={() => setInPlace(true)} />原路径改名</label>
      <label><input type="radio" name="nm-destination" checked={!inPlace} disabled={!!busy}
        onChange={() => setInPlace(false)} />另存新文件夹</label>
    </div>
    {inPlace ? <small className="nm-source-hint" title={root?.name}>
      {desktop ? '直接在各自原目录改名' : root ? '原文件夹 · ' + root.name : '确认前将选择原文件夹'} · 重名时停止
    </small>
      : <label className="nm-verify"><input type="checkbox" checked={verify} disabled={!!busy}
        onChange={e => setVerify(e.target.checked)} />导出后逐字节校验</label>}
  </div>
  const step = checked || undo || plan ? 3 : count && !hasInput ? 2 : 1
  const theme = dark ? '晨光玻璃' : '暗夜玻璃'
  const themeText = dark ? '晨光玻璃' : '透光黑晶'
  const lockRule = !!busy || loadingRules || !!plan
  return <section ref={workspace} className={'naming-studio-page theme-' + (dark ? 'dark' : 'light')}
    aria-labelledby="nm-title"
    onDragOver={e => { e.preventDefault(); if (!busy) setDrag(true) }}
    onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrag(false) }}
    onDrop={e => { e.preventDefault(); setDrag(false); void drop(e.dataTransfer) }}>
    <div className="ss-atmosphere" aria-hidden="true"><i/><i/><i/><i/></div>
    <header className="nm-header">
      <div className="nm-nav">
        <button className="nm-back ss-glass-capsule" {...glassPointerHandlers} autoFocus onClick={onClose} disabled={!!busy} aria-label="关闭命名器">
          <ArrowLeft size={17}/>海报合成</button>
        <span className="nm-local ss-glass-capsule" {...glassPointerHandlers}><ShieldCheck size={16}/>仅在本机处理</span>
      </div>
      <nav className="nm-rules ss-glass-capsule" {...glassPointerHandlers} aria-label="命名规则">
        {rules.length > 1 || unavailable
          ? <select aria-label="切换命名规则" disabled={lockRule} value={unavailable ? '' : rule.id}
            onChange={e => switchRule(rules.find(r => r.id === e.target.value)!)}>
            {unavailable && <option disabled value="">{session.type}</option>}
            {rules.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select> : <strong>{rule.name}</strong>}
        <button disabled={lockRule} onClick={() => setManagerOpen(true)}><Settings2 size={15}/>规则管理</button>
      </nav>
      <div className="nm-tools ss-glass-capsule" {...glassPointerHandlers}>
        <button aria-label={theme} title={'切换至' + themeText} onClick={toggleTheme}>
          {dark ? <Sun size={18}/> : <Moon size={18}/>}<b className="nm-theme-text">{themeText}</b>
        </button>
        <span title={account.username} aria-label={account.username}>{account.username[0].toUpperCase()}</span>
      </div>
    </header>
    <div className="nm-scroll">
      <div className="nm-heading">
        <h1 id="nm-title"><Tag size={26}/>命名器</h1>
        <ol className="nm-steps">
          {['组货与排序', '智能核验', '安全改名/导出'].map((label, i) =>
            <li key={label} aria-current={step === i + 1 ? 'step' : undefined}><b>{i + 1}</b>{label}</li>)}
        </ol>
      </div>
      {rulesError && <p className="nm-warning" role="alert">{rulesError}</p>}
      {unavailable && <p className="nm-warning" role="status">{loadingRules ? '正在恢复命名规则…' : '原规则已更改或无法使用，请在顶部重新选择规则后核对清单。'}</p>}
      <div className="nm-body">
        <fieldset className="nm-editor ss-glass-capsule" {...glassPointerHandlers} disabled={!!busy}>
          <div className="nm-section">
            <h2>{editing === null ? (pair ? '添加商品' : '添加文件组') : '编辑第 ' + (editing + 1) + ' 组'}</h2>
            {date && <small>北京时间 · {today}</small>}
          </div>
          <FilenameAnatomy rule={rule} group={current} sequence={sequence} focusedField={focusedField} errors={errors}/>
          {inputs.length ? <div className="nm-fields nm-dynamic">
            {inputs.map((block, i) => {
              const creator = block.kind === 'creator'
              const label = creator ? '创作者' : block.label
              const product = pair && block.id === 'product'
              const kind = rule.builtin && block.kind === 'field' ? block.id : block.kind
              return <label key={block.id} data-kind={kind} data-tone={blockTone(block, blocks)}>
                <span className="nm-field-label"><i className="nm-tone-dot" aria-hidden="true"/>{label}</span>
                <input ref={i === 0 ? productInput : undefined} list={product ? 'nm-products' : undefined}
                  inputMode={!creator && block.charset === 'digits' ? 'numeric' : undefined}
                  value={rawValue(block.id)} placeholder={creator ? '例如 ' + account.username : '输入' + label}
                  autoComplete="off" {...fieldState(block.id)} onChange={e => setField(block.id, e.target.value)}/>
              </label>
            })}
            {pair && <datalist id="nm-products">{[...history].map(([name, id]) => <option key={name} value={name}>{id}</option>)}</datalist>}
          </div> : <div className="nm-automatic"><ListChecks size={18}/>当前规则为全自动规则，无需填写字段，直接拖入文件即可加入清单。</div>}
          <div className="nm-guidance" aria-live="polite">
            {paste && <p id={'nm-error-' + paste.field} className="nm-field-error">
              粘贴内容第 {paste.at} 位有换行符，未粘贴。
              <button onClick={() => clean(paste.field, paste.text)}>一键清除空格/全角字符</button>
              <button onClick={() => setPaste(undefined)}>放弃粘贴</button>
            </p>}
            {invalid.filter(p => p.field !== paste?.field).map(({ field, message }) => {
              const raw = rawValue(field)
              const canClean = (field !== seq?.id && field !== date?.id) || /[^0-9]/.test(raw)
              return <p key={field} id={'nm-error-' + field} className="nm-field-error">{message}
                {canClean && <button onClick={() => clean(field, raw)}>一键清除空格/全角字符</button>}
              </p>
            })}
            {!errors.length && hasInput && errorInFields && <small>{errorInFields}</small>}
            {pair && !draft.id && history.get(draft.product) &&
              <button className="nm-plain" onClick={() => setField('id', history.get(draft.product)!)}>
                使用清单中的 ID {history.get(draft.product)}</button>}
          </div>
          {pair && <ProductCatalogStrip draft={draft} previous={groups[groups.length - 1]} onChoose={({ product, id }) =>
            update(setRuleFieldValue(setRuleFieldValue(draft, 'product', product), 'id', id))}/>}
          {(date || seq) && <details key={rule.id} className="nm-advanced">
            <summary>高级微调 <small>{[date && (draft.date || '默认当天'),
              seq && (draft.startSeq === undefined ? '自动续编' : '从 ' + draft.startSeq + ' 开始')].filter(Boolean).join(' · ')}</small></summary>
            <div className="nm-fields">
              {date && <label data-kind={date.kind} data-tone={blockTone(date, blocks)}>
                <span className="nm-field-label"><i className="nm-tone-dot" aria-hidden="true"/>自定义日期（YYYYMMDD）</span>
                <input inputMode="numeric" value={draft.date} placeholder={defaultDay} {...fieldState(date.id)}
                onChange={e => setField(date.id, e.target.value)} /></label>}
              {seq && <label data-kind={seq.kind} data-tone={blockTone(seq, blocks)}>
                <span className="nm-field-label"><i className="nm-tone-dot" aria-hidden="true"/>起始序号</span>
                <input inputMode="numeric" value={rawValue(seq.id)} placeholder="自动续编" {...fieldState(seq.id)}
                onChange={e => setField(seq.id, e.target.value)} /></label>}
              <button onClick={() => update({ ...(date && { date: editing === null ? '' : today }), ...(seq && { startSeq: undefined }) })}>恢复默认</button>
            </div>
          </details>}
          <div className={'nm-drop' + (drag ? ' is-dragging' : '')}>
            <strong><Files size={21}/>拖入视频或图片</strong>
            <div>
              <button type="button" onClick={() => void browseFiles()}>选择文件</button>
              <button type="button" onClick={() => void browseFolder()}><FolderOpen size={15}/>{folder ? '从原文件夹选取' : '选择文件夹'}</button>
            </div>
            {folder && <div className="nm-source">
              <small title={folder.name}>{folder.name}</small>
              <button type="button" className="nm-plain" onClick={() => void browseFolder(false, true)}>更换文件夹</button>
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
          {draftRows.length > 0 && <><div className="nm-section nm-subtitle"><strong>本组 {draftRows.length} 个文件</strong>
            <button className="nm-plain" onClick={() => update({ sources: naturalSortSources(draft.sources) })}>
              <ArrowUpDown size={14}/>按原名自然排序</button></div>
            <Names rows={draftRows} move={move} remove={index => update({ sources: draft.sources.filter((_, n) => n !== index) })} /></>}
          <div className="nm-actions">
            {hasInput && <button onClick={() => {
              if (draft.sources.length && !window.confirm('放弃本组未暂存的修改？')) return
              const creator = editing === null && draft.creator ? draft.creator : account.username
              change({ ...session, editing: null, draft: blankGroup(creator) })
            }}>{editing === null ? '清除本组' : '取消编辑'}</button>}
            <button className="nm-stage" disabled={unavailable || !!paste || !!errorInFields || !draft.sources.length} onClick={stageGroup}>
              {editing === null ? '确认命名并加入清单' : '保存修改'}</button>
          </div>
        </fieldset>
        <section className="nm-queue ss-glass-capsule" {...glassPointerHandlers} aria-label="待导出清单">
          <div className="nm-section">
            <h2>待导出清单 <span>{groups.length} 组</span></h2>
            <button className="nm-plain" disabled={!!busy} onClick={() => {
              if (window.confirm('清空本次任务？暂存的命名、文件关联和未保存的输入都会移除，电脑里的文件不会删除。')) {
                setFolder(undefined)
                setInPlace(undefined)
                change({ ...emptySession(account.username), type: rule.name, ruleId: rule.id, ruleUpdatedAt: rule.updated_at })
              }
            }}>清空本次任务</button>
          </div>
          {retry && <section className="nm-failures" aria-label="导出失败明细">
            <strong>待重试 · {retry.failures.length} 个文件</strong>
            <small>成功项已保留在「{retry.folder.name}」。修改清单或刷新会结束本次重试。</small>
            <ol>{retry.failures.map(({ row, reason }) => <li key={row.name}>
              <b>第 {row.group + 1} 组 · {row.source.name}</b><span>{reason}</span>
            </li>)}</ol>
            <button disabled={!!busy} onClick={() => void browseFiles(true)}>重新关联失败的原文件</button>
            <input ref={retryFiles} type="file" multiple hidden accept={acceptMedia} onChange={e => void reconnect(e.target)} />
          </section>}
          {report && <CheckReport report={report} onDetails={!retry && !busy ? () => setReviewOpen(true) : undefined} />}
          {missing && <div className="nm-relink">
            <span>清单已恢复。请重新选择原文件，系统会核对文件内容并按原顺序关联。</span>
            <button disabled={!!busy} onClick={() => void browseFiles(true)}>重新关联原文件</button>
            <button disabled={!!busy} onClick={() => void browseFolder(true)}>关联文件夹</button>
            <input hidden type="file" multiple ref={matchFiles} accept={acceptMedia} onChange={e => reconnect(e.target)} />
            <input hidden type="file" multiple ref={matchFolder} {...{ webkitdirectory: '', directory: '' }} onChange={e => reconnect(e.target)} />
          </div>}
          {!groups.length ? <div className="nm-empty">
            <span aria-hidden="true"><ListChecks size={32}/></span>
            <strong>暂存的文件组将显示在这里</strong>
            <p>{seq ? '同组文件自动续编，可在高级微调中设置起始序号。' : '当前规则不含序号，请确保每个文件名唯一。'}<br />全部暂存后，检查命名再一起导出。</p>
          </div> : <div className="nm-groups">{groups.map((g, index) => {
            const rows = saved[index]
            const messages = issues.filter(i => i.group === index)
            return <article className={`nm-group${messages.length ? ' nm-invalid' : ''}${editing === index ? ' nm-editing' : ''}`} key={index}>
              <div className="nm-group-head">
                <b>{serial(index + 1)}</b>
                <div><strong>{groupTitle(g, index, rule)}</strong>
                  <small>{[inputs.some(b => b.kind === 'creator') && g.creator,
                    productId && 'ID ' + ruleFieldValue(g, productId), date && formatRuleDate(g.date, date.format)]
                    .filter(Boolean).join(' · ')}</small></div>
                <button className="nm-plain" disabled={!!busy || index === editing} onClick={() => editGroup(index)}>{editing === index ? '编辑中' : '编辑'}</button>
                <button className="nm-plain" disabled={!!busy || editing !== null} onClick={() => removeGroup(index)}>移除</button>
              </div>
              {[...new Set(messages.map(m => m.message))].map(message => <p key={message} className="nm-field-error">{message}</p>)}
              <GroupDetails rows={rows} pad={seq?.pad} />
            </article>
          })}</div>}
        </section>
      </div>
    </div>
    <footer className="nm-footer ss-glass-capsule" {...glassPointerHandlers}>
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
            <small>{hasInput ? '请先保存或清除本组' : retry ? '仅重试失败项，原文件夹和序号不变'
              : desktop ? '支持跨文件夹原位改名与撤销' : '原路径改名将逐字节核验'}</small>
          </div>
          {!retry && !reviewOpen && exportOptions}
          {busy === '检查' ? <button className="nm-check" onClick={() => setReviewOpen(true)}>查看检查进度</button>
            : <button disabled={!!busy || !count || hasInput || unavailable} className="nm-check" onClick={() => void checkAll()}>检查全部命名</button>}
          <button disabled={!!busy || !checked} className="nm-export" onClick={() => void exportFiles()}>{retry ? `仅重试失败项（${retry.failures.length}）` : exportLabel}</button>
        </div>
      </footer>
      {managerOpen && <RuleManagerModal username={account.username} rules={rules} activeId={unavailable ? '' : rule.id} inUse={!!groups.length}
        onChange={(next, select) => { setRules(next); if (select) switchRule(select) }} onClose={() => setManagerOpen(false)}/>}
      {folderOpen && folder && <NamingFolderPicker folder={folder.name} product={groupTitle(draft, editing ?? groups.length, rule)} id={productId ? draft.id : ''}
        items={items} onCancel={() => setFolderOpen(false)} onAdd={paths => void addFromFolder(paths)} />}
      {reviewOpen && <NamingCheck rule={rule} groups={groups} plan={saved} count={count}
        done={report?.count ?? progress} issues={report?.issues ?? liveIssues} report={report}
        options={exportOptions} exportLabel={exportLabel} onClose={() => setReviewOpen(false)} onExport={() => void exportFiles()} />}
      {plan && <ConfirmRename plan={plan} onCancel={() => { setPlan(undefined); setNotice('已取消，未修改文件。') }}
        onConfirm={() => void applyRename()} />}
  </section>
}
