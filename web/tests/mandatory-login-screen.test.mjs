import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'rolldown'
import { chrome, runStudioBrowser } from './studio-browser.mjs'

test('401 from an upload expires this session, while a late response cannot expire the next one', async t => {
  const bundle = await build({
    input: fileURLToPath(new URL('../src/authEvents.ts', import.meta.url)),
    platform: 'node', write: false, output: { format: 'esm' },
  })
  const code = bundle.output.find(item => item.type === 'chunk').code
  const auth = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
  const events = []
  globalThis.window = new EventTarget()
  t.after(() => { delete globalThis.window })
  window.addEventListener(auth.authExpired, event => events.push(event.detail))
  let release
  const network = t.mock.method(globalThis, 'fetch', () => new Promise(resolve => { release = resolve }))
  auth.setWorkspaceActive(true)
  const previous = auth.apiFetch('/api/templates')
  auth.setWorkspaceActive(false)
  assert.ok(network.mock.calls[0].arguments[1].signal.aborted)
  await assert.rejects(auth.apiFetch('/api/templates'), { name: 'AbortError' })
  assert.equal(network.mock.callCount(), 1)
  auth.setWorkspaceActive(true)
  release(new Response(null, { status: 401 }))
  await previous
  assert.deepEqual(events, [])
  const xhr = Object.assign(new EventTarget(), {
    status: 401, send() { this.dispatchEvent(new Event('loadend')) }, abort() { assert.fail('completed upload') },
  })
  auth.sendUpload(xhr, new FormData())
  assert.deepEqual(events, [auth.expiredMessage])
  auth.setWorkspaceActive(false)
  assert.throws(() => auth.sendUpload(xhr, new FormData()), { name: 'AbortError' })
})

test('mandatory login gates the real workbench, account controls and session changes on desktop and mobile', {
  skip: !chrome && 'Set CHROME_BIN to run the mandatory login test',
}, t => runStudioBrowser(t, exerciseLogin, [1440, 390], true))

async function exerciseLogin({ createElement, createRoot, flushSync, App, $, click, button, check, until, wait, rect }) {
  const accounts = [], business = [], unauthorized = []
  const signedOut = { account: null, remembered: null }
  const member = { username: 'alice', display_name: '小李' }
  const deadline = Math.floor(Date.now() / 1000) + 10 * 86400
  const signedIn = { account: member, remembered: member, session_expires_at: deadline }
  let session = signedOut, release, expired = false
  window.fetch = async (url, init = {}) => {
    const path = new URL(url, location.href).pathname
    if (path.startsWith('/api/auth/')) {
      const payload = init.body && JSON.parse(init.body)
      accounts.push({ path, payload })
      if (path.endsWith('/session')) {
        if (accounts.length === 1) await new Promise(resolve => { release = resolve })
      } else if (path.endsWith('/login') || path.endsWith('/register')) {
        if (payload.password === 'wrong') return Response.json({ detail: '账号或密码错误' }, { status: 401 })
        session = payload.remember_device ? signedIn : { ...signedIn, remembered: null }
      } else if (path.endsWith('/logout') || path.endsWith('/change-password')) {
        session = signedOut
      } else throw Error('unexpected account request ' + path)
      return Response.json(session)
    }
    business.push(path)
    if (!session.account) unauthorized.push(path)
    if (expired) return Response.json({ detail: '请先登录账号' }, { status: 401 })
    return Response.json({ templates: [], logos: [], recipes: [], items: [], fonts: [], folders: [], total: 0,
      version: null, available: false, formats: ['PNG'], max_files: 10, max_file_bytes: 1e6, max_pixels: 3e7 })
  }
  const fill = (name, value) => {
    const input = $('input[name="' + name + '"]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
    flushSync(() => input.dispatchEvent(new Event('input', { bubbles: true })))
  }
  const fits = () => check(document.documentElement.scrollWidth <= innerWidth && rect('.morning-card').left >= 0 &&
    rect('.morning-card').right <= innerWidth && $('.morning-card').scrollWidth <= $('.morning-card').clientWidth, 'horizontal overflow')
  const root = createRoot($('#root'))
  flushSync(() => root.render(createElement(App)))
  await until(() => release)
  check($('.morning-loading') && !$('.morning-card') && !$('.app-shell'), 'checking state flashes content')
  release()
  await until(() => $('.morning-card'))
  await wait()
  check(accounts.length === 1 && business.length === 0 && !$('.app-shell'), 'only one session probe on startup')
  check((rect('.morning-gallery').width > 0) === (innerWidth > 960), 'responsive poster')
  fits()
  check($('[role=switch]').checked, 'remember by default')
  click(button('新成员注册'))
  fill('username', 'AlIce')
  check($('.morning-suffix').textContent.includes('-alice') && $('.morning-valid').dataset.valid === 'true', 'username hint')
  check($('.morning-product').textContent.includes('-alice（1）') && $('.morning-id b').textContent === 'AL', 'live preview')
  fill('password', 'test')
  fill('confirm', 'different')
  check($('#confirm-hint').textContent.includes('不一致'), 'live mismatch')
  click($('.morning-submit'))
  check($('.morning-error') && $('#login-confirm').ariaInvalid === 'true' && accounts.length === 1, 'mismatch must stay local')
  fill('confirm', 'test')
  check($('#confirm-hint').textContent.includes('密码一致'), 'matching confirmation')
  fits()
  click(button('账号登录'))
  click($('[aria-label="显示密码"]'))
  check($('#login-password').type === 'text', 'reveal password')
  click($('[aria-label="隐藏密码"]'))
  fill('password', 'wrong')
  click($('.morning-submit'))
  await until(() => $('.morning-error')?.textContent === '账号或密码错误')
  check(!business.length && !$('.morning-notice'), 'invalid password does not expire a session')
  fill('password', 'right')
  flushSync(() => $('.morning-card').requestSubmit())
  await until(() => $('.account-entry') && business.includes('/api/templates'))
  const login = accounts.at(-1)
  check(login.path === '/api/auth/login' && login.payload.username === 'alice' && login.payload.remember_device === true, 'login request')
  check($('.compose-identity').textContent.includes('alice') && $('.account-entry').textContent.includes('alice'), 'account attribution')
  click($('.archive-entry'))
  await until(() => business.includes('/api/composition-archive'))
  click($('[aria-label="关闭合成空间站"]'))
  click($('.studio-entry'))
  await until(() => $('.studio-back-btn') && business.includes('/api/studio/logos'))
  click($('.studio-back-btn'))
  click($('.account-entry'))
  const day = new Date(deadline * 1000 + 8 * 3600_000).toISOString().slice(0, 10)
  check($('.account-details').textContent.includes(day) && $('.account-identity').textContent.includes('小李'), 'server deadline and display name')
  click(button('退出登录'))
  await until(() => $('.morning-card'))
  check(accounts.at(-1).path === '/api/auth/logout' && !$('.app-shell'), 'logout clears access')
  await wait()
  check(!unauthorized.length, 'business request after logout ' + unauthorized)
  click(button('新成员注册'))
  fill('username', 'alice')
  fill('password', 'new')
  fill('confirm', 'new')
  click($('[role=switch]'))
  check($('.morning-remember').textContent.includes('单次有效'), 'browser-only session')
  click($('.morning-submit'))
  await until(() => $('.account-entry'))
  check(accounts.at(-1).path === '/api/auth/register' && !accounts.at(-1).payload.remember_device, 'register and sign in')
  click($('.account-entry'))
  check($('.account-details').textContent.includes('本次会话有效'), 'opt out')
  click($('.account-secondary'))
  fill('current_password', 'new')
  fill('password', 'changed')
  fill('confirm', 'changed')
  click(button('确认修改密码'))
  await until(() => $('.morning-notice')?.textContent.includes('新密码'))
  check(accounts.at(-1).payload.username === 'alice' && accounts.at(-1).payload.current_password === 'new', 'verify current password')
  session = signedIn
  const broadcast = () => window.dispatchEvent(new StorageEvent('storage', { key: 'workbench-session-change' }))
  broadcast()
  await until(() => $('.account-entry'))
  session = signedOut
  broadcast()
  await until(() => $('.morning-card'))
  session = signedIn
  document.dispatchEvent(new Event('visibilitychange'))
  await until(() => $('.account-entry'))
  session = signedOut
  document.dispatchEvent(new Event('visibilitychange'))
  await until(() => $('.morning-card'))
  session = signedIn
  window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
  await until(() => $('.account-entry') && !$('[aria-label="刷新模板库"]')?.disabled)
  expired = true
  click($('[aria-label="刷新模板库"]'))
  await until(() => $('.morning-notice')?.textContent.includes('登录已失效'))
  check(!$('.app-shell') && !$('.account-entry'), '401 unmounts the workbench')
  fits()
  root.unmount()
  expired = false
  const restored = createRoot($('#root'))
  flushSync(() => restored.render(createElement(App)))
  check($('.morning-loading') && !$('.morning-card'), 'remembered sessions never flash the login form')
  await until(() => $('.account-entry'))
  check(!$('.morning-card') && !unauthorized.length, 'remembered session resumes without business requests while signed out')
  restored.unmount()
}
