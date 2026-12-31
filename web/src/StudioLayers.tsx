import { ChevronDown, ChevronUp, LockKeyhole, LockKeyholeOpen, Eye, EyeOff, Shapes, Stamp, Trash2, Type, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import {
  orderedLayers, type LayerStack as Stack, type ImageOverride, type StudioRecipe,
} from './studioRecipe'

import { shapeName } from './studioShapes'

type Group = keyof ImageOverride

type ImageRef = { uid: string; url: string; name: string }
const categories = [['resize_crop', '裁剪与尺寸'], ['texts', '文字'], ['shapes', '图形'], ['watermarks', '图片水印'], ['compression', '压缩与格式']] as const

export function StudioLayers({ recipe, override, local, poster, snap, toggle, select, lock, move, toggleVisible, remove }: {
  recipe: StudioRecipe; override?: ImageOverride; local: boolean; poster?: boolean; snap: boolean; toggle: () => void
  select: (kind: Stack, id: string) => void
  lock: (kind: Stack, id: string, on: boolean) => void
  move: (kind: Stack, id: string, step: 1 | -1) => void
  toggleVisible: (kind: Stack, id: string, enabled: boolean) => void
  remove: (kind: Stack, id: string) => void
}) {
  const layers = orderedLayers(recipe).reverse()
  return <div className="studio-stack">
    <div className="studio-field-row"><strong>图层 · {layers.length}</strong>
      <label><input type="checkbox" checked={snap} onChange={toggle} />自动吸附</label></div>
    <small>上方图层在前。拖动时按住 Alt 可暂停对齐。</small>
    {!poster && <small>{local ? '排序只对本张生效。' : '排序应用到全部图片。编辑仅本张的图层会将该层应用到整批。'}</small>}
    {layers.length === 0 && <p>添加文字、图形或水印后，可以在这里调整顺序和锁定图层。</p>}
    {layers.map((entry, i) => {
      const { kind, layer } = entry
      const id = layer.id
      const changes = override?.[kind]?.[id]
      const label = entry.kind === 'texts' ? entry.layer.content || '空文字' :
        entry.kind === 'shapes' ? shapeName(entry.layer) :
        (poster && entry.layer.source_type === 'temp' ? '图片 ' : '水印 ') + (recipe.watermarks.indexOf(entry.layer) + 1)
      const Icon = kind === 'texts' ? Type : kind === 'shapes' ? Shapes : Stamp
      return <div className="studio-stack-row" key={kind + id}>
        <button type="button" onClick={() => select(kind, id)} title={label}>
          <Icon size={15}/><span>{label}</span>
          {poster ? !layer.enabled && <small>隐藏</small> :
            <small>{changes?.added ? '仅本张' : changes ? '本张微调' : '批量'}{!layer.enabled && ' · 隐藏'}</small>}
        </button>
        <button type="button" className="studio-icon" disabled={layer.locked}
          aria-label={(layer.enabled ? '隐藏' : '显示') + label} title={layer.enabled ? '隐藏' : '显示'}
          onClick={() => toggleVisible(kind, id, !layer.enabled)}>{layer.enabled ? <Eye size={15}/> : <EyeOff size={15}/>}</button>
        <button type="button" className="studio-icon" disabled={!!layer.locked || !i}
          aria-label={'上移' + label} title="上移一层" onClick={() => move(kind, id, 1)}><ChevronUp size={16}/></button>
        <button type="button" className="studio-icon" disabled={!!layer.locked || i === layers.length - 1}
          aria-label={'下移' + label} title="下移一层" onClick={() => move(kind, id, -1)}><ChevronDown size={16}/></button>
        <button type="button" className="studio-icon" aria-pressed={!!layer.locked}
          aria-label={(layer.locked ? '解锁' : '锁定') + label} title={layer.locked ? '解锁图层' : '锁定图层'}
          onClick={() => lock(kind, id, !layer.locked)}>
          {layer.locked ? <LockKeyhole size={15}/> : <LockKeyholeOpen size={15}/>}
        </button>
        <button type="button" className="studio-icon" disabled={layer.locked} title="删除"
          aria-label={'删除' + label} onClick={() => remove(kind, id)}><Trash2 size={15}/></button>
      </div>
    })}
  </div>
}

export function CopySettings({ source, queue, overrides, apply, close }: {
  source: ImageRef; queue: ImageRef[]; overrides: Record<string, ImageOverride>
  apply: (targets: string[], groups: Group[]) => void; close: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => { dialog.current?.showModal() }, [])
  const images = queue.filter(q => q.uid !== source.uid)
  const [targets, setTargets] = useState<string[]>([])
  const [groups, setGroups] = useState<Group[]>(() => categories.map(([key]) => key).filter(k => overrides[source.uid]?.[k]))
  const replaced = targets.filter(id => groups.some(key => overrides[id]?.[key])).length
  return <dialog className="studio-copy-dialog" aria-label="复制当前图设置" ref={dialog} onCancel={close}>
    <div className="studio-field-row"><strong>复制当前图设置</strong>
      <button className="studio-icon" aria-label="关闭" type="button" onClick={close}><X size={17}/></button></div>
    <p>从「{source.name}」复制到其他图片，命名仍按整批设置。</p>
    <div className="studio-copy-fields">{categories.map(([key, label]) =>
      <label key={key}><input type="checkbox" checked={groups.includes(key)} onChange={e =>
        setGroups(e.target.checked ? [...groups, key] : groups.filter(g => g !== key))}/>{label}</label>)}</div>
    <div className="studio-field-row"><strong>已选 {targets.length} / {images.length} 张</strong>
      <button type="button" className="studio-btn" onClick={() => setTargets(targets.length === images.length ? [] : images.map(q => q.uid))}>
        {targets.length === images.length ? '清空选择' : '全选其他图片'}</button></div>
    <div className="studio-copy-grid">{images.map(q =>
      <label key={q.uid} title={q.name}>
        <input type="checkbox" checked={targets.includes(q.uid)} onChange={e =>
          setTargets(e.target.checked ? [...targets, q.uid] : targets.filter(id => id !== q.uid))}/>
        <img loading="lazy" src={q.url} alt=""/><span>{q.name}</span>{overrides[q.uid] && <small>已微调</small>}
      </label>)}</div>
    <small>{replaced > 0 ? '将替换 ' + replaced + ' 张图对应的微调，可撤销。' : '只修改勾选的项目。'}来源未微调的项目会恢复为批量设置。</small>
    <div className="studio-modal-actions"><button className="studio-btn" type="button" onClick={close}>取消</button>
      <button className="studio-btn" type="button" disabled={!targets.length || !groups.length}
        onClick={() => apply(targets, groups)}>应用到 {targets.length} 张</button></div>
  </dialog>
}
