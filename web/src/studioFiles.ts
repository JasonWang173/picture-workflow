import { apiFetch } from './authEvents'
import {
  desktopFile, desktopOverwrite, isDesktopApp, pickDesktopFiles, resolveDesktopDrop, type DesktopPickedFile,
} from './desktopBridge'
import { fingerprint, sameBytes } from './namingFiles'
import type { StudioBatchItemStatus, StudioBatchStatus } from './studioRequest'
import { importIssue, supportedStudioExtensions, type StudioLimits } from './studioPreflight'
import type { OutputFormat } from './studioRecipe'

type Folder = FileSystemDirectoryHandle
type LocalFile = FileSystemFileHandle
type PickerWindow = Window & {
  showOpenFilePicker?: (opts: { multiple: boolean; types: { description: string; accept: Record<string, string[]> }[] }) => Promise<LocalFile[]>
  showDirectoryPicker?: (opts: { mode: 'read' | 'readwrite'; startIn?: FileSystemHandle }) => Promise<Folder>
}
export interface StudioInput {
  file: File
  nativePath?: string
  // Folders may contain far more images than the batch limit. Only load a
  // page of previews and the eventual selection across IPC.
  loadFile?: () => Promise<File>
  handle?: LocalFile
  root?: Folder
  path?: string
}

export function selectionIssue(count: number, remaining: number) {
  if (!count) return '请至少选择一张图片'
  if (count > remaining) return `本批还可添加 ${remaining} 张，请减少勾选或分批导入`
  return ''
}

type ImportEntry = Folder | LocalFile | File | StudioInput

// Directory limits apply to the user's selection, not the number of descendants.
async function collectInputs(entries: ImportEntry[], remaining: number, limits?: StudioLimits) {
  const result: StudioInput[] = []
  let unreadable = 0
  const visit = async (entry: ImportEntry, root?: Folder, prefix = '') => {
    try {
      if (!('kind' in entry)) {
        result.push('file' in entry ? entry : { file: entry, path: entry.webkitRelativePath || entry.name })
      } else if (entry.kind === 'directory') {
        const folder = entry as Folder & { values(): AsyncIterable<Folder | LocalFile> }
        for await (const child of folder.values()) await visit(child, root ?? folder, prefix + entry.name + '/')
      } else {
        result.push({ file: await entry.getFile(), handle: entry, root, path: prefix + entry.name })
      }
    } catch { unreadable++ }
  }
  for (const entry of entries) await visit(entry)
  if (unreadable && !result.length) throw new Error('无法读取所选文件或目录，请重新导入')
  if (result.some(input => input.root || input.path?.includes('/'))) {
    const compare = new Intl.Collator('zh-CN', { numeric: true }).compare
    result.sort((a, b) => compare(a.path!, b.path!))
  } else {
    const count = result.filter(input => !importIssue(input.file, limits)).length
    if (count > remaining) throw new Error(selectionIssue(count, remaining))
  }
  return result
}

async function collectDesktopInputs(entries: DesktopPickedFile[], remaining: number, limits?: StudioLimits, dropped?: File[]) {
  const inputs: StudioInput[] = []
  for (const entry of entries) {
    const file = await desktopFile(entry, dropped, true)
    inputs.push({
      file, nativePath: entry.nativePath, path: entry.relativePath,
      loadFile: importIssue(file, limits) ? undefined : () => desktopFile(entry, dropped),
    })
  }
  const sorted = await collectInputs(inputs, remaining, limits)
  if (sorted.some(input => input.path?.includes('/'))) return sorted
  return loadStudioSelection(sorted)
}

export async function loadStudioSelection(inputs: StudioInput[], signal?: AbortSignal, previews?: Map<StudioInput, File>) {
  const loaded: StudioInput[] = []
  for (const item of inputs) {
    signal?.throwIfAborted()
    const { loadFile, ...input } = item
    if (loadFile) input.file = previews?.get(item) ?? await loadFile()
    loaded.push(input)
  }
  signal?.throwIfAborted()
  return loaded
}

export async function pickStudioInputs(folder: boolean, remaining: number, limits?: StudioLimits) {
  if (isDesktopApp()) {
    const entries = await pickDesktopFiles(folder, supportedStudioExtensions)
    if (!entries) throw new DOMException('已取消', 'AbortError')
    return collectDesktopInputs(entries, remaining, limits)
  }
  const browser = window as PickerWindow
  if (folder && browser.showDirectoryPicker) {
    return collectInputs([await browser.showDirectoryPicker({ mode: 'read' })], remaining, limits)
  }
  if (!folder && browser.showOpenFilePicker) {
    const handles = await browser.showOpenFilePicker({
      multiple: true, types: [{ description: '图片', accept: {
        'image/*': supportedStudioExtensions,
      } }],
    })
    return collectInputs(handles, remaining, limits)
  }
  return null
}

// Older drag sources can enumerate a directory without providing writable handles.
async function readDroppedFolder(directory: FileSystemDirectoryEntry): Promise<StudioInput[]> {
  const result: StudioInput[] = []
  const visit = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
    try {
      if (entry.isFile) {
        const file = await new Promise<File>((ok, fail) => (entry as FileSystemFileEntry).file(ok, fail))
        result.push({ file, path: prefix + file.name })
      } else if (entry.isDirectory) {
        const reader = (entry as FileSystemDirectoryEntry).createReader()
        while (true) {
          const children = await new Promise<FileSystemEntry[]>((ok, fail) => reader.readEntries(ok, fail))
          if (!children.length) break
          for (const child of children) await visit(child, prefix + entry.name + '/')
        }
      }
    } catch { /* Skip an unreadable descendant without losing its siblings. */ }
  }
  await visit(directory, '')
  return result
}

export async function droppedStudioInputs(data: DataTransfer, remaining: number, limits?: StudioLimits) {
  type Item = DataTransferItem & { getAsFileSystemHandle?: () => Promise<Folder | LocalFile | null> }
  const files = data.files.length ? Array.from(data.files)
    : Array.from(data.items || []).filter(item => item.kind === 'file').map(item => item.getAsFile?.()).filter((f): f is File => !!f)
  if (isDesktopApp()) {
    const entries = await resolveDesktopDrop(files, supportedStudioExtensions)
    return collectDesktopInputs(entries, remaining, limits, files)
  }
  const items: Item[] = Array.from(data.items || []).filter(item => item.kind === 'file')
  // The drag store closes at the first await. Never zip a filtered FileList with handles.
  const captured = items.map((item, i) => {
    let snapshot: File | null = null
    let pending: Promise<Folder | LocalFile | null> | undefined
    let legacy: FileSystemEntry | null = null
    try { snapshot = item.getAsFile?.() } catch { /* virtual drag item */ }
    try { pending = item.getAsFileSystemHandle?.() } catch { /* use this item's snapshot */ }
    try { legacy = item.webkitGetAsEntry?.() } catch { /* optional read-only directory API */ }
    const fallback = snapshot ?? (files.length === items.length ? files[i] : null)
    return { pending: Promise.resolve(pending).catch(() => null), fallback, legacy }
  })
  if (!items.length) return collectInputs(files, remaining, limits)
  const entries: ImportEntry[] = []
  for (const item of captured) {
    const handle = await item.pending
    if (handle?.kind === 'directory') {
      entries.push(handle)
      continue
    }
    if (handle?.kind === 'file') {
      try {
        entries.push({ file: await handle.getFile(), handle, path: handle.name })
        continue
      } catch { /* the snapshot may still be readable */ }
    }
    if (item.legacy?.isDirectory) entries.push(...await readDroppedFolder(item.legacy as FileSystemDirectoryEntry))
    else if (item.fallback) entries.push(item.fallback)
  }
  return collectInputs(entries, remaining, limits)
}

export function originalFormat(name: string) {
  return /\.png$/i.test(name) ? 'png' : /\.(jpe?g|jpe|jfif)$/i.test(name) ? 'jpeg' : null
}

export function outputFileFormat(name: string) {
  return /\.webp$/i.test(name) ? 'webp' : originalFormat(name)
}

export function overwriteIssue(inputs: Array<StudioInput | undefined>) {
  if (inputs.some(input => !input?.handle && !(isDesktopApp() && input?.nativePath))) {
    return isDesktopApp() ? '未关联本机原文件，请重新导入。' : '未关联原文件，请用桌面版 Chrome 或 Edge 重新打开原图。'
  }
  if (inputs.some(input => !originalFormat(input!.file.name))) return '仅支持覆盖 JPG、PNG 原图。其他格式请另存。'
  return ''
}

export interface NamingRule {
  format: OutputFormat
  custom?: { prefix: string; mode: 'original' | 'sequence'; start: number; total: number }
}

/** Mirror _build_output_filename. The server determines actual transparency after decode. */
export function previewStudioFilename(
  name: string, index: number, total: number, prefix: string, mode: 'original' | 'sequence',
  sequenceStart: number, format: 'jpeg' | 'png' | 'webp' | 'original', transparentPadding = false,
): string {
  const clean = (s: string) => s.replace(/[<>:"/\\|?*\x00-\x1f\x7f]+/g, '_').replace(/^[ ._]+|[ ._]+$/g, '')
  const width = Math.max(3, String(sequenceStart + Math.max(total, 1) - 1).length)
  const seq = String(sequenceStart + index - 1).padStart(width, '0')
  const head = [...clean(prefix.trim())].slice(0, 40).join('')
  const base = name.split(/[\\/]/).pop() || ''
  const stem = [...clean(base.lastIndexOf('.') > 0 ? base.slice(0, base.lastIndexOf('.')) : base)]
    .slice(0, 60).join('').replace(/[ ._]+$/, '') || 'img_' + seq
  const ext = format === 'webp' ? '.webp' : format === 'png' || (format === 'original' && (transparentPadding || /\.png$/i.test(name))) ? '.png' : '.jpg'
  return [head, seq, mode === 'original' ? stem : ''].filter(Boolean).join('_') + ext
}

export function targetName(name: string, index: number, rule: NamingRule) {
  const sourceFormat = originalFormat(name)
  const format = rule.format === 'original' ? sourceFormat : rule.format
  if (!format) return name // Unsupported originals are rejected by overwriteIssue.
  if (rule.custom) {
    const { total, prefix, mode, start } = rule.custom
    return previewStudioFilename(name, index, total, prefix, mode, start, format)
  }
  return format === sourceFormat ? name
    : name.slice(0, name.lastIndexOf('.')) + '.' + (format === 'jpeg' ? 'jpg' : format)
}

export function fileError(error: unknown) {
  if (!(error instanceof Error)) return '无法读写文件，请检查磁盘空间和权限'
  if (error.name === 'NotAllowedError' || error.name === 'SecurityError') return '未获得文件读写权限，请重新授权或下载 ZIP'
  if (error.name === 'NotFoundError' || error.name === 'NotReadableError') return '原文件已移动、删除或更改，请重新导入'
  if (error.name === 'QuotaExceededError') return '磁盘空间不足'
  if (error.name === 'NoModificationAllowedError') return '文件被占用，请关闭占用它的应用后重试'
  if (error.name === 'AbortError') return '已取消'
  return error.message || '文件写入失败'
}

async function imageFormat(file: Blob) {
  const b = new Uint8Array(await file.slice(0, 12).arrayBuffer())
  if (String.fromCharCode(...b.slice(0, 4)) === 'RIFF' && String.fromCharCode(...b.slice(8)) === 'WEBP') return 'webp'
  if (b[0] === 255 && b[1] === 216 && b[2] === 255) return 'jpeg'
  if (b.slice(0, 8).join() === '137,80,78,71,13,10,26,10') return 'png'
  return null
}

export function overTarget(item: StudioBatchItemStatus) {
  if (item.status === 'failed') return item.error?.includes('体积超限') ?? false
  if (item.status !== 'done') return false
  return item.target_kb != null
    ? item.output_bytes == null || item.output_bytes >= item.target_kb * 1000
    : !!item.warnings?.some(w => /超出\s*\d+KB/.test(w))
}

export async function fetchStudioOutput(batchId: string, item: StudioBatchItemStatus, signal?: AbortSignal) {
  if (item.status !== 'done' || overTarget(item)) throw new Error('成品未完成或体积超限，请重新处理')
  const path = `/api/studio/batches/${encodeURIComponent(batchId)}/items/${item.index}/output`
  if (item.output_url !== path) throw new Error('成品地址与任务不一致')
  const response = await apiFetch(path, { signal, cache: 'no-store' })
  if (!response.ok) throw new Error(`拉取成品失败（HTTP ${response.status}）`)
  const blob = await response.blob()
  if (!blob.size || blob.size !== item.output_bytes || !item.format || await imageFormat(blob) !== item.format) {
    throw new Error('成品格式或大小不符，请重新下载')
  }
  return blob
}

// Hold a same-origin lock across check + create + close, including other tabs.
let localWrites = Promise.resolve()
export function withStudioWriteLock<T>(write: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request('studio-local-write', write)
  }
  const result = localWrites.then(write)
  localWrites = result.then(() => {}, () => {})
  return result
}

export async function writeStudioFile(handle: LocalFile, blob: Blob, signal?: AbortSignal, beforeClose?: () => Promise<void>) {
  signal?.throwIfAborted()
  const stream = await handle.createWritable({ mode: 'exclusive' } as FileSystemCreateWritableOptions)
  try {
    await stream.write(blob)
    await beforeClose?.()
    signal?.throwIfAborted()
    await stream.close()
  } catch (error) {
    await stream.abort().catch(() => {})
    throw error
  }
}

// Only local handles or bridge-authorized paths establish original file identity.
export interface OriginalTarget { source: StudioInput; targetName: string }
export type OriginalJob = { source: StudioInput & { uid: string }; item: StudioBatchItemStatus; targetName?: string }
export type WriteStage = 'committed' | 'cleanup' | 'verified'
export type RootBindings = Map<LocalFile, Folder>
const rw = { mode: 'readwrite' } as const
type PermissionHandle = FileSystemHandle & {
  queryPermission?: (opts: typeof rw) => Promise<PermissionState>
  requestPermission?: (opts: typeof rw) => Promise<PermissionState>
}

type Grant = { handle: PermissionHandle; state: PermissionState; targets: OriginalTarget[] }
export interface OriginalAccess {
  groups: Grant[]
  nativeCount: number
  missing: OriginalTarget[]
  needsFolder: OriginalTarget[]
  bindings: RootBindings
  busy: boolean
}

export async function inspectOriginalAccess(targets: OriginalTarget[], previous?: RootBindings): Promise<OriginalAccess> {
  const groups: Grant[] = [], missing: OriginalTarget[] = [], needsFolder: OriginalTarget[] = []
  const bindings: RootBindings = new Map()
  const roots = new Map<Folder, Grant>()
  let nativeCount = 0
  for (const target of targets) {
    const { source, targetName } = target
    if (isDesktopApp() && source.nativePath) { nativeCount++; continue }
    if (!source.handle) { missing.push(target); continue }
    const root = previous?.get(source.handle) ?? source.root
    if (!root && targetName !== source.file.name) { needsFolder.push(target); continue }
    let group = root && roots.get(root)
    if (root && !group) {
      for (const [other, grant] of roots) {
        if (await root.isSameEntry(other)) { group = grant; break }
      }
    }
    if (!group) {
      group = { handle: root ?? source.handle, state: 'prompt', targets: [] }
      groups.push(group)
    }
    if (root) {
      roots.set(root, group)
      bindings.set(source.handle, group.handle as Folder)
    }
    group.targets.push(target)
  }
  await Promise.all(groups.map(async group => {
    try { group.state = await group.handle.queryPermission?.(rw) ?? 'prompt' }
    catch { group.state = 'denied' }
  }))
  return { groups, nativeCount, missing, needsFolder, bindings, busy: false }
}

export function accessCounts(plan: OriginalAccess) {
  const count = (state: PermissionState) => plan.groups.reduce((n, g) => n + (g.state === state ? g.targets.length : 0), 0)
  return { granted: plan.nativeCount + count('granted'), prompt: count('prompt') + plan.needsFolder.length,
    missing: plan.missing.length, denied: count('denied') }
}

function safePart(name: string) {
  if (!name || /[<>:"/\\|?*\x00-\x1f\x7f]|[ .]$/.test(name) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
    throw new Error('文件名或路径无效，请调整命名')
  }
}

async function resolveOriginal(root: Folder | undefined, source: StudioInput) {
  const handle = source.handle!
  if (handle.name !== source.file.name) throw new Error('原文件名已改变')
  if (!root) return { handle, parent: undefined }
  const parts = await root.resolve(handle)
  if (!parts?.length || parts[parts.length - 1] !== source.file.name) {
    throw new Error('所选目录未包含全部需授权原图，请另选共同上级目录或分批处理')
  }
  let parent = root
  for (const part of parts.slice(0, -1)) {
    safePart(part)
    parent = await parent.getDirectoryHandle(part)
  }
  const target = await parent.getFileHandle(source.file.name)
  if (target.name !== source.file.name || !await handle.isSameEntry(target)) throw new Error('原文件位置不一致，请重新导入')
  return { handle: target, parent }
}

// Bind atomically in memory only after every original has been located under this root.
export async function bindOriginalFolder(plan: OriginalAccess, optional = false) {
  const targets = [...plan.needsFolder]
  if (optional) for (const group of plan.groups) {
    if (group.handle.kind === 'file' && group.state === 'prompt') targets.push(...group.targets)
  }
  if (!targets.length) return
  const browser = window as PickerWindow
  if (!browser.showDirectoryPicker) throw new Error('无法授权所在目录，请使用桌面版 Chrome 或 Edge 或改为下载副本')
  const root = await browser.showDirectoryPicker({ ...rw, startIn: targets[0].source.handle })
  for (const { source } of targets) await resolveOriginal(root, source)
  const state = await (root as PermissionHandle).queryPermission?.(rw) ?? 'prompt'
  const groups = plan.groups.filter(group => !targets.includes(group.targets[0]))
  for (const [i, group] of groups.entries()) {
    if (group.handle.kind === 'directory' && await same(group.handle, root)) {
      targets.push(...group.targets)
      groups.splice(i, 1)
      break
    }
  }
  for (const { source } of targets) plan.bindings.set(source.handle!, root)
  plan.groups = [{ handle: root, state, targets }, ...groups]
  plan.needsFolder = []
}

// Call from a click. A slow prompt can outlive the activation. Keep the completed grants.
export async function authorizeOriginals(plan: OriginalAccess, signal: AbortSignal, progress: (text: string) => void) {
  if (plan.busy) throw new Error('正在申请权限，请勿重复操作')
  plan.busy = true
  try {
    signal.throwIfAborted()
    if (plan.missing.length) throw new Error('未关联原文件，请重新导入或下载 ZIP')
    if (plan.groups.some(g => g.state === 'denied')) throw new Error('写入权限被拒绝，请重新导入或下载 ZIP')
    if (plan.needsFolder.length) {
      progress('请选择需要改名的原图所在目录或共同上级目录')
      await bindOriginalFolder(plan)
    }
    for (const [i, group] of plan.groups.entries()) {
      signal.throwIfAborted()
      if (group.state === 'granted') continue
      progress(`正在授权 ${i + 1} / ${plan.groups.length} · ${group.handle.name}`)
      if (group.state === 'prompt') group.state = await group.handle.requestPermission?.(rw) ?? 'denied'
      if (group.state !== 'granted') throw new Error(`${group.handle.name} 未获得写入权限，请重新导入或下载 ZIP`)
    }
    signal.throwIfAborted()
    return plan.bindings
  } finally { plan.busy = false }
}

async function unchanged(handle: LocalFile, file: File) {
  const current = await handle.getFile()
  if (current.name !== file.name || current.size !== file.size || current.lastModified !== file.lastModified ||
      await fingerprint(current) !== await fingerprint(file)) {
    throw new Error('原图已被修改，请重新导入')
  }
}

const nameKey = (name: string) => name.normalize('NFC').toLowerCase()

async function directoryEntries(parent: Folder, signal: AbortSignal) {
  const names = new Set<string>()
  for await (const entry of (parent as Folder & { values(): AsyncIterable<FileSystemHandle> }).values()) {
    signal.throwIfAborted()
    names.add(nameKey(entry.name))
  }
  return names
}

async function assertFree(parent: Folder, name: string) {
  try {
    await parent.getFileHandle(name)
  } catch (err) {
    if (err instanceof Error && err.name === 'NotFoundError') return
    if (!(err instanceof Error && err.name === 'TypeMismatchError')) throw err
  }
  throw new Error(`目标已存在或占用原件：${name}，请更改命名`)
}

async function same(a: FileSystemHandle, b: FileSystemHandle) {
  return a === b || await a.isSameEntry(b)
}

type Destination = OriginalTarget & { handle: LocalFile; parent?: Folder; root?: Folder }
type DesktopDestination = OriginalTarget & { nativePath: string }

// Preflight the complete selection before opening a single writer.
export async function checkOriginalTargets(targets: OriginalTarget[], bindings: RootBindings, signal: AbortSignal,
  progress: (text: string) => void) {
  const plan: (Destination | DesktopDestination)[] = []
  const names = new Map<string, Folder[]>()
  const directoryNames = new Map<Folder, Set<string>>()
  const nativeSources = new Set<string>()
  const nativeTargets = new Set<string>()
  for (const { source, targetName } of targets) {
    signal.throwIfAborted()
    const { file } = source
    progress(`正在核对原图 ${plan.length + 1} / ${targets.length} · ${source.path || file.name}`)
    const issue = overwriteIssue([source])
    if (issue) throw new Error(issue)
    safePart(file.name)
    safePart(targetName)
    if (!outputFileFormat(targetName) || originalFormat(file.name) !== await imageFormat(file)) {
      throw new Error(`${file.name} · 原图格式与扩展名不符，请另存`)
    }
    if (isDesktopApp() && source.nativePath) {
      const path = source.nativePath.replace(/\\/g, '/')
      const parent = path.slice(0, path.lastIndexOf('/') + 1)
      if (!parent || path !== parent + file.name) throw new Error('原文件位置不一致，请重新导入')
      const original = nameKey(path), target = nameKey(parent + targetName)
      if (nativeSources.has(original)) throw new Error(`${file.name} · 同一张原图重复导入，请移除重复项`)
      if (nativeTargets.has(target) || nativeSources.has(target) || nativeTargets.has(original)) {
        throw new Error(`同目录目标重名或与原件冲突：${targetName}`)
      }
      nativeSources.add(original)
      nativeTargets.add(target)
      plan.push({ source, targetName, nativePath: source.nativePath })
      continue
    }
    const root = bindings.get(source.handle!) ?? source.root
    const { handle, parent } = await resolveOriginal(root, source)
    // Different handles, even across independent imports, can name the same entry.
    for (let offset = 0; offset < plan.length; offset += 32) {
      signal.throwIfAborted()
      if ((await Promise.all(plan.slice(offset, offset + 32).map(p => 'handle' in p && same(handle, p.handle)))).some(Boolean)) {
        throw new Error(`${file.name} · 同一张原图重复导入，请移除重复项`)
      }
    }
    await unchanged(handle, file)
    if (targetName !== file.name) {
      if (!parent) throw new Error('请授权原图所在文件夹')
      const key = nameKey(targetName)
      const parents = names.get(key) ?? []
      for (const other of parents) {
        if (await same(parent, other)) throw new Error(`同目录目标重名：${targetName}`)
      }
      parents.push(parent)
      names.set(key, parents)
      // Resolving two nested files can yield different wrappers for the same parent.
      let existing = directoryNames.get(parent)
      if (!existing) {
        for (const [other, entries] of directoryNames) {
          if (await same(parent, other)) { existing = entries; break }
        }
      }
      if (!existing) {
        existing = await directoryEntries(parent, signal)
        directoryNames.set(parent, existing)
      }
      if (key === nameKey(file.name) || existing.has(key)) throw new Error(`目标已存在或与原件冲突：${targetName}`)
      await assertFree(parent, targetName)
    }
    plan.push({ source, handle, parent, root, targetName })
  }
  return plan
}

async function checkedSource(dest: Destination) {
  const current = await resolveOriginal(dest.root, dest.source)
  if (!await same(current.handle, dest.handle) ||
      (dest.parent && (!current.parent || !await same(dest.parent, current.parent)))) throw new Error('原图路径已改变')
  await unchanged(current.handle, dest.source.file)
}

async function checkEntry(parent: Folder, name: string, handle: LocalFile) {
  const fresh = await parent.getFileHandle(name)
  if (fresh.name !== name || !await same(handle, fresh)) throw new Error('目标路径已改变')
  return fresh.getFile()
}

async function ensurePermission(handle: PermissionHandle) {
  if (handle.queryPermission && await handle.queryPermission(rw) !== 'granted') {
    throw new DOMException('写入授权已失效', 'NotAllowedError')
  }
}

async function replaceOriginal(dest: Destination, blob: Blob, signal: AbortSignal,
  committed: () => void, stage: (state: WriteStage) => void) {
  const { source, targetName, parent } = dest
  const rename = targetName !== source.file.name
  await ensurePermission(dest.root ?? dest.handle)
  await checkedSource(dest)
  signal.throwIfAborted()
  let output = dest.handle
  let placeholder: File | undefined
  if (rename) {
    // File System Access has no atomic create-if-absent. Recheck inside the origin lock.
    if ((await directoryEntries(parent!, signal)).has(nameKey(targetName))) throw new Error('目标已存在，原件已保留')
    await assertFree(parent!, targetName)
    signal.throwIfAborted()
    output = await parent!.getFileHandle(targetName, { create: true })
    if (await same(output, dest.handle)) throw new Error('目标与原文件指向同一位置')
    placeholder = await checkEntry(parent!, targetName, output)
    if (placeholder.size) throw new Error('目标已被占用，原图已保留')
  }
  try {
    await writeStudioFile(output, blob, signal, async () => {
      await checkedSource(dest)
      await ensurePermission(dest.root ?? dest.handle)
      if (placeholder) {
        const fresh = await checkEntry(parent!, targetName, output)
        if (fresh.size || fresh.lastModified !== placeholder.lastModified) throw new Error('目标文件已被修改')
      }
    })
  } catch (error) {
    // There is no ownership token for a newly created name. Never unlink a
    // possible placeholder blindly, even if it was empty when first opened.
    if (!placeholder || (error instanceof Error && error.name === 'SecurityError')) throw error
    throw new Error(`${fileError(error)}。原图已保留，请检查目标 ${targetName} 是否留下空文件。`)
  }
  // close() is the commit point, including when read-back or cleanup fails.
  committed()
  stage('committed')
  const read = () => rename ? checkEntry(parent!, targetName, output) : output.getFile()
  const saved = await read()
  if (!await sameBytes(blob, saved)) throw new Error('写入后校验不一致，请检查该文件')
  if (rename) {
    stage('cleanup')
    signal.throwIfAborted()
    await checkedSource(dest)
    const fresh = await read()
    if (fresh.lastModified !== saved.lastModified || !await sameBytes(blob, fresh)) {
      stage('committed')
      throw new Error('新图在清理前发生变化，已保留原图')
    }
    await checkedSource(dest)
    await ensurePermission(dest.root!)
    const final = await read()
    if (final.lastModified !== saved.lastModified || final.size !== saved.size) {
      stage('committed')
      throw new Error('新图在清理前发生变化，已保留原图')
    }
    signal.throwIfAborted()
    await parent!.removeEntry(source.file.name, { recursive: false })
  }
  stage('verified')
}

let overwriting = false
export async function overwriteStudioOriginals(batch: StudioBatchStatus, jobs: OriginalJob[], signal: AbortSignal,
  progress: (message: string) => void, committed: (job: OriginalJob) => void,
  onStage: (job: OriginalJob, stage: WriteStage, warning?: string) => void = () => {}, bindings?: RootBindings) {
  if (overwriting) throw new Error('正在覆盖，请勿重复操作')
  const issue = overwriteIssue(jobs.map(job => job.source))
  if (issue || !jobs.length || !['done', 'failed', 'cancelled'].includes(batch.status)) {
    throw new Error(issue || '请等待处理完成后再覆盖')
  }
  overwriting = true
  let name = ''
  try {
    const targets = jobs.map(({ source, item, targetName = source.file.name }) => {
      name = source.nativePath || source.path || source.file.name
      if (overTarget(item)) throw new Error('体积超限，未覆盖原图')
      if (item.status !== 'done' || item.original_name !== source.file.name || item.original_bytes !== source.file.size ||
          !item.format || item.format !== outputFileFormat(targetName)) {
        throw new Error('原图与成品的格式或文件信息不一致，请重新处理')
      }
      return { source, targetName }
    })
    name = ''
    const access = await inspectOriginalAccess(targets, bindings)
    const roots = await authorizeOriginals(access, signal, progress)
    const plan = await checkOriginalTargets(targets, roots, signal, progress)
    for (const [i, dest] of plan.entries()) {
      signal.throwIfAborted()
      const job = jobs[i]
      const { source, item } = job
      name = source.nativePath || source.path || source.file.name
      progress(`正在覆盖原图 ${i + 1} / ${plan.length} · ${dest.targetName}`)
      const blob = await fetchStudioOutput(batch.batch_id, item, signal)
      if (typeof createImageBitmap === 'function') {
        const image = await createImageBitmap(blob).catch(() => { throw new Error('无法解码成品，未覆盖原图') })
        const matches = image.width === item.width && image.height === item.height
        image.close()
        if (!matches) throw new Error('成品尺寸与任务不一致，未覆盖原图')
      } else if ('nativePath' in dest) {
        throw new Error('无法验证成品尺寸，未覆盖原图')
      }
      if ('nativePath' in dest) {
        signal.throwIfAborted()
        const result = await desktopOverwrite(dest.nativePath, source.file, dest.targetName, blob)
        committed(job)
        onStage(job, 'committed')
        onStage(job, 'verified', result.warning || (!result.trashedSource ? '旧图未移入回收站，请手动核对。' : undefined))
        continue
      }
      await withStudioWriteLock(() => replaceOriginal(dest, blob, signal, () => committed(job), state => onStage(job, state)))
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'SecurityError') throw error
    throw new Error((name ? name + ' · ' : '') + fileError(error))
  } finally { overwriting = false }
}
