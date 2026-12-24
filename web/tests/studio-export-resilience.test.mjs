import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'rolldown'
import { chrome, runStudioBrowser } from './studio-browser.mjs'

const { output } = await build({
  input: fileURLToPath(new URL('../src/studioRequest.ts', import.meta.url)),
  write: false, platform: 'node', output: { format: 'esm' },
})
const {
  createStudioBatch, startStudioBatch, uploadStudioBatchAsset, fetchStudioResultsAsFiles,
  runStreamingStudioBatch, pollStudioBatchUntilFinished,
} = await import('data:text/javascript;base64,' + Buffer.from(output[0].code).toString('base64'))

const file = new File(['png'], 'test.png', { type: 'image/png' })
const temporary = asset_key => ({ asset_key, source_type: 'temp', enabled: true })
const spec = {
  recipe: { watermarks: ['a', 'b', 'c', 'd', 'a'].map(temporary) },
  tempWatermarks: new Map(['a', 'b', 'c', 'd'].map(key => [key, file])),
  items: [{ file }], concurrency: 12,
}
const batch = { batch_id: 'x', status: 'uploading', items: [] }
const ok = () => Response.json({ ...batch, status: 'done' })
const failure = (status, after) => Response.json({ detail: 'test failure' }, {
  status, headers: after == null ? {} : { 'Retry-After': String(after) },
})

function fastTimers(t) {
  const waits = []
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    waits.push(ms)
    queueMicrotask(fn)
    return 0
  })
  return waits
}

test('create retries once, start twice, respects capped Retry-After and stops on validation errors', async t => {
  const waits = fastTimers(t)
  const replies = [502, 503, 'network', 429, 200, 504, 502, 503, 200]
  const send = t.mock.method(globalThis, 'fetch', async () => {
    const status = replies.shift()
    if (status === 'network') throw new TypeError('connection reset')
    return status === 200 ? ok() : failure(status, status === 429 ? 12 : undefined)
  })
  await assert.rejects(createStudioBatch(spec), { status: 503 })
  assert.equal(send.mock.callCount(), 2)
  assert.equal((await startStudioBatch('x')).status, 'done')
  assert.deepEqual(waits, [500, 500, 3000])
  await assert.rejects(startStudioBatch('x'), { status: 503 })
  assert.deepEqual(waits.slice(-2), [500, 1200])
  assert.deepEqual(replies, [200])
  for (const status of [400, 401, 403, 404, 409, 413, 422, 500]) {
    const before = send.mock.callCount()
    send.mock.mockImplementation(async () => failure(status))
    await assert.rejects(createStudioBatch(spec), { status })
    await assert.rejects(startStudioBatch('x'), { status })
    await assert.rejects(uploadStudioBatchAsset('x', 'asset', file), { status })
    await assert.rejects(pollStudioBatchUntilFinished('x', () => {}), { status })
    assert.equal(send.mock.callCount() - before, 4)
  }
})

test('asset uploads use at most two lanes and retry each key without duplicate progress or batches', async t => {
  const waits = fastTimers(t)
  const uploaded = [], progress = [], attempts = {}
  let active = 0, peak = 0, creations = 0, rendered = 0
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/batches')) return ++creations === 1 ? failure(503, .25) : Response.json(batch)
    if (url.endsWith('/assets')) {
      const key = options.body.get('asset_key')
      assert.equal(options.body.get('file').name, file.name)
      attempts[key] = (attempts[key] ?? 0) + 1
      peak = Math.max(peak, ++active)
      await new Promise(resolve => setImmediate(resolve))
      active--
      if (attempts[key] === 1) {
        if (key === 'd') throw new TypeError('offline')
        return failure({ a: 502, b: 503, c: 429 }[key])
      }
      return ok()
    }
    if (options.method === 'PUT') {
      assert.equal(active, 0)
      assert.equal(progress.length, 4)
      rendered++
    }
    return url.endsWith('/start') ? ok() : Response.json(batch)
  })
  const done = await runStreamingStudioBatch({
    ...spec, onAssetProgress: (...args) => progress.push(args), onUploadProgress: (...args) => uploaded.push(args),
  })
  assert.equal(done.status, 'done')
  assert.deepEqual(attempts, { a: 2, b: 2, c: 2, d: 2 })
  assert.deepEqual([peak, creations, rendered], [2, 2, 1])
  assert.deepEqual(progress, [[1, 4], [2, 4], [3, 4], [4, 4]])
  assert.deepEqual(uploaded, [[1, 1]])
  assert.deepEqual(waits, [250, 500, 500, 500, 500])
})

test('fatal asset failure aborts its sibling and cancels the unfinished batch exactly once', async t => {
  const calls = []
  let aborted = false
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push(url.split('/').pop())
    if (url.endsWith('/batches')) return Response.json(batch)
    if (url.endsWith('/cancel')) return Response.json({ ...batch, status: 'cancelled' })
    assert.ok(url.endsWith('/assets'))
    if (options.body.get('asset_key') === 'a') return failure(413)
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => {
      aborted = true
      reject(options.signal.reason)
    }, { once: true }))
  })
  await assert.rejects(runStreamingStudioBatch(spec), { status: 413 })
  assert.ok(aborted)
  assert.deepEqual(calls, ['batches', 'assets', 'assets', 'cancel'])
})

test('cancellation interrupts network backoff immediately and does not schedule a retry', async t => {
  const controller = new AbortController()
  const send = t.mock.method(globalThis, 'fetch', async () => failure(429, 120))
  const task = startStudioBatch('x', controller.signal)
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  await assert.rejects(task, { name: 'AbortError' })
  assert.equal(send.mock.callCount(), 1)
  await assert.rejects(uploadStudioBatchAsset('x', 'a', file, controller.signal), { name: 'AbortError' })
  assert.equal(send.mock.callCount(), 1)
})

test('handoff retries the failing page and interrupted blob only, validates bytes and MIME once', async t => {
  const waits = fastTimers(t)
  const items = [1, 2, 3, 4, 5, 6].map(index => ({
    index, output_name: index + '.png', output_bytes: 3, format: 'png', output_url: String(index), status: 'done',
  }))
  const calls = {}, progress = []
  const response = (data = 'png', type = 'image/png') => new Response(data, { headers: { 'Content-Type': type } })
  const result = await fetchStudioResultsAsFiles({ items }, [6, 1, 2, 3, 4, 5], {
    onProgress: (n, total) => progress.push([n, total]),
    fetch: async url => {
      const attempt = calls[url] = (calls[url] ?? 0) + 1
      if (url === '1' && attempt === 1) return failure(502)
      if (url === '1' && attempt === 2) return { ok: true, blob: async () => { throw new TypeError('lost body') } }
      if (url === '2') return failure(404)
      if (url === '3') return response('')
      if (url === '4') return response('truncated')
      if (url === '5') return response('png', 'image/jpeg')
      if (url === '6' && attempt === 1) throw new TypeError('offline')
      return response()
    },
  })
  assert.deepEqual(result.files.map(f => f.name), ['6.png', '1.png'])
  assert.equal(await result.files[1].text(), 'png')
  assert.deepEqual(calls, { 1: 3, 2: 1, 3: 1, 4: 1, 5: 1, 6: 2 })
  assert.deepEqual(waits, [500, 500, 1200])
  assert.deepEqual(result.skipped.map(s => s.reason),
    ['成品已过期或不存在', '成品为空', '成品大小与记录不符', '成品格式与记录不符'])
  assert.deepEqual(progress, items.map(item => [item.index, 6]))
})

test('Chrome retries only failed poster pages in place, preserving target, order and import strategy', {
  skip: !chrome && 'Set CHROME_BIN to run poster export recovery',
}, t => runStudioBrowser(t, exerciseRecovery, [1440, 390]))

async function exerciseRecovery({ createElement, createRoot, flushSync, TemplateStudio, $, all, button, click, check, until }) {
  const root = createRoot($('#root'))
  const el = selector => $('.poster-designer ' + selector)
  const press = name => click(button(name, '.poster-designer button'))
  const retry = () => all('.poster-notice button').find(b => b.textContent.includes('重试失败页'))
  const error = () => el('.poster-notice[role=alert]')
  const imports = [], retries = [], downloads = []
  let created = 0, assets = 0, uploads = 0, outputs = 0, polls = 0, starts = 0
  let failures = [2, 3], saved = [], repeat = false
  const totals = () => [created, assets, uploads, starts].join()
  const status = done => Response.json({
    batch_id: 'batch' + created, expected_count: 4, total: 4, uploaded: saved.length,
    status: done ? failures.length === 4 ? 'failed' : 'done' : 'uploading',
    failed: failures.length, succeeded: 4 - failures.length, cancelled: 0,
    items: done ? saved.map((file, i) => failures.includes(i + 1)
      ? { index: i + 1, status: 'failed', error: i === 1 ? 'A child process terminated abruptly, the process pool is not usable anymore' : '' }
      : { index: i + 1, status: 'done', format: 'png', output_name: file.name, output_bytes: file.size,
        output_url: '/api/studio/batches/batch' + created + '/items/' + (i + 1) + '/output' }) : [],
  })
  document.addEventListener('click', event => {
    if (event.target instanceof HTMLAnchorElement && event.target.download) {
      event.preventDefault()
      downloads.push(event.target.download)
    }
  })
  window.fetch = async (url, options = {}) => {
    const path = new URL(url, location.href).pathname
    if (path.endsWith('/limits')) return Response.json({ formats: ['PNG'], max_files: 10, max_pixels: 8e6,
      max_logo_bytes: 1e6, max_file_bytes: 1e6, max_batch_bytes: 1e7 })
    if (path.endsWith('/batches')) {
      created++
      saved = []
      return status(false)
    }
    if (path.endsWith('/assets')) { assets++; return Response.json({}) }
    if (path.endsWith('/output')) {
      outputs++
      return new Response(saved[Number(path.split('/').at(-2)) - 1])
    }
    if (path.endsWith('/download')) return new Response('zip', { headers: { 'Content-Type': 'application/zip' } })
    if (options.method === 'PUT') {
      uploads++
      saved[Number(path.split('/').at(-1)) - 1] = options.body.get('file')
      return Response.json({})
    }
    if (path.endsWith('/start')) { starts++; return status(true) }
    if (path.endsWith('/retry')) {
      retries.push([path, JSON.parse(options.body)])
      failures = repeat ? [3] : []
      return Response.json({ status: 'queued' })
    }
    if (path.includes('/batches/')) {
      if (retries.at(-1)?.[0] === path + '/retry') { polls++; return status(true) }
      return status(false)
    }
    return Response.json({ logos: [], fonts: [], recipes: [], default_font_id: '' })
  }
  flushSync(() => root.render(createElement(TemplateStudio, {
    open: true, onClose() {}, workbenchProductCount: 2,
    async onImportFromStudio(target, files, strategy) {
      imports.push({ target, files, strategy })
      return { target, added: files.length, total: files.length }
    },
  })))
  click(button('海报设计'))
  await until(() => el('.poster-canvas-frame canvas')?.clientWidth)
  click(el('.poster-colors button'))
  press('添加')
  const sticker = document.createElement('canvas')
  sticker.getContext('2d').fillRect(0, 0, 30, 30)
  const transfer = new DataTransfer()
  transfer.items.add(new File([await new Promise(resolve => sticker.toBlob(resolve))], 'mark.png', { type: 'image/png' }))
  const input = el('[aria-label=本地图片]')
  input.files = transfer.files
  flushSync(() => input.dispatchEvent(new Event('change', { bubbles: true })))
  await until(() => el('.poster-gallery-item') && !el('.poster-body').inert)
  for (let i = 0; i < 3; i++) click(el('[title=复制本页]'))
  const launch = async () => {
    press('导出到模板图')
    click(el('.poster-confirm'))
    await until(error)
  }
  await launch()
  check(totals() === '1,1,4,1' && !outputs && !imports.length, 'partial batch remains intact')
  check(error().textContent.includes('第 2 页') && error().textContent.includes('进程意外中断') &&
    !error().textContent.includes('process pool'), 'old node errors localized')
  repeat = true
  press('重试失败页 (2)')
  await until(() => retry()?.textContent.includes('(1)'))
  check(error().textContent.includes('第 3 页') && !outputs, 'remaining failed page localized')
  repeat = false
  press('重试失败页 (1)')
  await until(() => el('.poster-return'))
  check(totals() === '1,1,4,1' && polls === 2 && outputs === 4 && imports.length === 1, 'no redundant work')
  check(JSON.stringify(retries) === JSON.stringify([
    ['/api/studio/batches/batch1/retry', { indices: [2, 3] }],
    ['/api/studio/batches/batch1/retry', { indices: [3] }],
  ]), 'only failed pages resubmitted')
  check(imports[0].target === 'templates' && imports[0].strategy === 'append' &&
    imports[0].files.every((f, i) => f.name === saved[i].name && f.size === saved[i].size), 'ordered full import')
  check(el('.poster-return').textContent === '返回主页面合成', 'resume workbench')

  failures = [2]
  await launch()
  check(retry(), 'recovery available before edit')
  press('文字')
  press('添加文字')
  check(!retry(), 'page edits invalidate recovery')
  click(el('[title="撤销 (Ctrl+Z)"]'))
  check(!retry(), 'undo cannot revive recovery')
  await launch()
  click(el('[aria-label=关闭提示]'))
  check(!retry() && !error(), 'dismissed')
  await launch()
  const more = name => { click(el('.poster-export summary')); press(name) }
  more('导出到商品图')
  check(!retry(), 'target change invalidates recovery')
  click(all('[name=poster-merge]')[1])
  click(el('.poster-confirm'))
  await until(retry)
  const before = totals()
  click(retry())
  await until(() => el('.poster-return'))
  check(totals() === before && imports[1].target === 'products' && imports[1].strategy === 'replace', 'product replacement')
  failures = [2]
  more('下载全部 (ZIP)')
  await until(retry)
  const zip = totals()
  click(retry())
  await until(() => downloads.length && !el('.poster-body').inert)
  check(totals() === zip && downloads[0].endsWith('.zip') && imports.length === 2, 'ZIP after partial recovery')
  failures = [1, 2, 3, 4]
  await launch()
  check(!retry() && imports.length === 2, 'no misleading retry on total failure')
  root.unmount()
}
