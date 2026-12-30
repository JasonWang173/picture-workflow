import { useEffect, useMemo, useRef, useState } from 'react'
import { fileError, loadStudioSelection, selectionIssue, type StudioInput } from './studioFiles'

function Thumbnail({ file }: { file: File }) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    const value = URL.createObjectURL(file)
    setUrl(value)
    return () => URL.revokeObjectURL(value)
  }, [file])
  return url ? <img loading="lazy" alt="" src={url} /> : null
}

const pageSize = 48
export function StudioFolderPicker({ inputs, remaining, close, add }: {
  inputs: StudioInput[]; remaining: number; close: () => void; add: (items: StudioInput[]) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [selected, setSelected] = useState(() => new Set(inputs.length <= remaining ? inputs : []))
  const [folder, setFolder] = useState('')
  const [page, setPage] = useState(0)
  const [previews, setPreviews] = useState(new Map<StudioInput, File>())
  const [loading, setLoading] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    dialog.current?.showModal()
    return () => pending.current?.abort()
  }, [])
  const directory = (i: StudioInput) => i.path?.slice(0, i.path.lastIndexOf('/') + 1) || '散图'
  const folders = useMemo(() => [...new Set(inputs.map(directory))], [inputs])
  const visible = useMemo(() => folder ? inputs.filter(item => directory(item) === folder) : inputs, [inputs, folder])
  const pageItems = useMemo(() => visible.slice(page * pageSize, (page + 1) * pageSize), [visible, page])
  // Limit native preview reads to one at a time. Release the previous page
  // when navigating so a very large directory can be browsed incrementally.
  useEffect(() => {
    if (!pageItems.some(item => item.loadFile)) return
    let cancelled = false
    setPreviews(new Map())
    void (async () => {
      for (const item of pageItems) {
        if (cancelled || loading) return
        if (!item.loadFile) continue
        const file = await item.loadFile().catch(() => undefined)
        if (!cancelled && file) setPreviews(prev => new Map(prev).set(item, file))
      }
    })()
    return () => { cancelled = true }
  }, [pageItems, loading])
  const submit = async () => {
    const chosen = inputs.filter(item => selected.has(item))
    if (!chosen.some(item => item.loadFile)) return add(chosen)
    const controller = new AbortController()
    pending.current = controller
    setError('')
    setLoading(true)
    try {
      const loaded = await loadStudioSelection(chosen, controller.signal, previews)
      if (!controller.signal.aborted) add(loaded)
    } catch (err) {
      if (controller.signal.aborted) return
      setError(fileError(err))
      setLoading(false)
    }
  }
  const pages = Math.ceil(visible.length / pageSize)
  const issue = selectionIssue(selected.size, remaining)
  const change = (items: StudioInput[], action: 'all' | 'clear' | 'invert') => {
    const next = new Set(selected)
    for (const item of items) {
      if (action === 'clear' || (action === 'invert' && next.has(item))) next.delete(item)
      else next.add(item)
    }
    setSelected(next)
  }
  return <dialog ref={dialog} className="studio-picker-dialog" aria-label="文件夹挑图" onCancel={close}>
    <div className="studio-field-row"><strong>文件夹挑图 · 共 {inputs.length} 张</strong>
      <button type="button" className="studio-btn" onClick={close}>取消</button></div>
    <small>{inputs.some(i => i.nativePath) && '已绑定本机路径，覆盖时旧图会自动移入 Windows 回收站。'}
      {inputs.some(i => i.root) && '覆盖时按根目录统一申请写入权限。'}
      {inputs.some(i => !i.handle && !i.nativePath) && '未关联原文件的图片仅可另存。'}</small>
    {error && <small role="alert" className="studio-warning-inline">{error}</small>}
    <div className="studio-review-toolbar" inert={loading}>
      <select className="studio-select" aria-label="按子目录筛选" value={folder}
        onChange={e => { setFolder(e.target.value); setPage(0) }}>
        <option value="">全部目录</option>
        {folders.map(path => <option value={path} key={path}>{path}</option>)}
      </select>
      <button type="button" className="studio-btn" onClick={() => change(visible, 'all')}>全选{folder && '本目录'}</button>
      <button type="button" className="studio-btn" onClick={() => change(visible, 'invert')}>反选</button>
      <button type="button" className="studio-btn" onClick={() => change(inputs, 'clear')}>清空</button>
    </div>
    <div className="studio-pick-grid" inert={loading} key={folder + ':' + page}>
      {pageItems.map((item, i) =>
        <label key={i} title={item.nativePath || item.path}>
          {item.loadFile ? previews.has(item) && <Thumbnail file={previews.get(item)!} /> : <Thumbnail file={item.file} />}
          <input type="checkbox" checked={selected.has(item)} onChange={() => change([item], 'invert')} />
          <span>{item.path || item.file.name}{!item.handle && !item.nativePath && ' · 仅另存'}</span>
        </label>)}
    </div>
    <div className="studio-review-toolbar" inert={loading}>
      {pages > 1 && <>
        <button type="button" className="studio-btn" disabled={!page} onClick={() => setPage(page - 1)}>上一页</button>
        {page + 1} / {pages}
        <button type="button" className="studio-btn" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>下一页</button>
      </>}
      <small role="status">{loading ? `正在读取选中的 ${selected.size} 张图片…` : issue || `已勾选 ${selected.size} 张 · 本批可添加 ${remaining} 张`}</small>
      <button type="button" className="studio-btn" disabled={loading || !!issue}
        onClick={() => void submit()}>添加选中图片 ({selected.size})</button>
    </div>
  </dialog>
}
