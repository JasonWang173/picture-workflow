import { apiFetch } from './authEvents'
import type { Group, Source } from './naming'

export type BlockJoiner = '' | '-' | '_' | '+'
export type FieldCharset = 'alnum_cn' | 'digits' | 'alnum'
export type DateFormat = 'YYYYMMDD' | 'YYMMDD' | 'MMDD' | 'YYYY-MM-DD'
export type NamingBlock = { id: string; joiner: BlockJoiner } & (
  | { kind: 'fixed'; text: string }
  | { kind: 'field'; label: string; charset: FieldCharset; group_by?: boolean }
  | { kind: 'creator' }
  | { kind: 'date'; format: DateFormat }
  | { kind: 'seq'; pad: 1 | 2 | 3 | 4 }
  | { kind: 'original' }
)
export type FieldBlock = Extract<NamingBlock, { kind: 'field' }>
export type RuleFields = { name: string; blocks: NamingBlock[] }
type LegacyFields = {
  prefix: string; mid_tag: string; separator: '-' | '_'; id_separator: '+' | '-' | '_'
  seq_pad: 2 | 3 | 4; require_id: boolean
}
export type NamingRule = RuleFields & Partial<LegacyFields> & {
  id: string; builtin: boolean; created_by?: string; created_at?: string; updated_at?: string
}

function legacyBlocks(rule: Partial<LegacyFields>): NamingBlock[] {
  const joiner = rule.separator ?? '-'
  const blocks: NamingBlock[] = [
    { id: 'prefix', joiner: '', kind: 'fixed', text: rule.prefix ?? '' },
    { id: 'product', joiner, kind: 'field', label: '商品名称', charset: 'alnum_cn', group_by: false },
  ]
  if (rule.mid_tag) blocks.push({ id: 'mid', joiner, kind: 'fixed', text: rule.mid_tag })
  blocks.push({ id: 'creator', joiner, kind: 'creator' },
    { id: 'date', joiner, kind: 'date', format: 'YYYYMMDD' },
    { id: 'seq', joiner, kind: 'seq', pad: rule.seq_pad ?? 2 })
  if (rule.require_id !== false) blocks.push({
    id: 'id', joiner: rule.id_separator ?? '+', kind: 'field', label: '商品ID', charset: 'digits', group_by: true,
  })
  return blocks
}

const standard: LegacyFields = {
  prefix: '信息流-初心', mid_tag: '福利价-AN', separator: '-', id_separator: '+', seq_pad: 2, require_id: true,
}
export const BUILTIN_RULE: NamingRule = {
  id: 'guangyi', name: '广义新视频', builtin: true, ...standard, blocks: legacyBlocks(standard),
}

type FormatRule = Partial<LegacyFields> & { blocks?: NamingBlock[] }
const standardBlocks = JSON.stringify(BUILTIN_RULE.blocks)
const legacyKeys = Object.keys(standard) as (keyof LegacyFields)[]
export function ruleBlocks(rule: FormatRule): NamingBlock[] {
  // Legacy consumers also create rules by spreading BUILTIN_RULE and overriding slots.
  if (!rule.blocks) return legacyBlocks(rule)
  if (rule !== BUILTIN_RULE && rule.blocks.length === 7 && rule.blocks[0].id === 'prefix' &&
    legacyKeys.some(key => rule[key] !== undefined && rule[key] !== standard[key]) &&
    JSON.stringify(rule.blocks) === standardBlocks) return legacyBlocks(rule)
  return rule.blocks
}

export function ruleHasProductIdPair(rule: FormatRule) {
  const fields = ruleBlocks(rule).filter(b => b.kind === 'field')
  return fields.some(b => b.id === 'product') && fields.some(b => b.id === 'id')
}

type Values = Pick<Group, 'product' | 'id' | 'values'>
export function ruleFieldValue(group: Values, block: Pick<NamingBlock, 'id'>): string {
  const key = block.id
  if (group.values && Object.prototype.hasOwnProperty.call(group.values, key)) return group.values[key]
  return key === 'product' || key === 'id' ? group[key] : ''
}

export function setRuleFieldValue(group: Group, blockId: string, value: string): Group {
  const next = { ...group, values: { ...group.values, [blockId]: value } }
  if (blockId === 'product' || blockId === 'id') next[blockId] = value
  return next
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

export function formatRuleDate(day: string, format: DateFormat) {
  if (!/^\d{8}$/.test(day)) return day
  switch (format) {
    case 'YYYYMMDD': return day
    case 'YYMMDD': return day.slice(2)
    case 'MMDD': return day.slice(4)
    case 'YYYY-MM-DD': return [day.slice(0, 4), day.slice(4, 6), day.slice(6)].join('-')
  }
}

export function sourceStem(filename: string) {
  const leaf = filename.split(/[\\/]/).pop() || ''
  const dot = leaf.lastIndexOf('.')
  return dot > 0 ? leaf.slice(0, dot) : leaf
}

export const mediaExtensions = [
  'mp4', 'mov', 'webm', 'avi', 'mkv', 'm4v', 'wmv', 'flv', 'mpg', 'mpeg', 'mpe', 'rmvb', 'rm', 'ts',
  'mts', 'm2ts', '3gp', '3g2', 'mxf', 'ogv', 'vob', 'asf', 'm2v', 'f4v', 'm4s',
  'jpg', 'jpeg', 'jfif', 'jpe', 'png', 'apng', 'webp', 'avif', 'heic', 'heif', 'gif', 'bmp', 'tif',
  'tiff', 'jxl', 'dng', 'cr2', 'cr3', 'arw', 'nef', 'ico', 'svg',
]
export const mediaSuffix = new RegExp('\\.(' + mediaExtensions.join('|') + ')$', 'i')

export function smartParseExample(raw: string): NamingBlock[] {
  const name = raw.trim().replace(mediaSuffix, '')
  const blocks: NamingBlock[] = []
  const seen = new Set<string>()
  let fields = 0
  let joiner: BlockJoiner = ''
  function append(text: string) {
    const base = { id: 'b' + (blocks.length + 1), joiner }
    let block: NamingBlock
    if (!seen.has('date') && /^(?:20\d{2})?(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.test(text)) {
      block = { ...base, kind: 'date', format: text.length === 4 ? 'MMDD' : 'YYYYMMDD' }
    } else if (!seen.has('seq') && /^0\d{1,3}$/.test(text)) {
      block = { ...base, kind: 'seq', pad: text.length as 2 | 3 | 4 }
    } else if (/^\d{4,}$/.test(text) && fields < 6) {
      fields++
      block = { ...base, kind: 'field', label: '编号ID', charset: 'digits', group_by: true }
    } else if (!seen.has('creator') && /^[a-z]{2,4}$/.test(text)) {
      block = { ...base, kind: 'creator' }
    } else block = { ...base, kind: 'fixed', text }
    blocks.push(block)
    seen.add(block.kind)
    joiner = ''
  }
  for (const token of name.split(/([-_+])/)) {
    if (!token) continue
    if (token === '-' || token === '_' || token === '+') {
      // Leading, trailing and adjacent separators must survive a round trip.
      if (blocks.length && !joiner) joiner = token
      else append(token)
    } else append(token)
  }
  if (joiner) {
    const trailing = joiner
    joiner = ''
    append(trailing)
  }
  return blocks
}

type Segment = {
  blockId: string
  kind: NamingBlock['kind'] | 'sep' | 'ext' | 'product' | 'id'
  text: string
}
type FilenameValues = Values & Pick<Group, 'creator' | 'date'> & { sources?: Pick<Source, 'name'>[] }

export function buildFilenameSegments(rule: FormatRule, group: FilenameValues, sequence: number,
  suffix: string, sourceName?: string): Segment[] {
  const parts: Segment[] = []
  const blocks = ruleBlocks(rule)
  for (const block of blocks) {
    const { id: blockId, joiner } = block
    if (joiner) parts.push({ kind: 'sep', blockId, text: joiner })
    let text: string
    switch (block.kind) {
      case 'fixed': text = block.text; break
      case 'field': text = ruleFieldValue(group, block); break
      case 'creator': text = group.creator; break
      case 'date': text = formatRuleDate(group.date, block.format); break
      case 'seq': text = String(sequence).padStart(block.pad, '0'); break
      case 'original': text = sourceStem(sourceName || group.sources?.[0]?.name || '原文件名.mp4'); break
    }
    // Keep the two legacy segment kinds for callers using the fixed-slot API.
    const legacyField = (blocks !== rule.blocks || ('builtin' in rule && rule.builtin)) && block.kind === 'field'
    const kind = legacyField && (blockId === 'product' || blockId === 'id') ? blockId : block.kind
    parts.push({ blockId, kind, text })
  }
  parts.push({ blockId: '', kind: 'ext', text: suffix })
  return parts
}

export type NamingField = 'product' | 'creator' | 'id' | 'date' | 'startSeq'
export function sanitizeFieldInput(field: FieldCharset | NamingField, raw: string) {
  const text = raw.replace(/[Ａ-Ｚａ-ｚ０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
  if (field === 'alnum') return text.replace(/[^a-zA-Z0-9]/g, '')
  return field === 'product' || field === 'creator' || field === 'alnum_cn'
    ? text.replace(/[^\p{Unified_Ideograph}〇A-Za-z0-9]/gu, '') : text.replace(/[^0-9]/g, '')
}

export function naturalSortSources(sources: Source[]) {
  return sources.slice().sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' }))
}
