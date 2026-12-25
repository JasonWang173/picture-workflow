import type { ArchiveFolder } from './archiveQueries'

export type Directory = { folders: ArchiveFolder[]; expires_at?: string | null; version?: string }
const prefix = 'composition-archive:directory:public:v3:'

// Keep the remaining folder counts searchable even when only part of a batch has expired.
export function currentDirectory(data: Directory, now = Date.now()): Directory | undefined {
  const directoryExpired = data.expires_at && Date.parse(data.expires_at) <= now
  const clean = (folder: ArchiveFolder) => {
    if (folder.more_preview_expires_at && Date.parse(folder.more_preview_expires_at) <= now) {
      folder = { ...folder, more_preview_key: undefined, more_preview_expires_at: undefined }
    }
    const items = folder.preview_items
    if (!items?.some(item => Date.parse(item.expires_at) <= now)) return folder
    return { ...folder, preview_items: items.filter(item => Date.parse(item.expires_at) > now) }
  }
  if (!directoryExpired) {
    const folders = data.folders.map(clean)
    return folders.some((f, i) => f !== data.folders[i]) ? { ...data, folders } : data
  }
  const folders: ArchiveFolder[] = []
  let nextExpiry = Infinity
  for (const folder of data.folders) {
    const offsets = folder.expiry_offsets_ms
    if (!offsets?.length || offsets.length !== folder.count) return undefined // Pre-upgrade directory.
    let expired = 0
    let expiry = offsets[0]
    while (expiry <= now) {
      expired++
      if (expired === offsets.length) break
      expiry += offsets[expired]
    }
    if (expired === offsets.length) continue
    nextExpiry = Math.min(nextExpiry, expiry)
    folders.push(clean(expired ? { ...folder, count: offsets.length - expired, expiry_offsets_ms: [expiry, ...offsets.slice(expired + 1)] } : folder))
  }
  return { folders, expires_at: Number.isFinite(nextExpiry) ? new Date(nextExpiry).toISOString() : null, ...(data.version ? { version: data.version } : {}) }
}

function directoryKey(params: URLSearchParams) {
  const section = params.get('section')
  if (params.get('view') === 'batch_folders' && params.get('scope') === 'team'
      && (section === 'history' || section === 'trash')) return prefix + section
}

export function readDirectory(params: URLSearchParams): { data: Directory; checkedAt: number } | undefined {
  const key = directoryKey(params)
  if (!key) return
  try {
    const saved = JSON.parse(localStorage.getItem(key) || 'null')
    if (saved?.scope === 'team' && Array.isArray(saved.data?.folders)
        && (saved.until === undefined || saved.until > Date.now())) {
      const data = currentDirectory(saved.data)
      if (data) {
        if (data !== saved.data) {
          try { localStorage.setItem(key, JSON.stringify({ ...saved, data })) } catch { /* Still usable in memory. */ }
        }
        return { data, checkedAt: Number(saved.checkedAt) || 0 }
      }
    }
  } catch { /* Browser storage is optional. */ }
}

export function saveDirectory(params: URLSearchParams, data: Directory) {
  const key = directoryKey(params)
  if (!key) return
  try {
    localStorage.setItem(key, JSON.stringify({ scope: 'team', checkedAt: Date.now(), data }))
  } catch { /* The in-memory directory still works if storage is full or disabled. */ }
}

export function forgetDirectories() {
  try {
    localStorage.removeItem(prefix + 'history')
    localStorage.removeItem(prefix + 'trash')
  } catch { /* Storage may be disabled. */ }
}
