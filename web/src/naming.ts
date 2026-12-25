import { fingerprint, readableFile, sameBytes } from './namingFiles'

// Only the live tab has file and directory handles. Recovery records never
// grant access to the user's filesystem.
export const namingType = '广义新视频'
export const storageKey = 'frame-food.naming.session.v1'
export const acceptMedia = 'video/*,image/*,.mkv,.mov,.m4v,.mts,.m2ts,.avi,.flv,.ts,.wmv,.mpg,.mpeg,.rmvb,.heic,.heif,.avif'
type Origin = { handle: FileSystemFileHandle; root?: FileSystemDirectoryHandle }
export type MediaInput = File | { file: File; path: string; origin: Origin }
export type Source = { name: string; size: number; modified: number; path: string; file?: File; fingerprint?: string; origin?: Origin }
export type Group = { product: string; creator: string; id: string; date: string; sources: Source[] }
export type Session = { type: '' | typeof namingType; groups: Group[]; draft: Group; editing: number | null; skippedDuplicates?: number }
export type Row = { group: number; source: Source; sequence: number; name: string }
// A missing sequence denotes a problem with the entire group.
export type Issue = { group: number; sequence?: number; message: string; kind: 'format' | 'id' | 'product' | 'sequence' | 'duplicate' | 'readable' }
export type Approved = { session: Session; rows: Row[] }
export type Inspection = Awaited<ReturnType<typeof inspect>>

export function blankGroup(creator = ''): Group {
  return { product: '', creator, id: '', date: '', sources: [] }
}

export function emptySession(creator = ''): Session {
  return { type: '', groups: [], draft: blankGroup(creator), editing: null }
}

export function beijingDay(time = Date.now()) {
  return new Date(time + 8 * 3600000).toISOString().slice(0, 10).replace(/-/g, '')
}

export function mediaSource(input: MediaInput): Source & { file: File } {
  const file = 'file' in input ? input.file : input
  const location = 'file' in input ? { path: input.path, origin: input.origin } : { path: file.webkitRelativePath || '' }
  return { name: file.name, size: file.size, modified: file.lastModified, ...location, file }
}

// A previous ID is only a filter and a safety hint. Never assign a group from a filename.
export function previousProductId(path: string) {
  return /-\d{8}-\d{2,}\+(\d+)\.[^./]+$/.exec(path)?.[1]
}

export async function collectFiles(session: Session, files: MediaInput[], progress: (n: number) => void) {
  const known = new Map<string, Source>()
  // While editing, the draft replaces the old version of that group.
  for (const g of [...session.groups.filter((_, i) => i !== session.editing), session.draft]) {
    for (const src of g.sources) {
      if (src.file && src.fingerprint) known.set(src.fingerprint, src)
    }
  }
  const added: Source[] = []
  const duplicates: string[] = []
  const invalid: string[] = []
  for (const [index, input] of files.entries()) {
    const source = mediaSource(input)
    const file = source.file
    try {
      if (!file.size || !supportedMedia(file.name)) throw new Error()
      const key = await fingerprint(file)
      const original = known.get(key)
      if (original?.file && await sameBytes(original.file, file)) {
        duplicates.push(`「${file.name}」与「${original.name}」内容相同`)
      } else {
        source.fingerprint = key
        known.set(key, source)
        added.push(source)
      }
    } catch { invalid.push(file.name) }
    progress(index + 1)
  }
  return { added, duplicates, invalid }
}

export function extension(name: string) {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot) : ''
}

export function supportedMedia(name: string) {
  return /^\.(mp4|mov|webm|avi|mkv|m4v|wmv|flv|mpg|mpeg|mpe|rmvb|rm|ts|mts|m2ts|3gp|3g2|mxf|ogv|vob|asf|m2v|f4v|m4s|jpg|jpeg|jfif|jpe|png|apng|webp|avif|heic|heif|gif|bmp|tiff?|jxl|dng|cr[23]|arw|nef|ico|svg)$/i.test(extension(name))
}

export function serial(sequence: number) {
  return String(sequence).padStart(2, '0')
}

export function filename(group: Group, sequence: number, suffix: string) {
  return `信息流-初心-${group.product}-福利价-AN-${group.creator}-${group.date}-${serial(sequence)}+${group.id}${suffix}`
}

const nameChar = /[\p{Unified_Ideograph}〇A-Za-z0-9]/u
const fields = [
  { key: 'product', label: '商品名称', allowed: nameChar },
  { key: 'creator', label: '创作者', allowed: nameChar },
  { key: 'id', label: '商品 ID', allowed: /[0-9]/ },
] as const

function describeChar(char: string) {
  switch (char) {
    case ' ': return '空格'
    case '\u3000': return '全角空格'
    case '\u00a0': return '不换行空格'
    case '\u200b': return '零宽空格'
    case '\t': return '制表符'
    case '\r': case '\n': return '换行符'
    case '·': return '间隔号「·」'
  }
  if (/[０-９]/.test(char)) return `全角数字「${char}」`
  if (/[Ａ-Ｚａ-ｚ]/.test(char)) return `全角字母「${char}」`
  const code = 'U+' + char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')
  if (/\p{White_Space}/u.test(char)) return `空白字符（${code}）`
  if (/[\p{C}\p{M}\p{Default_Ignorable_Code_Point}\u2800]/u.test(char)) return `隐藏或特殊字符（${code}）`
  return `「${char}」`
}

// Validate the literal input, before trimming or Unicode normalization can
// conceal whitespace, lookalike separators or full-width characters.
export function fieldProblems(group: Group) {
  const problems: { field: typeof fields[number]['key']; message: string }[] = []
  for (const { key, label, allowed } of fields) {
    const value = group[key]
    if (!value) {
      problems.push({ field: key, message: `请填写${label}` })
      continue
    }
    const details: string[] = []
    let position = 0, invalid = 0
    for (const char of value) {
      position++
      if (allowed.test(char)) continue
      invalid++
      if (details.length < 3) details.push(`第 ${position} 位的${describeChar(char)}`)
    }
    if (invalid) {
      const more = invalid > details.length ? `等 ${invalid} 处` : ''
      const rule = key === 'id' ? '半角数字 0–9' : '汉字、英文字母和半角数字'
      problems.push({ field: key, message: `${label} ${details.join('、')}${more}不符合要求，仅支持${rule}。` })
    }
  }
  return problems
}

export function fieldError(group: Group) {
  return fieldProblems(group)[0]?.message ?? ''
}

function nameMismatch(actual: string, expected: string, pos: number) {
  const got = Array.from(actual), want = Array.from(expected)
  let i = 0
  while (i < want.length && want[i] === got[i]) i++
  const difference = !got[i] ? `缺少${describeChar(want[i])}`
    : !want[i] ? `多出${describeChar(got[i])}`
    : `应为${describeChar(want[i])}，实际为${describeChar(got[i])}`
  return `序号 ${serial(pos)} 的文件名第 ${i + 1} 位${difference}`
}

export function previewRows(group: Group, groupIndex: number, previous: number): Row[] {
  return group.sources.map((source, offset) => {
    const sequence = previous + offset + 1
    return { group: groupIndex, source, sequence, name: filename(group, sequence, extension(source.name)) }
  })
}

export function buildPlan(groups: Group[]) {
  const counts = new Map<string, number>()
  return groups.map((group, index) => {
    const previous = counts.get(group.id) || 0
    counts.set(group.id, previous + group.sources.length)
    return previewRows(group, index, previous)
  })
}

export function pending(session: Session) {
  const { draft, editing } = session
  return editing !== null || !!(draft.product || draft.id || draft.sources.length)
}

export function stage(session: Session, day = beijingDay(), defaultCreator = ''): Session {
  const { type, draft, editing, groups } = session
  const error = fieldError(draft)
  if (error) throw new Error(error)
  if (type !== namingType || !draft.sources.length) throw new Error('请先选择命名类型并添加文件')
  // Preserve the original date and position when editing an existing group.
  const saved = { ...draft, date: editing === null ? day : groups[editing].date }
  const next = groups.slice()
  next[editing ?? next.length] = saved
  return { ...session, groups: next, draft: blankGroup(saved.creator || defaultCreator), editing: null }
}

function validDay(day: string) {
  if (!/^\d{8}$/.test(day)) return false
  const iso = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}`
  const parsed = new Date(iso)
  return !isNaN(parsed.getTime()) && parsed.toISOString().startsWith(iso)
}

export function validatePlan(session: Session, plan = buildPlan(session.groups)): Issue[] {
  const issues: Issue[] = []
  const seen = new Set<string>()
  function flag(group: number, message: string, kind: Issue['kind'] = 'format', sequence?: number) {
    const key = `${group}-${sequence}-${message}`
    if (!seen.has(key)) issues.push({ group, sequence, message, kind })
    seen.add(key)
  }
  if (session.type !== namingType || !session.groups.length || pending(session)) {
    flag(-1, '请先暂存全部商品，或清除未暂存的内容')
  }
  if (session.groups.length !== plan.length) flag(-1, '待导出商品组数不符', 'sequence')
  const byId = new Map<string, string>()
  const byName = new Map<string, string>()
  const conflictingIds = new Set<string>()
  const conflictingNames = new Set<string>()
  const counts = new Map<string, number>()
  const names = new Set<string>()
  const encoder = new TextEncoder()
  session.groups.forEach((g, i) => {
    for (const problem of fieldProblems(g)) {
      flag(i, problem.message, problem.field === 'id' ? 'id' : 'format')
    }
    if (!validDay(g.date)) flag(i, '日期无效，请移除该组后重新暂存')
    if (!g.sources.length || plan[i]?.length !== g.sources.length) flag(i, '待导出文件数量不符', 'sequence')
    if (g.creator !== session.groups[0].creator) flag(i, '创作者与第 1 组不一致，请核对')
    const product = g.product.toLowerCase()
    if (byId.has(g.id) && byId.get(g.id) !== g.product) conflictingIds.add(g.id)
    if (byName.has(product) && byName.get(product) !== g.id) conflictingNames.add(product)
    byName.set(product, g.id)
    byId.set(g.id, g.product)
    for (const [position, row] of (plan[i] || []).entries()) {
      // Check the actual export names against the ordered inputs, independently
      // of the counter used to build the preview.
      const pos = (counts.get(g.id) || 0) + 1
      counts.set(g.id, pos)
      const src = row.source
      const suffix = extension(src.name)
      if (!supportedMedia(src.name) || !src.size) flag(i, '空文件或不支持的扩展名', 'format', row.sequence)
      if (!src.file) flag(i, '需要重新关联原文件', 'readable', row.sequence)
      const expected = ['信息流', '初心', g.product, '福利价', 'AN', g.creator, g.date, String(pos).padStart(2, '0')].join('-')
        + '+' + g.id + suffix
      if (row.group !== i || src !== g.sources[position] || row.sequence !== pos)
        flag(i, '文件顺序或序号异常', 'sequence', row.sequence)
      if (row.name !== expected) flag(i, nameMismatch(row.name, expected, pos), 'format', row.sequence)
      const key = row.name.normalize('NFC').toLowerCase()
      if (names.has(key)) flag(i, '存在重名文件', 'format', row.sequence)
      names.add(key)
      if (encoder.encode(row.name).length > 255) flag(i, '文件名过长，请缩短商品名称或创作者', 'format', row.sequence)
    }
  })
  // Surface both sides of a conflict, including any earlier batches of this product.
  session.groups.forEach((g, i) => {
    if (conflictingIds.has(g.id)) flag(i, '同一个商品 ID 对应了不同商品名称或大小写', 'product')
    if (conflictingNames.has(g.product.toLowerCase())) flag(i, '同一个商品名称对应了不同 ID', 'product')
  })
  return issues
}

export async function inspect(session: Session, progress: (done: number, issues: readonly Issue[]) => void) {
  const plan = buildPlan(session.groups)
  const issues = validatePlan(session, plan)
  const rows = plan.flat()
  const seen = new Map<string, Row>()
  let readable = 0, duplicates = 0
  for (const [index, row] of rows.entries()) {
    const src = row.source
    if (src.file) {
      try {
        const key = await fingerprint(await readableFile(src))
        if (src.fingerprint && src.fingerprint !== key) throw new Error()
        const first = seen.get(key)
        if (first && await sameBytes(first.source.file!, src.file)) {
          duplicates++
          issues.push({ group: row.group, sequence: row.sequence, kind: 'duplicate',
            message: `序号 ${serial(row.sequence)}「${src.name}」与第 ${first.group + 1} 组序号 ${serial(first.sequence)} 内容重复` })
        } else seen.set(key, row)
        readable++
      } catch {
        issues.push({ group: row.group, sequence: row.sequence, kind: 'readable', message: `无法读取或核对序号 ${serial(row.sequence)}「${src.name}」，请重新添加` })
      }
    }
    progress(index + 1, issues)
  }
  return {
    issues, approval: issues.length ? null : { session, rows },
    products: new Set(session.groups.map(g => g.id)).size, count: rows.length,
    readable, duplicates, skipped: session.skippedDuplicates ?? 0,
  }
}

export function checkSummary(report: Inspection) {
  const { issues, count, products, readable, duplicates } = report
  const failed = new Set(issues.map(issue => issue.kind))
  const incomplete = readable !== count
  const invalidFormat = failed.has('format') || failed.has('id')
  const invalidProduct = failed.has('product') || failed.has('id')
  return [
    { label: '商品数量', value: `${products} 个`, bad: !products },
    { label: '文件总数', value: `${count} 个`, bad: !count },
    { label: '命名格式', value: invalidFormat ? '需核对' : '全部正确', bad: invalidFormat },
    { label: '商品 ID', value: invalidProduct ? '需核对' : '对应一致', bad: invalidProduct },
    { label: '文件序号', value: failed.has('sequence') ? '需核对' : '连续无缺失', bad: failed.has('sequence') },
    { label: '重复文件', value: incomplete ? (duplicates ? `至少 ${duplicates} 个` : '未检查完整') : `${duplicates} 个`, bad: incomplete || duplicates > 0 },
    { label: '文件可读性', value: incomplete ? `${readable} / ${count} 正常` : '全部正常', bad: incomplete },
  ]
}

export function remember(session: Session, username = '') {
  const key = username ? storageKey + ':' + username : storageKey
  try {
    if (!session.type) sessionStorage.removeItem(key)
    else sessionStorage.setItem(key, JSON.stringify(session, (key, value) => key === 'file' || key === 'origin' ? undefined : value))
    return true
  } catch {
    try { sessionStorage.removeItem(key) } catch { /* storage disabled */ }
    return false
  }
}

export function restore(username = ''): Session {
  try {
    const raw = sessionStorage.getItem(username ? storageKey + ':' + username : storageKey)
    if (!raw) return emptySession(username)
    const value: Session = JSON.parse(raw, (key, v) => key === 'file' || key === 'origin' ? undefined : v)
    if (value.type !== namingType || !Array.isArray(value.groups)
      || (value.skippedDuplicates !== undefined && (!Number.isSafeInteger(value.skippedDuplicates) || value.skippedDuplicates < 0))
      || (value.editing !== null && (!Number.isInteger(value.editing) || !value.groups[value.editing]))) return emptySession(username)
    for (const g of [...value.groups, value.draft]) {
      if (![g.product, g.creator, g.id, g.date].every(v => typeof v === 'string') || !Array.isArray(g.sources)
        || !g.sources.every(s => typeof s.name === 'string' && typeof s.path === 'string'
          && (s.fingerprint === undefined || /^[0-9a-f]{64}$/.test(s.fingerprint))
          && Number.isSafeInteger(s.size) && s.size > 0 && Number.isFinite(s.modified))) return emptySession(username)
    }
    if (!value.draft.creator && username) value.draft.creator = username
    return value
  } catch { return emptySession(username) }
}

// Each selection may fill at most one position. Old drafts lack fingerprints:
// do not guess between equally plausible originals, even if only one is selected.
export async function matchSources(sources: Source[], files: MediaInput[], progress?: (n: number) => void) {
  const byName = new Map<string, Source[]>()
  for (const src of sources) {
    const list = byName.get(src.name) ?? []
    list.push(src)
    byName.set(src.name, list)
  }
  const matches = new Map<Source, Source[]>()
  for (const [index, input] of files.entries()) {
    const selected = mediaSource(input)
    const file = selected.file
    const same = byName.get(file.name)?.filter(src => src.size === file.size) || []
    if (same.some(src => !src.file)) {
      try {
        const key = await fingerprint(file)
        let candidates = same.filter(s => s.fingerprint === key)
        if (!candidates.length) {
          candidates = same.filter(s => !s.fingerprint && s.modified === file.lastModified)
          const path = selected.path
          if (path && candidates.some(s => s.path)) candidates = candidates.filter(s => s.path === path)
        }
        if (candidates.length === 1 && !candidates[0].file) {
          const original = candidates[0]
          const options = matches.get(original) ?? []
          // A re-linked file may now live in a different subdirectory.
          options.push({ ...selected, fingerprint: key })
          matches.set(original, options)
        }
      } catch { /* Leave the unreadable original unlinked. */ }
    }
    progress?.(index + 1)
  }
  return sources.map(src => {
    const options = matches.get(src)
    return options?.length === 1 ? options[0] : src
  })
}

export async function relink(session: Session, files: MediaInput[], progress?: (n: number) => void) {
  const { editing, groups, draft } = session
  const originals = [...groups.filter((_, i) => i !== editing), draft].flatMap(g => g.sources)
  const linked = await matchSources(originals, files, progress)
  const bySource = new Map(originals.map((original, i) => [original, linked[i]]))
  const link = (g: Group) => ({ ...g, sources: g.sources.map(s => bySource.get(s) ?? s) })
  return { ...session, groups: groups.map(link), draft: link(draft) }
}
