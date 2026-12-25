import { apiFetch } from '../authEvents'
import { archiveEndpoint, checkArchiveResponse, type ArchiveEntry } from '../compositionArchiveStore'
import type { ArchiveFolder } from '../archiveQueries'

export const entryKey = (entry: ArchiveEntry) => entry.archive_key || entry.id
export const archiveOriginalUrl = (ref: string) => archiveEndpoint + '/' + encodeURIComponent(ref) + '/image'
export const archiveThumbUrl = (ref: string) => archiveOriginalUrl(ref) + '?thumb=1'
export const archiveDownloadUrl = (ref: string) => archiveOriginalUrl(ref) + '?download=true'

export type ArchiveSection = ArchiveEntry['section']
export type Filters = { template_name?: string; q?: string }
export type ZipPayload = ({ mode: 'selected'; entry_keys: string[] }
  | ({ mode: 'batch'; folder: string; batch?: string } & Filters)) & { filename?: string }
type BatchResult = {
  succeeded: ArchiveEntry[]
  skipped: { entry_key: string; item: ArchiveEntry }[]
  failed: { entry_key: string; status: number; detail: string }[]
}

export function batchPageKey(folder: ArchiveFolder, section: ArchiveSection, filters: Filters = {}) {
  const params = new URLSearchParams({ view: 'page', section, scope: 'team', folder: folder.folder || folder.day })
  if (folder.batch) params.set('batch', folder.batch)
  if (section === 'history') params.set('order', 'recent')
  params.set('limit', '48')
  if (filters.template_name) params.set('template_name', filters.template_name)
  if (filters.q) params.set('q', filters.q)
  return params.toString()
}

async function post(path: string, body: unknown) {
  const response = await apiFetch(archiveEndpoint + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  await checkArchiveResponse(response, path === '/export-zip' ? '原图打包失败，请稍后重试' : '批量操作失败，请稍后重试')
  return response
}

async function move(path: string, entryKeys: string[]): Promise<BatchResult> {
  return (await post('/batch/' + path, { entry_keys: entryKeys })).json()
}

export const batchTrashArchive = (entryKeys: string[]) => move('trash', entryKeys)
export const batchRestoreArchive = (entryKeys: string[]) => move('restore', entryKeys)

export async function exportArchiveZip(payload: ZipPayload) {
  const response = await post('/export-zip', payload)
  const filename = response.headers.get('Content-Disposition')?.match(/filename\*=UTF-8''([^;]+)/i)?.[1]
  const link = document.createElement('a')
  link.download = filename ? decodeURIComponent(filename) : 'archive-export.zip'
  link.href = URL.createObjectURL(await response.blob())
  document.body.append(link)
  try { link.click() } finally {
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(link.href), 1000)
  }
}
