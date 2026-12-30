import { beijingDay, buildPlan, matchSources, namingType, validatePlan, type Approved, type MediaInput, type Row, type Session, type Source } from './naming'
import { BUILTIN_RULE } from './namingRules'
import { readableFile, sameBytes } from './namingFiles'
import { getDesktopBridge } from './desktopBridge'

type DirectoryPicker = (options: { mode: 'readwrite' }) => Promise<FileSystemDirectoryHandle>
export function pickTarget() {
  const browser = window as Window & { showDirectoryPicker?: DirectoryPicker }
  if (!browser.showDirectoryPicker) throw new Error('当前浏览器无法直接写入文件夹。请使用电脑端 Chrome 或 Edge，在本地地址或 HTTPS 页面打开。')
  return browser.showDirectoryPicker({ mode: 'readwrite' })
}

function missing(error: unknown) {
  return error instanceof Error && error.name === 'NotFoundError'
}

// The default export always uses a fresh, flat destination.
function folderName(ruleName: string) {
  const now = Date.now()
  const time = new Date(now + 8 * 3600000).toISOString().slice(11, 19).replace(/:/g, '')
  return `${ruleName}-${beijingDay(now)}-${time}`
}

type ExportFolder = FileSystemDirectoryHandle | { dirPath: string; name: string }

async function newFolder(pick: typeof pickTarget, ruleName = namingType): Promise<ExportFolder> {
  const bridge = getDesktopBridge()
  if (bridge) {
    const selected = await bridge.pickExportDirectory({ title: '选择保存位置，将在此新建文件夹' })
    if (!selected) throw new DOMException('已取消选择保存位置', 'AbortError')
    return { dirPath: selected.dirPath, name: folderName(ruleName) + '-' + crypto.randomUUID().slice(0, 8) }
  }
  const parent = await pick()
  const base = folderName(ruleName)
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}（${n}）`
    try {
      await parent.getDirectoryHandle(name)
    } catch (error) {
      if (missing(error)) return parent.getDirectoryHandle(name, { create: true })
      if (!(error instanceof Error && error.name === 'TypeMismatchError')) throw error
    }
  }
}

type Failure = { row: Row; reason: string }
export type Retry = {
  approval: Approved
  folder: ExportFolder
  verify: boolean
  failures: Failure[]
}

export class PartialExportError extends Error {
  constructor(public retry: Retry) {
    const { folder, approval, failures } = retry
    super(`「${folder.name}」已导出 ${approval.rows.length - failures.length} 个文件，还有 ${failures.length} 个失败。`)
  }
}

export async function reconnectFailures(retry: Retry, files: MediaInput[], progress: (n: number) => void) {
  // A replacement must match the content that passed inspection, including audio and metadata.
  const expected = retry.failures.map(f => ({ ...f.row.source, file: undefined }))
  const linked = await matchSources(expected, files, progress)
  const replacements = new Map<Source, Source>()
  const failures = retry.failures.map((item, i) => {
    if (!linked[i].file || !item.row.source.fingerprint) return item
    replacements.set(item.row.source, linked[i])
    return { row: { ...item.row, source: linked[i] }, reason: '已重新关联，等待重试' }
  })
  if (!replacements.size) return { retry, matched: 0 }
  // Keep the updated references in the queue too. Names, positions and bytes
  // are unchanged, so the already approved list and successful files stay valid.
  const replace = (s: Source) => replacements.get(s) ?? s
  const original = retry.approval.session
  const groups = original.groups.map(g => ({ ...g, sources: g.sources.map(replace) }))
  const rows = retry.approval.rows.map(row => ({ ...row, source: replace(row.source) }))
  const approval = { session: { ...original, groups }, rows }
  return { retry: { ...retry, approval, failures }, matched: replacements.size }
}

export class FileProblem extends Error {}

export async function requireVacant(dir: FileSystemDirectoryHandle, name: string) {
  try {
    await dir.getFileHandle(name)
    throw new FileProblem(`「${name}」目标已存在，未覆盖。请核对同名文件。`)
  } catch (error) {
    if (error instanceof Error && error.name === 'TypeMismatchError') throw new FileProblem(`「${name}」与文件夹重名，未覆盖。`)
    if (!missing(error)) throw error
  }
}

export async function writeOriginal(dir: FileSystemDirectoryHandle, name: string, src: Source, verify: boolean) {
  // Check again after the native picker, before creating even an empty file.
  const source = await readableFile(src).catch(() => { throw new FileProblem('原文件已失效，请重新关联') })
  await requireVacant(dir, name)
  const target = await dir.getFileHandle(name, { create: true })
  if ((await target.getFile()).size !== 0) throw new FileProblem(`「${name}」已被其他文件占用，未覆盖。`)
  let stream: FileSystemWritableFileStream | undefined
  let written: File | undefined
  try {
    stream = await target.createWritable()
    await stream.write(source)
    await stream.close()
    stream = undefined
    written = await target.getFile()
    if (written.size !== source.size) throw new FileProblem('写入大小不一致')
    if (verify && !(await sameBytes(source, written))) throw new FileProblem('逐字节校验不一致')
    return { target, written }
  } catch (error) {
    await stream?.abort().catch(() => {})
    // Only clean up this attempt's own placeholder or failed verification.
    // If another program changed the entry, leave it for manual inspection.
    try {
      const current = await dir.getFileHandle(name)
      const file = await current.getFile()
      if (!await target.isSameEntry(current) || (written
        ? file.size !== written.size || file.lastModified !== written.lastModified
        : file.size !== 0)) throw new Error()
      await dir.removeEntry(name)
    } catch (cleanup) {
      if (!missing(cleanup)) throw new FileProblem('写入失败，无法安全清理，请检查目标文件')
    }
    throw error
  }
}

export function approvedRows(session: Session, approval: Approved | null, rule = BUILTIN_RULE) {
  if (!approval || approval.session !== session || !approval.rows.length)
    throw new Error('请先重新检查全部命名')
  const plan = buildPlan(session.groups, rule)
  const current = plan.flat()
  if (validatePlan(session, plan, rule).length || current.length !== approval.rows.length ||
    current.some((row, i) => row.name !== approval.rows[i].name || row.source !== approval.rows[i].source)) {
    throw new Error('文件清单已改变，请重新检查')
  }
  return current
}

export async function exportApproved(session: Session, approval: Approved | null, progress: (count: number) => void,
  pick: () => Promise<FileSystemDirectoryHandle> = pickTarget, verify = false, retry?: Retry, rule = BUILTIN_RULE) {
  if (!approval || (retry && retry.approval !== approval)) throw new Error('请先重新检查全部命名')
  const current = approvedRows(session, approval, rule)
  // A retry can only select rows from the freshly validated plan, never
  // supply a different destination name or source.
  let jobs = current
  if (retry) {
    const remaining = new Map(retry.failures.map(({ row }) => [row.name, row.source]))
    jobs = current.filter(row => remaining.get(row.name) === row.source)
    if (!jobs.length || jobs.length !== retry.failures.length) throw new Error('重试清单已改变，请重新检查')
  }
  // The folder handle and the original plan are kept only in this tab.
  const folder = retry?.folder ?? await newFolder(pick, rule.name)
  const checkBytes = retry?.verify ?? verify
  const failures: Failure[] = []
  for (const [i, row] of jobs.entries()) {
    try {
      if ('dirPath' in folder) {
        const bridge = getDesktopBridge()
        const { nativePath, size, modified } = row.source
        if (!bridge || !nativePath) throw new FileProblem('请在桌面端重新关联原文件')
        await bridge.copyFileToDirectory({
          sourcePath: nativePath, expectedSize: size, expectedMtimeMs: modified, verify: checkBytes,
          dirPath: folder.dirPath, relativePath: folder.name + '/' + row.name,
        })
      } else await writeOriginal(folder, row.name, row.source, checkBytes)
    } catch (error) {
      const reason = error instanceof FileProblem || ('dirPath' in folder && error instanceof Error)
        ? error.message : '写入失败，请检查原文件、磁盘空间和写入权限'
      failures.push({ row, reason })
    }
    progress(i + 1)
  }
  if (failures.length) throw new PartialExportError({ approval, folder, verify: checkBytes, failures })
  return folder.name
}
