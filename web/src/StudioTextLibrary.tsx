import { BookmarkPlus, Check, Pencil, RefreshCw, Search, Trash2, X } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { ensureStudioFontLoaded, studioFontFamilyName, STROKE_STEPS_PER_EM, type StudioFontInfo } from './studioCanvas'
import { clamp, createDefaultText, type TextLayer } from './studioRecipe'
import {
  createStudioTextSnippet, deleteStudioTextSnippet, fetchStudioTextSnippets, StudioApiError,
  updateStudioTextSnippet, type StudioTextSnippet, type StudioSnippetStyle,
} from './studioRequest'
import { readStyle } from './studioStyles'

const changed = 'studio:text-snippets-changed'
const pageSize = 20

function visualStyle(layer: TextLayer): StudioSnippetStyle {
  const style = readStyle({ ...layer, font_id: layer.font_id || 'noto-sans-sc-regular', stroke_size: layer.stroke_size ?? 5 })
  if (!style) throw new Error('请检查当前文字的字体和样式。')
  return { ...style, align: layer.align, line_height: layer.line_height }
}

function SnippetPreview({ style, content, fonts }: {
  style: StudioSnippetStyle; content: string; fonts?: StudioFontInfo[]
}) {
  const font = fonts?.find(f => f.id === style.font_id)
  const preview = useRef<HTMLSpanElement>(null)
  // Reuse the canvas font cache and only request faces visible inside the scrolling drawer.
  useEffect(() => {
    if (!font || !preview.current || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return
      observer.disconnect()
      void ensureStudioFontLoaded(font)
    })
    observer.observe(preview.current)
    return () => observer.disconnect()
  }, [font])
  const size = clamp(9 + style.font_size_pct, 12, 22)
  const stroke = style.stroke_enabled ? (style.stroke_size ?? 5) * 2 * size / STROKE_STEPS_PER_EM : 0
  const shade = (color: string, alpha: number) => color + Math.round(alpha * 255).toString(16).padStart(2, '0')
  const shadow = style.shadow_enabled
    ? [style.shadow_offset_x_pct, style.shadow_offset_y_pct, style.shadow_blur_pct].map(n => n * 2 + 'px').join(' ')
      + ' ' + shade(style.shadow_color, style.shadow_opacity)
    : undefined
  return <span ref={preview} className="studio-snippet-preview" style={{ textAlign: style.align }} aria-hidden="true">
    <span style={{
      fontFamily: '"' + studioFontFamilyName(style.font_id || '') + '", "Microsoft YaHei", sans-serif',
      fontWeight: font?.weight ?? 400, fontSize: size, lineHeight: style.line_height,
      color: style.color, opacity: style.opacity, textShadow: shadow,
      WebkitTextStroke: stroke ? stroke + 'px ' + style.stroke_color : undefined,
      backgroundColor: style.bg_enabled ? shade(style.bg_color, style.bg_opacity) : undefined,
      padding: style.bg_enabled ? style.bg_padding_y_pct * 1.5 + 'px ' + style.bg_padding_x_pct * 2 + 'px' : undefined,
      borderRadius: style.bg_enabled ? style.bg_radius_pct * 2 : undefined,
    }}>{content}</span>
  </span>
}

function SnippetDialog({ original, layer, done, close }: {
  original?: StudioTextSnippet; layer?: TextLayer | null; done: () => void; close: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const listId = useId()
  const [content, setContent] = useState(original?.content ?? layer?.content ?? '')
  const [title, setTitle] = useState(original?.title ?? Array.from(content.trim().split(/\r?\n/)[0]).slice(0, 24).join(''))
  const [category, setCategory] = useState(original?.category ?? '常用文案')
  const [replaceStyle, setReplaceStyle] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  const label = original ? '编辑文案' : '存到团队文字库'
  const valid = !!(title.trim() && content.trim() && category.trim())
  useLayoutEffect(() => {
    const el = ref.current
    if (el && !el.open) el.showModal()
    return () => { if (el?.open) el.close() }
  }, [])
  return <dialog ref={ref} className="studio-snippet-dialog" aria-label={label}
    onCancel={e => { e.preventDefault(); if (!working) close() }}>
    <form onSubmit={async event => {
      event.preventDefault()
      if (working || !valid) return
      setWorking(true)
      setError('')
      try {
        const style = layer && (!original || replaceStyle) ? visualStyle(layer) : original!.style
        const data = { title: title.trim(), category: category.trim(), content, style }
        if (original && !conflict) {
          await updateStudioTextSnippet(original.id, { ...data, expected_updated_at: original.updated_at })
        } else {
          await createStudioTextSnippet(data)
        }
        window.dispatchEvent(new Event(changed))
        done()
      } catch (err) {
        const stale = original && err instanceof StudioApiError && [404, 409].includes(err.status)
        if (stale) {
          setConflict(true)
          window.dispatchEvent(new Event(changed))
        }
        setError(stale ? '团队文案有更新或已删除。可另存为新文案，或关闭后查看最新内容。'
          : err instanceof Error ? err.message : '保存文案失败，请重试')
        setWorking(false)
      }
    }}>
      <header><strong>{label}</strong>
        <button type="button" className="studio-icon" aria-label="关闭文案弹窗" onClick={close} disabled={working}><X size={16}/></button>
      </header>
      <fieldset disabled={working}>
        <label>标题<input className="studio-input" aria-label="文案标题" autoFocus required maxLength={80}
          value={title} onChange={e => setTitle(e.target.value)} placeholder="如 周末促销主标" /></label>
        <label>分类<input className="studio-input" aria-label="文案分类" list={listId} required maxLength={32}
          value={category} onChange={e => setCategory(e.target.value)} placeholder="输入或选择分类" /></label>
        <datalist id={listId}>{['常用文案', '促销', '活动规则', '价格', '引流'].map(c => <option key={c} value={c}/>)}</datalist>
        <label>文案内容<textarea className="studio-textarea" aria-label="文案内容" required maxLength={500}
          value={content} onChange={e => setContent(e.target.value)} /></label>
        {original && layer && <label className="studio-snippet-replace">
          <input type="checkbox" checked={replaceStyle} onChange={e => setReplaceStyle(e.target.checked)} />
          使用当前选中文字的样式
        </label>}
        <small>{original && !conflict ? '修改将对团队成员生效，已添加到画布的文字保持不变。' : '全团队可用。保存文案与样式，使用时可重新定位。'}</small>
        {error && <p role="alert">{error}</p>}
        <footer>
          <button type="button" className="studio-btn" onClick={close}>取消</button>
          <button className="studio-btn studio-snippet-submit" type="submit" disabled={!valid}>
            {working ? '保存中…' : conflict ? '另存为新文案' : original ? '保存修改' : '保存到文字库'}
          </button>
        </footer>
      </fieldset>
    </form>
  </dialog>
}

export function SaveTextSnippet({ layer }: { layer: TextLayer }) {
  const [open, setOpen] = useState(false)
  const [saved, setSaved] = useState(false)
  useEffect(() => {
    if (!saved) return
    const timer = window.setTimeout(() => setSaved(false), 2000)
    return () => window.clearTimeout(timer)
  }, [saved])
  return <>
    <button type="button" className="studio-btn studio-save-snippet" onClick={() => { setOpen(true); setSaved(false) }}
      disabled={!layer.content.trim()}>
      {saved ? <><Check size={14} />已存入团队文字库</> : <><BookmarkPlus size={14} />存到团队文字库</>}
    </button>
    {open && <SnippetDialog layer={layer} close={() => setOpen(false)} done={() => { setOpen(false); setSaved(true) }} />}
  </>
}

export function StudioTextLibrary({ selected, fonts, add, fill, disabled }: {
  selected?: TextLayer | null; fonts?: StudioFontInfo[]; add: (layer: TextLayer) => void
  fill: (content: string) => void; disabled?: boolean
}) {
  const [items, setItems] = useState<StudioTextSnippet[]>([])
  const [category, setCategory] = useState('')
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(pageSize)
  const [editing, setEditing] = useState<StudioTextSnippet>()
  const [removing, setRemoving] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const refresh = () => setRevision(v => v + 1)
  useEffect(() => {
    window.addEventListener(changed, refresh)
    return () => window.removeEventListener(changed, refresh)
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setLoading(true)
    setError('')
    fetchStudioTextSnippets({}, signal).then(result => {
      if (signal.aborted) return
      setItems(result)
      setCategory(old => result.some(item => item.category === old) ? old : '')
    }).catch(err => {
      if (!signal.aborted) setError(err instanceof Error ? err.message : '获取团队文字库失败')
    }).finally(() => { if (!signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [revision])
  // At most 500 shared entries. Filter locally, with a bounded number of preview nodes.
  const categories = [...new Set(items.map(item => item.category))]
  const needle = query.trim().toLowerCase()
  const filtered = items.filter(item => (!category || category === item.category) &&
    (!needle || [item.title, item.content, item.category].some(v => v.toLowerCase().includes(needle))))
  const remove = async (item: StudioTextSnippet) => {
    if (removing || !window.confirm('从团队文字库删除「' + item.title + '」？已使用的文字不受影响。')) return
    setRemoving(item.id)
    try {
      await deleteStudioTextSnippet(item.id, item.updated_at)
      window.dispatchEvent(new Event(changed))
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除文案失败，请刷新后重试')
    } finally { setRemoving('') }
  }
  return <section className="studio-text-library" aria-label="团队文字库">
    <header><strong>团队文字库</strong><small>{items.length}</small>
      <button type="button" className="studio-icon" aria-label="刷新文字库" disabled={loading} onClick={refresh}>
        <RefreshCw size={14} />
      </button>
    </header>
    <label className="studio-snippet-search"><Search size={14} />
      <input aria-label="搜索文字库" placeholder="搜索标题、文案或分类" type="search"
        value={query} onChange={e => { setQuery(e.target.value); setLimit(pageSize) }} />
    </label>
    <select className="studio-select" aria-label="文字库分类" value={category}
      onChange={e => { setCategory(e.target.value); setLimit(pageSize) }}>
      <option value="">全部分类</option>
      {categories.map(c => <option key={c} value={c}>{c}</option>)}
    </select>
    {error && <p role="alert">{error} <button className="studio-btn" type="button" onClick={refresh}>刷新</button></p>}
    {loading && !items.length && <small>正在读取文字库…</small>}
    {!loading && !error && !filtered.length && <small>{items.length ? '未找到匹配的文案。' : '选中文字，点击「存到团队文字库」即可添加。'}</small>}
    {filtered.slice(0, limit).map(item => <article className="studio-snippet-card" key={item.id}>
      <button type="button" className="studio-snippet-apply" aria-label={'添加文字 ' + item.title}
        title={item.content} disabled={disabled} onClick={() => add(createDefaultText({ ...item.style, content: item.content }))}>
        <SnippetPreview style={item.style} content={item.content} fonts={fonts} />
        <span className="studio-snippet-title"><strong>{item.title}</strong><small>{item.category}</small></span>
      </button>
      <footer>
        {selected && !selected.locked && <button type="button" className="studio-snippet-fill" title="保留选中文字的样式与位置"
          onClick={() => fill(item.content)}>仅填文案</button>}
        <button type="button" className="studio-icon" title="编辑文案" aria-label={'编辑文案 ' + item.title}
          onClick={() => setEditing(item)}><Pencil size={14} /></button>
        <button type="button" className="studio-icon" title="删除文案" aria-label={'删除文案 ' + item.title}
          disabled={!!removing} onClick={() => void remove(item)}><Trash2 size={14} /></button>
      </footer>
    </article>)}
    {filtered.length > limit && <button type="button" className="studio-btn" onClick={() => setLimit(n => n + pageSize)}>加载更多文案</button>}
    {editing && <SnippetDialog original={editing} layer={selected} close={() => setEditing(undefined)} done={() => setEditing(undefined)} />}
  </section>
}
