export interface DesktopPickedFile {
  nativePath: string
  relativePath: string
  name: string
  size: number
  lastModified: number
  mimeType: string
  /** Index of the actual File in a drop. Directory descendants have no File. */
  dropIndex?: number
}

type Picker = { title?: string; extensions?: string[] }
type Original = { sourcePath: string; expectedSize?: number; expectedMtimeMs?: number }
type Destination = { dirPath: string; relativePath: string }
type Bytes = { bytes: Uint8Array; sha256: string }
type Conflict = 'rename' | 'error' | 'overwrite'
export type DesktopRenameRequest = Original & { targetName: string }
export type DesktopRenameResult = { targetPath: string }
export type DesktopOverwriteRequest = DesktopRenameRequest & Bytes & { trashOriginal?: boolean }
export type DesktopOverwriteResult = DesktopRenameResult & { trashedSource: boolean; warning?: string }

export interface PictureWorkflowDesktop {
  readonly isDesktop: true
  readonly bridgeVersion: 1
  readonly appVersion: string
  readonly platform: string
  pickFiles(options: Picker & { multiple?: boolean }): Promise<DesktopPickedFile[] | null>
  pickDirectory(options: Picker): Promise<{ rootPath: string; rootName: string; files: DesktopPickedFile[] } | null>
  resolveDroppedFiles(files: File[], options?: Picker): Promise<DesktopPickedFile[]>
  readAuthorizedFile(nativePath: string): Promise<Uint8Array>
  readFileSlice(nativePath: string, start: number, end: number): Promise<Uint8Array>
  fingerprintFile?(req: Original): Promise<string>
  overwriteFile(req: DesktopOverwriteRequest): Promise<DesktopOverwriteResult>
  renameFile(req: DesktopRenameRequest): Promise<DesktopRenameResult>
  pickExportDirectory(options?: { title?: string; defaultPath?: string }): Promise<{ dirPath: string; dirName: string } | null>
  writeFileToDirectory(req: Destination & Bytes & { conflictPolicy?: Conflict; trashExisting?: boolean }): Promise<DesktopRenameResult>
  copyFileToDirectory(req: Destination & Original & { verify?: boolean }): Promise<DesktopRenameResult>
  showItemInFolder(targetPath: string): Promise<void>
  clearGrants?(): Promise<void>
}

declare global {
  interface Window { pictureWorkflowDesktop?: PictureWorkflowDesktop }
}

export function getDesktopBridge() {
  const bridge = typeof window !== 'undefined' ? window.pictureWorkflowDesktop : undefined
  return bridge?.isDesktop === true && bridge.bridgeVersion === 1 ? bridge : undefined
}

export function isDesktopApp() { return !!getDesktopBridge() }

export async function clearDesktopGrants() {
  try { await getDesktopBridge()?.clearGrants?.() } catch { /* Window or older shell may not support clearGrants. */ }
}

function requiredBridge() {
  const bridge = getDesktopBridge()
  if (!bridge) throw new Error('未连接桌面客户端，请重新打开应用')
  return bridge
}

function pickerOptions(extensions?: string[]) {
  return { extensions: extensions?.map(ext => ext.replace(/^\./, '').toLowerCase()) }
}

export async function pickDesktopFiles(folder: boolean, extensions?: string[]) {
  const bridge = getDesktopBridge()
  if (!bridge) return null
  const options = pickerOptions(extensions)
  if (folder) return (await bridge.pickDirectory(options))?.files ?? null
  return bridge.pickFiles({ ...options, multiple: true })
}

export async function resolveDesktopDrop(files: File[], extensions?: string[]) {
  return getDesktopBridge()?.resolveDroppedFiles(files, pickerOptions(extensions)) ?? []
}

// Metadata and bounded slices only. Materialize a real File before handing it
// to FormData, URL.createObjectURL or Blob, which use native Blob internals.
function lazyFile(meta: DesktopPickedFile): File {
  const file = new File([], meta.name, { type: meta.mimeType, lastModified: meta.lastModified })
  const offset = (i: number) => Math.max(0, Math.min(meta.size, i < 0 ? meta.size + i : i))
  const slice = (start = 0, end = meta.size) => {
    const from = offset(start), to = Math.max(from, offset(end))
    return Object.defineProperties(new Blob(), {
      size: { value: to - from },
      arrayBuffer: { value: async () => {
        const chunk = await requiredBridge().readFileSlice(meta.nativePath, from, to)
        if (chunk.length !== to - from) throw new Error('原文件读取不完整')
        return new Uint8Array(chunk).buffer
      } },
    })
  }
  return Object.defineProperties(file, {
    size: { value: meta.size }, slice: { value: slice },
    arrayBuffer: { value: async () => (await desktopFile(meta)).arrayBuffer() },
  })
}

export async function desktopFile(meta: DesktopPickedFile, droppedFiles: File[] = [], lazy = false): Promise<File> {
  const original = meta.dropIndex === undefined ? undefined : droppedFiles[meta.dropIndex]
  if (original && original.name === meta.name && original.size === meta.size &&
      Math.abs(original.lastModified - meta.lastModified) <= 2) return original
  if (lazy) return lazyFile(meta)
  const bytes = await requiredBridge().readAuthorizedFile(meta.nativePath)
  if (bytes.byteLength !== meta.size) throw new Error(meta.name + ' 已发生变化，请重新选择')
  return new File([new Uint8Array(bytes)], meta.name, { type: meta.mimeType, lastModified: meta.lastModified })
}

async function payload(blob: Blob): Promise<Bytes> {
  const buffer = await blob.arrayBuffer()
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer))
  return { bytes: new Uint8Array(buffer), sha256: Array.from(digest, b => b.toString(16).padStart(2, '0')).join('') }
}

export async function desktopOverwrite(sourcePath: string, original: File, targetName: string, blob: Blob) {
  return requiredBridge().overwriteFile({
    sourcePath, targetName, expectedSize: original.size, expectedMtimeMs: original.lastModified,
    trashOriginal: true, ...await payload(blob),
  })
}

export async function desktopWrite(dirPath: string, relativePath: string, blob: Blob, conflictPolicy: Conflict = 'error') {
  return requiredBridge().writeFileToDirectory({
    dirPath, relativePath, conflictPolicy, trashExisting: true, ...await payload(blob),
  })
}
