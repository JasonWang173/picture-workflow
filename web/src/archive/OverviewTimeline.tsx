import { ArrowRight, CalendarDays, ChevronRight, Download, Images, RotateCcw, Users } from 'lucide-react'
import type { ArchiveFolder } from '../archiveQueries'
import { archiveBatchLabel, folderOwner, formatRelativeDayLabel, historyTimeFormat } from '../compositionArchiveFolders'
import { archiveThumbUrl, entryKey } from './archiveActions'
import { PosterCard, type CardActions } from './PosterCard'

export type Tab = '我的作品' | '团队画廊' | '回收站'
export function buildTimeline(folders: ArchiveFolder[], username: string, tab: Tab, member: string | null, day: string, q: string) {
  const team = tab === '团队画廊'
  const names = new Set(folders.map(folderOwner))
  const members = [username, ...[...names].filter(name => name && name !== username).sort()]
  if (names.has('')) members.push('')
  const dates = new Map<string, { count: number; batches: number }>()
  const needle = q.trim().toLowerCase()
  const matching = folders.filter(folder => {
    const owner = folderOwner(folder)
    if (!folder.count || (team ? member === null ? !owner : member !== owner : owner !== username)) return false
    if (needle && ![owner, folder.folder, folder.day, archiveBatchLabel(folder), ...folder.templates?.map(t => t.name) || [],
      ...folder.preview_items?.flatMap(t => [t.name, t.product_name, t.template_name]) || []]
      .some(s => s?.toLowerCase().includes(needle))) return false
    const date = dates.get(folder.day) || { count: 0, batches: 0 }
    date.count += folder.count
    date.batches++
    dates.set(folder.day, date)
    return true
  }).sort((a, b) => b.day.localeCompare(a.day) || (b.latest_at || '').localeCompare(a.latest_at || ''))
  const days = [...dates.keys()].sort().reverse().slice(0, 7)
  const activeDay = days.includes(day) ? day : ''
  const visible = matching.filter(folder => !activeDay || folder.day === activeDay)
  return { members, dates, days, activeDay, visible, count: visible.reduce((sum, f) => sum + f.count, 0) }
}

export function OverviewTimeline({ timeline, username, tab, member, onMember, onDay, onOpen, onBatch, actions }: {
  timeline: ReturnType<typeof buildTimeline>; username: string; tab: Tab; member: string | null
  onMember: (value: string | null) => void; onDay: (day: string) => void
  onOpen: (folder: ArchiveFolder) => void; onBatch: (folder: ArchiveFolder) => void; actions: CardActions
}) {
  const { members, dates, days, activeDay, visible, count } = timeline
  const trash = tab === '回收站'
  return <>
    <div className="ss-headline">
      <h1>{tab}</h1>
      <span>{visible.length} 批 <b>·</b> {count} 张 <b>·</b> 保留 7 天</span>
    </div>
    {tab === '团队画廊' && <nav className="ss-strip ss-members" aria-label="团队成员">
      <button aria-pressed={member === null} onClick={() => onMember(null)}><Users size={17} />全部成员</button>
      {members.map(name => <button key={name} aria-pressed={member === name} onClick={() => onMember(name)}>
        <i>{name[0]?.toUpperCase() || '?'}</i>{name ? name + (name === username ? ' · 我' : '') : '历史未归属 · 只读'}
      </button>)}
    </nav>}
    <nav className="ss-strip ss-dates" aria-label="最近七天">
      <button aria-pressed={!activeDay} onClick={() => onDay('')}><CalendarDays size={16} />全部 7 天</button>
      {days.map(date => <button key={date} title={date} aria-pressed={activeDay === date} onClick={() => onDay(date)}>
        {formatRelativeDayLabel(date)}<small>{dates.get(date)?.batches}批 · {dates.get(date)?.count}张</small>
      </button>)}
    </nav>
    {!visible.length && <div className="ss-empty"><Images />{trash ? '回收站中暂无符合条件的海报' : '暂无符合条件的作品'}</div>}
    {visible.map(folder => {
      const cards = folder.preview_items || []
      const remaining = folder.count - cards.length
      const summary = (folder.templates || []).map(t => t.name + ' × ' + t.count).join('  /  ')
      const moreKey = folder.more_preview_key || (cards.length && entryKey(cards[cards.length - 1]))
      return <section className="ss-batch" key={(folder.folder || folder.day) + folder.batch}>
        <div className="ss-batch-header">
          <div>
            <h2>{formatRelativeDayLabel(folder.day)} · {archiveBatchLabel(folder)}
              <small>{folder.count} 张</small>
              {tab === '团队画廊' && <small>{folderOwner(folder) || '历史未归属'}</small>}
            </h2>
            <p title={summary}>{folder.latest_at && (trash ? '移入 ' : '入库 ') + historyTimeFormat.format(new Date(folder.latest_at))}
              {summary && '　·　' + summary}</p>
          </div>
          <div className="ss-row">
            <button className="ss-glass-capsule" onClick={() => onOpen(folder)}>查看全部 ({folder.count})<ChevronRight size={15} /></button>
            <button className="ss-glass-capsule ss-batch-action"
              disabled={actions.busy || (trash && cards.some(item => item.can_manage === false))} onClick={() => onBatch(folder)}>
              {trash ? <><RotateCcw size={15} />一键恢复</> : <><Download size={15} />整批 ZIP ({folder.count})</>}
            </button>
          </div>
        </div>
        <div className="ss-grid">
          {cards.map(item => <PosterCard key={entryKey(item)} item={item} actions={actions} />)}
          {remaining > 0 && <button className="ss-more-card" onClick={() => onOpen(folder)}>
            {!!moreKey && <img src={archiveThumbUrl(moreKey)} alt="" loading="lazy" decoding="async" />}
            <strong>+{remaining}</strong><span>查看本批全部海报</span><i><ArrowRight size={21} /></i>
          </button>}
        </div>
      </section>
    })}
  </>
}
