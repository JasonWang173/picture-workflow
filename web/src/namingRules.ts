import { apiFetch } from './authEvents'
import type { Group, Source } from './naming'

export type RuleFields = {
  name: string; prefix: string; mid_tag: string; separator: '-' | '_'; id_separator: '+' | '-' | '_'
  seq_pad: 2 | 3 | 4; require_id: boolean
}
export type NamingRule = RuleFields & {
  id: string; builtin: boolean; created_by?: string; created_at?: string; updated_at?: string
}
export const BUILTIN_RULE: NamingRule = {
  id: 'guangyi', name: '广义新视频', builtin: true, prefix: '信息流-初心', mid_tag: '福利价-AN',
  separator: '-', id_separator: '+', seq_pad: 2, require_id: true,
}
export type NamingProductPreset = {
  id: string; product: string; product_id: string; created_by: string
  created_at: string; use_count: number; last_used_at: string
}

// Only these metadata fields may cross the network. Keep sessions and files local.
async function request<T>(path: string, method = 'GET', payload?: object): Promise<T> {
  const response = await apiFetch('/api/naming/' + path, {
    method, cache: 'no-store', signal: AbortSignal.timeout(15000),
    ...(payload && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
  })
  const data = await response.json().catch(() => null)
  if (!response.ok || !data) throw new Error(data?.detail || '无法访问团队命名库，请稍后重试')
  return data
}

export async function fetchNamingRules() {
  return (await request<{ rules: NamingRule[] }>('rules')).rules
}
export async function createNamingRule(fields: RuleFields) {
  return (await request<{ rule: NamingRule }>('rules', 'POST', fields)).rule
}
export async function updateNamingRule(id: string, fields: RuleFields) {
  return (await request<{ rule: NamingRule }>('rules/' + encodeURIComponent(id), 'PUT', fields)).rule
}
export const deleteNamingRule = (id: string) => request('rules/' + encodeURIComponent(id), 'DELETE')
export async function fetchNamingProducts() {
  const data = await request<{ products: NamingProductPreset[] }>('products?limit=500')
  if (!Array.isArray(data.products)) throw new Error('常用商品暂时无法加载')
  return data.products
}
export async function saveNamingProduct(product: string, productId: string) {
  return (await request<{ product: NamingProductPreset }>('products', 'POST', { product, product_id: productId })).product
}
export const deleteNamingProduct = (id: string) => request('products/' + encodeURIComponent(id), 'DELETE')

type Segment = { kind: 'fixed' | 'sep' | 'product' | 'creator' | 'date' | 'seq' | 'id' | 'ext'; text: string }
export function buildFilenameSegments(rule: RuleFields, group: Pick<Group, 'product' | 'creator' | 'date' | 'id'>,
  sequence: number, suffix: string): Segment[] {
  const sep: Segment = { kind: 'sep', text: rule.separator }
  const result: Segment[] = [
    { kind: 'fixed', text: rule.prefix }, sep, { kind: 'product', text: group.product },
  ]
  if (rule.mid_tag) result.push(sep, { kind: 'fixed', text: rule.mid_tag })
  result.push(sep, { kind: 'creator', text: group.creator }, sep, { kind: 'date', text: group.date },
    sep, { kind: 'seq', text: String(sequence).padStart(rule.seq_pad, '0') })
  if (rule.require_id) result.push({ kind: 'sep', text: rule.id_separator }, { kind: 'id', text: group.id })
  result.push({ kind: 'ext', text: suffix })
  return result
}

export type NamingField = 'product' | 'creator' | 'id' | 'date' | 'startSeq'
export function sanitizeFieldInput(field: NamingField, raw: string) {
  const text = raw.replace(/[Ａ-Ｚａ-ｚ０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
  return field === 'product' || field === 'creator'
    ? text.replace(/[^\p{Unified_Ideograph}〇A-Za-z0-9]/gu, '') : text.replace(/[^0-9]/g, '')
}

export function naturalSortSources(sources: Source[]) {
  return sources.slice().sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' }))
}
