import test from 'node:test'
import { chrome, runStudioBrowser } from './studio-browser.mjs'

test('desktop download appears only for a confirmed browser session with a valid release', {
  skip: !chrome && 'Set CHROME_BIN to test the desktop download link',
}, t => runStudioBrowser(t, exerciseDownload, [1440, 901, 621, 390], true))

async function exerciseDownload({ createElement, createRoot, flushSync, App, $, click, check, until, wait }) {
  const account = { username: 'longusernamefortoolbar', display_name: '测试', expires_at: Date.now() / 1000 + 86400 }
  const release = { available: true, version: '1.0.1', size: 121677667, downloadUrl: '/api/desktop/download' }
  const link = () => $('.topbar-right a.toolbar-button')
  let requests = 0, checks = 0, mode = 'available'
  window.fetch = async url => {
    const path = new URL(url, location.href).pathname
    if (path.startsWith('/api/auth/')) {
      checks++
      return Response.json({ account, remembered_accounts: [account] })
    }
    if (path === '/api/desktop/latest') {
      requests++
      if (mode === 'error') throw new TypeError('offline')
      if (mode === 'unavailable') return Response.json({ available: false })
      if (mode === 'invalid') return Response.json({ ...release, downloadUrl: 'https://example.org/' })
      return Response.json(release)
    }
    return Response.json({ templates: [], items: [], folders: [], total: 0, available: false })
  }

  const mount = () => {
    const root = createRoot($('#root'))
    flushSync(() => root.render(createElement(App)))
    return root
  }
  sessionStorage.removeItem('workbench-tab-confirmed-user')
  const root = mount()
  await until(() => $('.morning-account-btn'))
  check(!requests && !link(), 'a cookie alone must not fetch desktop releases')
  click($('.morning-account-btn'))
  await until(link)
  check(link().textContent.trim() === '下载桌面端' && link().getAttribute('href') === release.downloadUrl &&
    link().hasAttribute('download'), 'download should navigate directly to the authenticated endpoint')
  check(link().title.includes('Windows') && link().title.includes('v1.0.1') && link().title.includes('MB'), 'download details missing')
  const bounds = link().getBoundingClientRect()
  check(bounds.width > 0 && bounds.left >= 0 && bounds.right <= innerWidth &&
    $('.topbar').scrollWidth <= $('.topbar').clientWidth, 'toolbar overflow')
  const before = checks
  document.dispatchEvent(new Event('visibilitychange'))
  await until(() => checks > before)
  await wait()
  check(requests === 1 && link(), 'session revalidation must not refetch the release')
  root.unmount()

  for (mode of ['unavailable', 'error', 'invalid', 'desktop']) {
    if (mode === 'desktop') window.pictureWorkflowDesktop = { isDesktop: true, bridgeVersion: 1 }
    requests = 0
    const next = mount()
    await until(() => $('.account-entry'))
    await wait()
    check(requests === (mode === 'desktop' ? 0 : 1) && !link(), 'unexpected release check or link in ' + mode)
    next.unmount()
  }
}
