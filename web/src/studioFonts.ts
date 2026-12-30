import type { StudioFontInfo } from './studioCanvas'

export const fontFilters = ['全部', '标题', '手写', '正文', '西文', '收藏'] as const
export type FontFilter = typeof fontFilters[number]
export type FontState = 'loading' | 'ready' | 'failed'

const weightNames: Record<string, string> = { Light: '细体', Regular: '常规', Medium: '中等', Bold: '粗体', Black: '特黑' }

export function fontName(font: StudioFontInfo) {
  if (!font.id.startsWith('noto-sans-sc-')) return font.display_name
  return font.display_name.replace(/Light|Regular|Medium|Bold|Black$/, weight => weightNames[weight])
}

function fontCategory(font: StudioFontInfo) {
  return font.category ?? (font.supports_cjk === false ? '西文' : '正文')
}

function priority(font: StudioFontInfo) {
  if (font.id === 'noto-sans-sc-regular') return 0
  if (fontCategory(font) === '西文') return 4
  return fontCategory(font) === '标题' ? 1 : fontCategory(font) === '手写' ? 2 : 3
}

export function filterFonts(fonts: StudioFontInfo[], filter: FontFilter, query: string, favorites: string[]) {
  const compact = (text: string) => text.toLowerCase().replace(/[\s_-]/g, '')
  const needle = compact(query)
  return fonts.filter(font => {
    if (filter === '收藏' ? !favorites.includes(font.id) : filter !== '全部' && fontCategory(font) !== filter) return false
    return !needle || [fontName(font), font.display_name, font.file_name, font.id, fontCategory(font), String(font.weight)]
      .some(key => compact(key).includes(needle))
  }).sort((a, b) => priority(a) - priority(b))
}

import { getConfirmedTabUser } from './authEvents'

const favoritesKey = 'studio.favoriteFonts.v1'
function currentFavoritesKey(username = getConfirmedTabUser()): string {
  return username ? `${favoritesKey}:${username}` : favoritesKey
}

export function readFavoriteFonts(username = getConfirmedTabUser()): string[] {
  try {
    const ids = JSON.parse(localStorage.getItem(currentFavoritesKey(username)) || '[]')
    return Array.isArray(ids) ? ids.filter(id => typeof id === 'string') : []
  } catch {
    return []
  }
}

export function saveFavoriteFonts(ids: string[], username = getConfirmedTabUser()) {
  try {
    localStorage.setItem(currentFavoritesKey(username), JSON.stringify(ids))
  } catch {
    // Storage may be blocked in private browsing. In-memory selection still works.
  }
}
