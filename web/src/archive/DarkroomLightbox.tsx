import { useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Download, RotateCcw, Trash2, X } from 'lucide-react'
import { historyTimeFormat } from '../compositionArchiveFolders'
import type { ArchiveEntry } from '../compositionArchiveStore'
import { archiveDownloadUrl, archiveOriginalUrl, archiveThumbUrl, entryKey } from './archiveActions'

export function DarkroomLightbox({ item, items, total, owner, busy, change, close, move, more }: {
  item: ArchiveEntry; items: ArchiveEntry[]; total: number; owner: string; busy: boolean
  change: (item: ArchiveEntry) => void; close: () => void; move: () => void; more?: () => void
}) {
  const ref = entryKey(item)
  const index = items.findIndex(entry => entryKey(entry) === ref)
  const start = Math.max(0, Math.min(index - 7, items.length - 15))
  const trash = item.section === 'trash'
  const [metadata, setMetadata] = useState({ ref: '', w: 0, h: 0, bytes: 0 })
  const [broken, setBroken] = useState('')
  const stage = useRef<HTMLDivElement>(null)
  const film = useRef<HTMLDivElement>(null)
  const source = metadata.ref === ref ? metadata : undefined
  const width = item.width || source?.w
  const height = item.height || source?.h
  const size = item.size_bytes || source?.bytes
  const remaining = Math.max(0, Date.parse(item.expires_at) - Date.now())
  const step = (delta: number) => { if (items[index + delta]) change(items[index + delta]) }

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (!['ArrowLeft', 'ArrowRight', 'Escape'].includes(event.key)) return
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Escape') close()
      else step(event.key === 'ArrowLeft' ? -1 : 1)
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  })
  useEffect(() => {
    film.current?.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'nearest', inline: 'center' })
  }, [ref, start])
  useEffect(() => {
    if (index >= items.length - 7) more?.()
  }, [index, items.length, more])

  function loaded(image: HTMLImageElement) {
    const resources = performance.getEntriesByName(image.currentSrc)
    const resource = resources[resources.length - 1] as PerformanceResourceTiming | undefined
    setMetadata({ ref, w: image.naturalWidth, h: image.naturalHeight, bytes: resource?.decodedBodySize || 0 })
    // Sample one pixel on a separate surface for the surrounding light.
    const sample = document.createElement('canvas')
    sample.width = sample.height = 1
    const ctx = sample.getContext('2d')
    if (ctx) {
      ctx.drawImage(image, 0, 0, 1, 1)
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
      stage.current?.style.setProperty('--ss-glow', 'rgb(' + r + ' ' + g + ' ' + b + ' / .42)')
    }
  }

  return <div className="ss-lightbox" ref={stage} role="dialog" aria-modal="true" aria-label="海报原图">
    <header className="ss-glass-capsule">
      <span>{index + 1} / {total}</span>
      <strong title={item.name}>{item.name}</strong>
      {!trash && <a href={archiveDownloadUrl(ref)} download aria-label="下载无损原图"><Download size={18} /><span>下载无损原图</span></a>}
      {item.can_manage !== false && <button disabled={busy} aria-label={trash ? '恢复' : '移入回收站'} onClick={move}>
        {trash ? <RotateCcw size={18} /> : <Trash2 size={18} />}<span>{trash ? '恢复' : '移入回收站'}</span>
      </button>}
      <button autoFocus aria-label="关闭灯箱" onClick={close}><X size={21} /></button>
    </header>
    <div className="ss-stage" onClick={e => { if (e.target === e.currentTarget) close() }}>
      <button aria-label="上一张" className="ss-glass-capsule" disabled={index <= 0} onClick={() => step(-1)}><ChevronLeft /></button>
      {broken === ref ? <p role="alert">原图加载失败，请稍后重试</p> :
        <img key={ref} src={archiveOriginalUrl(ref)} alt={item.name} onLoad={e => loaded(e.currentTarget)} onError={() => setBroken(ref)} />}
      <button aria-label="下一张" className="ss-glass-capsule" disabled={index + 1 >= items.length} onClick={() => step(1)}><ChevronRight /></button>
    </div>
    <aside className="ss-metadata ss-glass-capsule">
      <strong>{item.username || owner || '历史未归属'}</strong>
      <span>{item.template_name}</span>
      {width && height && <span>{width} × {height}{size ? ' · ' + Math.ceil(size / 1024) + ' KB' : ''}</span>}
      <span>入库 {historyTimeFormat.format(new Date(item.downloaded_at || item.saved_at))}</span>
      <span>剩余 {Math.ceil(remaining / 86400000)} 天</span>
      <progress aria-label="剩余留存时间" max={7} value={remaining / 86400000} />
    </aside>
    <div className="ss-filmstrip" ref={film}>
      {items.slice(start, start + 15).map(entry => <button key={entryKey(entry)} onClick={() => change(entry)}
        aria-current={entryKey(entry) === ref} aria-label={entry.name}>
        <img src={archiveThumbUrl(entryKey(entry))} alt="" decoding="async" />
      </button>)}
    </div>
  </div>
}
