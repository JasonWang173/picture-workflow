import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { build } from 'rolldown'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const require = createRequire(import.meta.url)
async function loadSource(filename, jsx = false) {
  const result = await build({ input: fileURLToPath(new URL(`../src/${filename}`, import.meta.url)), write: false, platform: 'node', external: ['react', 'react/jsx-runtime'], output: { format: 'esm' } })
  let output = result.output.find((item) => item.type === 'chunk').code
  if (jsx) output = output.replaceAll('"react/jsx-runtime"', JSON.stringify(pathToFileURL(require.resolve('react/jsx-runtime')).href))
  return import(`data:text/javascript;base64,${Buffer.from(output).toString('base64')}`)
}
const { submitComposition, CompositionTask, uploadCompositionFile, groupCompositionFiles } = await loadSource('compositionRequest.ts')
const { ProcessingProgress } = await loadSource('ProcessingProgress.tsx', true)
const { composeBlocker, firstOutputFilename } = await loadSource('compositionGuidance.ts')

test('stopping a template adjusts only the render target, not upload bytes or processed count', () => {
  const batch = { done: 3, total: 15, status: 'processing', templateCount: 3, phase: 'composing',
    templateIndex: 1, templateName: 'first', stoppedCount: 4, stoppedTemplates: [2] }
  const render = submission => renderToStaticMarkup(createElement(ProcessingProgress, { submission, batch, templateOnly: false }))
  const uploading = render({ stage: 'uploading', loaded: 300, total: 600 })
  assert.match(uploading, /正在上传图片 50%/)
  assert.match(uploading, /合成总进度 3 \/ 11 张/)
  assert.match(render(null), /正在合成 3 \/ 11 张/)
  assert.match(render(null), /已停止 1 个模板，跳过 4 张/)
  assert.equal(batch.total, 15)
})

test('the composition button explains missing assets and temporary blockers independently of login', () => {
  const ready = { templateOnly: false, templateCount: 1, invalidTemplate: false, productCount: 1,
    usableProductCount: 1, checkingProducts: false, composing: false, libraryBusy: false, resultAction: '' }
  const empty = { ...ready, templateCount: 0, productCount: 0, usableProductCount: 0 }
  assert.equal(composeBlocker(ready), '')
  assert.match(composeBlocker(empty), /商品图和 1 张模板图/)
  assert.match(composeBlocker({ ...empty, templateCount: 1 }), /1 张商品图/)
  assert.match(composeBlocker({ ...ready, templateCount: 0 }), /1 张模板图/)
  assert.equal(composeBlocker({ ...empty, templateOnly: true, templateCount: 1 }), '')
  assert.doesNotMatch(composeBlocker({ ...empty, templateOnly: true }), /商品图/)
  assert.match(composeBlocker({ ...empty, checkingProducts: true }), /重复/)
  assert.match(composeBlocker({ ...ready, invalidTemplate: true }), /模板图/)
  assert.match(composeBlocker({ ...ready, usableProductCount: 0 }), /WebP/)
  assert.match(composeBlocker({ ...ready, libraryBusy: true }), /模板库/)
  assert.match(composeBlocker({ ...ready, resultAction: 'zip' }), /打包/)
  assert.match(composeBlocker({ ...ready, composing: true }), /当前任务/)
})

test('first filename example follows the server naming rules for guest and account batches', () => {
  const sample = (user, size, total, name) => firstOutputFilename('2026-11-24', user, size, total, name)
  assert.equal(sample(null, '1080x1920', 1, '香辣鱼:大份.png'), '20261124-001-香辣鱼_大份.jpg')
  assert.equal(sample(null, '1080x1920', 1000, '家常菜/干锅鸡腿 #2.webp'), '20261124-0001-干锅鸡腿 #2.jpg')
  assert.equal(sample(null, '1280x720', 3, null), '20261124-001-空白模板.jpg')
  assert.equal(sample(null, '1280x720', 1, '???.jpeg'), '20261124-001-美食.jpg')
  assert.equal(sample(null, '1280x720', 1, '🍚'.repeat(60) + '.png'), '20261124-001-' + '🍚'.repeat(56) + '.jpg')
  for (const [size, orientation] of [['1080x1920', '竖版'], ['1280x720', '横板'], ['96x96', '方版']]) {
    assert.equal(sample('zs', size, 1000, '菜.png'), `20261124-zs-${orientation}-（1）.jpg`)
  }
})

class FakeRequest {
  static current
  upload = {}
  status = 200
  response = { batch_id: '123456abcdef', total: 4, status_url: '/api/batches/123456abcdef/status' }
  constructor() { FakeRequest.current = this }
  open(method, url) { this.method = method; this.url = url }
  send(body) { this.body = body }
  abort() { this.aborted = true; this.onabort?.() }
}
globalThis.XMLHttpRequest = FakeRequest

test('upload bytes, waiting for server, then task response are distinct phases', async () => {
  const stages = []
  const promise = submitComposition(new FormData(), (progress) => stages.push(progress))
  const request = FakeRequest.current
  assert.equal(request.method, 'POST')
  assert.equal(request.url, '/api/compose-batch')
  assert.deepEqual(stages[0], { stage: 'uploading', loaded: 0, total: null })
  request.upload.onprogress({ loaded: 50, total: 100, lengthComputable: true })
  assert.deepEqual(stages.at(-1), { stage: 'uploading', loaded: 50, total: 100 })
  request.upload.onload()
  assert.deepEqual(stages.at(-1), { stage: 'preparing', loaded: 100, total: 100 })
  request.upload.onprogress({ loaded: 100, total: 100, lengthComputable: true })
  assert.equal(stages.at(-1).stage, 'preparing')
  request.onload()
  assert.equal((await promise).total, 4)
})

test('unknown transfer size stays unknown and does not invent a percentage', async () => {
  const stages = []
  const promise = submitComposition(new FormData(), (progress) => stages.push(progress))
  const request = FakeRequest.current
  request.upload.onprogress({ loaded: 100, total: 0, lengthComputable: false })
  assert.equal(stages.at(-1).total, null)
  request.onload()
  await promise
})

for (const event of ['onerror', 'onabort', 'ontimeout']) {
  test(`${event} terminates submission without stale progress updates`, async () => {
    const stages = []
    const promise = submitComposition(new FormData(), (progress) => stages.push(progress))
    const request = FakeRequest.current
    request[event]()
    await assert.rejects(promise)
    request.upload.onload()
    assert.equal(stages.length, 1)
  })
}

test('server validation errors and HTML error pages reject cleanly', async () => {
  for (const [status, response, message] of [[400, { detail: '图片格式不正确' }, /图片格式不正确/], [413, null, /HTTP 413/], [200, null, /有效的合成任务/]]) {
    const promise = submitComposition(new FormData(), () => {})
    Object.assign(FakeRequest.current, { status, response })
    FakeRequest.current.onload()
    await assert.rejects(promise, message)
  }
})

test('visible progress uses real transfer bytes and completed image counts', () => {
  const upload = renderToStaticMarkup(createElement(ProcessingProgress, { submission: { stage: 'uploading', loaded: 50, total: 100 }, batch: null, templateOnly: false }))
  assert.match(upload, /正在上传图片 50%/)
  assert.match(upload, /aria-valuenow="50"/)
  const preparing = renderToStaticMarkup(createElement(ProcessingProgress, { submission: { stage: 'preparing', loaded: 100, total: 100 }, batch: null, templateOnly: false }))
  assert.match(preparing, /服务器准备任务/)
  assert.doesNotMatch(preparing, /aria-valuenow/)
  const compose = renderToStaticMarkup(createElement(ProcessingProgress, { submission: null, batch: { done: 1, total: 4, status: 'processing' }, templateOnly: false }))
  assert.match(compose, /正在合成 1 \/ 4 张/)
  assert.match(compose, /aria-valuenow="25"/)
})

test('abort signal stops the upload and ignores a late task response', async () => {
  const controller = new AbortController()
  const stages = []
  const promise = submitComposition(new FormData(), (progress) => stages.push(progress), controller.signal)
  const request = FakeRequest.current
  controller.abort()
  await assert.rejects(promise, /取消/)
  assert.equal(request.aborted, true)
  request.onload()
  request.upload.onload()
  assert.equal(stages.length, 1)
})

test('cancelling during reservation never starts an upload and cancels the known batch', async (context) => {
  let resolveReserve
  const calls = []
  context.mock.method(globalThis, 'fetch', (url) => {
    calls.push(url)
    if (url.endsWith('/reserve')) return new Promise((resolve) => { resolveReserve = resolve })
    return Promise.resolve(Response.json({ status: 'cancelled' }))
  })
  const task = new CompositionTask(() => assert.fail('unexpected cancel error'))
  FakeRequest.current = null
  const starting = task.begin(new FormData(), () => {})
  task.cancel()
  resolveReserve(Response.json({ batch_id: '123456abcdef', total: 0, status_url: '/api/batches/123456abcdef/status' }))
  await starting
  assert.equal(FakeRequest.current, null)
  assert.deepEqual(calls, ['/api/batches/reserve', '/api/batches/123456abcdef/cancel'])
})

test('cancellation in server preparation aborts XHR and reports an unconfirmed cancel for retry', async (context) => {
  const errors = []
  const calls = []
  context.mock.method(globalThis, 'fetch', (url) => {
    calls.push(url)
    return Promise.resolve(url.endsWith('/reserve')
      ? Response.json({ batch_id: '123456abcdef', total: 0, status_url: '/api/batches/123456abcdef/status' })
      : new Response(null, { status: 503 }))
  })
  const task = new CompositionTask((error) => errors.push(error))
  const starting = task.begin(new FormData(), () => {})
  await new Promise((resolve) => setImmediate(resolve))
  FakeRequest.current.upload.onload()
  task.cancel()
  await starting
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(FakeRequest.current.aborted, true)
  assert.match(errors[0], /未确认/)
  task.cancel()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.filter((url) => url.endsWith('/cancel')).length, 2)
})

test('processing view exposes cancellation and prevents duplicate clicks while cancelling', () => {
  const props = { submission: null, batch: { done: 1, total: 4 }, templateOnly: false, onCancel: () => {} }
  assert.match(renderToStaticMarkup(createElement(ProcessingProgress, props)), />取消任务</)
  const cancelling = renderToStaticMarkup(createElement(ProcessingProgress, { ...props, cancelling: true }))
  assert.match(cancelling, /正在取消任务/)
  assert.match(cancelling, /disabled=""/)
})

test('preview-first phase retains exact total progress and explains automatic continuation', () => {
  const markup = renderToStaticMarkup(createElement(ProcessingProgress, {
    submission: null, batch: { done: 3, total: 15, phase: 'previews', templateIndex: 2, templateCount: 3 },
    templateOnly: false, onCancel: () => {},
  }))
  assert.match(markup, /正在合成 3 \/ 15 张/)
  assert.match(markup, /aria-valuenow="20"/)
  assert.match(markup, /优先合成每个模板的第一张/)
  assert.match(markup, /取消任务/)
  assert.doesNotMatch(markup, /正在处理第/)
})

test('incremental upload returns a pollable task before transferring the remaining images', async (context) => {
  const requests = []
  const calls = []
  class Upload extends FakeRequest {
    constructor() { super(); requests.push(this) }
  }
  context.mock.method(globalThis, 'XMLHttpRequest', Upload)
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options])
    return Response.json({ batch_id: '123456abcdef', status_url: '/api/batches/123456abcdef/status', total: 6 })
  })
  const form = new FormData()
  for (const [i, name] of ['p1.png', 'p2.png', 'p3.png'].entries()) form.append('products', new File([String(i).repeat(4)], name))
  for (const name of ['t1.png', 't2.png']) form.append('templates', new File(['5678'], name))
  form.set('mode', 'auto')
  form.set('template_modes', '["cutout","overlay"]')
  const progress = []
  const task = new CompositionTask(() => assert.fail('unexpected cancellation error'))
  const payload = await task.beginProgressive(form, value => progress.push(value))
  assert.equal(payload.total, 6)
  assert.equal(requests.length, 1)
  assert.match(requests[0].url, /files\/products\/1$/)
  const plan = JSON.parse(calls.find(([url]) => url.endsWith('upload-plan'))[1].body)
  assert.deepEqual(plan.templates.map(t => t.mode), ['cutout', 'overlay'])
  assert.deepEqual(progress.at(-1), { stage: 'uploading', loaded: 0, total: 20 })
  const tick = () => new Promise(resolve => setImmediate(resolve))
  requests[0].onload()
  await tick()
  assert.match(requests[1].url, /files\/templates\/1$/)
  requests[1].onload()
  await tick()
  assert.ok(calls.some(([url]) => url.endsWith('/start')))
  assert.match(requests[2].url, /files\/templates\/2$/)
  assert.match(requests[3].url, /file-groups\/products\?indices=2,3$/)
  assert.equal(await requests[3].body.text(), '11112222', 'concatenation preserves original bytes and input order')
  requests[2].upload.onprogress({ loaded: 2 })
  requests[3].upload.onprogress({ loaded: 1 })
  assert.equal(progress.at(-1).loaded, 11)
  requests[2].onload()
  assert.ok(!calls.some(([url]) => url.endsWith('/upload-complete')))
  requests[3].onload()
  await tick()
  assert.ok(calls.some(([url]) => url.endsWith('/upload-complete')))
  assert.equal(progress.at(-1), null)
  assert.ok(progress.some(p => p?.stage === 'preparing' && p.loaded === 20 && p.total === 20))
  assert.equal(requests.length, 4, 'remaining small files share a request and each input transfers once')
  task.dispose()
})

test('a failed upload aborts both transfer lanes and cancels the server task', async (context) => {
  const requests = [], calls = []
  class Upload extends FakeRequest { constructor() { super(); requests.push(this) } }
  context.mock.method(globalThis, 'XMLHttpRequest', Upload)
  context.mock.method(globalThis, 'fetch', async url => {
    calls.push(url)
    return Response.json({ batch_id: '123456abcdef', status_url: '/api/batches/123456abcdef/status', total: 4 })
  })
  const form = new FormData()
  for (const kind of ['products', 'templates']) for (const name of ['1.png', '2.png', '3.png']) form.append(kind, new File(['abc'], name))
  const task = new CompositionTask(() => assert.fail('cancel failed'))
  await task.beginProgressive(form, () => {})
  const tick = () => new Promise(resolve => setImmediate(resolve))
  requests[0].onload(); await tick()
  requests[1].onload(); await tick()
  assert.equal(requests.length, 4)
  assert.match(requests[3].url, /file-groups/)
  requests[2].onerror(); await tick()
  assert.match(task.uploadFailure, /网络中断/)
  assert.equal(requests[3].aborted, true)
  assert.ok(calls.some(url => url.endsWith('/cancel')))
  assert.ok(!calls.some(url => url.endsWith('/upload-complete')))
  task.dispose()
})

test('file upload ignores late progress after cancellation', async () => {
  const controller = new AbortController()
  const values = []
  const promise = uploadCompositionFile('/files/products/1', new File(['1234'], 'p.png'), n => values.push(n), controller.signal)
  const request = FakeRequest.current
  controller.abort()
  await assert.rejects(promise, /取消/)
  request.upload.onprogress({ loaded: 4 })
  request.onload()
  assert.deepEqual(values, [])
})

test('upload and composition progress are both visible while previews are being generated', () => {
  const html = renderToStaticMarkup(createElement(ProcessingProgress, {
    submission: { stage: 'uploading', loaded: 40, total: 100 },
    batch: { status: 'processing', done: 2, total: 30, templateCount: 3, phase: 'previews' }, templateOnly: false,
  }))
  assert.match(html, /正在上传图片 40%/)
  assert.match(html, /同时合成首张效果/)
  assert.match(html, /合成总进度 2 \/ 30 张/)
  assert.match(html, /aria-label="图片上传进度"/)
  assert.match(html, /aria-label="合成进度"/)
})

test('automatic groups bound request bytes and file counts without changing input references or indices', () => {
  const small = Array.from({ length: 100 }, (_, i) => new File([String(i)], `${i}.png`))
  const groups = groupCompositionFiles(small, 1)
  assert.deepEqual(groups.map(g => g.length), [32, 32, 32, 3])
  assert.deepEqual(groups.flat().map(item => item.index), Array.from({ length: 99 }, (_, i) => i + 2))
  assert.ok(groups.flat().every(item => item.file === small[item.index - 1]))
  const sizes = [4, 4, 1, 9, 1].map((mb, i) => new File([new Uint8Array(mb * 1024 * 1024)], `${i}.png`))
  assert.deepEqual(groupCompositionFiles(sizes).map(g => g.map(item => item.index)), [[1, 2], [3], [4], [5]])
  assert.deepEqual(groupCompositionFiles([]), [])
})

test('remaining compositions show total-image progress while uploads continue', () => {
  const html = renderToStaticMarkup(createElement(ProcessingProgress, {
    submission: { stage: 'uploading', loaded: 60, total: 100 },
    batch: { status: 'processing', done: 12, total: 30, templateCount: 3, phase: 'composing' }, templateOnly: false,
  }))
  assert.match(html, /同时合成图片 · 已处理 12 \/ 30 张/)
  assert.doesNotMatch(html, /已处理 12 \/ 3 个模板/)
  assert.match(html, /正在上传图片 60%/)
})
