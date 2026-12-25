// Only task identifiers/settings are stored. Images remain on the server or in
// the browser's current upload; refreshing cannot restore untransferred files.
export type RecentComposition = { id: string; mode: 'auto' | 'overlay' | 'cutout' | 'template_replace'; size: string; total: number; finished?: boolean }
export type RecentExport = { batch: string; ticket: string; ids?: string[]; attempt?: string; retryOf?: string }
const prefix = 'food-workbench-task-v1:'
const retention = 7 * 86_400_000

function read<T>(kind: string, validate: (value: T) => boolean): T | null {
  for (const name of ['sessionStorage', 'localStorage'] as const) {
    try {
      const raw = globalThis[name].getItem(prefix + kind)
      if (!raw) continue
      const { value, saved } = JSON.parse(raw)
      if (Number.isFinite(saved) && saved <= Date.now() && Date.now() - saved < retention && validate(value)) return value
    } catch { /* A blocked/full storage must not prevent composition. */ }
  }
  return null
}
function identity(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined
  const fields = value as { id?: string; ticket?: string }
  return fields.id || fields.ticket
}
function stored(name: 'sessionStorage' | 'localStorage', kind: string) {
  try {
    const entry = JSON.parse(globalThis[name].getItem(prefix + kind) || 'null')
    return entry && Number.isFinite(entry.saved) && identity(entry.value) ? entry : null
  } catch { return null }
}
function save(kind: string, value: unknown) {
  const previous = [stored('sessionStorage', kind), stored('localStorage', kind)].filter(Boolean)
  const matching = previous.filter(entry => identity(entry.value) === identity(value))
  // Completion/reconnection must not extend seven-day recovery or make an old
  // tab's task newer than a batch subsequently submitted in another tab.
  const saved = matching.length ? Math.min(...matching.map(entry => entry.saved)) : Date.now()
  const order = matching.length ? Math.max(...matching.map(entry => entry.order || 0))
    : Math.max(0, ...previous.map(entry => entry.order || 0)) + 1
  const raw = JSON.stringify({ value, saved, order })
  for (const name of ['sessionStorage', 'localStorage'] as const) {
    try {
      const current = name === 'localStorage' ? stored(name, kind) : null
      if (current && identity(current.value) !== identity(value) && (current.order || 0) > order) continue
      globalThis[name].setItem(prefix + kind, raw)
    } catch { /* optional recovery */ }
  }
}
function forget(kind: string, matches: (value: any) => boolean) {
  for (const name of ['sessionStorage', 'localStorage'] as const) {
    try {
      const raw = globalThis[name].getItem(prefix + kind)
      if (raw && matches(JSON.parse(raw).value)) globalThis[name].removeItem(prefix + kind)
    } catch { /* optional recovery */ }
  }
}
function taskKey(kind: string, username: string) {
  return username ? username + ':' + kind : kind
}

export const loadRecentComposition = (username = '') => read<RecentComposition>(taskKey('composition', username), value => !!value && /^[a-f0-9]{12}$/.test(value.id)
  && ['auto', 'overlay', 'cutout', 'template_replace'].includes(value.mode) && /^\d{1,4}x\d{1,4}$/.test(value.size) && Number.isInteger(value.total) && value.total > 0)
export const saveRecentComposition = (value: RecentComposition, username = '') => save(taskKey('composition', username), value)
export function autoRestoreComposition(username = ''): RecentComposition | null {
  const value = loadRecentComposition(username)
  if (!value || !value.finished) return value
  // A refresh restores this tab's result. A new visit still opens the daily
  // photo wall, with an explicit button for recovering the last finished batch.
  try {
    const sameTab = JSON.parse(globalThis.sessionStorage.getItem(prefix + taskKey('composition', username)) || 'null')
    return sameTab?.value?.id === value.id ? value : null
  } catch { return null }
}
export const forgetRecentComposition = (id: string, username = '') => forget(taskKey('composition', username), value => value?.id === id)
export const loadRecentExport = (username = '') => read<RecentExport>(taskKey('export', username), value => !!value && /^[a-f0-9]{12}$/.test(value.batch)
  && /^[a-f0-9]{32}$/.test(value.ticket) && [value.attempt, value.retryOf].every(id => id === undefined || /^[a-f0-9]{32}$/.test(id))
  && (value.ids === undefined || (Array.isArray(value.ids) && value.ids.length <= 10000 && value.ids.every(id => /^[0-9]{9}$/.test(id)))))
export const saveRecentExport = (value: RecentExport, username = '') => save(taskKey('export', username), value)
export const forgetRecentExport = (ticket: string, username = '') => forget(taskKey('export', username), value => value?.ticket === ticket)

export class TaskRequestError extends Error {
  constructor(public status: number, message: string) { super(message) }
}
export async function taskResponse<T>(response: Response): Promise<T> {
  const payload = await response.json().catch(() => null)
  if (!response.ok) throw new TaskRequestError(response.status, typeof payload?.detail === 'string' ? payload.detail : `任务读取失败（${response.status}）`)
  if (!payload || typeof payload !== 'object') throw new TaskRequestError(502, '任务返回内容不完整，正在重连')
  return payload as T
}

export function taskDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); globalThis.removeEventListener?.('online', wake) }
    const abort = () => { cleanup(); reject(signal.reason || new DOMException('Aborted', 'AbortError')) }
    const wake = () => { cleanup(); resolve() }
    const timer = setTimeout(wake, ms)
    if (signal.aborted) { abort(); return }
    signal.addEventListener('abort', abort, { once: true })
    globalThis.addEventListener?.('online', wake, { once: true })
  })
}

// Losing the progress connection is never a request to cancel server work.
export async function followTask<T>(readStatus: () => Promise<T>, terminal: (state: T) => boolean,
  onState: (state: T) => void, onConnection: (message: string) => void, signal: AbortSignal,
  delay = taskDelay): Promise<T> {
  let failures = 0
  while (!signal.aborted) {
    try {
      const state = await readStatus()
      signal.throwIfAborted()
      failures = 0
      onConnection('')
      onState(state)
      if (terminal(state)) return state
    } catch (cause) {
      signal.throwIfAborted()
      if (cause instanceof TaskRequestError && cause.status >= 400 && cause.status < 500 && ![408, 429].includes(cause.status)) throw cause
      failures++
      onConnection('连接暂时中断，正在自动重连；后台任务不会因此取消')
    }
    await delay(failures ? Math.min(10000, 1500 * 2 ** Math.min(failures, 3)) : 1500, signal)
  }
  throw signal.reason || new DOMException('Aborted', 'AbortError')
}
