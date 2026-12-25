import { groupTitle, mediaSource, ruleFieldValue, type Approved, type Row, type Session, type Source } from './naming'
import { approvedRows, FileProblem, requireVacant, writeOriginal } from './namingExport'
import { fingerprint, readableFile } from './namingFiles'
import { pickFolder } from './namingFolders'
import { BUILTIN_RULE, ruleBlocks, type NamingRule } from './namingRules'

type Progress = (done: number) => void
type Folder = FileSystemDirectoryHandle
type Job = { dir: Folder; source: Source; name: string; digest: string; group: number }
type Batch = { session: Session; root: Folder; jobs: Job[]; rule: NamingRule }
export type Undo = Batch
export type RenamePlan = {
  folder: string
  root: Folder
  reverting: boolean
  pairs: { from: string; to: string; product: string; id: string }[]
  apply: (current: Session, progress: Progress) => Promise<{
    session: Session; completed: number; error: string; undo?: Undo
  }>
}

function safeName(name: string) {
  if (!name || name === '.' || name === '..' || /[\\/\0]/.test(name))
    throw new FileProblem('原文件路径无效，请重新添加。')
}

// Folder imports retain their relative path. Never search unrelated subfolders
// for a matching basename, and never create missing directories.
async function sourceFolder(root: Folder, source: Source) {
  safeName(source.name)
  const selected = source.origin?.root
  if (selected && selected !== root && !await selected.isSameEntry(root))
    throw new FileProblem('文件来自不同文件夹，请分批原路径改名或选择新建文件夹。')
  if (!source.path) return root
  const parts = source.path.split('/')
  if (parts.pop() !== source.name || parts.shift() !== root.name)
    throw new FileProblem('请选择添加时的原文件夹。不同根目录的文件请分批处理。')
  let dir = root
  for (const part of parts) {
    safeName(part)
    dir = await dir.getDirectoryHandle(part)
  }
  return dir
}

function describe(error: unknown) {
  if (error instanceof FileProblem) return error.message
  if (error instanceof Error) {
    if (error.name === 'NotFoundError') return '未找到原文件，请选择正确的原文件夹。'
    if (error.name === 'NotAllowedError') return '没有文件夹读写权限，请重新授权。'
    if (error.name === 'QuotaExceededError') return '磁盘空间不足，请释放空间后重试。'
  }
  return '无法访问文件，请检查文件是否被移动、修改或占用。'
}

async function original(job: Job) {
  const { dir, source } = job
  const handle = await dir.getFileHandle(source.name)
  if (source.origin && !await source.origin.handle.isSameEntry(handle))
    throw new FileProblem('此文件与添加时选择的原文件不同，请核对原文件夹。')
  const file = await handle.getFile()
  if (file.name !== source.name || file.size !== source.size || file.lastModified !== source.modified ||
      await fingerprint(file) !== job.digest)
    throw new FileProblem('文件与检查时的原件不一致，请核对所在文件夹和内容。')
  return { handle, file }
}

export function originalRoot(rows: Row[]) {
  if (rows.some(row => !row.source.origin)) return undefined
  return rows.find(row => row.source.origin?.root)?.source.origin?.root
}

export async function prepareRename(session: Session, approval: Approved | null, progress: Progress,
  pick: (startIn?: FileSystemFileHandle) => Promise<Folder> = start => pickFolder('readwrite', start),
  rule = BUILTIN_RULE): Promise<RenamePlan> {
  const rows = approvedRows(session, approval, rule)
  const root = originalRoot(rows) ?? await pick(rows.find(row => row.source.origin)?.source.origin?.handle)
  const jobs: Job[] = []
  const paths = new Set<string>()
  for (const [i, { source, name, group }] of rows.entries()) {
    try {
      const dir = await sourceFolder(root, source)
      const path = (source.path || root.name + '/' + source.name).normalize('NFC').toLowerCase()
      if (paths.has(path)) throw new FileProblem('无法区分同名原文件，请按所在目录分批处理。')
      paths.add(path)
      const file = await readableFile(source)
      const digest = source.fingerprint ?? await fingerprint(file)
      const job = { dir, source, name, digest, group }
      if (source.name !== name) await requireVacant(dir, name)
      await original(job)
      if (source.name !== name) jobs.push(job)
    } catch (err) {
      throw new FileProblem(`「${source.name}」${describe(err)} 本次未改名。`)
    }
    progress(i + 1)
  }
  return ready({ session, root, jobs, rule }, false)
}

export async function prepareUndo(session: Session, undo: Undo, progress: Progress): Promise<RenamePlan> {
  if (session !== undo.session) throw new FileProblem('清单已改变，无法撤销。')
  for (const [i, job] of undo.jobs.entries()) {
    try {
      await requireVacant(job.dir, job.name)
      await original(job)
    } catch (err) {
      throw new FileProblem(`「${job.source.name}」${describe(err)} 本次未撤销。`)
    }
    progress(i + 1)
  }
  return ready(undo, true)
}

function ready(batch: Batch, reverting: boolean): RenamePlan {
  const { session, jobs, root, rule } = batch
  const id = ruleBlocks(rule).find(b => b.kind === 'field' && b.id === 'id')
  let used = false
  return {
    root, folder: root.name, reverting,
    pairs: jobs.map(({ source, name, group }) => ({
      from: source.path || source.name, to: name, product: groupTitle(session.groups[group], group, rule),
      id: id ? ruleFieldValue(session.groups[group], id) : '',
    })),
    async apply(current, progress) {
      if (used || current !== session) throw new FileProblem('清单已改变，请重新检查。')
      used = true
      // Request write access on the confirmation click, never while browsing files.
      const access = root as Folder & { requestPermission?: (options: {mode: 'readwrite'}) => Promise<PermissionState> }
      if (jobs.length && access.requestPermission && await access.requestPermission({ mode: 'readwrite' }) !== 'granted')
        throw new FileProblem('未获得原文件夹的写入权限，没有修改文件。')
      const replacements = new Map<Source, Source>()
      const reverse: Job[] = []
      let error = ''
      for (const job of jobs) {
        const { source, dir, name, digest } = job
        try {
          safeName(name)
          const { handle, file } = await original(job)
          // The public filesystem may not support a native move. Only remove the
          // original after a full readback and a fresh check of both entries.
          const { target, written } = await writeOriginal(dir, name, { ...source, file }, true)
          try {
            const fresh = await dir.getFileHandle(name)
            const copy = await fresh.getFile()
            if (!await target.isSameEntry(fresh) || copy.name !== name || copy.lastModified !== written.lastModified ||
                await fingerprint(copy) !== digest) throw new FileProblem('新文件校验失败。')
            const latest = await original(job)
            if (!await handle.isSameEntry(latest.handle)) throw new FileProblem('原文件已被替换。')
            await readableFile(mediaSource(copy))
            await dir.removeEntry(source.name)
          } catch (err) {
            throw new FileProblem(`${describe(err)} 请核对旧文件和「${name}」，可能同时保留了两份。`)
          }
          const path = source.path ? source.path.slice(0, -source.name.length) + name : ''
          const next = { ...mediaSource(written), path, origin: { root, handle: target }, fingerprint: digest }
          replacements.set(source, next)
          reverse.push({ dir, source: next, name: source.name, digest, group: job.group })
        } catch (err) {
          error = `「${source.name}」${describe(err)}`
          break
        }
        progress(replacements.size)
      }
      const completed = replacements.size
      const next = completed ? { ...session, groups: session.groups.map(g => ({
        ...g, sources: g.sources.map(s => replacements.get(s) ?? s),
      })) } : session
      const remaining = reverting ? jobs.slice(completed) : reverse
      const undo = remaining.length ? { session: next, root, jobs: remaining, rule } : undefined
      return { session: next, completed, error, undo }
    },
  }
}
