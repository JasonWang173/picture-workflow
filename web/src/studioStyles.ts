import type { TextLayer } from './studioRecipe'

// Only visual attributes belong to a reusable style. Keep text, transforms and scope intact.
const ranges = {
  font_size_pct: [0.8, 30], opacity: [0, 1], stroke_size: [0, 100], shadow_opacity: [0, 1],
  shadow_offset_x_pct: [-5, 5], shadow_offset_y_pct: [-5, 5], shadow_blur_pct: [0, 3],
  bg_opacity: [0, 1], bg_padding_x_pct: [0, 15], bg_padding_y_pct: [0, 15], bg_radius_pct: [0, 15],
}
const switches = ['stroke_enabled', 'bg_enabled', 'shadow_enabled'] as const
const colors = ['color', 'stroke_color', 'bg_color', 'shadow_color'] as const
type Style = Pick<TextLayer, keyof typeof ranges | typeof switches[number] | typeof colors[number] | 'font_id' | 'font_size_base'>
export type SavedStyle = { name: string; style: Style }

export function readStyle(input: unknown): Style | null {
  if (!input || typeof input !== 'object') return null
  const v = input as Style
  if (typeof v.font_id !== 'string' || !v.font_id || v.font_id.length > 128 ||
    !['width', 'short_edge'].includes(v.font_size_base)) return null
  const output: Partial<Style> = { font_id: v.font_id, font_size_base: v.font_size_base }
  for (const key of Object.keys(ranges) as (keyof typeof ranges)[]) {
    const n = v[key]
    if (n == null || !Number.isFinite(n) || n < ranges[key][0] || n > ranges[key][1]) return null
    output[key] = n
  }
  for (const key of switches) {
    if (typeof v[key] !== 'boolean') return null
    output[key] = v[key]
  }
  for (const key of colors) {
    if (typeof v[key] !== 'string' || !/^#[0-9a-f]{6}$/i.test(v[key])) return null
    output[key] = v[key]
  }
  return output as Style
}

import { getConfirmedTabUser } from './authEvents'

export const stylesKey = 'studio.textStyles.v1'
export function currentStylesKey(username = getConfirmedTabUser()): string {
  return username ? `${stylesKey}:${username}` : stylesKey
}
export function getStyles(username = getConfirmedTabUser()): SavedStyle[] {
  try {
    const items = JSON.parse(localStorage.getItem(currentStylesKey(username)) || '[]')
    if (!Array.isArray(items)) return []
    return items.slice(0, 24).flatMap(item => {
      const style = readStyle(item?.style)
      return style && typeof item.name === 'string' && item.name.length <= 24 ? [{ name: item.name, style }] : []
    })
  } catch { return [] }
}
