import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, CheckCircle2, CircleAlert, Images, LoaderCircle, Moon, Orbit, RefreshCw, Search, Sun, Trash2, Users, X } from 'lucide-react'
import type { Account } from '../authEvents'
import { folderQueryKey, getArchiveQuerySnapshot, readArchiveQuery, useArchiveQuery, type ArchiveFolder } from '../archiveQueries'
import { updateArchiveRecords, type ArchiveEntry } from '../compositionArchiveStore'
import { folderOwner } from '../compositionArchiveFolders'
import { batchPageKey, batchRestoreArchive, batchTrashArchive, entryKey, exportArchiveZip, type Filters, type ZipPayload } from './archiveActions'
import { buildTimeline, OverviewTimeline, type Tab } from './OverviewTimeline'
import { FocusBatchGallery } from './FocusBatchGallery'
import { SelectionDock } from './SelectionDock'
import { DarkroomLightbox } from './DarkroomLightbox'
import type { CardActions } from './PosterCard'

const themeKey = 'space-station:theme'
const tabs = [['我的作品', Images], ['团队画廊', Users], ['回收站', Trash2]] as const
const active = (item: ArchiveEntry) => Date.parse(item.expires_at) > Date.now()

function readDarkTheme() {
  try { return localStorage.getItem(themeKey) === 'dark' } catch { return false }
}

async function readTrashBatch(folder: ArchiveFolder, filters: Filters) {
  // Fetch all references before moving anything. Mutating between cursors would skip records.
  const key = batchPageKey(folder, 'trash', filters)
  const seen = new Set<string>()
  await readArchiveQuery(key)
  for (;;) {
    const { data, error, loaded, syncing } = getArchiveQuerySnapshot(key)
    if (error || !loaded || syncing) throw Error(error || '目录正在同步，请稍后重试')
    if (!data.next_cursor) return (data.items || []).filter(active)
    if (seen.has(data.next_cursor)) throw Error('批次已变化，请刷新后重试')
    seen.add(data.next_cursor)
    await readArchiveQuery(key, false, true)
  }
}

export function SpaceStationPage({ account, onClose }: { account: Account; onClose: () => void }) {
  const [dark, setDark] = useState(readDarkTheme)
  const [tab, setTab] = useState<Tab>('我的作品')
  const [member, setMember] = useState<string | null>(null)
  const [day, setDay] = useState('')
  const [focus, setFocus] = useState<ArchiveFolder | null>(null)
  const [template, setTemplate] = useState('')
  const [search, setSearch] = useState('')
  const [q, setQ] = useState('')
  const [selected, setSelected] = useState(new Set<string>())
  const anchor = useRef('')
  const [light, setLight] = useState<ArchiveEntry | null>(null)
  const [lightFolder, setLightFolder] = useState<ArchiveFolder>()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>()
  const scroll = useRef<HTMLDivElement>(null)
  const savedTop = useRef(0)
  const previousTarget = useRef<HTMLElement | null>(null)
  const section = tab === '回收站' ? 'trash' : 'history'
  const directoryKey = folderQueryKey(section)
  const directory = useArchiveQuery(directoryKey)
  const timeline = useMemo(() => buildTimeline(directory.data.folders || [], account.username, tab, member, day, focus ? '' : q),
    [directory.data.folders, account.username, tab, member, day, q, focus])
  const filters = { q: q || undefined, template_name: template || undefined }
  const opened = focus || (light && lightFolder)
  const pageKey = opened ? batchPageKey(opened, section, focus ? filters : {}) : null
  const page = useArchiveQuery(pageKey)
  const query = focus ? page : directory
  const pageItems = (page.data.items || []).filter(active)
  const items = focus ? pageItems : timeline.visible.flatMap(folder => folder.preview_items || []).filter(active)
  const chosen = items.filter(entry => selected.has(entryKey(entry)))
  const lightItems = light && pageItems.some(entry => entryKey(entry) === entryKey(light)) ? pageItems : lightFolder?.preview_items || items
  const nextPage = () => { void readArchiveQuery(pageKey, false, true) }

  useEffect(() => {
    const timer = window.setTimeout(() => setQ(search.trim()), 250)
    return () => clearTimeout(timer)
  }, [search])
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(undefined), notice.error ? 6000 : 3200)
    return () => clearTimeout(timer)
  }, [notice])
  useEffect(() => {
    if (light) return
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      back()
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  })

  function clear() { setSelected(new Set()); anchor.current = '' }
  function resetSearch() { setTemplate(''); setSearch(''); setQ(''); clear() }
  function switchTab(next: Tab) {
    setTab(next); setDay(''); setMember(null); setFocus(null); resetSearch()
    scroll.current?.scrollTo(0, 0)
  }
  function open(folder: ArchiveFolder) {
    savedTop.current = scroll.current?.scrollTop || 0
    resetSearch(); setFocus(folder); scroll.current?.scrollTo(0, 0)
  }
  function back() {
    if (!focus) return onClose()
    resetSearch(); setFocus(null)
    requestAnimationFrame(() => scroll.current?.scrollTo(0, savedTop.current))
  }
  function closeLight() {
    setLight(null)
    requestAnimationFrame(() => previousTarget.current?.focus({ preventScroll: true }))
  }
  function select(item: ArchiveEntry, range: boolean) {
    if (busy) return
    const ref = entryKey(item)
    const start = items.findIndex(entry => entryKey(entry) === anchor.current)
    const end = items.indexOf(item)
    const next = new Set(selected)
    if (range && start >= 0 && end >= 0) {
      for (const entry of items.slice(Math.min(start, end), Math.max(start, end) + 1)) next.add(entryKey(entry))
    } else {
      if (next.has(ref)) next.delete(ref)
      else next.add(ref)
      anchor.current = ref
    }
    setSelected(next)
  }
  async function run(task: () => Promise<string>) {
    if (busy) return
    setBusy(true); setNotice(undefined)
    try {
      const text = await task()
      clear(); setNotice({ text })
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : '操作失败，请重试', error: true })
    } finally { setBusy(false) }
  }
  async function move(entries: ArchiveEntry[]) {
    if (!entries.length) throw Error('没有可操作的记录，请刷新')
    if (entries.some(item => item.can_manage === false)) throw Error('只能管理自己账号的合成记录')
    const restore = section === 'trash'
    const updated: ArchiveEntry[] = []
    const failures: string[] = []
    try {
      for (let i = 0; i < entries.length; i += 200) {
        const keys = entries.slice(i, i + 200).map(entryKey)
        const result = await (restore ? batchRestoreArchive(keys) : batchTrashArchive(keys))
        updated.push(...result.succeeded, ...result.skipped.map(s => s.item))
        failures.push(...result.failed.map(f => f.detail))
      }
    } finally {
      if (updated.length) {
        updateArchiveRecords(updated)
        if (light) closeLight()
      }
    }
    if (!updated.length) throw Error(failures[0] || '操作失败，请刷新')
    return (restore ? '已恢复 ' : '已移入回收站 ') + updated.length + ' 张' + (failures.length ? '，另有 ' + failures.length + ' 张未完成' : '')
  }
  async function zip(payload: ZipPayload) {
    await exportArchiveZip(payload)
    return '原图 ZIP 已开始下载'
  }
  function batchAction(folder: ArchiveFolder) {
    void run(async () => {
      const filter = focus ? filters : {}
      if (section === 'trash') return move(await readTrashBatch(folder, filter))
      return zip({ mode: 'batch', folder: folder.folder || folder.day, batch: folder.batch, ...filter })
    })
  }
  const actions: CardActions = {
    selected, busy, onSelect: select, onMove: entries => { void run(() => move(entries)) },
    onOpen: entry => {
      previousTarget.current = document.activeElement as HTMLElement
      setLightFolder(focus || timeline.visible.find(f => f.preview_items?.includes(entry)))
      setLight(entry)
    },
  }
  const theme = dark ? '晨光玻璃' : '暗夜玻璃'
  return <section className={'space-station-page theme-' + (dark ? 'dark' : 'light')} aria-label="合成空间站">
    <div className="ss-atmosphere" aria-hidden="true"><i /><i /><i /><i /></div>
    <div className="ss-workspace" inert={!!light}>
      <header className="ss-floating-header">
        <button className="ss-glass-capsule ss-back" onClick={back} autoFocus aria-label={focus ? '返回全部批次' : '关闭合成空间站'}>
          <ArrowLeft size={17} />{focus ? '返回全部批次' : '海报合成'}
        </button>
        <nav className="ss-glass-capsule ss-tabs" aria-label="空间站视图">
          {tabs.map(([name, Icon]) => <button key={name} aria-pressed={tab === name} onClick={() => switchTab(name)}>
            <Icon size={16} />{name}
          </button>)}
        </nav>
        <label className="ss-glass-capsule ss-search"><Search size={17} />
          <input type="search" value={search} aria-label="搜索海报" maxLength={120}
            placeholder={focus ? '搜文件、商品或模板' : '搜索批次、模板或成员'} onChange={e => {
              setSearch(e.target.value); clear()
              if (!focus) setDay('')
            }} />
        </label>
        <div className="ss-tools ss-glass-capsule">
          <button title={'切换至' + theme} aria-label={theme} onClick={() => {
            setDark(!dark)
            try { localStorage.setItem(themeKey, dark ? 'light' : 'dark') } catch { /* Session only. */ }
          }}>{dark ? <Sun size={18} /> : <Moon size={18} />}</button>
          <button title="刷新同步" aria-label="刷新同步" disabled={directory.loading || page.loading || busy} onClick={async () => {
            await readArchiveQuery(directoryKey, 'refresh')
            await readArchiveQuery(pageKey, true)
          }}><RefreshCw size={17} className={query.loading ? 'ss-spin' : ''} /></button>
          <span title={account.username} aria-label={account.username}>{account.username[0].toUpperCase()}</span>
        </div>
      </header>
      <div className="ss-scroll" ref={scroll}>
        <div className="ss-content" aria-busy={query.loading}>
          <div className="ss-brand"><Orbit size={18} />合成空间站</div>
          {query.error && <p className="ss-warning" role="alert">{query.error}</p>}
          {!query.loaded && !query.error && <div className="ss-empty"><LoaderCircle className="ss-spin" />{query.syncing ? '正在同步目录…' : '正在打开画廊…'}</div>}
          {query.loaded && (focus ? <FocusBatchGallery folder={focus} section={section} items={pageItems} total={page.data.total ?? 0}
            templates={page.data.templates || focus.templates || []} template={template} setTemplate={name => { setTemplate(name); clear() }}
            selectAll={() => setSelected(new Set(pageItems.map(entryKey)))} loading={page.loading} more={!!page.data.next_cursor}
            next={nextPage} onBatch={() => batchAction(focus)} actions={actions} filtered={!!(q || template)} />
            : <OverviewTimeline timeline={timeline} tab={tab} username={account.username} member={member}
              onMember={name => { setMember(name); setDay(''); clear() }} onDay={date => { setDay(date); clear() }}
              onOpen={open} onBatch={batchAction} actions={actions} />)}
        </div>
      </div>
      {!!chosen.length && <SelectionDock items={chosen} section={section} busy={busy} clear={clear}
        onZip={() => void run(() => zip({ mode: 'selected', entry_keys: chosen.map(entryKey) }))}
        onMove={() => actions.onMove(chosen)} />}
    </div>
    {light && <DarkroomLightbox item={light} items={lightItems} owner={opened ? folderOwner(opened) : ''}
      total={page.data.total ?? opened?.count ?? lightItems.length} busy={busy} close={closeLight}
      change={setLight} move={() => actions.onMove([light])}
      more={page.data.next_cursor && !page.loading && !page.error ? nextPage : undefined} />}
    {(notice || busy) && <div className="ss-toast ss-glass-capsule" role={notice?.error ? 'alert' : 'status'}>
      {busy ? <LoaderCircle className="ss-spin" size={18} /> : notice?.error ? <CircleAlert size={18} /> : <CheckCircle2 size={18} />}
      {busy ? '正在处理，请稍候…' : notice?.text}
      {!busy && <button aria-label="关闭提示" onClick={() => setNotice(undefined)}><X size={15} /></button>}
    </div>}
  </section>
}
