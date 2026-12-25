import { Check, Download, RotateCcw, Trash2 } from 'lucide-react'
import type { ArchiveEntry } from '../compositionArchiveStore'
import { archiveDownloadUrl, archiveThumbUrl, entryKey } from './archiveActions'

export type CardActions = {
  selected: Set<string>
  busy: boolean
  onSelect: (item: ArchiveEntry, range: boolean) => void
  onOpen: (item: ArchiveEntry) => void
  onMove: (items: ArchiveEntry[]) => void
}

export function PosterCard({ item, actions, alwaysVeil, compact }: {
  item: ArchiveEntry; actions: CardActions; alwaysVeil?: boolean; compact?: boolean
}) {
  const ref = entryKey(item)
  const selected = actions.selected.has(ref)
  const trash = item.section === 'trash'
  const readOnly = item.can_manage === false
  return <article className={'ss-poster-card' + (compact ? ' is-compact' : '')}
    data-selected={selected} data-veil={alwaysVeil} data-key={ref}>
    <button className="ss-art" aria-label={'放大查看 ' + item.name} onClick={event => {
      if (event.shiftKey) actions.onSelect(item, true)
      else actions.onOpen(item)
    }}>
      <img src={archiveThumbUrl(ref)} alt={item.name} loading="lazy" decoding="async" draggable={false} />
    </button>
    <button className="ss-check-orb" aria-label={'选择 ' + item.name} aria-pressed={selected} disabled={actions.busy}
      onClick={event => actions.onSelect(item, event.shiftKey)}>{selected && <Check size={17} strokeWidth={3} />}</button>
    {readOnly && <span className="ss-readonly">{trash ? '仅创建账号可恢复' : '只读'}</span>}
    <div className="ss-card-veil">
      <strong title={item.name}>{item.name}</strong>
      <div className="ss-row">
        {!trash && <a href={archiveDownloadUrl(ref)} download><Download size={15} />原图</a>}
        {!readOnly && <button disabled={actions.busy} aria-label={(trash ? '恢复 ' : '移入回收站 ') + item.name}
          title={trash ? '恢复' : '移入回收站'} onClick={() => actions.onMove([item])}>
          {trash ? <><RotateCcw size={15} />恢复</> : <Trash2 size={16} />}
        </button>}
      </div>
    </div>
  </article>
}
