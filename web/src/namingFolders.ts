import { groupTitle, supportedMedia, type MediaInput, type Session } from './naming'
import { BUILTIN_RULE, mediaExtensions } from './namingRules'
import { desktopFile, getDesktopBridge, isDesktopApp, pickDesktopFiles, resolveDesktopDrop, type DesktopPickedFile } from './desktopBridge'

type Folder = FileSystemDirectoryHandle
type Browser = Window & {
  showDirectoryPicker?: (options: { mode: 'read' | 'readwrite'; startIn?: FileSystemHandle; id?: string }) => Promise<Folder>
}

export function canPickFolder() {
  return typeof (window as Browser).showDirectoryPicker === 'function'
}

export function pickFolder(mode: 'read' | 'readwrite', startIn?: FileSystemHandle) {
  const browser = window as Browser
  if (!browser.showDirectoryPicker) throw new Error('当前浏览器无法直接写入文件夹。请使用电脑端 Chrome 或 Edge，在本地地址或 HTTPS 页面打开。')
  return browser.showDirectoryPicker({ mode, startIn, id: 'naming-source' })
}

export type FolderListing = {
  root?: Folder
  name: string
  entries: Map<string, FileSystemFileHandle | File | DesktopPickedFile>
}

// File pickers return metadata only. Even a large folder never needs to move
// through the renderer to show the selection dialog.
export async function pickNativeFolder(): Promise<FolderListing | null> {
  const picked = await getDesktopBridge()?.pickDirectory({ title: '选择命名素材文件夹', extensions: mediaExtensions })
  if (!picked) return null
  return { name: picked.rootName, entries: new Map(picked.files.map(file => [file.relativePath, file])) }
}

async function nativeInput(meta: DesktopPickedFile, dropped?: File[]): Promise<MediaInput> {
  const file = await desktopFile(meta, dropped, true)
  return { file, path: meta.relativePath, nativePath: meta.nativePath }
}

export async function pickNativeMedia() {
  const picked = await pickDesktopFiles(false, mediaExtensions)
  return picked ? Promise.all(picked.map(meta => nativeInput(meta))) : null
}

// Enumerate names, not contents. Only selected media will be read and hashed.
export async function listMedia(root: Folder, session?: Session): Promise<FolderListing> {
  // Two selections of the same physical folder can return different handles.
  // Reuse the exact reference so that already-staged entries stay disabled.
  if (session) {
    const known = new Set([...session.groups, session.draft].flatMap(group => group.sources.map(s => s.origin?.root)))
    for (const previous of known) {
      if (previous && (root === previous || await root.isSameEntry(previous))) {
        root = previous
        break
      }
    }
  }
  const entries = new Map<string, FileSystemFileHandle>()
  async function visit(folder: Folder, prefix: string) {
    const directory = folder as Folder & { values(): AsyncIterable<Folder | FileSystemFileHandle> }
    for await (const entry of directory.values()) {
      const path = prefix + '/' + entry.name
      if (entry.kind === 'directory') await visit(entry, path)
      else if (supportedMedia(entry.name)) entries.set(path, entry)
    }
  }
  await visit(root, root.name)
  return { root, name: root.name, entries }
}

export function listLegacyFiles(files: File[]): FolderListing {
  const entries = new Map<string, File>()
  for (const file of files) if (supportedMedia(file.name)) entries.set(file.webkitRelativePath || file.name, file)
  return { name: files[0]?.webkitRelativePath?.split('/')[0] || '所选文件夹', entries }
}

const compare = new Intl.Collator('zh-CN', { numeric: true }).compare

export function folderItems(listing: FolderListing, session: Session, rule = BUILTIN_RULE) {
  const used = new Map<string, string>()
  for (const [i, group] of [...session.groups, session.draft].entries()) {
    if (i === session.editing) continue
    const title = groupTitle(group, group === session.draft ? session.editing ?? i : i, rule)
    for (const source of group.sources) {
      if (source.origin?.root && source.origin.root !== listing.root) continue
      const path = source.nativePath?.toLowerCase() || source.path || listing.name + '/' + source.name
      used.set(path, title)
    }
  }
  return [...listing.entries.keys()].sort(compare).map(path => {
    const entry = listing.entries.get(path)
    return { path, usedBy: used.get(entry && 'nativePath' in entry ? entry.nativePath.toLowerCase() : path) }
  })
}

export async function selectedMedia(listing: FolderListing, paths: string[]): Promise<MediaInput[]> {
  const result: MediaInput[] = []
  for (const path of paths) {
    const entry = listing.entries.get(path)
    if (!entry) throw new Error('文件列表有变化，请重新选择。')
    if ('nativePath' in entry) result.push(await nativeInput(entry))
    else if ('getFile' in entry) {
      result.push({ file: await entry.getFile(), path, origin: { root: listing.root, handle: entry } })
    } else result.push(entry)
  }
  return result
}

// Capture all drop handles before the first await. A file handle can suggest
// the location of the picker, but does not itself authorize its parent.
export async function droppedMedia(data: DataTransfer, root?: Folder) {
  type Item = DataTransferItem & { getAsFileSystemHandle?: () => Promise<FileSystemFileHandle | Folder | null> }
  const files = data.files.length ? Array.from(data.files)
    : Array.from(data.items || []).filter(item => item.kind === 'file').map(item => item.getAsFile?.()).filter((f): f is File => !!f)
  if (isDesktopApp()) {
    const picked = await resolveDesktopDrop(files, mediaExtensions)
    return Promise.all(picked.map(meta => nativeInput(meta, files)))
  }
  const items: Item[] = Array.from(data.items || []).filter(item => item.kind === 'file')
  const handles = await Promise.all(items.map(async item => {
    try { return await item.getAsFileSystemHandle?.() } catch { return null }
  }))
  if (handles.length === 1 && handles[0]?.kind === 'directory') return handles[0]
  if (handles.some(handle => handle?.kind === 'directory')) throw new Error('请一次拖入一个文件夹，或直接拖入多个视频或图片。')
  const inputs: MediaInput[] = []
  for (const [i, file] of files.entries()) {
    const handle = handles[i]
    if (items.length !== files.length || handle?.kind !== 'file' || handle.name !== file.name) {
      inputs.push(file)
      continue
    }
    const parts = root && await root.resolve(handle).catch(() => null)
    if (root && parts && parts[parts.length - 1] === file.name) {
      inputs.push({ file, path: [root.name, ...parts].join('/'), origin: { root, handle } })
    } else inputs.push({ file, path: '', origin: { handle } })
  }
  return inputs
}
