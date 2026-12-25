import { useState } from 'react'
import { CheckCheck, Download, Eye, EyeOff, Grid2x2, Grid3x3, LoaderCircle, RotateCcw } from 'lucide-react'
import type { ArchiveFolder, TemplateCount } from '../archiveQueries'
import type { ArchiveEntry } from '../compositionArchiveStore'
import { archiveBatchLabel, folderOwner, historyTimeFormat } from '../compositionArchiveFolders'
import { entryKey, type ArchiveSection } from './archiveActions'
import { PosterCard, type CardActions } from './PosterCard'

export function FocusBatchGallery({ folder, section, items, total, templates, template, setTemplate, selectAll,
  more, loading, next, onBatch, actions, filtered }: {
  folder: ArchiveFolder; section: ArchiveSection; items: ArchiveEntry[]; total: number; templates: TemplateCount[]
  template: string; setTemplate: (value: string) => void; selectAll: () => void; more: boolean
  loading: boolean; next: () => void; onBatch: () => void; actions: CardActions; filtered: boolean
}) {
  const [zoom, setZoom] = useState(2)
  const [veil, setVeil] = useState(false)
  const owner = folderOwner(folder)
  const expiry = folder.expiry_offsets_ms?.[0] || (items[0] && Date.parse(items[0].expires_at))
  const readOnly = items.some(item => item.can_manage === false)
  const trash = section === 'trash'
  return <>
    <div className="ss-focus-header">
      <div>
        <h1>{archiveBatchLabel(folder)} <small>{total} 张</small></h1>
        <p>{folder.folder || folder.day}　·　{owner || '历史未归属'}{readOnly && ' · 只读'}</p>
        <p>{folder.latest_at && (trash ? '移入 ' : '入库 ') + historyTimeFormat.format(new Date(folder.latest_at))}
          {!!expiry && '　·　' + historyTimeFormat.format(expiry) + ' 起到期'}</p>
      </div>
      <div className="ss-controls">
        <label className="ss-glass-capsule ss-zoom">
          <Grid3x3 size={16} /><input type="range" min="1" max="3" value={zoom} aria-label="海报大小"
            onChange={e => setZoom(Number(e.target.value))} /><Grid2x2 size={16} />
        </label>
        <button className="ss-glass-capsule" aria-pressed={veil} onClick={() => setVeil(!veil)}>
          {veil ? <Eye size={16} /> : <EyeOff size={16} />}{veil ? '常显标注' : '纯享看图'}
        </button>
        <button className="ss-glass-capsule" disabled={!items.length || actions.busy} onClick={selectAll}><CheckCheck size={16} />全选已加载</button>
        <button className="ss-primary" disabled={actions.busy || !total || (trash && readOnly)} onClick={onBatch}>
          {trash ? <><RotateCcw size={16} />{filtered ? '恢复筛选结果' : '一键恢复'}</>
            : <><Download size={16} />{filtered ? '打包筛选结果 ZIP' : '整批打包 ZIP'}</>}
        </button>
      </div>
    </div>
    <nav className="ss-strip" aria-label="按模板筛选">
      <button aria-pressed={!template} onClick={() => setTemplate('')}>全部模板</button>
      {templates.map(t => <button key={t.name} aria-pressed={template === t.name} onClick={() => setTemplate(t.name)}>
        {t.name}<small>{t.count}</small>
      </button>)}
    </nav>
    <div className="ss-grid" data-zoom={zoom}>
      {items.map(item => <PosterCard key={entryKey(item)} item={item} actions={actions} alwaysVeil={veil} compact={zoom === 1} />)}
    </div>
    {!items.length && !loading && <div className="ss-empty">当前批次没有符合条件的海报</div>}
    <footer className="ss-page-footer">
      <span>已加载 {items.length} / {total} 张</span>
      {more && <button disabled={loading} className="ss-glass-capsule" onClick={next}>
        {loading && <LoaderCircle size={15} className="ss-spin" />}加载下一页 · 剩余 {Math.max(0, total - items.length)} 张
      </button>}
      {!trash && <small>整批 ZIP 由服务端直接打包全批原图，无需全部滚完</small>}
    </footer>
  </>
}
