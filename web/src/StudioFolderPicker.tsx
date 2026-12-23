import { useEffect, useMemo, useRef, useState } from 'react'
import { selectionIssue, type StudioInput } from './studioFiles'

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
  useEffect(() => { dialog.current?.showModal() }, [])
  const directory = (i: StudioInput) => i.path?.slice(0, i.path.lastIndexOf('/') + 1) || '散图'
  const folders = useMemo(() => [...new Set(inputs.map(directory))], [inputs])
  const visible = folder ? inputs.filter(item => directory(item) === folder) : inputs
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
    <small>{inputs.some(i => i.root) ? '覆盖时按根目录统一申请写入权限。' : ''}
      {inputs.some(i => !i.handle) && '未关联原文件的图片仅可另存。'}</small>
    <div className="studio-review-toolbar">
      <select className="studio-select" aria-label="按子目录筛选" value={folder}
        onChange={e => { setFolder(e.target.value); setPage(0) }}>
        <option value="">全部目录</option>
        {folders.map(path => <option value={path} key={path}>{path}</option>)}
      </select>
      <button type="button" className="studio-btn" onClick={() => change(visible, 'all')}>全选{folder && '本目录'}</button>
      <button type="button" className="studio-btn" onClick={() => change(visible, 'invert')}>反选</button>
      <button type="button" className="studio-btn" onClick={() => change(inputs, 'clear')}>清空</button>
    </div>
    <div className="studio-pick-grid" key={folder + ':' + page}>
      {visible.slice(page * pageSize, (page + 1) * pageSize).map((item, i) =>
        <label key={i} title={item.path}>
          <Thumbnail file={item.file} />
          <input type="checkbox" checked={selected.has(item)} onChange={() => change([item], 'invert')} />
          <span>{item.path || item.file.name}{!item.handle && ' · 仅另存'}</span>
        </label>)}
    </div>
    <div className="studio-review-toolbar">
      {pages > 1 && <>
        <button type="button" className="studio-btn" disabled={!page} onClick={() => setPage(page - 1)}>上一页</button>
        {page + 1} / {pages}
        <button type="button" className="studio-btn" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>下一页</button>
      </>}
      <small role="status">{issue || `已勾选 ${selected.size} 张 · 本批可添加 ${remaining} 张`}</small>
      <button type="button" className="studio-btn" disabled={!!issue}
        onClick={() => add(inputs.filter(item => selected.has(item)))}>添加选中图片 ({selected.size})</button>
    </div>
  </dialog>
}
