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
  events.length = 0
  for (const endpoint of ['reset-password', 'bind-phone']) {
    const request = auth.accountRequest(endpoint, {})
    release(Response.json({ detail: '校验失败' }, { status: 401 }))
    await assert.rejects(request, { message: '校验失败' })
    assert.deepEqual(events, endpoint === 'bind-phone' ? [auth.expiredMessage] : [])
  }
  auth.setWorkspaceActive(false)
  assert.throws(() => auth.sendUpload(xhr, new FormData()), { name: 'AbortError' })
})

test('mandatory login gates the real workbench, account controls and session changes on desktop and mobile', {
  skip: !chrome && 'Set CHROME_BIN to run the mandatory login test',
}, t => runStudioBrowser(t, exerciseLogin, [1440, 390], true))

async function exerciseLogin({ createElement, createRoot, flushSync, App, $, all, click, button, check, until, wait, rect }) {
  if (innerWidth === 390) window.frameElement.height = '844'
  const key = 'workbench-tab-confirmed-user'
  const accounts = [], business = [], unauthorized = []
  const signedOut = { account: null, remembered: null, remembered_accounts: [] }
  const member = { username: 'alice', display_name: '小李', phone_masked: '138****5678' }
  const phone = '13812345678', replacement = '15900004321'
  const resetFailure = '账号或绑定手机号不正确，无法重置密码'
  const deadline = Math.floor(Date.now() / 1000) + 10 * 86400
  const alice = { username: 'alice', display_name: '小李', expires_at: deadline }
  const bob = { username: 'bob', display_name: '小波', expires_at: deadline + 100 }
  const signedIn = { account: member, remembered: member, remembered_accounts: [alice], session_expires_at: deadline }
  const reloading = sessionStorage.getItem('test-reloading') === 'yes'
  let session = reloading ? signedIn : signedOut, release, expired = false, stale = '', legacy = false
  window.fetch = async (url, init = {}) => {
    const path = new URL(url, location.href).pathname
    if (path.startsWith('/api/auth/')) {
      const payload = init.body && JSON.parse(init.body)
      accounts.push({ path, payload })
      if (path.endsWith('/session')) {
        if (!reloading && accounts.length === 1) await new Promise(resolve => { release = resolve })
      } else if (path.endsWith('/login') || path.endsWith('/register')) {
        if (payload.password === 'wrong') return Response.json({ detail: '账号或密码错误' }, { status: 401 })
        const account = legacy ? { ...member, phone_masked: null } : member
        session = payload.remember_device ? signedIn : { ...signedIn, account, remembered: null, remembered_accounts: [] }
      } else if (path.endsWith('/reset-password')) {
        if (payload.phone !== phone) return Response.json({ detail: resetFailure }, { status: 401 })
        session = signedOut
      } else if (path.endsWith('/bind-phone')) {
        if (payload.current_password !== 'right') return Response.json({ detail: '原密码不正确' }, { status: 400 })
        const account = { ...member, phone_masked: payload.phone === replacement ? '159****4321' : member.phone_masked }
        session = { ...session, account, remembered: session.remembered && account }
      } else if (path.endsWith('/logout') || path.endsWith('/forget-device')) {
        const user = path.endsWith('/logout') ? (payload.forget ? session.account.username : '') : payload.username
        const remaining = session.remembered_accounts.filter(a => a.username !== user)
        const keep = path.endsWith('/forget-device') && user !== session.account?.username
        session = { ...(keep ? session : signedOut), remembered_accounts: remaining }
      } else if (path.includes('/resume/')) {
        const user = decodeURIComponent(path.split('/').pop())
        const account = session.remembered_accounts.find(a => a.username === user)
        const rest = session.remembered_accounts.filter(a => a.username !== user)
        if (!account || stale === user) {
          session = { ...session, remembered_accounts: rest }
          return Response.json({ detail: '此账号的快捷登录已失效，请使用密码登录', remembered_accounts: rest }, { status: 401 })
        }
        await wait()
        session = { account, remembered: account, remembered_accounts: [account, ...rest], session_expires_at: account.expires_at }
      } else if (path.endsWith('/change-password')) {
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
  const capsLock = enabled => flushSync(() => $('#login-password').dispatchEvent(
    new KeyboardEvent('keyup', { bubbles: true, key: 'CapsLock', modifierCapsLock: enabled })))
  const fits = () => {
    const mode = $('.morning-card').dataset.mode
    check(document.documentElement.scrollWidth <= innerWidth && rect('.morning-card').left >= 0 &&
      rect('.morning-card').right <= innerWidth && $('.morning-card').scrollWidth <= $('.morning-card').clientWidth, mode + ' horizontal overflow')
    if (innerWidth === 1440) check(document.documentElement.scrollHeight <= innerHeight, mode + ' height ' + document.documentElement.scrollHeight)
    else check(innerHeight === 844 && all('.morning-input input').every(el => getComputedStyle(el).fontSize === '16px'), 'mobile dimensions')
  }
  let root = createRoot($('#root'))
  flushSync(() => root.render(createElement(App)))
  if (reloading) {
    check(performance.getEntriesByType('navigation')[0].type === 'reload', 'real tab reload')
    await until(() => $('.account-entry') && business.includes('/api/templates'))
    check(accounts.length === 1 && sessionStorage.getItem(key) === 'alice' && !$('.morning-card'), 'F5 preserves confirmed user')
    sessionStorage.removeItem('test-reloading')
    sessionStorage.removeItem(key)
    root.unmount()
    return
  }
  await until(() => release)
  check($('.morning-loading') && !$('.morning-card') && !$('.app-shell'), 'checking state flashes content')
  release()
  await until(() => $('.morning-card'))
  await wait()
  check(accounts.length === 1 && business.length === 0 && !$('.app-shell'), 'only one session probe on startup')
  check($('.morning-card').dataset.mode === 'login', 'no remembered account opens password form')
  check((rect('.morning-gallery').width > 0) === (innerWidth > 960), 'responsive poster')
  fits()
  check($('[role=switch]').checked, 'remember by default')
  click(button('新成员注册'))
  fill('username', 'AlIce')
  check($('.morning-suffix').textContent.includes('-alice') && $('.morning-valid').dataset.valid === 'true', 'username hint')
  check($('.morning-product').textContent.includes('-alice（1）') && $('.morning-id b').textContent === 'AL', 'live preview')
  const telephone = $('#login-phone')
  check(telephone.type === 'tel' && telephone.inputMode === 'numeric' && telephone.maxLength === 11 &&
    $('#phone-hint').textContent.includes('用于忘记密码时找回'), 'phone input and recovery hint')
  fill('password', 'test')
  fill('confirm', 'different')
  fill('phone', '12012345678')
  click($('.morning-submit'))
  check(telephone.ariaInvalid === 'true' && $('.morning-error').textContent.includes('手机号') && accounts.length === 1, 'registration phone validation')
  fill('phone', phone)
  check($('#login-phone + .morning-valid').dataset.valid === 'true', 'live phone validation')
  check($('#confirm-hint').textContent.includes('不一致'), 'live mismatch')
  click($('.morning-submit'))
  check($('.morning-error') && $('#login-confirm').ariaInvalid === 'true' && accounts.length === 1, 'mismatch must stay local')
  fill('confirm', 'test')
  check($('#confirm-hint').textContent.includes('密码一致'), 'matching confirmation')
  fits()
  click(button('账号登录'))
  check(telephone.disabled && !telephone.value && !$('#login-password').value, 'switching clears registration details')
  capsLock(true)
  check($('.morning-caps') && !button('忘记密码？'), 'caps lock replaces the recovery link')
  capsLock(false)
  check(!$('.morning-caps') && button('忘记密码？'), 'recovery link returns when caps lock is off')
  click($('[aria-label="显示密码"]'))
  check($('#login-password').type === 'text', 'reveal password')
  click($('[aria-label="隐藏密码"]'))
  fill('password', 'wrong')
  click($('.morning-submit'))
  await until(() => $('.morning-error')?.textContent === '账号或密码错误')
  check(!business.length && !$('.morning-notice'), 'invalid password does not expire a session')
  const loginCard = $('.morning-card')
  click(button('忘记密码？'))
  check($('.morning-card') === loginCard && $('#login-heading').textContent === '重置登录密码' &&
    $('#login-username').value === 'AlIce' && !$('#login-password').value &&
    $('[role=switch]').disabled && $('[role=switch]').closest('[inert]'), 'recovery in same card with username')
  click(button('← 返回账号登录'))
  check(button('忘记密码？') && $('#login-username').value === 'AlIce', 'back to sign in')
  click(button('忘记密码？'))
  const beforeReset = accounts.length
  capsLock(true)
  check($('.morning-caps')?.textContent === '大写锁定已开启', 'new password caps lock hint')
  capsLock(false)
  fill('phone', '138')
  fill('password', 'right')
  click($('[aria-label="显示新密码"]'))
  check($('#login-password').type === 'text', 'reveal new password')
  click($('[aria-label="隐藏新密码"]'))
  fill('confirm', 'other')
  click(button('确认重置密码'))
  check(telephone.ariaInvalid === 'true' && accounts.length === beforeReset, 'short phone must stay local')
  fill('phone', replacement)
  click(button('确认重置密码'))
  check($('#login-confirm').ariaInvalid === 'true' && accounts.length === beforeReset, 'new passwords must match')
  fill('confirm', 'right')
  check($('#confirm-hint').textContent.includes('密码一致'), 'matching new password')
  click(button('确认重置密码'))
  await until(() => $('.morning-error')?.textContent === resetFailure)
  check(button('确认重置密码') && !$('.morning-notice'), 'recovery 401 keeps form open')
  fits()
  fill('phone', phone)
  click(button('确认重置密码'))
  await until(() => $('.morning-notice')?.textContent === '密码已重置，请使用新密码登录' &&
    document.activeElement === $('#login-password'))
  const reset = accounts.at(-1)
  check(reset.path === '/api/auth/reset-password' && reset.payload.username === 'alice' && reset.payload.phone === phone &&
    reset.payload.new_password === 'right' && !('password' in reset.payload) && !('remember_device' in reset.payload), 'reset request')
  check(!business.length && button('忘记密码？') && $('#login-username').value === 'AlIce' &&
    !$('#login-password').value && !$('#login-confirm').value && !telephone.value, 'return to sign in with secrets cleared')
  fits()
  fill('password', 'right')
  flushSync(() => $('.morning-card').requestSubmit())
  await until(() => $('.account-entry') && business.includes('/api/templates'))
  const login = accounts.at(-1)
  check(login.path === '/api/auth/login' && login.payload.username === 'alice' && login.payload.remember_device === true &&
    !('phone' in login.payload), 'login request')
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
  check($('.account-details').textContent.includes('138****5678') && !$('.account-panel').textContent.includes(phone), 'masked phone')
  click($('[aria-label="更换手机号"]'))
  check($('.account-form input[name=username]').readOnly && $('.account-form input[name=username]').value === 'alice', 'read-only username')
  fill('current_password', 'wrong')
  fill('phone', '12')
  const beforeBind = accounts.length
  click(button('确认更换手机号'))
  check($('.account-error').textContent.includes('手机号') && accounts.length === beforeBind, 'invalid replacement stays local')
  fill('phone', replacement)
  click(button('确认更换手机号'))
  await until(() => $('.account-error')?.textContent === '原密码不正确')
  fill('current_password', 'right')
  click(button('确认更换手机号'))
  await until(() => $('.account-notice')?.textContent === '绑定手机号已更新')
  const bind = accounts.at(-1)
  check(bind.path === '/api/auth/bind-phone' && bind.payload.username === 'alice' && bind.payload.phone === replacement &&
    bind.payload.current_password === 'right', 'phone change request')
  check($('.account-details').textContent.includes('159****4321') && $('.account-details').textContent.includes(day) &&
    !$('.account-panel').textContent.includes(replacement) && !$('.account-panel input[name=phone]'), 'refreshed mask and same deadline')
  click(button('退出并清除本机记忆'))
  await until(() => $('.morning-card'))
  check(accounts.at(-1).path === '/api/auth/logout' && accounts.at(-1).payload.forget === true &&
    !$('.app-shell') && !sessionStorage.getItem(key), 'logout clears access')
  await wait()
  check(!unauthorized.length, 'business request after logout ' + unauthorized)
  click(button('新成员注册'))
  fill('username', 'alice')
  fill('phone', phone)
  fill('password', 'new')
  fill('confirm', 'new')
  click($('[role=switch]'))
  check($('.morning-remember').textContent.includes('单次有效'), 'browser-only session')
  click($('.morning-submit'))
  await until(() => $('.account-entry'))
  check(accounts.at(-1).path === '/api/auth/register' && !accounts.at(-1).payload.remember_device &&
    accounts.at(-1).payload.phone === phone, 'register with phone and sign in')
  click($('.account-entry'))
  check($('.account-details').textContent.includes('本次会话有效'), 'opt out')
  click($('.account-secondary'))
  fill('current_password', 'new')
  fill('password', 'changed')
  fill('confirm', 'changed')
  click(button('确认修改密码'))
  await until(() => $('.morning-notice')?.textContent.includes('新密码'))
  check(accounts.at(-1).payload.username === 'alice' && accounts.at(-1).payload.current_password === 'new', 'verify current password')
  session = { ...signedIn, account: { ...member, phone_masked: null }, remembered: null }
  const broadcast = () => window.dispatchEvent(new StorageEvent('storage', { key: 'workbench-session-change' }))
  legacy = true
  session.remembered_accounts = []
  const beforeLegacy = business.length
  broadcast()
  await wait()
  check($('.morning-card').dataset.mode === 'login' && !$('.morning-account-btn') && business.length === beforeLegacy,
    'an active session without a shortcut cannot enter this tab')
  fill('username', 'alice')
  fill('password', 'right')
  click($('[role=switch]'))
  click($('.morning-submit'))
  await until(() => $('.account-entry'))
  click($('.account-entry'))
  check($('.account-details').textContent.includes('未绑定（建议绑定以便找回密码）'), 'legacy account hint')
  click($('[aria-label="绑定手机号"]'))
  fill('current_password', 'right')
  fill('phone', phone)
  click(button('确认绑定手机号'))
  await until(() => $('.account-details')?.textContent.includes('138****5678'))
  check($('[aria-label="更换手机号"]') && $('.account-details').textContent.includes('本次会话有效'), 'bind a legacy account')
  click($('[aria-label="关闭账号窗口"]'))
  session = signedOut
  broadcast()
  await until(() => $('.morning-card'))
  session = signedIn
  document.dispatchEvent(new Event('visibilitychange'))
  await until(() => $('.morning-account-btn'))
  check(!$('.app-shell'), 'visibility refresh only updates chooser')
  click($('.morning-account-btn'))
  await until(() => $('.account-entry'))
  session = signedOut
  document.dispatchEvent(new Event('visibilitychange'))
  await until(() => $('.morning-card'))
  session = signedIn
  window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
  await until(() => $('.morning-account-btn'))
  click($('.morning-account-btn'))
  await until(() => $('.account-entry') && !$('[aria-label="刷新模板库"]')?.disabled)
  expired = true
  click($('[aria-label="刷新模板库"]'))
  await until(() => $('.morning-notice')?.textContent.includes('登录已失效'))
  check(!$('.app-shell') && !$('.account-entry'), '401 unmounts the workbench')
  fits()
  expired = false
  const newTab = async () => {
    root.unmount()
    sessionStorage.removeItem(key)
    const count = accounts.length, requests = business.length
    root = createRoot($('#root'))
    flushSync(() => root.render(createElement(App)))
    await until(() => $('.morning-card'))
    await wait()
    check(accounts.length === count + 1 && accounts.at(-1).path === '/api/auth/session' &&
      requests === business.length && !$('.app-shell'), 'new tab loads only the chooser, even with an active cookie')
  }
  session = { ...signedIn, remembered_accounts: [bob, alice] }
  await newTab()
  const rows = () => all('.morning-account-btn strong').map(el => el.textContent).join()
  check($('.morning-card').dataset.mode === 'choose' && rows() === 'bob,alice', 'ordered shortcuts')
  check($('.morning-id b').textContent === 'BO' && !$('.morning').textContent.includes('138****5678'), 'safe first preview')
  all('.morning-account-btn')[1].dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
  await until(() => $('.morning-id b').textContent === 'AL')
  check($('.morning-product').textContent.includes('-alice（1）') && $('.morning-id b').textContent === 'AL', 'hover preview')
  flushSync(() => $('.morning-account-btn').focus())
  check($('.morning-id b').textContent === 'BO', 'keyboard preview')
  click(button('使用其他账号登录'))
  fits()
  click(button('← 返回选择本机账号（2）'))
  click(button('新成员注册'))
  click($('.morning-submit'))
  await wait()
  fits()
  click(button('← 返回选择本机账号（2）'))
  const beforeSelect = business.length
  click($('.morning-account-btn'))
  check($('.morning-account-btn .morning-spinner') && all('.morning-card button').every(el => el.matches(':disabled')) &&
    beforeSelect === business.length, 'resuming locks the whole chooser')
  await until(() => $('.account-entry'))
  check(accounts.at(-1).path === '/api/auth/resume/bob' && JSON.stringify(accounts.at(-1).payload) === '{}' &&
    sessionStorage.getItem(key) === 'bob' && $('.account-entry').textContent.includes('bob'), 'explicit resume')
  click($('.account-entry'))
  click($('[aria-label="切换账号"]'))
  await until(() => rows() === 'bob,alice')
  check(accounts.at(-1).payload.forget === false && !sessionStorage.getItem(key), 'switch preserves both shortcuts')
  session = { ...signedIn, remembered_accounts: [alice, bob] }
  broadcast()
  await until(() => rows() === 'alice,bob')
  check(!$('.app-shell'), 'other tab login cannot select for this one')
  click($('.morning-account-btn'))
  await until(() => $('.account-entry'))
  session = { ...signedIn, account: bob, remembered: bob, remembered_accounts: [bob, alice] }
  broadcast()
  await until(() => $('.morning-notice')?.textContent.includes('当前浏览器已切换账号'))
  check(!$('.app-shell') && !sessionStorage.getItem(key), 'cross-tab account change drops the workspace')
  click($('.morning-account-btn'))
  await until(() => $('.account-entry'))
  click($('.account-entry'))
  click(button('退出并清除本机记忆'))
  await until(() => rows() === 'alice')
  check(accounts.at(-1).payload.forget === true && !sessionStorage.getItem(key), 'logout forgets only bob')
  session = { ...signedIn, remembered_accounts: [alice, bob, ...Array.from({ length: 10 }, (_, i) =>
    ({ ...bob, username: 'x'.repeat(31) + i }))] }
  broadcast()
  await until(() => all('.morning-account-btn').length === 12)
  check($('.morning-accounts').scrollHeight > $('.morning-accounts').clientHeight, 'long list scrolls inside card')
  fits()
  session = { ...signedIn, remembered_accounts: [alice, bob] }
  broadcast()
  await until(() => rows() === 'alice,bob')
  click($('[aria-label="移除账号 bob 的本机记忆"]'))
  await until(() => rows() === 'alice')
  check(accounts.at(-1).payload.username === 'bob' && $('.morning-notice').textContent.includes('已移除账号 bob') &&
    !$('.account-entry'), 'forget never selects the existing active session')
  click($('.morning-account-forget'))
  await until(() => $('.morning-card')?.dataset.mode === 'login')
  check(!$('.morning-account-btn'), 'last shortcut removed')
  session = { ...signedOut, remembered_accounts: [bob, alice] }
  broadcast()
  await until(() => rows() === 'bob,alice')
  stale = 'bob'
  click($('.morning-account-btn'))
  await until(() => $('.morning-error')?.textContent.includes('快捷登录已失效'))
  check($('#login-username').value === 'bob' && !$('#login-password').value, 'expired shortcut opens password sign-in')
  click(button('← 返回选择本机账号（1）'))
  check(rows() === 'alice' && !unauthorized.length, 'expired account removed')
  click($('.morning-account-btn'))
  await until(() => $('.account-entry'))
  sessionStorage.setItem('test-reloading', 'yes')
  // The shared harness checks its default frame height before calling exerciseLogin.
  if (innerWidth === 390) window.frameElement.height = '900'
  location.reload()
  await new Promise(() => {}) // The reloaded document reports its result to the harness.
}
