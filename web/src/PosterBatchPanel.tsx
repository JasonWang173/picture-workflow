import { useRef, useState, type ChangeEvent } from 'react'
import { AlignCenterHorizontal, FolderOpen, Images, Sparkles, Upload, X } from 'lucide-react'
import { ImageLibrary, SwitchTabs } from './PosterLibrary'
import {
  batchTextLines, DEFAULT_BATCH_SLOT, normalizeSlot, POSTER_BATCH_MAX_ITEMS,
  type BatchStickerInput, type PosterBatchSlot,
} from './posterBatch'
import type { PosterPage } from './posterDesigner.ts'
import type { PosterPresetRecord, StudioLogoRecord } from './studioRequest'
import './posterBatch.css'

export type QueuedSticker = BatchStickerInput & { url: string }
export interface BatchDraft {
  mode: 'stickers' | 'texts'
  text: string
  showSlot: boolean
  watermarkId?: string
  textId?: string
  replaceMaster?: boolean
}

export const emptyBatchDraft: BatchDraft = { mode: 'stickers', text: '', showSlot: true }

const fields = [
  ['y_pct', '距顶部', 'Y'], ['w_pct', '宽度', 'W'], ['h_pct', '高度', 'H'], ['x_pct', '距左侧', 'X'],
] as const

function SlotControls({ slot, update }: { slot: PosterBatchSlot; update: (slot: PosterBatchSlot) => void }) {
  const [editing, setEditing] = useState<{ field: string; value: string }>()
  return <div className="batch-slot-controls">
    {fields.map(([field, title, axis]) => {
      const position = field === 'x_pct' || field === 'y_pct'
      const min = position ? 0 : 5
      const max = position ? +(100 - slot[field === 'x_pct' ? 'w_pct' : 'h_pct']).toFixed(2) : 100
      const change = (value: number) => update(normalizeSlot({ ...slot, [field]: value }))
      return <label key={field}>
        <span>{title} {axis}</span>
        <input type="range" aria-label={title + '滑杆'} min={min} max={max} step={0.1} value={slot[field]}
          onChange={e => change(e.target.valueAsNumber)} />
        <input type="number" aria-label={title + '百分比'} min={min} max={max} step={0.01}
          value={editing?.field === field ? editing.value : slot[field]}
          onFocus={e => e.target.select()} onChange={e => {
            const value = e.target.valueAsNumber
            // Allow partial input such as the first digit of "15" before enforcing a 5% minimum.
            if (e.target === document.activeElement) setEditing({ field, value: e.target.value })
            if (Number.isFinite(value) && value >= min && value <= max) change(value)
          }} onBlur={e => {
            const value = e.target.valueAsNumber
            setEditing(undefined)
            if (Number.isFinite(value) && (value < min || value > max)) change(value)
          }} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }} />%
      </label>
    })}
    <button type="button" onClick={() => update(normalizeSlot({ ...slot, x_pct: (100 - slot.w_pct) / 2 }))}>
      <AlignCenterHorizontal size={14} />水平居中</button>
  </div>
}

interface Props {
  page: PosterPage
  logos: StudioLogoRecord[]
  presets: PosterPresetRecord[]
  draft: BatchDraft
  stickers: QueuedSticker[]
  replaceMaster: boolean
  update: (patch: Partial<BatchDraft>) => void
  choosePreset: (preset: PosterPresetRecord) => void
  chooseTarget: (id: string) => void
  updateSlot: (slot: PosterBatchSlot) => void
  upload: (files: File[]) => void
  pick: (logo: StudioLogoRecord, image: HTMLImageElement) => void
  remove: (key?: string) => void
  generate: () => void
}

export function PosterBatchPanel({ page, logos, presets, draft, stickers, replaceMaster, update,
  choosePreset, chooseTarget, updateSlot, upload, pick, remove, generate }: Props) {
  const files = useRef<HTMLInputElement>(null)
  const folder = useRef<HTMLInputElement>(null)
  const [library, setLibrary] = useState(false)
  const slot = page.batchSlot ?? DEFAULT_BATCH_SLOT
  const images = draft.mode === 'stickers'
  const count = images ? stickers.length : batchTextLines(draft.text).length
  const target = images ? draft.watermarkId : draft.textId
  function selected(e: ChangeEvent<HTMLInputElement>) {
    const inputs = Array.from(e.target.files ?? [])
    e.target.value = ''
    if (inputs.length) upload(inputs)
  }
  return <div className="poster-batch">
    <section>
      <h4>当前母版</h4>
      <small>{page.width}×{page.height} · {page.backgroundImage ? '背景图' : page.background === 'transparent' ? '透明底' : page.background}
        {' · '}{page.watermarks.length} 图 / {page.texts.length} 文字{page.shapes.length > 0 && ' / ' + page.shapes.length + ' 图形'}</small>
      <select aria-label="选择海报预设" value="" onChange={e => {
        const preset = presets.find(p => p.id === e.target.value)
        if (preset) choosePreset(preset)
      }}>
        <option value="" disabled>{presets.find(p => p.id === page.presetId)?.name ?? '从海报预设套用…'}</option>
        {presets.map(p => <option value={p.id} key={p.id}>{p.name} · {p.width}×{p.height}</option>)}
      </select>
    </section>
    <section>
      <SwitchTabs labels={['批量贴纸', '批量换文案']} active={images ? 0 : 1}
        choose={i => update({ mode: i ? 'texts' : 'stickers' })} />
      {images ? <select aria-label="贴纸替换目标" value={target ?? ''} onChange={e => chooseTarget(e.target.value)}>
        <option value="">画布替换槽位框</option>
        {page.watermarks.map((w, i) => !w.locked && <option key={w.id} value={w.id} disabled={!w.enabled || w.mode !== 'single'}>
          替换图片 {i + 1}{w.source_type === 'logo' ? ' · ' + (logos.find(l => l.id === w.logo_id)?.name ?? '素材缺失') : ''}
          {!w.enabled ? '（已隐藏）' : w.mode !== 'single' ? '（平铺）' : ''}
        </option>)}
      </select> : <select aria-label="文字替换目标" value={target ?? ''} onChange={e => update({ textId: e.target.value })}>
        <option value="">在槽位中心新建文字</option>
        {page.texts.map((t, i) => !t.locked && <option key={t.id} value={t.id}>替换文字 {i + 1} · {t.content.slice(0, 30)}</option>)}
      </select>}
      {images && target ? <small>直接拖动画布上的原贴纸或拉动控制点，调整替换位置和大小。</small>
        : !target && draft.showSlot && <small>拖动蓝框调整位置，拉动边角缩放。按住 Shift 拖角可等比缩放。</small>}
      {!target && <SlotControls slot={slot} update={updateSlot} />}
      {images && <select aria-label="贴纸适配方式" value={slot.fit_mode}
        onChange={e => updateSlot({ ...slot, fit_mode: e.target.value === 'width' ? 'width' : 'contain' })}>
        <option value="contain">等比适配槽位（推荐）</option><option value="width">统一贴纸宽度</option>
      </select>}
      {(images || !target) && <label className="batch-option"><input type="checkbox" checked={draft.showSlot}
        onChange={e => update({ showSlot: e.target.checked })} />在画布上显示槽位参考框</label>}
    </section>
    <section>
      {images ? <>
        <input type="file" hidden multiple accept="image/png,image/jpeg,image/webp" ref={files} onChange={selected} aria-label="批量贴纸文件" />
        <input type="file" hidden multiple ref={folder} {...{ webkitdirectory: '' }} onChange={selected} aria-label="批量贴纸文件夹" />
        <button type="button" className="batch-drop" onClick={() => files.current?.click()}>
          <Upload size={17} />选择多张贴纸 PNG<small>或拖入 PNG / JPG / WebP，最多 50 张</small>
        </button>
        <div className="batch-pickers">
          <button type="button" onClick={() => folder.current?.click()}><FolderOpen size={14} />选择贴纸文件夹</button>
          <button type="button" aria-expanded={library} onClick={() => setLibrary(!library)}><Images size={14} />图片库</button>
        </div>
        {library && <div className="batch-library">
          <small>点击图片可连续加入队列</small>
          <ImageLibrary logos={logos} pick={pick} />
        </div>}
        {count > 0 && <>
          <div className="batch-queue-head"><strong>待套版贴纸 · {count}</strong>
            <button type="button" onClick={() => remove()}>清空</button></div>
          <ol className="batch-queue">
            {stickers.map((item, i) => <li key={item.assetKey}>
              <span>{i + 1}</span><img className="poster-checker" alt="" src={item.url} loading="lazy" />
              <span title={item.name}>{item.name}</span>
              <button type="button" aria-label={'移除贴纸 ' + item.name} onClick={() => remove(item.assetKey)}><X size={14} /></button>
            </li>)}
          </ol>
        </>}
      </> : <>
        <textarea aria-label="批量文案" placeholder={'每行一页，例如\n周一会员日\n周二第二份半价'} rows={6}
          value={draft.text} onChange={e => update({ text: e.target.value })} />
        <small className={count > POSTER_BATCH_MAX_ITEMS ? 'poster-error' : ''}>已识别 {count} 行，忽略空行，最多 50 行</small>
      </>}
    </section>
    <footer>
      <label className="batch-option"><input type="checkbox" checked={replaceMaster}
        onChange={e => update({ replaceMaster: e.target.checked })} />替换当前母版页</label>
      <button className="poster-add" type="button" disabled={!count || count > POSTER_BATCH_MAX_ITEMS} onClick={generate}>
        <Sparkles size={15} />一键生成 {count} 页并展开预览</button>
    </footer>
  </div>
}
