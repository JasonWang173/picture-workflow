import test from 'node:test'
import assert from 'node:assert/strict'
import { startURL, webURL, trustedSender, windowBounds } from '../src/policy.cjs'

const site = 'https://cwb.ainiankj.com'
test('defaults to the live site, permits only explicitly configured loopback servers', () => {
  assert.equal(startURL([], {}).origin, site)
  const local = 'http://localhost:8000'
  assert.equal(startURL([], { DESKTOP_START_URL: local }).origin, local)
  assert.equal(startURL(['--url=http://127.0.0.1:5173'], { DESKTOP_START_URL: local }).port, '5173')
  for (const address of ['file:///C:/example.html', 'https://cwb.ainiankj.com.invalid', 'https://example.org',
    'http://localhost', 'http://127.0.0.1.example.org:5173', 'http://cwb.ainiankj.com', 'https://test@cwb.ainiankj.com']) {
    assert.throws(() => startURL(['--url=' + address], {}))
  }
  for (const address of ['file:///C:/example.html', 'javascript:alert()', 'data:text/plain,hi', 'custom:action']) {
    assert.equal(webURL(address), undefined)
  }
})

test('only the current top frame of the bound window and exact origin can invoke IPC', () => {
  const frame = { url: site + '/#naming-tool' }
  const sender = { mainFrame: frame, isDestroyed: () => false }
  const event = { senderFrame: frame, sender }
  assert.equal(trustedSender(event, sender, site), true)
  assert.equal(trustedSender({ ...event, senderFrame: { ...frame } }, sender, site), false)
  assert.equal(trustedSender({ ...event, sender: { ...sender } }, sender, site), false)
  assert.equal(trustedSender(event, sender, 'http://localhost:5173'), false)
  for (const url of [site + ':8080', site + '.invalid', 'about:blank', 'file:///offline.html', 'blob:' + site + '/id']) {
    frame.url = url
    assert.equal(trustedSender(event, sender, site), false)
  }
})

test('restore a visible secondary screen or fall back to primary screen', () => {
  const first = { x: 0, y: 0, width: 1536, height: 816 }
  const other = { ...first, x: -1536 }
  const saved = { x: -1430, y: 50, width: 1310, height: 700 }
  assert.deepEqual(windowBounds(saved, [{ workArea: other }], first), saved)
  assert.deepEqual(windowBounds(saved, [{ workArea: first }], first), { width: 1440, height: 816 })
})
