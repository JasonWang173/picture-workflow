import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { previousProductId } from './naming'

type FolderPickerProps = {
  folder: string
  product: string
  id: string
  items: { path: string; usedBy?: string }[]
  onAdd: (paths: string[]) => void
  onCancel: () => void
}

export default function NamingFolderPicker({ folder, product, id, items, onAdd, onCancel }: FolderPickerProps) {
  const modal = useRef<HTMLDialogElement>(null)
  const list = useRef<HTMLOListElement>(null)
  const all = useRef<HTMLInputElement>(null)
  const anchor = useRef<string | null>(null)
  const [query, setQuery] = useState('')
  const [matchId, setMatchId] = useState(false)
  const [selected, setSelected] = useState(() => new Set<string>())

  useLayoutEffect(() => {
    const dialog = modal.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])

  // Keep the complete relative path as the identity, even for equal basenames.
  // An ID on an old filename is a filter hint only, never a selection.
  const rows = useMemo(() => items.map(({ path, usedBy }) => ({
    path, usedBy,
    name: path.startsWith(folder + '/') ? path.slice(folder.length + 1) : path,
    oldId: previousProductId(path),
  })), [items, folder])
  const search = query.trim().toLowerCase()
  const visible = rows.filter(row => (!matchId || row.oldId === id) && row.name.toLowerCase().includes(search))
  const available = visible.filter(row => !row.usedBy)
  const chosen = rows.filter(row => !row.usedBy && selected.has(row.path))
  const inView = available.filter(row => selected.has(row.path)).length
  const elsewhere = chosen.length - inView
  const differentId = id ? chosen.filter(row => row.oldId && row.oldId !== id).length : 0
  const idCount = rows.filter(row => row.oldId === id && !row.usedBy).length

  useLayoutEffect(() => {
    if (all.current) all.current.indeterminate = inView > 0 && inView < available.length
  }, [inView, available.length])

  function filter(text: string, byId: boolean) {
    anchor.current = null
    if (list.current) list.current.scrollTop = 0
    setQuery(text)
    setMatchId(byId)
  }

  function toggle(first: number, last: number, checked: boolean) {
    const next = new Set(selected)
    for (const row of visible.slice(Math.min(first, last), Math.max(first, last) + 1)) {
      if (row.usedBy) continue
      if (checked) next.add(row.path)
      else next.delete(row.path)
    }
    setSelected(next)
  }

  return <dialog ref={modal} className="nm-folder" aria-labelledby="nm-folder-title"
    aria-describedby="nm-folder-target"
    onCancel={e => { e.preventDefault(); e.stopPropagation(); onCancel() }}
    onDragOver={e => { e.preventDefault(); e.stopPropagation() }}
    onDrop={e => { e.preventDefault(); e.stopPropagation() }}>
    <header>
      <div>
        <h2 id="nm-folder-title">选择本组文件</h2>
        <small className="nm-folder-path">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
            <path d="M2 7V5a1 1 0 0 1 1-1h6l3 3h9a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V7Zm0 3h20"/>
          </svg>
          {folder}
        </small>
      </div>
      <div id="nm-folder-target"><strong>{product || '本组文件'}</strong>{id && <small>商品 ID　{id}</small>}</div>
      <button type="button" className="nm-close" aria-label="关闭文件选择" onClick={onCancel}>×</button>
    </header>
    <div className="nm-folder-search">
      <input type="search" aria-label="搜索文件名或子文件夹" placeholder="搜索文件名或子文件夹"
        value={query} onChange={e => filter(e.target.value, matchId)} />
      {id && rows.some(row => row.oldId) && <button type="button" aria-pressed={matchId}
        onClick={() => filter('', !matchId)}>只看当前商品 ID（{idCount}）</button>}
    </div>
    <div className="nm-folder-bar">
      <label>
        <input type="checkbox" ref={all} disabled={!available.length}
          checked={!!available.length && inView === available.length}
          onChange={e => { anchor.current = null; toggle(0, visible.length - 1, e.target.checked) }}/>
        {search || matchId ? '全选筛选结果' : '全选可用文件'}（{available.length}）
      </label>
      <small role="status">共 {rows.length} 个 · 还可选 {rows.filter(row => !row.usedBy).length} 个</small>
    </div>
    <ol className="nm-folder-list" aria-label="文件列表" ref={list}>
      {visible.map(({ path, name, usedBy, oldId }, index) =>
        <li key={path}>
          <label>
            <input type="checkbox" checked={!usedBy && selected.has(path)} disabled={!!usedBy}
              onChange={e => {
                const start = (e.nativeEvent as MouseEvent).shiftKey
                  ? visible.findIndex(row => row.path === anchor.current) : -1
                toggle(start < 0 ? index : start, index, e.target.checked)
                anchor.current = path
              }}/>
            <span>{name}</span>
            {usedBy ? <small>已加入 · {usedBy}</small>
              : oldId === id && <small className="nm-folder-match">ID 匹配</small>}
          </label>
        </li>)}
      {!visible.length && <li className="nm-folder-empty">
        {rows.length ? '没有符合条件的文件' : '此文件夹中没有可用的视频或图片'}
        {(search || matchId) && <button type="button" className="nm-plain" onClick={() => filter('', false)}>清除筛选</button>}
      </li>}
    </ol>
    <footer>
      <div role="status">
        {!!differentId && <p>有 {differentId} 个已选文件的原商品 ID 不同，请核对。</p>}
        {elsewhere > 0 ? <button type="button" className="nm-plain" onClick={() => filter('', false)}>
          已选中筛选外的 {elsewhere} 个文件 · 显示全部
        </button> : <small>按住 Shift 可连续选择</small>}
      </div>
      <button type="button" onClick={onCancel}>取消</button>
      <button type="button" disabled={!chosen.length} className="nm-export"
        onClick={() => onAdd(chosen.map(row => row.path))}>添加到本组（{chosen.length}）</button>
    </footer>
  </dialog>
}
