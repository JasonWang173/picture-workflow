import { fingerprint, sameBytes } from './namingFiles'
import type { StudioBatchItemStatus, StudioBatchStatus } from './studioRequest'
import { importIssue, supportedStudioExtensions, type StudioLimits } from './studioPreflight'

type Folder = FileSystemDirectoryHandle
type LocalFile = FileSystemFileHandle
type PickerWindow = Window & {
  showOpenFilePicker?: (opts: { multiple: boolean; types: { description: string; accept: Record<string, string[]> }[] }) => Promise<LocalFile[]>
  showDirectoryPicker?: (opts: { mode: 'read' | 'readwrite'; startIn?: FileSystemHandle }) => Promise<Folder>
}
export interface StudioInput {
  file: File
  handle?: LocalFile
  root?: Folder
  path?: string
}

// Handles stay in this tab. Never infer a destination from a server-supplied filename.
async function readHandles(entries: (LocalFile | Folder)[], limit: number, limits?: StudioLimits) {
  const result: StudioInput[] = []
  let count = 0
  async function visit(handle: Folder | LocalFile, root?: Folder, prefix = '') {
    const path = prefix + handle.name
    if (handle.kind === 'directory') {
      const folder = handle as Folder & { values(): AsyncIterable<Folder | LocalFile> }
      for await (const child of folder.values()) await visit(child, root || folder, path + '/')
    } else {
      const file = await handle.getFile()
      if (!importIssue(file, limits) && ++count > limit) throw new Error(`本批还可添加 ${limit} 张，请分批导入`)
      result.push({ file, handle, root, path })
    }
  }
  for (const entry of entries) await visit(entry)
  if (entries.some(entry => entry.kind === 'directory')) {
    const compare = new Intl.Collator('zh-CN', { numeric: true }).compare
    result.sort((a, b) => compare(a.path!, b.path!))
  }
  return result
}

export async function pickStudioInputs(folder: boolean, remaining: number, limits?: StudioLimits) {
  const browser = window as PickerWindow
  if (folder && browser.showDirectoryPicker) {
    return readHandles([await browser.showDirectoryPicker({ mode: 'read' })], remaining, limits)
  }
  if (!folder && browser.showOpenFilePicker) {
    const handles = await browser.showOpenFilePicker({
      multiple: true, types: [{ description: '图片', accept: {
        'image/*': supportedStudioExtensions,
      } }],
    })
    return readHandles(handles, remaining, limits)
  }
  return null
}

export async function droppedStudioInputs(data: DataTransfer, remaining: number, limits?: StudioLimits) {
  type Item = DataTransferItem & { getAsFileSystemHandle?: () => Promise<Folder | LocalFile | null> }
  const files = Array.from(data.files)
  const items: Item[] = Array.from(data.items || []).filter(item => item.kind === 'file')
  // Capture every handle while the drag event still grants access.
  const handles = await Promise.all(items.map(async item => {
    try { return await item.getAsFileSystemHandle?.() } catch { return null }
  }))
  if (handles.length && handles.every((h): h is Folder | LocalFile => !!h)) {
    return readHandles(handles, remaining, limits)
  }
  return files.map(file => ({ file }))
}

export function originalFormat(name: string) {
  return /\.png$/i.test(name) ? 'png' : /\.(jpe?g|jpe|jfif)$/i.test(name) ? 'jpeg' : null
}

export function overwriteIssue(inputs: Array<StudioInput | undefined>) {
  if (inputs.some(input => !input?.handle)) return '未关联原文件，请用桌面版 Chrome 或 Edge 重新打开原图。'
  if (inputs.some(input => !originalFormat(input!.file.name))) return '仅支持覆盖 JPG、PNG 原图。其他格式请另存。'
  return ''
}

export function needsSourceFolder(inputs: StudioInput[]) {
  return inputs.length > 1 && (!inputs[0].root || inputs.some(i => i.root !== inputs[0].root))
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
  const response = await fetch(path, { signal, cache: 'no-store' })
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

export type OriginalJob = { source: StudioInput & { uid: string }; item: StudioBatchItemStatus }

// Browser access must be requested directly from the destructive confirmation click.
async function authorize(inputs: StudioInput[]) {
  if (needsSourceFolder(inputs)) {
    const browser = window as PickerWindow
    if (!browser.showDirectoryPicker) throw new Error('请使用桌面版 Chrome 或 Edge 授权原文件夹')
    return browser.showDirectoryPicker({ mode: 'readwrite', startIn: inputs[0].handle })
  }
  const root = inputs[0].root
  const handle = (root || inputs[0].handle!) as FileSystemHandle & {
    requestPermission?: (opts: { mode: 'readwrite' }) => Promise<PermissionState>
  }
  if (await handle.requestPermission?.({ mode: 'readwrite' }) !== 'granted') {
    throw new Error('没有获得原图写入权限，未修改文件')
  }
  return root
}

async function resolveOriginal(root: Folder | undefined, source: StudioInput) {
  const handle = source.handle!
  if (!root) return { handle, path: handle.name }
  const parts = await root.resolve(handle)
  if (!parts?.length || parts[parts.length - 1] !== source.file.name) throw new Error('请选择包含本次所有原图的文件夹')
  let parent = root
  for (const part of parts.slice(0, -1)) parent = await parent.getDirectoryHandle(part)
  const target = await parent.getFileHandle(source.file.name)
  if (!await handle.isSameEntry(target)) throw new Error('原文件位置不一致')
  return { handle: target, path: parts.join('/') }
}

async function unchanged(handle: LocalFile, file: File) {
  const current = await handle.getFile()
  if (current.name !== file.name || current.size !== file.size || current.lastModified !== file.lastModified ||
      await fingerprint(current) !== await fingerprint(file)) {
    throw new Error('原图已被修改，请重新导入')
  }
}

export async function overwriteStudioOriginals(batch: StudioBatchStatus, jobs: OriginalJob[], signal: AbortSignal,
  progress: (message: string) => void, committed: (job: OriginalJob) => void) {
  const sources = jobs.map(job => job.source)
  const issue = overwriteIssue(sources)
  if (issue || !jobs.length || !['done', 'failed', 'cancelled'].includes(batch.status)) {
    throw new Error(issue || '请等待处理完成后再覆盖')
  }
  const root = await authorize(sources)
  const seen = new Set<string>()
  const plan: { job: OriginalJob; handle: LocalFile }[] = []
  let name = ''
  try {
    // Check the entire selection before changing even one file.
    for (const job of jobs) {
      signal.throwIfAborted()
      const { source, item } = job
      const file = source.file
      name = source.path || file.name
      progress(`正在核对原图 ${plan.length + 1} / ${jobs.length}`)
      if (overTarget(item)) throw new Error('体积超限，未覆盖原图')
      if (item.status !== 'done' || item.original_name !== file.name || item.original_bytes !== file.size ||
          !item.format || item.format !== originalFormat(file.name) || item.format !== await imageFormat(file)) {
        throw new Error('原图与成品的格式或文件信息不一致，请另存')
      }
      const { handle, path } = await resolveOriginal(root, source)
      const key = path.normalize('NFC').toLowerCase()
      if (seen.has(key)) throw new Error('同一张原图重复导入，请移除重复项')
      seen.add(key)
      await unchanged(handle, file)
      plan.push({ job, handle })
    }
    for (const [i, { job, handle }] of plan.entries()) {
      const { source, item } = job
      name = source.path || source.file.name
      progress(`正在覆盖原图 ${i + 1} / ${plan.length}`)
      const blob = await fetchStudioOutput(batch.batch_id, item, signal)
      // A successful HTTP request alone is insufficient for an irreversible write.
      if (typeof createImageBitmap === 'function') {
        const image = await createImageBitmap(blob).catch(() => { throw new Error('无法解码成品，未覆盖原图') })
        const matches = image.width === item.width && image.height === item.height
        image.close()
        if (!matches) throw new Error('成品尺寸与任务不一致，未覆盖原图')
      }
      await withStudioWriteLock(async () => {
        await unchanged(handle, source.file)
        await writeStudioFile(handle, blob, signal, () => unchanged(handle, source.file))
        // A closed stream has committed. Never offer the old snapshot for a second write.
        committed(job)
        if (!await sameBytes(blob, await handle.getFile())) throw new Error('写入后校验不一致，请检查该文件')
      })
    }
  } catch (error) {
    throw new Error(`${name} · ${fileError(error)}`)
  }
}
