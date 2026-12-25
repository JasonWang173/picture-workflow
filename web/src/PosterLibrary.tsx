import { BookmarkPlus, Eye, EyeOff, ImagePlus, Plus, Search, Trash2, Upload, X } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { PosterThumbnail, type CheckerTone, type PosterResources } from './PosterCanvas'
import type { PosterPage } from './posterDesigner.ts'
import type { PosterPresetRecord, StudioLogoRecord } from './studioRequest'

export function SwitchTabs({ labels, active, choose }: {
  labels: string[]; active: number; choose: (index: number) => void
}) {
  return <div className="studio-seg">
    {labels.map((label, i) => <button key={label} type="button" aria-pressed={active === i}
      className={active === i ? 'is-active' : ''} onClick={() => choose(i)}>{label}</button>)}
  </div>
}

export function PresetDialog({ page, original, close, save }: {
  page: PosterPage; original?: PosterPresetRecord; close: () => void
  save: (name: string, description: string, overwrite: boolean) => Promise<void>
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [overwrite, setOverwrite] = useState(!!original)
  const [name, setName] = useState(original?.name ?? '海报预设 ' + page.width + '×' + page.height)
  const [description, setDescription] = useState(original?.description ?? '')
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  useLayoutEffect(() => { ref.current?.showModal() }, [])
  return <dialog ref={ref} className="poster-dialog poster-preset-dialog" aria-label="保存当前页为预设"
    onCancel={e => { e.preventDefault(); if (!working) close() }}>
    <form onSubmit={async e => {
      e.preventDefault()
      if (!name.trim() || working) return
      setWorking(true)
      setError('')
      try {
        await save(name.trim(), description.trim(), !!original && overwrite)
        close()
      } catch (err) {
        setError(err instanceof Error ? err.message : '保存预设失败')
        setWorking(false)
      }
    }}>
      <header><strong>保存当前页为预设</strong>
        <button type="button" className="studio-icon" aria-label="关闭" disabled={working} onClick={close}><X size={16} /></button>
      </header>
      <fieldset disabled={working}>
        {original && <SwitchTabs labels={['覆盖当前预设', '另存为新预设']} active={overwrite ? 0 : 1}
          choose={n => setOverwrite(!n)} />}
        <label>预设名称<input autoFocus required value={name} maxLength={80} onChange={e => setName(e.target.value)} /></label>
        <label>预设说明<input value={description} maxLength={300} placeholder="选填" onChange={e => setDescription(e.target.value)} /></label>
        {page.watermarks.some(w => w.source_type === 'temp') &&
          <small>将自动把本页本地图片存入图片库，以便后续随时复用。</small>}
        {page.backgroundImage && <small>预设只保留尺寸、底色和可编辑图层，不包含背景图。</small>}
        {error && <p role="alert" className="poster-error">{error}</p>}
        <button className="poster-confirm" type="submit" disabled={!name.trim()}>{working ? '保存中…' : '确认保存'}</button>
      </fieldset>
    </form>
  </dialog>
}

export function PresetPanel({ presets, resources, checkerTone, logos, canPage, save, apply, remove, issue }: {
  presets: PosterPresetRecord[]; resources: PosterResources; logos: StudioLogoRecord[]
  checkerTone: CheckerTone
  canPage: boolean; save: () => void; apply: (preset: PosterPresetRecord, insert: boolean) => void
  remove: (preset: PosterPresetRecord) => void; issue: string
}) {
  const available = new Set(logos.map(l => l.id))
  return <>
    <button type="button" className="poster-add" onClick={save}><BookmarkPlus size={16} />保存当前页为预设</button>
    {issue ? <small role="alert" className="poster-error">{issue}</small> : !presets.length &&
      <small>保存尺寸、底色和可编辑图层，下次直接套用。</small>}
    {presets.map(p => <article key={p.id} className="poster-preset-card">
      <div className="poster-preset-sample" data-checker={checkerTone}>
        <PosterThumbnail page={p} resources={resources} checkerTone={checkerTone} />
      </div>
      <div className="poster-preset-title">
        <strong title={p.name}>{p.name}</strong>
        <button className="studio-icon" type="button" title="删除" aria-label={'删除预设 ' + p.name}
          onClick={() => remove(p)}><Trash2 size={14} /></button>
      </div>
      <small>{p.width}×{p.height} · {p.background === 'transparent' ? '透明底' : p.background}</small>
      {p.description && <small title={p.description}>{p.description}</small>}
      {p.watermarks.some(w => !available.has(w.logo_id)) && <small className="poster-error">素材缺失，请替换图片</small>}
      <div className="poster-inline-actions">
        <button type="button" onClick={() => apply(p, false)}>应用到当前页</button>
        <button type="button" disabled={!canPage} onClick={() => apply(p, true)}><Plus size={13} />新建一页</button>
      </div>
    </article>)}
  </>
}

type PickLogo = (logo: StudioLogoRecord, img: HTMLImageElement) => void

export function ImageLibrary({ logos, pick, remove, disabled }: {
  logos: StudioLogoRecord[]; pick: PickLogo; remove?: (logo: StudioLogoRecord) => void; disabled?: boolean
}) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState(0)
  const keyword = query.trim().toLowerCase()
  const matches = logos.filter(logo => (!filter || (logo.category === 'poster_asset') === (filter === 1))
    && logo.name.toLowerCase().includes(keyword))
  return <>
    <label className="poster-search"><Search size={15} /><input type="search" placeholder="搜索图片名称"
      aria-label="搜索图片名称" value={query} onChange={e => setQuery(e.target.value)} /></label>
    <SwitchTabs labels={['全部', '图片素材', '水印Logo']} active={filter} choose={setFilter} />
    {!matches.length && <small>{logos.length ? '没有匹配的图片' : '图片库暂无素材'}</small>}
    <div className="poster-gallery poster-library">
      {matches.map(logo => <div key={logo.id} className="poster-gallery-item">
        <button type="button" className="poster-gallery-thumb" title={logo.name} disabled={disabled}
          onClick={e => pick(logo, e.currentTarget.querySelector('img')!)}>
          <img draggable={false} loading="lazy" src={logo.file_url} alt={logo.name} />
        </button>
        {remove && <button type="button" className="poster-gallery-delete" aria-label={'删除图片 ' + logo.name}
          title="从图片库删除" onClick={() => remove(logo)}><Trash2 size={14} /></button>}
      </div>)}
    </div>
  </>
}

export type BackgroundImage = NonNullable<PosterPage['backgroundImage']>
export interface ReferencePhoto {
  image: BackgroundImage
  pageId: string
  visible: boolean
  all: boolean
}

export function PhotoPanel({ page, reference, name, image, logos, upload, pick, change, toggle, clear, include }: {
  page: PosterPage; reference?: ReferencePhoto; name: string; image?: HTMLImageElement
  logos: StudioLogoRecord[]; upload: () => void; pick: PickLogo; change: (photo: ReferencePhoto) => void
  toggle: () => void; clear: () => void; include: (enabled: boolean) => void
}) {
  const [choosing, setChoosing] = useState(false)
  const exporting = !!page.backgroundImage
  return <div className="poster-photo">
    <div className="poster-inline-actions">
      <button type="button" onClick={upload}><Upload size={14} />{reference ? '更换图片' : '上传示例商品图'}</button>
      <button type="button" aria-expanded={choosing} onClick={() => setChoosing(!choosing)}>
        <ImagePlus size={14} />从图片库选择</button>
    </div>
    {choosing && <ImageLibrary logos={logos} pick={(logo, img) => { pick(logo, img); setChoosing(false) }} />}
    {reference && <>
      <div className="poster-photo-row">
        {image && <img src={image.src} alt="" />}
        <span title={name}>{name}</span>
        <button type="button" onClick={clear}>清除</button>
      </div>
      <div className="poster-photo-row">
        <label><input type="checkbox" checked={reference.all}
          onChange={e => change({ ...reference, pageId: page.id, all: e.target.checked })} />全页试看</label>
        {!exporting && <button type="button" onClick={toggle}>
          {reference.visible ? <><EyeOff size={14} />隐藏预览图</> : <><Eye size={14} />显示预览图</>}</button>}
      </div>
      <label><input type="checkbox" checked={exporting} onChange={e => include(e.target.checked)} />
        作为画布背景导出（将写入成品）</label>
    </>}
    {exporting ? <small className="poster-photo-warning">已开启背景导出：本页将包含此背景图，不再输出透明底</small>
      : <small>{page.background === 'transparent' ? '仅用于预览模板叠加效果，导出时自动隐藏并保持透明底。'
        : '仅作参考，导出时自动隐藏并保留当前底色。'}</small>}
  </div>
}

