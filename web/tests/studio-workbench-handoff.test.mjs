import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'rolldown'
import { chrome, runStudioBrowser } from './studio-browser.mjs'

const bundle = await build({
  input: fileURLToPath(new URL('../src/studioRequest.ts', import.meta.url)),
  platform: 'node', output: { format: 'esm' }, write: false,
})
const js = bundle.output.find(entry => entry.type === 'chunk').code
const { fetchStudioResultsAsFiles } = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'))

function item(index, patch = {}) {
  return {
    index, status: 'done', output_url: '/items/' + index, original_name: 'source-' + index + '.png',
    output_name: index + '.jpg', format: 'jpeg', output_bytes: 1, warnings: [], ...patch,
  }
}

test('bounded pulls preserve first selected order, bytes, extensions and progress despite out-of-order completion', async () => {
  const items = [item(1, { format: 'jpg', output_name: 'one.JPEG' }), item(2, { format: null, output_name: '二.WeBP' }),
    item(3, { output_name: null, format: 'png' }), item(4, { output_name: null, format: 'png' }), item(5), item(6)]
  const signal = new AbortController().signal
  const progress = []
  let active = 0, peak = 0
  const fetch = async (url, options) => {
    assert.equal(options.signal, signal)
    assert.equal(options.credentials, 'same-origin')
    const index = Number(url.split('/').pop())
    peak = Math.max(peak, ++active)
    await new Promise(resolve => setTimeout(resolve, index === 3 ? 25 : 1))
    active--
    return new Response(new Uint8Array([index]))
  }
  const { files, skipped } = await fetchStudioResultsAsFiles({ items }, [3, 1, 2, 4, 1, 6, 5], {
    signal, fetch, plannedName: row => row.index === 3 ? '排版.jpg' : undefined,
    onProgress: (...args) => progress.push(args),
  })
  assert.equal(peak, 4)
  assert.deepEqual(skipped, [])
  assert.ok(files.every(file => file instanceof File))
  assert.deepEqual(files.map(f => f.name), ['排版.png', 'one.jpg', '二.webp', 'source-4.png', '6.jpg', '5.jpg'])
  assert.deepEqual(files.slice(0, 3).map(f => f.type), ['image/png', 'image/jpeg', 'image/webp'])
  assert.deepEqual(await Promise.all(files.map(async file => (await file.bytes())[0])), [3, 1, 2, 4, 6, 5])
  assert.deepEqual(progress, Array.from({ length: 6 }, (_, i) => [i + 1, 6]))
  peak = 0
  await fetchStudioResultsAsFiles({ items }, [1, 2, 3], { signal, fetch, concurrency: 1 })
  assert.equal(peak, 1)
})

test('handoff skips unusable rows before fetching, distinguishes missing and unreadable files, never widens []', async () => {
  const items = [item(1, { status: 'failed' }), item(2, { output_url: null }),
    item(3, { target_kb: 1, output_bytes: 1000 }), item(4, { format: 'avif', output_name: 'x.avif' }),
    item(5), item(6), item(7), item(8), item(9)]
  const calls = []
  const fetch = async url => {
    calls.push(url)
    if (url.endsWith('5')) return new Response(null, { status: 404 })
    if (url.endsWith('6')) throw new TypeError('offline')
    if (url.endsWith('7')) return new Response(null)
    if (url.endsWith('8')) return new Response('x')
    return new Response(Uint8Array.of(42))
  }
  assert.deepEqual(await fetchStudioResultsAsFiles({ items }, [], { fetch }), { files: [], skipped: [] })
  const { files, skipped } = await fetchStudioResultsAsFiles({ items }, [5, 4, 3, 6, 2, 1, 7, 8, 9, 99, 99], { fetch })
  // Only page 6 has a transient network failure. Invalid content and 404s are final.
  assert.deepEqual(calls, [5, 6, 7, 8, 9, 6, 6].map(n => '/items/' + n))
  assert.deepEqual(files.map(f => f.name), ['9.jpg'])
  assert.deepEqual(skipped.map(s => s.index), [5, 4, 3, 6, 2, 1, 7, 8, 99])
  assert.deepEqual(skipped.map(s => s.reason), ['成品已过期或不存在', '格式不支持主页面合成', '体积超限',
    '网络异常，成品读取失败', '未完成', '未完成', '成品为空', '成品格式与记录不符', '未完成'])
})

test('abort before and during downloads never commits partial results or launches more requests', async () => {
  const controller = new AbortController()
  let calls = 0
  const options = {
    signal: controller.signal, concurrency: 2,
    fetch: async () => ++calls === 1 ? new Response(Uint8Array.of(1)) : new Promise(() => {}),
    onProgress: () => controller.abort(),
  }
  const pull = () => fetchStudioResultsAsFiles({ items: [item(1), item(2), item(3)] }, [1, 2, 3], options)
  await assert.rejects(pull, { name: 'AbortError' })
  await assert.rejects(pull, { name: 'AbortError' })
  assert.equal(calls, 2)
})

test('StudioExport keeps five choices usable and enforces queue capacity, busy state and permission isolation', {
  skip: !chrome && 'Set CHROME_BIN to run the Studio dialog test',
}, t => runStudioBrowser(t, exerciseChoices, [1440, 390], true))

async function exerciseChoices({ createElement, createRoot, flushSync, StudioExport, $, all, click, button, check, wait }) {
  let permissions = 0, started = 0
  const root = createRoot($('#root'))
  const file = new File(['x'], 'x.png')
  const handle = { kind: 'file', name: file.name, queryPermission: async () => { permissions++; return 'granted' },
    requestPermission: async () => { permissions++; return 'granted' } }
  const targets = [{ source: { file, handle }, targetName: file.name }]
  window.showDirectoryPicker = async () => { permissions++; throw new Error('unexpected picker') }
  let intent = 'zip'
  const workbench = { busy: false, productCount: 0, templateCount: 999, strategy: 'append',
    setStrategy(strategy) { workbench.strategy = strategy; render() } }
  const render = () => root.render(createElement(StudioExport, {
    intent, workbench, results: true, action: '保存', targets, count: 2, problem: '', disabled: false,
    start: async () => { started++ }, close() {}, select(value) { intent = value; render() },
  }))
  flushSync(render)
  const choices = all('.studio-export-choice')
  check(choices.length === 5, 'five export choices')
  for (const i of [1, 2, 3, 4, 3]) {
    click(choices[i])
    check(choices[i].getAttribute('aria-pressed') === 'true', 'select intent ' + i)
  }
  check(!$('.studio-handoff-strategy'), 'empty queues require no conflict choice')
  check(!$('.studio-keep-quality'), 'finished results cannot change the encoding')
  click(button('导出到商品图'))
  await wait()
  click(choices[4])
  const radios = () => all('.studio-handoff-strategy input')
  check(radios()[0].checked && button('导出到模板图').disabled && $('[role=alert]').textContent.includes('1000'), 'capacity guard')
  check(radios()[0].parentElement.textContent.includes('追加到现有 999 张后面') &&
    radios()[1].parentElement.textContent.includes('替换现有 999 张'), 'both choices show the destination size')
  click(radios()[1])
  check(!button('导出到模板图').disabled, 'replace fits')
  click(button('导出到模板图'))
  await wait()
  check(started === 2 && permissions === 0, 'no authorization or checks during handoff')
  workbench.busy = true
  flushSync(render)
  check(button('导出到模板图').disabled && $('[role=alert]').textContent.includes('正在执行合成'), 'composition guard')
  check($('.studio-export-modal').scrollWidth <= $('.studio-export-modal').clientWidth, 'no horizontal overflow')
  click(choices[0])
  check(choices[0].getAttribute('aria-pressed') === 'true' && $('.studio-access'), 'overwrite still available')
  root.unmount()
}

test('Studio handoff always keeps PNG masters, validates the submitted settings and rescues only oversized rows', {
  skip: !chrome && 'Set CHROME_BIN to run the editor test',
}, t => runStudioBrowser(t, exercisePngHandoff, [1440, 390]))

async function exercisePngHandoff({ createElement, createRoot, flushSync, TemplateStudio, $, all, click, button, check, until }) {
  const rgb = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAIklEQVR4nO3BAQ0AAADCoPdPbQ8HFAAAAAAAAAAAAAAA8G4wQAABiwCo9wAAAABJRU5ErkJggg=='), c => c.charCodeAt(0))
  const files = [1, 2, 3, 4].map(i => new File([rgb], i + '.png', { type: 'image/png' }))
  const requests = [], uploads = [], checks = [], retries = []
  let items, phase, release
  const snapshot = () => Response.json({ batch_id: '0123456789abcdef', expected_count: 4, total: 4, uploaded: 4,
    status: phase, succeeded: items.filter(i => i.status === 'done').length,
    failed: items.filter(i => i.status === 'failed').length, cancelled: 0, done: items.length, items })
  window.fetch = async (url, opts = {}) => {
    const path = new URL(url, location.href).pathname
    if (path.endsWith('/limits')) return Response.json({ formats: ['PNG'], max_files: 10,
      max_file_bytes: 1e6, max_batch_bytes: 1e7, max_pixels: 3e7 })
    if (path.endsWith('/preflight')) {
      const { compression } = JSON.parse(opts.body)
      checks.push(compression)
      return Response.json({ compression, missing: {}, unavailable: [],
        target_bytes: compression.enabled ? compression.target_kb * 1000 : null })
    }
    if (path.endsWith('/preview')) return new Response(files[0], { headers: {
      'X-Studio-Metadata': encodeURIComponent(JSON.stringify({ original_bytes: rgb.length, bytes: rgb.length,
        format: 'png', width: 64, height: 64, target_kb: 300 })),
    } })
    if (!path.includes('/batches')) return Response.json({ logos: [], fonts: [], recipes: [] })
    if (path.endsWith('/batches')) {
      requests.push(JSON.parse(opts.body).recipe.compression)
      items = []
      phase = 'uploading'
    } else if (opts.method === 'PUT') {
      uploads[Number(path.split('/').pop())] = JSON.parse(opts.body.get('override'))
    } else if (path.endsWith('/start')) {
      phase = 'processing'
      items = files.map((file, i) => ({ index: i + 1, original_name: file.name, original_bytes: file.size,
        output_name: file.name, format: i ? null : 'png', output_bytes: i ? null : file.size,
        output_url: '/api/studio/batches/0123456789abcdef/items/' + (i + 1) + '/output',
        status: i ? 'failed' : 'done', warnings: [], error: !i ? null : i === 2 ? '文件损坏' : '成品体积超限，PNG 已锁定尺寸' }))
    } else if (path.endsWith('/retry')) {
      const body = JSON.parse(opts.body)
      retries.push(body)
      items = items.map(item => body.indices.includes(item.index)
        ? { ...item, status: 'done', error: null, format: 'png', output_bytes: rgb.length } : item)
    } else if (phase === 'processing') {
      if (requests.length === 1) await new Promise(resolve => { release = resolve })
      phase = 'done'
    }
    return snapshot()
  }
  const root = createRoot($('#root'))
  flushSync(() => root.render(createElement(TemplateStudio, { open: true, onClose() {},
    onImportFromStudio() { throw new Error('failed batch must stay in review') } })))
  const list = new DataTransfer()
  for (const file of files) list.items.add(file)
  const input = $('.studio-shell input[type=file]')
  input.files = list.files
  flushSync(() => input.dispatchEvent(new Event('change', { bubbles: true })))
  await until(() => all('.studio-thumb').length === 4)
  const save = () => click($('.studio-topbar-right .studio-btn-primary'))
  const cancel = () => click(button('取消', '.studio-export-modal button'))
  const ready = async kind => {
    const modal = $('.studio-export-modal')
    await until(() => button('导出到' + kind) && !button('导出到' + kind).disabled)
    check(!modal.querySelector('.studio-keep-quality, .studio-summary-box, .studio-format, .studio-naming, .studio-review-first, .studio-png-suggestion, input[type="checkbox"]') &&
      !/保持高清母图|修改格式|输出命名|整批切换为 JPG|导出前先检查成品/.test(modal.textContent), 'no file options for ' + kind)
    check(!modal.querySelector('.studio-handoff-strategy') && $('.studio-check').textContent.trim() === '已就绪 · 共 4 张 · 高清直出',
      'empty destination needs only a ready line')
    check(fits('.studio-export-modal') && (innerWidth < 720 || modal.scrollHeight <= modal.clientHeight), 'compact dialog fits')
  }
  const summary = () => $('.studio-summary-box').textContent
  const submit = async label => {
    await until(() => button(label) && !button(label).disabled)
    click(button(label))
  }
  const cap = () => $('#studio-compression-limit')
  const setCap = value => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(cap(), value)
    flushSync(() => cap().dispatchEvent(new Event('input', { bubbles: true })))
  }
  const fits = selector => $(selector).scrollWidth <= $(selector).clientWidth
  click(button('仅当前图'))
  click(all('.studio-thumb')[1])
  setCap('220')
  save()
  await until(() => $('.studio-png-suggestion'))
  check(summary().includes('300 KB') && summary().includes('220 KB'), 'ZIP shows original limits')
  click(button('整批切换为 JPG'))
  await until(() => $('.studio-check strong') && !$('.studio-png-suggestion'))
  check($('.studio-format').value === 'jpeg' && checks.slice(-2).every(c => c.output_format === 'jpeg' && !c.preserve_format),
    'explicit JPG switch covers all even in single-image mode')
  cancel()
  click(button('撤销'))
  check($('.studio-format').value === 'original', 'one undo restores PNG')
  setCap('9')
  save()
  check(button('处理并下载 ZIP').disabled, 'invalid draft blocks normal output')
  click(button('导入商品图'))
  await ready('商品图')
  check(!$('.studio-export-modal .studio-warning-box'), 'invalid cap is ignored only for master handoff')
  click(button('下载 ZIP', '.studio-export-choice'))
  check(button('处理并下载 ZIP').disabled, 'invalid draft still blocks ZIP')
  cancel()
  setCap('220')
  save()
  await until(() => $('.studio-png-suggestion'))
  click(button('纯序号'))
  click($('.studio-review-first input'))
  click(button('导入模板图'))
  await ready('模板图')
  check(checks.slice(-2).every(c => !c.enabled), 'uncapped base and per-image preflight')
  click(button('下载 ZIP', '.studio-export-choice'))
  await until(() => $('.studio-png-suggestion'))
  check(summary().includes('300 KB') && summary().includes('220 KB') && $('.studio-format').value === 'original' &&
    button('纯序号').classList.contains('is-active') && $('.studio-review-first input').checked &&
    checks.slice(-2).every(c => c.enabled), 'ZIP keeps format, naming, caps, suggestion and review')
  await submit('开始处理并检查')
  await until(() => release && $('.studio-batch-head').textContent.includes('按压缩设置'))
  check(requests[0].enabled && requests[0].preserve_format && uploads[2].compression.target_kb === 220,
    'ZIP submission still uses the original limits')
  release()
  await until(() => $('.studio-overlimit-bar'))
  check(fits('.studio-batch-panel') && fits('.studio-overlimit-bar') && all('.studio-retry-unlimited').length === 2,
    'only two oversized rows and no overflow')
  click(button('不限体积重试'))
  await until(() => button('不限体积重做超限项 (1)'))
  check(retries[0].indices.join() === '2' && !retries[0].recipe.compression.enabled && !retries[0].overrides[2].compression.enabled,
    'single retry preserves other rows')
  click(button('不限体积重做超限项 (1)'))
  await until(() => !$('.studio-overlimit-bar') && !button('取消任务'))
  check(retries[1].indices.join() === '4' && !retries[1].recipe.compression.enabled, 'remaining oversized only')
  click(button('返回编辑'))
  check(cap().value === '220' && $('[aria-label="开启图片压缩"]').checked, 'original editor settings remain')
  for (const jpeg of [true, false]) {
    save()
    await until(() => $('.studio-png-suggestion'))
    check(summary().includes('300 KB') && summary().includes('220 KB'), 'ZIP limits retained')
    if ($('.studio-review-first input').checked) click($('.studio-review-first input'))
    await submit('处理并下载 ZIP')
    await until(() => $('.studio-overlimit-bar'))
    check(requests.at(-1).enabled && requests.at(-1).target_kb === 300 && uploads[2].compression.target_kb === 220,
      'ZIP respects editor and local settings')
    click(button(jpeg ? '改用 JPG 重做超限项 (2)' : '不限体积重做超限项 (2)'))
    await until(() => !$('.studio-overlimit-bar') && !button('取消任务'))
    const retry = retries.at(-1)
    check(retry.indices.join() === '2,4' && Object.keys(retry.overrides).join() === '2,4', 'only oversized failures submitted')
    for (const c of [retry.recipe.compression, retry.overrides[2].compression]) {
      check(jpeg ? c.output_format === 'jpeg' && c.preserve_format === false : !c.enabled, 'retry output patch')
    }
    check(retry.overrides[2].compression.target_kb === 220, 'individual limit retained')
    click(button('返回编辑'))
  }
  click(button('批量编辑'))
  click($('[aria-label="开启图片压缩"]'))
  save()
  click(button('导入商品图'))
  await ready('商品图')
  click(button('下载 ZIP', '.studio-export-choice'))
  await until(() => $('.studio-check strong'))
  check(!$('.studio-png-suggestion') && !checks.at(-1).enabled, 'unlimited ZIP does not recommend converting to JPG')
  cancel()
  click(button('仅当前图'))
  click($('[aria-label="开启图片压缩"]'))
  save()
  click(button('导入模板图'))
  await ready('模板图')
  check(!checks.at(-1).enabled, 'local-only limits are bypassed')
  cancel()
  root.unmount()

  // Only the batch ID survives reload. Do not replace its recipe with a fresh editor's defaults.
  items[1] = { ...items[1], status: 'failed', format: null, error: '成品体积超限，JPEG 已锁定尺寸' }
  const restored = createRoot($('#root'))
  flushSync(() => restored.render(createElement(TemplateStudio, { open: true, onClose() {} })))
  click($('[aria-label="最近任务"]'))
  await until(() => $('.studio-recent-row'))
  click($('.studio-recent-row'))
  await until(() => $('.studio-overlimit-bar'))
  check(!button('改用 JPG 重做超限项 (1)'), 'failed JPEG encoding must not suggest JPEG again')
  click(button('不限体积重做超限项 (1)'))
  await until(() => !$('.studio-overlimit-bar') && !button('取消任务'))
  const saved = retries.at(-1)
  check(saved.retry_output === 'unlimited' && !saved.recipe && !saved.overrides && saved.indices.join() === '2',
    'restored batch uses saved settings')
  restored.unmount()
}

test('real App and Studio retain edits, guard risky batches, deduplicate products and transfer selected templates only', {
  skip: !chrome && 'Set CHROME_BIN to run the workbench handoff test',
}, t => runStudioBrowser(t, exerciseHandoff, [1440], true))

async function exerciseHandoff({ createElement, createRoot, flushSync, App, $, all, click, button, check, until, wait }) {
  sessionStorage.setItem('workbench-tab-confirmed-user', 'zs')
  const inputs = []
  for (const color of ['red', 'blue']) {
    const c = document.createElement('canvas')
    c.width = c.height = 120
    const ctx = c.getContext('2d')
    ctx.fillStyle = color
    ctx.fillRect(0, 0, c.width, c.height)
    const blob = await new Promise(resolve => c.toBlob(resolve))
    inputs.push(new File([blob], color + '.png', { type: 'image/png' }))
  }
  let permission = 0, posts = 0, previews = 0, batch = 0, condition = 'ok'
  const fetched = [], submissions = [], overrides = []
  window.showDirectoryPicker = window.showOpenFilePicker = async () => { permission++; throw Error('unexpected picker') }
  window.fetch = async (url, options = {}) => {
    const path = new URL(url, location.href).pathname
    if (path.startsWith('/api/templates') && options.method && options.method !== 'GET') posts++
    if (path === '/api/auth/session') return Response.json({ account: { username: 'zs', display_name: 'zs' } })
    if (!path.startsWith('/api/studio/')) return Response.json({ templates: [], items: [], records: [] })
    if (path.endsWith('/limits')) return Response.json({ formats: ['PNG'], max_files: 10,
      max_file_bytes: 1e6, max_batch_bytes: 1e7, max_pixels: 3e7 })
    if (path.endsWith('/preflight')) {
      const { compression } = JSON.parse(options.body)
      return Response.json({ compression, missing: {}, unavailable: [],
        target_bytes: compression.enabled ? compression.target_kb * 1000 : null })
    }
    if (path.endsWith('/preview')) {
      previews++
      const file = options.body.get('image')
      return new Response(file, { headers: { 'X-Studio-Metadata': encodeURIComponent(JSON.stringify({
        format: 'png', width: 120, height: 120, original_bytes: file.size, bytes: file.size,
      })) } })
    }
    if (path.endsWith('/output')) {
      const index = Number(path.split('/').at(-2))
      fetched.push(index)
      if (condition === 'expired') return new Response(null, { status: 404 })
      if (condition === 'hold') return new Promise((_, reject) =>
        options.signal.addEventListener('abort', () => reject(new DOMException('abort', 'AbortError'))))
      return new Response(inputs[index - 1])
    }
    if (path.includes('/batches')) {
      if (path.endsWith('/batches')) {
        batch++
        submissions.push(JSON.parse(options.body))
      } else if (options.method === 'PUT') {
        overrides[Number(path.split('/').pop())] = JSON.parse(options.body.get('override'))
      }
      const done = path.endsWith('/start')
      const items = inputs.map((file, i) => ({
        index: i + 1, original_name: file.name, output_name: 'result-' + file.name,
        format: 'png', output_bytes: file.size, original_bytes: file.size,
        output_url: '/api/studio/batches/' + batch + '/items/' + (i + 1) + '/output',
        status: condition === 'failed' && i === 0 ? 'failed' : 'done',
        warnings: condition === 'risk' ? ['文字可能被裁切'] : [],
      }))
      const failed = condition === 'failed' ? 1 : 0
      return Response.json({ batch_id: String(batch), expected_count: 2, total: 2, uploaded: done ? 2 : 0,
        status: done ? 'done' : 'uploading', failed, cancelled: 0, succeeded: done ? 2 - failed : 0, items: done ? items : [] })
    }
    return Response.json({ fonts: [], default_font_id: '', logos: [], recipes: [] })
  }

  const root = createRoot($('#root'))
  flushSync(() => root.render(createElement(App)))
  await until(() => $('.workflow-option'))
  check(!$('.studio-shell'), 'lazy mount')
  click(all('.workflow-option').find(el => el.textContent.includes('模板替换')))
  const reopen = async () => { click($('.studio-entry')); await until(() => $('.studio-shell:not([hidden])')) }
  await reopen()
  const list = new DataTransfer()
  for (const file of inputs) list.items.add(file)
  const input = $('.studio-shell input[type=file]')
  input.files = list.files
  flushSync(() => input.dispatchEvent(new Event('change', { bubbles: true })))
  await until(() => all('.studio-thumb').length === 2)
  const submit = async text => {
    await until(() => button(text) && !button(text).disabled, 3500).catch(() => {
      throw new Error(text + ' ' + condition + ' ' + $('.studio-export-modal')?.innerText)
    })
    click(button(text))
  }
  const bar = () => $('.studio-handoff-bar strong')?.textContent || ''
  const auto = async kind => {
    click($('.studio-topbar-right .studio-btn-primary'))
    if (batch === 0) {
      click(button('纯序号'))
      click($('.studio-review-first input'))
      const format = $('.studio-format')
      format.value = 'jpeg'
      flushSync(() => format.dispatchEvent(new Event('change', { bubbles: true })))
    }
    check($('.studio-format').value === 'jpeg' && $('.studio-review-first input').checked &&
      button('纯序号').classList.contains('is-active'), 'editor file settings retained')
    click(button('导入' + kind))
    await submit('导出到' + kind)
    await until(() => button('导出成品') && !$('.studio-export-modal'))
    const { recipe, name_prefix, naming_mode, sequence_start } = submissions.at(-1)
    check(!recipe.compression.enabled && recipe.compression.output_format === 'original' &&
      recipe.compression.preserve_format && !name_prefix && naming_mode === 'original' && sequence_start === 1,
      'file export settings must not affect ' + kind)
    check(!overrides[2].compression.enabled && overrides[2].compression.target_kb === 220 &&
      overrides[2].compression.output_format === 'original', 'handoff also bypasses per-image output settings')
  }
  click(button('仅当前图'))
  click(all('.studio-thumb')[1])
  const cap = $('#studio-compression-limit')
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(cap, '220')
  flushSync(() => cap.dispatchEvent(new Event('input', { bubbles: true })))
  click(button('批量编辑'))
  await auto('商品图')
  await until(() => bar().includes('主页面共 2 张'))
  check(bar().includes('切回智能判断') && $('.studio-shell:not([hidden])'), 'automatic mode switch, stay in editor')
  check(fetched.join(',') === '1,2', 'download all results once')
  click(all('.studio-result-grid input')[1])
  const exportSelection = kind => { click(button('导出成品')); click(button('导入' + kind)) }
  exportSelection('商品图')
  click(button('导出到商品图'))
  await until(() => bar().includes('去重 1 张'))
  check(fetched.join(',') === '1,2,2', 'only selected image was fetched')
  exportSelection('商品图')
  click(all('.studio-handoff-strategy input')[1])
  click(button('取消', '.studio-export-modal button'))
  click(button('导出成品'))
  check($('.studio-handoff-strategy input').checked, 'opening the dialog resets replace')
  click(all('.studio-handoff-strategy input')[1])
  click(button('导出到商品图'))
  await until(() => bar().includes('已替换') && bar().includes('主页面共 1 张'))
  exportSelection('模板图')
  click(button('导出到模板图'))
  await until(() => bar().includes('模板图已追加'))
  click(button('返回主页面合成'))
  await until(() => $('.studio-shell[hidden]'))
  check($('.template-order strong').textContent === 'result-blue.png' && !$('.compose-button').disabled, 'selected template ready')
  check($('.workflow-option.is-selected').textContent.includes('智能判断'), 'mode applied to workbench')
  await reopen()
  check(all('.studio-result-grid input')[1].checked, 'results and selection survived')
  click(button('返回编辑'))
  const count = fetched.length
  for (const scenario of ['failed', 'risk']) {
    condition = scenario
    await auto('模板图')
    await wait()
    check(fetched.length === count && !bar(), 'automatic transfer paused on ' + condition)
    check($('.studio-batch-panel .studio-error-banner'), 'error banner visible inside batch panel on ' + condition)
    if (scenario === 'risk') {
      check(button('忽略提示，直接导入模板图'), 'one-click resume button shown when paused on risk')
    }
    click(button('返回编辑'))
  }
  condition = 'ok'
  await auto('模板图')
  await until(() => bar().includes('主页面共 2 张'))
  check(bar().includes('去重 1 张') && all('.template-order li').length === 2 && $('.studio-shell:not([hidden])'), 'automatic template append deduplicates identical template')
  click(button('返回主页面合成'))
  await until(() => $('.studio-shell[hidden]'))
  check(all('.template-order li').length === 2 && !$('.compose-button').disabled, 'all unique templates immediately available')
  await reopen()
  condition = 'hold'
  exportSelection('模板图')
  click(button('导出到模板图'))
  await until(() => button('取消导入'))
  check($('.studio-back-btn').disabled && $('.studio-handoff-bar progress').max === 2, 'progress and navigation lock during fetch')
  click(button('取消导入'))
  await until(() => !$('.studio-handoff-bar'))
  check(all('.template-order li').length === 2 && !$('.studio-error-banner'), 'abort does not mutate queue')
  condition = 'expired'
  exportSelection('模板图')
  click(all('.studio-handoff-strategy input')[1])
  click(button('导出到模板图'))
  await until(() => $('.studio-error-banner')?.textContent.includes('已过期'))
  check(all('.template-order li').length === 2, 'all expired does not replace templates')
  condition = 'ok'
  click(all('.studio-result-grid input')[0])
  exportSelection('模板图')
  click(all('.studio-handoff-strategy input')[1])
  click(button('导出到模板图'))
  await until(() => bar().includes('已替换'))
  check(all('.template-order li').length === 1 && $('.template-order strong').textContent === 'result-red.png', 'template replacement')
  click(button('返回编辑'))
  click(button('文字', '.studio-rail button'))
  click(button('添加文字'))
  const text = () => $('[aria-label="文字内容"]')
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
  set.call(text(), '保留编辑')
  flushSync(() => text().dispatchEvent(new Event('input', { bubbles: true })))
  const selected = () => $('.studio-view-controls span').textContent
  const current = selected()
  click($('.studio-topbar-right .studio-btn-primary'))
  await until(() => $('dialog[open]'))
  location.hash = ''
  await until(() => $('.studio-shell[hidden]') && !$('dialog[open]'))
  const prior = previews
  for (const key of ['z', 'y', 'ArrowRight', 'Escape']) {
    const event = new KeyboardEvent('keydown', { key, ctrlKey: key.length === 1, bubbles: true, cancelable: true })
    window.dispatchEvent(event)
    check(!event.defaultPrevented, 'hidden editor captured ' + key)
  }
  await new Promise(resolve => setTimeout(resolve, 600))
  check(previews === prior && document.body.style.overflow !== 'hidden', 'hidden editor suspends requests and scroll lock')
  await reopen()
  check(text().value === '保留编辑' && selected() === current && all('.studio-thumb').length === 2, 'hidden editor ignores shortcuts')
  check(!posts && !permission, 'no shared library writes or permission requests')
  root.unmount()
}
