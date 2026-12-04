import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'rolldown'
const result = await build({ input: fileURLToPath(new URL('../src/visiblePolling.ts', import.meta.url)), write: false, platform: 'node', output: { format: 'esm' } })
const source = result.output.find(item => item.type === 'chunk').code
const { startVisiblePolling, SYNC_INTERVAL_MS } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)

test('polls every ten seconds without overlap, aborts hidden/busy work, resumes on visibility/focus', async context => {
  const document = new EventTarget(), window = new EventTarget()
  document.hidden = false
  const originals = ['document', 'window'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  Object.defineProperty(globalThis, 'document', { configurable: true, value: document })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: window })
  context.after(() => { for (const [key, descriptor] of originals) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key] } })
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const calls = []
  let unblock, block = false
  const stop = startVisiblePolling(async signal => {
    calls.push(signal)
    if (block) await new Promise(resolve => { unblock = resolve; signal.addEventListener('abort', resolve, { once: true }) })
  })
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }
  await flush()
  assert.equal(SYNC_INTERVAL_MS, 10000)
  assert.equal(calls.length, 1)
  context.mock.timers.tick(9999)
  assert.equal(calls.length, 1)
  context.mock.timers.tick(1)
  await flush()
  assert.equal(calls.length, 2)
  block = true
  context.mock.timers.tick(10000)
  await flush()
  window.dispatchEvent(new Event('focus'))
  context.mock.timers.tick(30000)
  assert.equal(calls.length, 3)
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  await flush()
  assert.equal(calls[2].aborted, true)
  context.mock.timers.tick(60000)
  assert.equal(calls.length, 3)
  document.hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  await flush()
  assert.equal(calls.length, 4)
  unblock()
  await flush()
  block = false
  window.dispatchEvent(new Event('focus'))
  await flush()
  assert.equal(calls.length, 5)
  stop() // App cleanup when composition starts uses this same cancellation path.
  assert.equal(calls[4].aborted, true)
  context.mock.timers.tick(60000)
  window.dispatchEvent(new Event('focus'))
  assert.equal(calls.length, 5)
})
