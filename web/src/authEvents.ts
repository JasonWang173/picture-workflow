export type Account = { username: string; display_name: string; phone_masked?: string | null }
export type RememberedAccount = { username: string; display_name: string; expires_at: number }
export type Session = {
  account: Account | null
  remembered?: Account | null
  remembered_accounts?: RememberedAccount[]
  session_expires_at?: number | null
}
const confirmedKey = 'workbench-tab-confirmed-user'

export function getConfirmedTabUser(): string | null {
  try { return sessionStorage.getItem(confirmedKey) } catch { return null }
}

export function setConfirmedTabUser(username: string | null) {
  try {
    if (username) sessionStorage.setItem(confirmedKey, username)
    else sessionStorage.removeItem(confirmedKey)
  } catch { /* With storage blocked, confirmation lasts only until reload. */ }
}

export class ExpiredShortcut extends Error {
  accounts?: RememberedAccount[]
}
export const phonePattern = /^1[3-9]\d{9}$/
export const phoneError = '请输入有效的 11 位中国大陆手机号'
export const sessionChange = 'workbench-session-change'
export const expiredMessage = '登录已失效，请重新登录'
export const authExpired = 'workbench-auth-expired'

// Each mounted workspace owns its requests. A late 401 must not sign out a new user.
let workspace: AbortController | null | undefined
export function setWorkspaceActive(active: boolean) {
  workspace?.abort()
  workspace = active ? new AbortController() : null
}

export function notifyAuthExpired(message = expiredMessage) {
  window.dispatchEvent(new CustomEvent(authExpired, { detail: message }))
}

export async function apiFetch(input: RequestInfo | URL, init?: RequestInit) {
  const current = workspace
  if (current === null) throw new DOMException('请先登录账号', 'AbortError')
  const signal = init?.signal || (input instanceof Request ? input.signal : null)
  const response = await fetch(input, current ? {
    ...init, signal: signal ? AbortSignal.any([signal, current.signal]) : current.signal,
  } : init)
  if (response.status === 401 && current && current === workspace) notifyAuthExpired()
  return response
}

// Upload progress uses XHR, which does not go through fetch.
export function sendUpload(request: XMLHttpRequest, body: FormData | Blob) {
  const current = workspace
  if (current === null) throw new DOMException('请先登录账号', 'AbortError')
  if (current) {
    const abort = () => request.abort()
    current.signal.addEventListener('abort', abort, { once: true })
    request.addEventListener('loadend', () => {
      current.signal.removeEventListener('abort', abort)
      if (request.status === 401 && current === workspace) notifyAuthExpired()
    }, { once: true })
  }
  request.send(body)
}

export async function accountRequest(endpoint: string, payload?: object): Promise<Session> {
  const response = await fetch('/api/auth/' + endpoint, {
    signal: AbortSignal.timeout(15_000), cache: 'no-store',
    ...(payload && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
  })
  if (response.status === 401 && (endpoint === 'change-password' || endpoint === 'bind-phone')) notifyAuthExpired()
  const data = await response.json().catch(() => null)
  if (response.status === 401 && endpoint.startsWith('resume/')) {
    const error = new ExpiredShortcut(data?.detail || '此账号的快捷登录已失效，请使用密码登录')
    if (Array.isArray(data?.remembered_accounts)) error.accounts = data.remembered_accounts
    throw error
  }
  if (!response.ok || !data || typeof data !== 'object' || !('account' in data)) {
    throw new Error(typeof data?.detail === 'string' ? data.detail : '账号服务暂时无法连接，请重试')
  }
  return data
}

export function calendarDay(timestamp: number) {
  return new Date(timestamp + 8 * 3600_000).toISOString().slice(0, 10)
}
