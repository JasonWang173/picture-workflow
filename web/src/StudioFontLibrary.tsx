import { useState } from 'react'
import { Check, ChevronLeft, LoaderCircle, Search, Star, Type } from 'lucide-react'
import type { StudioFontInfo } from './studioCanvas'
import {
  filterFonts, fontFilters, fontName, readFavoriteFonts, saveFavoriteFonts,
  type FontFilter, type FontState,
} from './studioFonts'

export function FontStatus({ font, state, retry }: {
  font?: StudioFontInfo; state?: FontState; retry: (font: StudioFontInfo) => void
}) {
  if (!font || !state || state === 'ready') return null
  return (
    <div className="studio-font-status" role="status">
      {state === 'loading'
        ? <><LoaderCircle size={14} />正在加载{fontName(font)}…</>
        : <>字形预览加载失败<button type="button" onClick={() => retry(font)}>重新加载</button></>}
    </div>
  )
}

function FontSample({ font }: { font: StudioFontInfo }) {
  const [failed, setFailed] = useState(false)
  return font.sample_url && !failed
    ? <img loading="lazy" src={font.sample_url} alt="" onError={() => setFailed(true)} />
    : <Type aria-hidden size={22} />
}

export function StudioFontLibrary({ fonts, current, state, retry, select, close, content }: {
  fonts: StudioFontInfo[]; current?: StudioFontInfo; state?: FontState; retry: (font: StudioFontInfo) => void
  select: (id: string) => void; close: () => void; content: string
}) {
  const [filter, setFilter] = useState<FontFilter>('全部')
  const [query, setQuery] = useState('')
  const [favorites, setFavorites] = useState(readFavoriteFonts)
  const visible = filterFonts(fonts, filter, query, favorites)
  const needsChinese = /[\p{Script=Han}\u3000-\u303f\uff00-\uffef]/u.test(content)
  const toggleFavorite = (id: string) => {
    const next = favorites.includes(id) ? favorites.filter(key => key !== id) : [...favorites, id]
    setFavorites(next)
    saveFavoriteFonts(next)
  }

  return (
    <aside className="studio-inspector studio-font-library" aria-label="字体库"
      onKeyDown={event => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.preventDefault()
          if (query) setQuery('')
          else close()
        }
      }}>
      <div className="studio-inspector-head">
        <button type="button" className="studio-icon" aria-label="返回文字属性" autoFocus onClick={close}>
          <ChevronLeft size={18} />
        </button>
        <strong>字体库 <small>{visible.length}</small></strong>
        {state === 'loading' && <LoaderCircle aria-label="正在加载字体" size={15} />}
        <button type="button" className="studio-btn studio-btn-primary" onClick={close}>完成</button>
      </div>
      <div className="studio-font-toolbar">
        <label className="studio-font-search">
          <Search size={15} />
          <input type="search" aria-label="搜索字体" placeholder="搜索字体名称或字重" value={query}
            onChange={e => setQuery(e.target.value)} />
        </label>
        <div className="studio-font-filters" role="group" aria-label="字体分类">
          {fontFilters.filter(item => item !== '西文' || fonts.some(font => font.supports_cjk === false)).map(item => (
            <button key={item} type="button" aria-pressed={filter === item} onClick={() => setFilter(item)}>
              {item}
            </button>
          ))}
        </div>
        {needsChinese && filter === '西文' && <small>当前文字包含中文，请选择支持中文的字体。</small>}
        {state === 'failed' && <FontStatus font={current} state={state} retry={retry} />}
      </div>
      <div className="studio-inspector-content studio-font-grid" key={filter + query}>
        {visible.map(font => {
          const active = current?.id === font.id
          const favorite = favorites.includes(font.id)
          const disabled = needsChinese && font.supports_cjk === false
          const name = fontName(font)
          return (
            <div className={`studio-font-tile${active ? ' is-active' : ''}`} key={font.id}>
              <button type="button" className="studio-font-option" aria-pressed={active}
                disabled={disabled} title={disabled ? '此字体不支持中文' : name}
                onClick={() => { if (!active) select(font.id) }}>
                <FontSample font={font} />
                <span>{name}</span>
                {active && <i><Check size={11} strokeWidth={3} /></i>}
              </button>
              <button type="button" className="studio-font-star" aria-label={`收藏${name}`} aria-pressed={favorite}
                title={favorite ? '取消收藏' : '收藏字体'} onClick={() => toggleFavorite(font.id)}>
                <Star size={14} fill={favorite ? 'currentColor' : 'none'} />
              </button>
            </div>
          )
        })}
        {!visible.length && (
          <div className="studio-font-empty">
            {filter === '收藏' && !favorites.length
              ? <><Star size={25} /><strong>还没有收藏字体</strong><span>点击字体旁的星标即可收藏</span></>
              : <><Search size={25} /><strong>没有找到匹配的字体</strong></>}
            <button type="button" className="studio-btn" onClick={() => { setQuery(''); setFilter('全部') }}>
              查看全部字体
            </button>
          </div>
        )}
      </div>
    </aside>
  )
}
