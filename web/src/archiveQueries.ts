import { apiFetch } from './authEvents'
import { useEffect, useSyncExternalStore } from 'react'
import type { ArchiveEntry } from './compositionArchiveStore'
import { currentDirectory, forgetDirectories, readDirectory, saveDirectory } from './archiveDirectoryCache'
import { startVisiblePolling } from './visiblePolling'

export type TemplateCount = { name: string; count: number }
export type ArchiveFolder = {
  day: string; count: number; folder?: string; batch?: string; latest_at?: string; username?: string
  expiry_offsets_ms?: number[]; preview_items?: ArchiveEntry[]; templates?: TemplateCount[]
  more_preview_key?: string; more_preview_expires_at?: string
}
type Result = {
  items?: ArchiveEntry[]; folders?: ArchiveFolder[]; templates?: TemplateCount[]; trash_count?: number
  next_cursor?: string | null; total?: number; expires_at?: string | null; version?: string
}
type Snapshot = { data: Result; loaded: boolean; loading: boolean; error: string; syncing?: boolean }
type Query = { snapshot: Snapshot; at: number; version?: string; revision: number; pending: Promise<void> | null; listeners: Set<() => void>; retry?: ReturnType<typeof setTimeout>; expiryTimer?: ReturnType<typeof setTimeout> }
const empty: Snapshot = { data: {}, loaded: false, loading: false, error: '' }
const queries = new Map<string, Query>()
const refreshInterval = 60_000
let warmKey: string | null = null

export async function checkArchiveVersion(signal: AbortSignal) {
  const response = await apiFetch('/api/composition-archive/version', { signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) })
  if (!response.ok) throw new Error('Archive version unavailable')
  const { version } = await response.json() as { version: string | null }
  if (version !== null && (typeof version !== 'string' || !/^[a-f0-9]{32}$/.test(version))) throw new Error('Invalid archive version')
  signal.throwIfAborted()
  const refreshes: Promise<void>[] = []
  queries.forEach((query, key) => {
    if (!query.snapshot.loaded || query.pending) return
    if (version && version === query.version) { query.at = Date.now(); return }
    query.at = 0
    query.revision++
    // Closed panels are marked stale, then reuse their snapshot on reopening.
    // Only visible queries need fresh directory/page contents now.
    if (query.listeners.size) refreshes.push(readArchiveQuery(key, true, false, signal))
  })
  await Promise.all(refreshes)
}

export function startArchiveSync() {
  return startVisiblePolling(checkArchiveVersion)
}

export function folderQueryKey(section: 'history' | 'trash', _username?: string) {
  return `view=batch_folders&section=${section}&scope=team&previews=7`
}

export function warmArchiveHistory() {
  warmKey = folderQueryKey('history')
  return readArchiveQuery(warmKey)
}

function getQuery(key: string) {
  let query = queries.get(key)
  if (!query) {
    const cached = readDirectory(new URLSearchParams(key))
    query = { snapshot: cached ? { ...empty, data: cached.data, loaded: true } : empty,
      at: cached?.checkedAt ?? 0, version: cached?.data.version, revision: 0, pending: null, listeners: new Set() }
    queries.set(key, query)
    if (queries.size > 32) {
      const removable = [...queries].find(([name, value]) => name !== key && name !== warmKey && !value.listeners.size && !value.pending)
      if (removable) queries.delete(removable[0])
    }
  }
  return query
}

function publish(query: Query, patch: Partial<Snapshot>) {
  query.snapshot = { ...query.snapshot, ...patch }
  if (patch.data) scheduleExpiry(query)
  query.listeners.forEach((listener) => listener())
}

function pruneExpired(query: Query) {
  const { data } = query.snapshot
  if (!data.folders || !data.expires_at || Date.parse(data.expires_at) > Date.now()) return
  const remaining = currentDirectory({ folders: data.folders, expires_at: data.expires_at })
  if (remaining) publish(query, { data: { ...data, ...remaining } })
  else publish(query, { ...empty, syncing: false })
}

function scheduleExpiry(query: Query) {
  clearTimeout(query.expiryTimer)
  const expiry = query.snapshot.data.expires_at
  if (expiry && query.listeners.size) {
    query.expiryTimer = setTimeout(() => pruneExpired(query), Math.max(0, Date.parse(expiry) - Date.now()))
  }
}

export function readArchiveQuery(key: string | null, force: boolean | 'refresh' = false, more = false, backgroundSignal?: AbortSignal): Promise<void> {
  if (!key) return Promise.resolve()
  const query = getQuery(key)
  pruneExpired(query)
  if (query.pending) return query.pending
  if (!force && !more && query.snapshot.loaded && Date.now() - query.at < refreshInterval) return Promise.resolve()
  const cursor = more ? query.snapshot.data.next_cursor : null
  if (more && !cursor) return Promise.resolve()
  const revision = query.revision
  const params = new URLSearchParams(key)
  clearTimeout(query.retry)
  publish(query, { loading: true, error: '' })
  const requestParams = new URLSearchParams(params)
  requestParams.delete('viewer') // Legacy local partition only; the shared archive no longer depends on login.
  if (force === 'refresh') requestParams.set('refresh', 'true')
  if (cursor) requestParams.set('cursor', cursor)
  const visibleCount = backgroundSignal && !more ? query.snapshot.data.items?.length || 0 : 0
  if (visibleCount > 20) requestParams.set('limit', String(Math.min(100, visibleCount)))
  const timeout = AbortSignal.timeout(20_000)
  const signal = backgroundSignal ? AbortSignal.any([backgroundSignal, timeout]) : timeout
  query.pending = apiFetch(`/api/composition-archive?${requestParams}`, { signal })
    .then(async (response) => {
      if (revision !== query.revision || backgroundSignal?.aborted) return
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          const payload = await response.json().catch(() => null)
          if (revision === query.revision) {
            clearArchiveQueries()
            publish(getQuery(key), { error: payload?.detail || '请重新登录后查看共享记录' })
          }
          return
        }
        const retryAfter = Number(response.headers.get('Retry-After'))
        if (response.status === 503 && retryAfter > 0 && (query.listeners.size || key === warmKey)) {
          publish(query, { syncing: true })
          if (backgroundSignal) return // The cancellable 10-second poll owns background retries.
          query.retry = setTimeout(() => {
            if (revision === query.revision && (query.listeners.size || key === warmKey)) void readArchiveQuery(key, true, more)
          }, Math.min(30, Math.max(1, retryAfter)) * 1000)
          return
        }
        const payload = await response.json().catch(() => null)
        throw new Error(payload?.detail || '空间站读取失败，请重试')
      }
      const data = await response.json() as Result
      if (revision !== query.revision || backgroundSignal?.aborted) return
      let version = response.headers.get('X-Archive-Version') || undefined
      // Keep already expanded pages when another device changes the archive.
      // Each request stays bounded and can be cancelled when composition starts.
      const seen = new Set<string>()
      while (visibleCount > (data.items?.length || 0) && data.next_cursor) {
        if (seen.has(data.next_cursor)) throw new Error('分页位置已变化，请刷新列表')
        seen.add(data.next_cursor)
        const next = new URLSearchParams(requestParams)
        next.set('cursor', data.next_cursor)
        next.set('limit', String(Math.min(100, Math.max(20, visibleCount - (data.items?.length || 0)))))
        const continuation = await apiFetch(`/api/composition-archive?${next}`, { signal })
        if (!continuation.ok) throw new Error('空间站读取失败，请重试')
        const page = await continuation.json() as Result
        if (revision !== query.revision || backgroundSignal?.aborted) return
        if (version !== (continuation.headers.get('X-Archive-Version') || undefined)) version = undefined
        data.items = [...new Map([...(data.items || []), ...(page.items || [])].map(item => [item.archive_key || item.id, item])).values()]
        data.next_cursor = page.next_cursor
        data.total = page.total
        data.templates = page.templates ?? data.templates
      }
      // A newer continuation does not prove the earlier pages are current.
      query.version = more && query.version !== version ? undefined : version
      if (query.version) data.version = query.version
      if (more) {
        data.templates ??= query.snapshot.data.templates
        data.items = [...new Map([...(query.snapshot.data.items || []), ...(data.items || [])].map((item) => [item.archive_key || item.id, item])).values()]
      }
      query.at = Date.now()
      if (data.folders) {
        const directory = currentDirectory({ folders: data.folders, expires_at: data.expires_at, version: query.version })
        if (directory) {
          Object.assign(data, directory)
          saveDirectory(params, directory)
        }
      }
      publish(query, { data, loaded: true, syncing: false })
      pruneExpired(query)
    })
    .catch((cause) => { if (revision === query.revision && !backgroundSignal?.aborted) publish(query, { syncing: false, error: cause instanceof Error ? cause.message : '空间站读取失败，请重试' }) })
    .finally(() => {
      query.pending = null
      publish(query, { loading: false })
      if (!backgroundSignal?.aborted && revision !== query.revision && queries.get(key) === query && (query.listeners.size || key === warmKey)) void readArchiveQuery(key, true)
    })
  return query.pending
}

export function invalidateArchiveQueries() {
  queries.forEach((query, key) => {
    query.at = 0
    query.revision += 1
    if (query.listeners.size || key === warmKey) void readArchiveQuery(key, true)
  })
}

export function clearArchiveQueries(forgetSaved = true) {
  warmKey = null
  if (forgetSaved) forgetDirectories()
  const old = [...queries.values()]
  queries.clear()
  for (const query of old) {
    query.revision++
    clearTimeout(query.expiryTimer)
    clearTimeout(query.retry)
    publish(query, { ...empty, syncing: false })
  }
}

export function getArchiveQuerySnapshot(key: string) {
  return getQuery(key).snapshot
}

export function subscribeArchiveQuery(key: string, listener: () => void) {
  const query = getQuery(key)
  query.listeners.add(listener)
  scheduleExpiry(query)
  return () => {
    query.listeners.delete(listener)
    if (!query.listeners.size) clearTimeout(query.expiryTimer)
  }
}

export function useArchiveQuery(key: string | null) {
  const snapshot = useSyncExternalStore(
    (listener) => {
      if (!key) return () => {}
      return subscribeArchiveQuery(key, listener)
    },
    () => key ? getArchiveQuerySnapshot(key) : empty,
    () => empty,
  )
  useEffect(() => { void readArchiveQuery(key) }, [key])
  return snapshot
}
