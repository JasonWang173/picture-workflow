import { useMemo, useState } from 'react'
import type { ArchiveFolder } from './archiveQueries'
import { archiveBatchLabel, dayIdentity, groupArchiveFolders, historyTimeFormat } from './compositionArchiveFolders'

export function ArchiveEmpty({ title, description }: { title: string; description?: string }) {
  return <div className="archive-empty" role="status">
    <span className="archive-folder-icon" aria-hidden="true" />
    <strong>{title}</strong>
    {description && <p>{description}</p>}
  </div>
}

export function ArchiveDirectory({ folders, portfolio, day, onSelect, onDay, onOpen, showEmpty }: {
  folders: ArchiveFolder[]
  portfolio: string | null
  day: string | null
  onSelect: (username: string) => void
  onDay: (day: string) => void
  onOpen: (folder: ArchiveFolder) => void
  showEmpty: boolean
}) {
  const [search, setSearch] = useState('')
  const query = search.trim().toLowerCase()
  const accounts = useMemo(() => groupArchiveFolders(folders), [folders])
  const account = accounts.find(item => item.key === portfolio)
  const date = account?.days.find(item => item.day === day)
  const results = accounts.filter(item => !query || item.label.toLowerCase().includes(query))
  const enter = (username: string) => { setSearch(''); onSelect(username) }

  if (portfolio === null) return <>
    <div className="archive-directory-heading">
      <div><h3>账号作品集</h3>
        <p>{results.length} 个账号文件夹<span aria-hidden="true"> · </span>{results.reduce((total, item) => total + item.count, 0)} 张素材</p>
      </div>
      <form className="archive-account-search" role="search" aria-label="搜索账号文件夹" onSubmit={event => {
      event.preventDefault()
      if (!query) return
      const match = results.find(item => item.key === query) || (results.length === 1 ? results[0] : undefined)
      if (match) enter(match.key)
    }}>
      <label className="archive-visually-hidden" htmlFor="archive-account-search">按账号查找作品集</label>
      <span className="archive-search-icon" aria-hidden="true" />
      <input id="archive-account-search" type="search" placeholder="搜索账号，例如 zs" autoComplete="off"
        autoCapitalize="none" spellCheck={false} enterKeyHint="search" value={search} onChange={event => setSearch(event.target.value)} />
      {search && <button className="archive-search-clear" type="button" aria-label="清空账号搜索" onClick={() => setSearch('')}>×</button>}
      </form>
    </div>
    <div className="archive-folder-grid archive-account-grid">
      {results.map(item => <button className="archive-folder-card archive-owner-card" type="button" key={item.key} onClick={() => enter(item.key)} aria-label={`打开账号文件夹 ${item.label}`}>
        <span className="archive-card-top">
          <span className="archive-owner-avatar" aria-hidden="true">{item.key ? item.key.slice(0, 2).toUpperCase() : '—'}</span>
          <span className="archive-folder-arrow" aria-hidden="true">↗</span>
        </span>
        <span className="archive-folder-meta"><strong>{item.label}</strong>
          <small>{item.days.length} 个日期 · {item.batches} 个批次</small></span>
        <span className="archive-folder-footer"><span>{item.count} 张素材</span><span>查看作品集 →</span></span>
      </button>)}
    </div>
    {!results.length && showEmpty && <ArchiveEmpty title={query ? `没有找到「${search.trim()}」` : '这里还没有作品集'}
      description={query ? '试试其他账号缩写，或清空搜索查看全部账号。' : '素材入库后，会自动整理到对应的账号文件夹。'} />}
  </>

  if (day === null) return <>
    <div className="archive-directory-heading"><div><h3>{account?.label || portfolio || '未标记账号'} 的作品集</h3>
      <p>{account?.days.length || 0} 个日期 · 北京时间，新日期在前</p></div></div>
    <div className="archive-folder-grid">
      {account?.days.map(item => <button className="archive-folder-card" type="button" key={item.day} onClick={() => onDay(item.day)} aria-label={`打开日期文件夹 ${item.day}`}>
        <span className="archive-card-top"><span className="archive-date-icon" aria-hidden="true">{Number(item.day.slice(-2))}</span>
          <span className="archive-folder-arrow" aria-hidden="true">↗</span></span>
        <span className="archive-folder-meta"><strong>{item.day}</strong>
          <small>{dayIdentity(`${item.day}T12:00:00+08:00`).weekday}</small></span>
        <span className="archive-folder-footer"><span>{item.folders.length} 个批次</span><span>{item.count} 张素材</span></span>
      </button>)}
    </div>
    {!account && showEmpty && <ArchiveEmpty title="这个账号暂时没有素材" description="可以返回全部账号，查看其他作品集。" />}
  </>

  return <>
    <div className="archive-directory-heading"><div><h3>{day}</h3>
      <p>{date?.folders.length || 0} 个批次 · 按批次序号排列</p></div></div>
    <div className="archive-folder-grid">
      {date?.folders.map(folder => {
        const name = folder.folder || folder.day
        return <button className="archive-folder-card" type="button" key={name + '/' + (folder.batch || '')} onClick={() => onOpen(folder)}
          title={name} aria-label={`打开 ${name}，共 ${folder.count} 张合成图`}>
          <span className="archive-card-top"><span className="archive-folder-icon" aria-hidden="true" />
            <span className="archive-folder-arrow" aria-hidden="true">↗</span></span>
          <span className="archive-folder-meta"><strong>{archiveBatchLabel(folder)}</strong>
            {folder.latest_at && <small>最近入库 <time dateTime={folder.latest_at}>{historyTimeFormat.format(new Date(folder.latest_at))}</time></small>}
          </span>
          <span className="archive-folder-footer"><span>{folder.count} 张素材</span><span>浏览图片 →</span></span>
        </button>
      })}
    </div>
    {!date && showEmpty && <ArchiveEmpty title="这个日期暂时没有素材" description="可以返回上一级，查看其他日期。" />}
  </>
}
