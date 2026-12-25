import { ArchiveRestore, Download, LoaderCircle, Trash2, X } from 'lucide-react'
import type { ArchiveEntry } from '../compositionArchiveStore'
import { archiveThumbUrl, entryKey, type ArchiveSection } from './archiveActions'

export function SelectionDock({ items, section, busy, clear, onZip, onMove }: {
  items: ArchiveEntry[]; section: ArchiveSection; busy: boolean; clear: () => void; onZip: () => void; onMove: () => void
}) {
  const trash = section === 'trash'
  const readOnly = items.some(item => item.can_manage === false)
  return <aside className="ss-selection-dock ss-glass-capsule" aria-label="批量操作" aria-busy={busy}>
    <div className="ss-row">
      <div className="ss-stack">{items.slice(0, 3).map(item =>
        <img key={entryKey(item)} alt="" src={archiveThumbUrl(entryKey(item))} />)}</div>
      <strong>已选 {items.length} 张</strong>
      <button className="ss-clear" disabled={busy} onClick={clear}><X size={14} />取消选择</button>
    </div>
    <div className="ss-row">
      {!trash && <button className="ss-primary" disabled={busy} onClick={onZip}><Download size={16} />打包下载 ZIP</button>}
      <button className="ss-move" disabled={readOnly || busy} onClick={onMove}>
        {trash ? <ArchiveRestore size={16} /> : <Trash2 size={16} />}
        {readOnly ? (trash ? '仅创建账号可恢复' : '含他人素材 · 不可删') : trash ? '批量恢复' : '移入回收站'}
      </button>
      {busy && <LoaderCircle className="ss-spin" size={18} />}
    </div>
  </aside>
}
