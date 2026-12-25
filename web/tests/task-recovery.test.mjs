import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { build } from 'rolldown'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const require = createRequire(import.meta.url)
async function load(filename) {
  const result = await build({ input: fileURLToPath(new URL(`../src/${filename}`, import.meta.url)), write: false, platform: 'node', external: ['react', 'react/jsx-runtime'], output: { format: 'esm' } })
  let code = result.output.find(item => item.type === 'chunk').code
  code = code.replaceAll('"react/jsx-runtime"', JSON.stringify(pathToFileURL(require.resolve('react/jsx-runtime')).href))
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
}
const recovery = await load('taskRecovery.ts')
const { ExportProgress } = await load('ExportProgress.tsx')
const { CompositionTask } = await load('compositionRequest.ts')
const memory = () => { const items = new Map(); return { getItem: k => items.get(k) || null, setItem: (k, v) => items.set(k, v), removeItem: k => items.delete(k), clear: () => items.clear() } }
globalThis.sessionStorage = memory()
globalThis.localStorage = memory()

test('different accounts on one browser never resume each other’s tasks or download tickets', () => {
  const task = { id: '123456abcdef', mode: 'overlay', size: '1080x1920', total: 9, finished: true }
  const job = { batch: task.id, ticket: 'b'.repeat(32) }
  recovery.saveRecentComposition(task, 'alice')
  recovery.saveRecentExport(job, 'alice')
  assert.equal(recovery.autoRestoreComposition('bob'), null)
  assert.equal(recovery.loadRecentExport('bob'), null)
  recovery.forgetRecentComposition(task.id, 'bob')
  recovery.forgetRecentExport(job.ticket, 'bob')
  assert.deepEqual(recovery.autoRestoreComposition('alice'), task)
  assert.deepEqual(recovery.loadRecentExport('alice'), job)
})

test('recent tasks survive reload, expire, and finished tasks do not replace the wall on a fresh visit', () => {
  const task = { id: '123456abcdef', mode: 'cutout', size: '1080x1920', total: 9 }
  recovery.saveRecentComposition(task)
  assert.deepEqual(recovery.autoRestoreComposition(), task)
  sessionStorage.clear()
  assert.deepEqual(recovery.autoRestoreComposition(), task)
  recovery.saveRecentComposition({ ...task, finished: true })
  assert.equal(recovery.autoRestoreComposition().finished, true)
  sessionStorage.clear()
  assert.equal(recovery.autoRestoreComposition(), null)
  assert.equal(recovery.loadRecentComposition().id, task.id)
  recovery.forgetRecentComposition('aaaaaaaaaaaa')
  assert.equal(recovery.loadRecentComposition().id, task.id)
  const originalNow = Date.now
  Date.now = () => originalNow() + 8 * 86400000
  try { assert.equal(recovery.loadRecentComposition(), null) } finally { Date.now = originalNow }
  recovery.forgetRecentComposition(task.id)
  assert.equal(recovery.loadRecentComposition(), null)
})

test('another tab keeps its own task and clearing an old task never removes the newer local record', () => {
  const first = { id: '111111111111', mode: 'auto', size: '1080x1920', total: 2 }
  recovery.saveRecentComposition(first)
  const oldTab = sessionStorage
  globalThis.sessionStorage = memory()
  const newer = { ...first, id: '222222222222' }
  recovery.saveRecentComposition(newer)
  globalThis.sessionStorage = oldTab
  assert.equal(recovery.loadRecentComposition().id, first.id)
  recovery.forgetRecentComposition(first.id)
  assert.equal(recovery.loadRecentComposition().id, newer.id)
  sessionStorage.clear(); localStorage.clear()
})

test('late completion of an older tab does not replace the newer task for fresh visits or extend expiry', () => {
  const originalNow = Date.now
  let now = originalNow()
  Date.now = () => now
  sessionStorage.clear(); localStorage.clear()
  try {
    const first = { id: '111111111111', mode: 'auto', size: '1080x1920', total: 2 }
    recovery.saveRecentComposition(first)
    const oldTab = sessionStorage
    now += 60000
    globalThis.sessionStorage = memory()
    const newer = { ...first, id: '222222222222' }
    recovery.saveRecentComposition(newer)
    globalThis.sessionStorage = oldTab
    now += 60000
    recovery.saveRecentComposition({ ...first, finished: true })
    assert.equal(recovery.loadRecentComposition().id, first.id)
    globalThis.sessionStorage = memory()
    assert.equal(recovery.loadRecentComposition().id, newer.id)
    globalThis.sessionStorage = oldTab
    now += 7 * 86400000 - 90000
    assert.equal(recovery.loadRecentComposition()?.id, newer.id)
    now += 60000
    assert.equal(recovery.loadRecentComposition(), null)
  } finally { Date.now = originalNow; sessionStorage.clear(); localStorage.clear() }
})

test('progress retries more than six connection failures without cancelling or inventing completed work', async () => {
  let requests = 0
  const states = [], messages = [], waits = []
  const final = await recovery.followTask(async () => {
    if (++requests <= 12) throw new TypeError('offline')
    return { status: requests === 13 ? 'processing' : 'done', done: requests === 13 ? 3 : 9 }
  }, state => state.status === 'done', value => states.push(value), message => messages.push(message),
  new AbortController().signal, async ms => waits.push(ms))
  assert.equal(requests, 14)
  assert.deepEqual(states.map(state => state.done), [3, 9])
  assert.equal(final.done, 9)
  assert.equal(messages.at(-1), '')
  assert.ok(waits.every(ms => ms <= 10000))
})

test('lost access stops polling and detaching rejects stale progress without a cancellation request', async () => {
  let attempts = 0
  await assert.rejects(recovery.followTask(async () => {
    attempts++; throw new recovery.TaskRequestError(404, 'expired')
  }, () => false, () => assert.fail('no progress'), () => {}, new AbortController().signal, async () => {}), /expired/)
  assert.equal(attempts, 1)
  const controller = new AbortController()
  let resolve
  const pending = recovery.followTask(() => new Promise(r => { resolve = r }), () => true,
    () => assert.fail('stale progress'), () => {}, controller.signal)
  controller.abort()
  resolve({ status: 'done' })
  await assert.rejects(pending, /abort/i)
})

test('export remembers a fixed ticket and uses real separate packing/archive counters', () => {
  const task = { batch: '123456abcdef', ticket: 'a'.repeat(32), ids: ['000000001', '000000003'], attempt: 'b'.repeat(32), retryOf: 'a'.repeat(32) }
  recovery.saveRecentExport(task)
  assert.deepEqual(recovery.loadRecentExport(), task)
  const show = state => renderToStaticMarkup(createElement(ExportProgress, { state, connection: '', onRetry() {}, onDownload() {} }))
  const state = { stage: 'packing', done: 2, total: 5, bytes_done: 25, bytes_total: 100 }
  assert.match(show(state), /aria-valuenow="25"/)
  assert.match(show(state), /2 \/ 5 张/)
  assert.match(show({ ...state, stage: 'archiving', done: 4 }), /aria-valuenow="80"/)
  assert.doesNotMatch(show({ ...state, stage: 'preparing' }), /aria-valuenow/)
  assert.match(show({ ...state, stage: 'failed', error: '磁盘空间不足' }), /重试导出/)
  recovery.forgetRecentExport(task.ticket)
  assert.equal(recovery.loadRecentExport(), null)
})

test('lost upload plan and final responses reconnect without repeating received files or starting twice', { timeout: 15000 }, async () => {
  const originalFetch = globalThis.fetch, originalXHR = globalThis.XMLHttpRequest
  const requests = [], uploads = [], dropped = new Set()
  let completed
  const finished = new Promise(resolve => { completed = resolve })
  const batch = { batch_id: '123456abcdef', total: 1, status_url: '/api/batches/123456abcdef/status' }
  globalThis.fetch = async url => {
    requests.push(url)
    if (url.endsWith('/status?summary=true')) return Response.json({ started: dropped.has('start'), upload_complete: dropped.has('upload-complete') })
    const action = url.split('/').at(-1)
    if (['upload-plan', 'start', 'upload-complete'].includes(action) && !dropped.has(action)) {
      dropped.add(action); throw new TypeError('response lost after server committed')
    }
    return Response.json(batch)
  }
  globalThis.XMLHttpRequest = class {
    upload = {}; status = 200; response = {}
    open(method, url) { this.url = url }
    abort() { this.onabort?.() }
    send() { uploads.push(this.url); queueMicrotask(() => this.onload()) }
  }
  const task = new CompositionTask(() => assert.fail('must not cancel on lost response'))
  try {
    const body = new FormData()
    body.append('products', new File(['p'], 'p.png'))
    body.append('templates', new File(['t'], 't.png'))
    assert.deepEqual(await task.beginProgressive(body, progress => { if (progress === null) completed() }), batch)
    await finished
    assert.equal(uploads.length, 2)
    assert.equal(requests.filter(url => url.endsWith('/upload-plan')).length, 2)
    assert.equal(requests.filter(url => url.endsWith('/start')).length, 1)
    assert.equal(requests.filter(url => url.endsWith('/upload-complete')).length, 1)
    assert.equal(requests.some(url => url.endsWith('/cancel')), false)
    assert.equal(task.uploadFailure, null)
  } finally { task.dispose(); globalThis.fetch = originalFetch; globalThis.XMLHttpRequest = originalXHR }
})

test('a conflicting upload plan fails promptly instead of retrying forever', async () => {
  const previous = globalThis.fetch, requests = []
  globalThis.fetch = async url => {
    requests.push(url)
    if (url.endsWith('/upload-plan')) return Response.json({ detail: '上传计划不同' }, { status: 409 })
    return Response.json({ batch_id: '123456abcdef', total: 1, status_url: '/api/batches/123456abcdef/status' })
  }
  const task = new CompositionTask(() => {})
  try {
    const body = new FormData()
    body.append('products', new File(['p'], 'p.png'))
    body.append('templates', new File(['t'], 't.png'))
    await assert.rejects(task.beginProgressive(body, () => {}), /上传计划不同/)
    assert.equal(requests.filter(url => url.endsWith('/upload-plan')).length, 1)
  } finally { task.dispose(); globalThis.fetch = previous }
})

test('a recovered composition can still be cancelled explicitly with its original task ID', async () => {
  const previous = globalThis.fetch
  const urls = []
  globalThis.fetch = async url => { urls.push(url); return new Response('{}') }
  try {
    const task = new CompositionTask(() => assert.fail('unexpected cancel failure'), { batch_id: '123456abcdef', total: 9, status_url: '/api/batches/123456abcdef/status' })
    task.cancel()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(urls, ['/api/batches/123456abcdef/cancel'])
    task.dispose()
    assert.equal(urls.length, 1)
  } finally { globalThis.fetch = previous }
})

test('a partially received upload group resumes only its missing original indices', async () => {
  const originalFetch = globalThis.fetch, originalXHR = globalThis.XMLHttpRequest
  const uploads = [], requests = [], stages = []
  let failed = false, completed
  const finished = new Promise(resolve => { completed = resolve })
  const batch = { batch_id: '123456abcdef', total: 4, status_url: '/api/batches/123456abcdef/status' }
  globalThis.fetch = async url => {
    requests.push(url)
    if (url.endsWith('/uploads')) return Response.json({ products: [1, 2, 3], templates: [1] })
    if (url.endsWith('/upload-complete')) { completed(); return Response.json({ complete: true }) }
    return Response.json(batch)
  }
  globalThis.XMLHttpRequest = class {
    upload = {}; status = 200; response = {}
    open(method, url) { this.url = url }
    abort() { this.onabort?.() }
    send(blob) {
      uploads.push({ url: this.url, size: blob.size })
      queueMicrotask(() => {
        if (this.url.includes('file-groups/products') && !failed) {
          failed = true; this.status = 0; this.onerror(); return
        }
        this.onload()
      })
    }
  }
  const task = new CompositionTask(() => assert.fail('must not cancel on network error'))
  try {
    const body = new FormData()
    for (let i = 1; i <= 4; i++) body.append('products', new File([String(i)], `${i}.png`))
    body.append('templates', new File(['t'], 't.png'))
    await task.beginProgressive(body, progress => stages.push(progress))
    await finished
    assert.deepEqual(uploads.map(item => item.url.split('/123456abcdef/')[1]), [
      'files/products/1', 'files/templates/1', 'file-groups/products?indices=2,3,4', 'files/products/4',
    ])
    assert.equal(uploads.at(-1).size, 1)
    assert.equal(requests.some(url => url.endsWith('/cancel')), false)
    assert.ok(stages.some(state => state?.message?.includes('自动重试')))
    assert.equal(stages.at(-1).loaded, 5)
  } finally { task.dispose(); globalThis.fetch = originalFetch; globalThis.XMLHttpRequest = originalXHR }
})
