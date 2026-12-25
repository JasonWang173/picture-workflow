import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { build } from 'rolldown'
import { chrome, runStudioBrowser } from './studio-browser.mjs'

const require = createRequire(import.meta.url)
const bundle = await build({
  input: fileURLToPath(new URL('../src/compositionArchiveStore.ts', import.meta.url)),
  write: false, platform: 'node', external: ['react'], output: { format: 'esm' },
})
const source = bundle.output.find((item) => item.type === 'chunk').code
  .replaceAll('"react"', JSON.stringify(pathToFileURL(require.resolve('react')).href))
const { getArchiveSnapshot, readCompositionArchive, updateArchiveRecords } =
  await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)

test('reopening uses the list cache and an in-flight refresh preserves newer changes', async (context) => {
  let now = Date.parse('2026-11-13T12:00:00Z')
  context.mock.method(Date, 'now', () => now)
  const active = { id: '1', section: 'history', saved_at: new Date(now).toISOString(), expires_at: new Date(now + 120_000).toISOString() }
  const expired = { ...active, id: 'expired', expires_at: new Date(now - 1).toISOString() }
  let resolveRead
  const fetch = context.mock.method(globalThis, 'fetch', () => new Promise((resolve) => { resolveRead = resolve }))

  const first = readCompositionArchive()
  assert.equal(readCompositionArchive(), first)
  resolveRead(Response.json({ items: [active, expired] }))
  await first
  assert.deepEqual(getArchiveSnapshot().items, [active])
  await readCompositionArchive()
  assert.equal(fetch.mock.callCount(), 1)

  now += 61_000
  const refresh = readCompositionArchive()
  assert.equal(getArchiveSnapshot().loading, true)
  assert.deepEqual(getArchiveSnapshot().items, [active])
  const moved = { ...active, section: 'trash' }
  const downloaded = { ...active, id: '2' }
  updateArchiveRecords([moved, downloaded])
  resolveRead(Response.json({ items: [active] }))
  await refresh
  assert.deepEqual(getArchiveSnapshot().items, [moved, downloaded])
  assert.equal(fetch.mock.callCount(), 2)

  const forced = readCompositionArchive(true)
  resolveRead(new Response(null, { status: 503 }))
  await forced
  assert.deepEqual(getArchiveSnapshot().items, [moved, downloaded])
  assert.ok(getArchiveSnapshot().error)
  now += 60_000
  const afterExpiry = readCompositionArchive()
  assert.deepEqual(getArchiveSnapshot().items, [])
  resolveRead(Response.json({ items: [] }))
  await afterExpiry
})

test('same legacy image IDs from different devices remain distinct in shared updates', async (context) => {
  const now = Date.now()
  const one = { id: 'same-id', archive_key: 'owner-one~same-id', section: 'history', saved_at: new Date(now).toISOString(), expires_at: new Date(now + 60000).toISOString() }
  const two = { ...one, archive_key: 'owner-two~same-id' }
  context.mock.method(globalThis, 'fetch', async () => Response.json({ items: [one, two] }))
  await readCompositionArchive(true)
  assert.equal(getArchiveSnapshot().items.length, 2)
  updateArchiveRecords([{ ...one, section: 'trash' }])
  assert.deepEqual(getArchiveSnapshot().items.map(item => [item.archive_key, item.section]), [[one.archive_key, 'trash'], [two.archive_key, 'history']])
})

test('naming drafts follow the account and archive actions respect per-item permissions on desktop and mobile', {
  skip: !chrome && 'Set CHROME_BIN to run the account workflow test',
}, t => runStudioBrowser(t, exerciseAccountTools, [1440, 390], true))

async function exerciseAccountTools({ createElement, createRoot, flushSync, App, $, all, click, button, check, until }) {
  // The two same-origin frames share sessionStorage. Each starts with a different account.
  const username = innerWidth > 960 ? 'zs' : 'ls'
  const account = { username, display_name: username }
  const date = '2026-12-24'
  const folder = { day: date, folder: date, count: 3 }
  const writes = []
  const records = [
    { id: 'mine', username, can_manage: true },
    { id: 'other', username: 'bob', can_manage: false },
    { id: 'legacy' },
  ].map(item => ({ ...item, archive_key: 'source~' + item.id, name: item.id + '.jpg', template_name: '模板',
    saved_at: new Date().toISOString(), expires_at: new Date(Date.now() + 86400000).toISOString() }))
  window.fetch = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url, location.href)
    if (pathname === '/api/auth/session') return Response.json({ account })
    if (pathname === '/api/composition-archive') {
      if (searchParams.get('view') === 'page') {
        const section = searchParams.get('section')
        return Response.json({ items: records.map(item => ({ ...item, section })), total: records.length })
      }
      return Response.json({ folders: [folder] })
    }
    if (pathname.startsWith('/api/composition-archive/') && init.method) {
      writes.push([init.method, pathname])
      return Response.json({ item: { ...records[0], section: init.method === 'DELETE' ? 'trash' : 'history' } })
    }
    return Response.json({ version: null, templates: [], logos: [], recipes: [], items: [], fonts: [], folders: [],
      total: 0, available: false, formats: ['PNG'], max_files: 10, max_file_bytes: 1e6, max_pixels: 3e7 })
  }
  window.confirm = () => true
  const root = createRoot($('#root'))
  flushSync(() => root.render(createElement(App)))
  await until(() => button('命名器'))
  click(button('命名器'))
  await until(() => $('.nm-rule'))
  click($('.nm-rule'))
  const fields = () => all('.nm-fields input')
  const fill = (index, text) => {
    const input = fields()[index]
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text)
    flushSync(() => input.dispatchEvent(new Event('input', { bubbles: true })))
  }
  check(fields()[1].value === username && fields()[1].placeholder === '例如 ' + username, 'creator prefill')
  fill(0, '茶')
  fill(1, '')
  click(button('清除本组'))
  check(fields()[1].value === username, 'clear fills an empty creator')
  fill(0, '茶')
  fill(1, 'ww')
  click(button('清除本组'))
  check(fields()[1].value === 'ww', 'clear keeps a manual creator')
  fill(0, '茶')
  fill(2, '123')
  const picker = $('.nm-drop input[type=file]')
  const transfer = new DataTransfer()
  transfer.items.add(new File(['sample'], 'clip.mp4'))
  picker.files = transfer.files
  flushSync(() => picker.dispatchEvent(new Event('change', { bubbles: true })))
  await until(() => !$('.nm-stage').disabled)
  check($('.nm-preview').textContent.includes('-AN-ww-'), 'manual creator in preview')
  click($('.nm-stage'))
  check(fields()[1].value === 'ww' && !fields()[0].value, 'next group creator')
  click(button('编辑', '.nm-group button'))
  click(button('取消编辑'))
  check(fields()[1].value === username && $('.nm-group').textContent.includes('ww'), 'cancel keeps original group')
  click(button('清空本次任务'))
  click($('.nm-rule'))
  check(fields()[1].value === username && !$('.nm-group'), 'new task creator')
  click($('.nm-close'))

  const openPage = async () => {
    await until(() => $('.archive-owner-card'))
    click($('.archive-owner-card'))
    click($('.archive-folder-card'))
    click($('.archive-folder-card'))
    await until(() => all('.archive-card').length === 3)
    return all('.archive-card')
  }
  click($('.archive-entry'))
  const history = await openPage()
  for (const card of history) {
    check(card.querySelector('.batch-image-button') && card.querySelector('.archive-download')?.href.endsWith('/image?download=true'),
      'everyone can preview and download')
  }
  check(!history[1].querySelector('.archive-trash') && history[2].querySelector('.archive-trash'), 'read-only and legacy history')
  click(history[0].querySelector('.archive-trash'))
  await until(() => writes.length === 1 && !$('.archive-trash')?.disabled)
  click(button('回收站', '.archive-tabs button'))
  const trash = await openPage()
  check(trash[1].querySelector('.batch-image-button') && !trash[1].querySelector('.archive-restore') &&
    trash[1].textContent.includes('仅创建账号可恢复') && trash[2].querySelector('.archive-restore'), 'read-only and legacy trash')
  click(trash[0].querySelector('.archive-restore'))
  await until(() => writes.length === 2)
  check(JSON.stringify(writes) === JSON.stringify([
    ['DELETE', '/api/composition-archive/source~mine'], ['POST', '/api/composition-archive/source~mine/restore'],
  ]), 'only own records can be changed')
  root.unmount()
}
