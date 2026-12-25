import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'rolldown'
import { chrome, runStudioBrowser } from './studio-browser.mjs'

async function load(name) {
  const result = await build({
    input: fileURLToPath(new URL('../src/' + name + '.ts', import.meta.url)),
    write: false, platform: 'node', output: { format: 'esm' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(result.output[0].code).toString('base64'))
}
const {
  POSTER_COLORS, POSTER_SIZE_PRESETS, createPosterPage, duplicatePosterPage, deletePosterPage,
  insertPosterPage, updatePosterPage, movePosterPage, createPosterHistory, buildPosterBatchSubmission,
  pageToStudioRecipe,
} = await load('posterDesigner')
const { createDefaultText, createDefaultWatermark, pushHistory, undoHistory, redoHistory, replaceHistoryPresent } =
  await load('studioRecipe')
const { renderStudioPreviewCanvas, hitTestCanvas } = await load('studioCanvas')

test('poster canvas accepts the eleven swatches and size presets, rejects invalid dimensions without mutation', () => {
  const p = createPosterPage()
  assert.deepEqual([p.width, p.height, p.background], [1080, 1920, '#FFFFFF'])
  assert.deepEqual(POSTER_COLORS.map(c => c.value), ['transparent', '#FFFFFF', '#000000', '#E62420', '#F59B42',
    '#EA7023', '#FCE83A', '#35C749', '#5EC6DF', '#346AF5', '#7B42E6'])
  for (const { value } of POSTER_COLORS) {
    assert.equal(updatePosterPage([p], p.id, { background: value })[0].background, value)
  }
  for (const { width, height } of [...POSTER_SIZE_PRESETS, { width: 64, height: 64 }, { width: 4000, height: 2000 }]) {
    const [next] = updatePosterPage([p], p.id, { width, height })
    assert.deepEqual([next.width, next.height], [width, height])
  }
  for (const [width, height] of [[63,64],[4097,100],[4000,2001],[80.5,500],[100,NaN]]) {
    assert.throws(() => updatePosterPage([p], p.id, { width, height }))
  }
  assert.equal(p.background, '#FFFFFF')
  assert.equal(p.width, 1080)
})

test('poster pages copy layers independently, move in both directions and keep a valid active page', () => {
  const a = createPosterPage({ background: 'transparent' })
  a.texts.push(createDefaultText())
  a.watermarks.push(createDefaultWatermark())
  const b = duplicatePosterPage(a)
  for (const group of ['texts', 'watermarks']) {
    assert.notEqual(a[group][0].id, b[group][0].id)
    b[group][0].opacity = 0
    assert.notEqual(a[group][0].opacity, 0)
  }
  assert.equal(b.background, 'transparent')
  const doc = insertPosterPage([a], a.id, b)
  assert.equal(doc.activeId, b.id)
  const moved = movePosterPage(doc.pages, b.id, -1)
  assert.deepEqual(moved, [b, a])
  assert.deepEqual(movePosterPage(moved, b.id, 1), [a, b])
  assert.equal(movePosterPage(moved, b.id, -1), moved)
  const last = deletePosterPage(moved, b.id, b.id)
  assert.deepEqual(last, { pages: [a], activeId: a.id })
  assert.deepEqual(deletePosterPage(last.pages, a.id, a.id), last)
})

test('poster export uses lossless sparse overlays, one original per visible asset and one blank per size and color', async t => {
  const operations = []
  const original = globalThis.document
  t.after(() => {
    if (original === undefined) delete globalThis.document
    else globalThis.document = original
  })
  globalThis.document = { createElement: () => ({
    getContext: () => ({ clearRect() { operations.push('clear') }, fillRect() { operations.push(this.fillStyle) } }),
    toBlob(cb, type) { assert.equal(type, 'image/png'); cb(new Blob(['blank'])) },
  }) }
  const a = createPosterPage({ background: 'transparent' })
  a.texts.push(createDefaultText({ id: 'txt', font_id: '', content: '新人立减' }))
  a.watermarks.push(createDefaultWatermark({ source_type: 'temp', asset_key: 'local', id: 'img' }),
    createDefaultWatermark({ id: 'mark', logo_id: 'public' }),
    createDefaultWatermark({ id: 'hidden', source_type: 'temp', asset_key: 'hidden', enabled: false }))
  const picture = new File(['original'], '贴纸.png')
  const files = new Map([['local', picture], ['unused', picture]])
  const data = await buildPosterBatchSubmission([a, duplicatePosterPage(a), createPosterPage()], files, 'cjk')
  assert.deepEqual(operations, ['clear', 'clear', '#FFFFFF'])
  assert.deepEqual(data.recipe.compression, { enabled: false, mode: 'target_kb', strategy: 'clarity',
    target_kb: 300, quality: 95, output_format: 'png', preserve_format: false })
  assert.equal(data.recipe.resize_crop.enabled, false)
  assert.deepEqual([data.recipe.texts, data.recipe.watermarks], [[], []])
  assert.deepEqual(data.items.map(row => row.file.name), ['海报设计-01.png', '海报设计-02.png', '海报设计-03.png'])
  assert.deepEqual([...data.tempWatermarks], [['local', picture]])
  const changes = data.items[0].override
  assert.equal(changes.texts.txt.content, '新人立减')
  assert.equal(changes.texts.txt.font_id, 'cjk')
  assert.equal(changes.watermarks.mark.logo_id, 'public')
  assert.equal(changes.watermarks.img.asset_key, 'local')
  for (const row of data.items) {
    assert.equal(row.file.type, 'image/png')
    for (const layer of [...Object.values(row.override.texts), ...Object.values(row.override.watermarks)]) {
      assert.equal(layer.added, true)
      assert.equal('id' in layer, false)
    }
  }
  await assert.rejects(buildPosterBatchSubmission([a], new Map()), /失效/)
  await assert.rejects(buildPosterBatchSubmission([{ ...a, texts: Array(25).fill(a.texts[0]) }], files), /24/)
  await assert.rejects(buildPosterBatchSubmission([{ ...a, watermarks: Array(17).fill(a.watermarks[0]) }], files), /16/)
  await assert.rejects(buildPosterBatchSubmission([a], files, '', AbortSignal.abort()), { name: 'AbortError' })
})

test('page history covers backgrounds, resizing, layers and copies, coalesces gestures and caps at 40', () => {
  let history = createPosterHistory()
  const initial = history.present
  const { activeId } = initial
  const update = (patch, merge = false) => {
    const pages = updatePosterPage(history.present.pages, activeId, patch)
    history = (merge ? replaceHistoryPresent : pushHistory)(history, { pages, activeId })
  }
  const text = createDefaultText()
  update({ background: 'transparent' })
  update({ width: 800 })
  update({ texts: [text] })
  update({ texts: [{ ...text, rotation: 10 }] })
  update({ texts: [{ ...text, rotation: 90 }] }, true)
  const { pages } = history.present
  history = pushHistory(history, insertPosterPage(pages, activeId, duplicatePosterPage(pages[0])))
  update({ texts: [] })
  assert.equal(history.past.length, 6)
  for (let i = 0; i < 6; i++) history = undoHistory(history)
  assert.deepEqual(history.present, initial)
  for (let i = 0; i < 6; i++) history = redoHistory(history)
  assert.equal(history.present.pages.length, 2)
  assert.equal(history.present.pages[0].texts.length, 0)
  assert.equal(history.present.pages[1].texts[0].rotation, 90)
  for (let i = 0; i < 50; i++) update({ height: 100 + i })
  assert.equal(history.past.length, 40)
})

test('blank canvas bypasses photo placement, keeps hit tests in full-resolution coordinates', () => {
  const draws = []
  const ctx = new Proxy({
    clearRect(...args) { draws.push(['clear', ...args]) },
    fillRect() { draws.push(this.fillStyle) },
    drawImage() { draws.push('image') },
  }, { get: (obj, key) => obj[key] ?? (() => {}) })
  const page = createPosterPage({ width: 800, height: 600, background: 'transparent' })
  page.watermarks.push(createDefaultWatermark({ id: 'mark', logo_id: 'test', anchor: 'center',
    offset_x_pct: 0, offset_y_pct: 0, scale_pct: 20, rotation: 20 }))
  const options = { canvas: { getContext: () => ctx }, blankCanvas: page, source: null,
    recipe: pageToStudioRecipe(page), maxRenderEdge: 200, fonts: [], defaultFontId: '',
    logoImages: new Map([['logo:test', { naturalWidth: 200, naturalHeight: 100 }]]) }
  const { placement, hitBoxes } = renderStudioPreviewCanvas(options)
  assert.equal(placement.mode, 'direct')
  assert.deepEqual(draws, [['clear', 0, 0, 800, 600], 'image'])
  assert.equal(hitTestCanvas(hitBoxes, 400, 300)?.id, 'mark')
  assert.equal(hitTestCanvas(hitBoxes, 1, 1), null)
  page.background = '#FCE83A'
  renderStudioPreviewCanvas(options)
  assert.equal(draws.at(-2), page.background)
})

test('poster editor in Chrome preserves alpha, layers, queues and shortcuts across modes and handoff', {
  skip: !chrome && 'Set CHROME_BIN to run the poster editor test',
}, t => runStudioBrowser(t, exercisePoster, [1440, 390], true))

async function exercisePoster({ createElement, createRoot, flushSync, App, $, all, button, click, check, until, wait }) {
  sessionStorage.setItem('workbench-tab-confirmed-user', 'zs')
  const root = createRoot($('#root'))
  const el = selector => $('.poster-designer ' + selector)
  const press = label => click(button(label, '.poster-designer button'))
  const mode = label => click(button(label, '.studio-mode-switch button'))
  const enter = async () => { click($('.studio-entry')); await until(() => $('.studio-shell:not([hidden])')) }
  const key = (key, ctrlKey = false) => {
    const event = new KeyboardEvent('keydown', { key, ctrlKey, bubbles: true, cancelable: true })
    flushSync(() => window.dispatchEvent(event))
    return event.defaultPrevented
  }
  function edit(input, value) {
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, value)
    flushSync(() => input.dispatchEvent(new Event('input', { bubbles: true })))
  }
  function upload(input, ...files) {
    const transfer = new DataTransfer()
    for (const file of files) transfer.items.add(file)
    input.files = transfer.files
    flushSync(() => input.dispatchEvent(new Event('change', { bubbles: true })))
  }
  const canvas = () => el('.poster-canvas-frame canvas')
  const alpha = (c, x = 0, y = 0) => c.getContext('2d').getImageData(x, y, 1, 1).data[3]
  async function fixture(name, color) {
    const c = document.createElement('canvas')
    c.width = c.height = 120
    const ctx = c.getContext('2d')
    ctx.fillStyle = color
    ctx.fillRect(20, 20, 80, 80)
    return new File([await new Promise(resolve => c.toBlob(resolve))], name, { type: 'image/png' })
  }
  const logo = await fixture('店标.png', '#FCE83A')
  const title = await fixture('领券.png', '#E62420')
  const second = await fixture('优惠.png', '#346AF5')
  const logoURL = URL.createObjectURL(logo)
  const downloads = [], batches = []
  let writes = 0, permissions = 0, previews = 0, hold = false, batch
  window.showDirectoryPicker = window.showOpenFilePicker = () => { permissions++; throw Error('unexpected picker') }
  document.addEventListener('click', e => {
    if (e.target instanceof HTMLAnchorElement && e.target.download) {
      e.preventDefault()
      downloads.push(e.target.download)
    }
  })
  window.fetch = async (url, options = {}) => {
    const path = new URL(url, location.href).pathname
    if (path.startsWith('/api/templates') && options.method && options.method !== 'GET') writes++
    if (path === '/api/auth/session') return Response.json({ account: { username: 'zs', display_name: 'zs' } })
    if (!path.startsWith('/api/studio/')) return Response.json({ templates: [], items: [], records: [] })
    if (path.endsWith('/limits')) return Response.json({ formats: ['PNG'], max_files: 10, max_logo_bytes: 1e6,
      max_file_bytes: 1e6, max_batch_bytes: 1e7, max_pixels: 3e7 })
    if (path.endsWith('/logos') && options.method === 'POST') {
      return Response.json({ id: 'shop', name: options.body.get('name'), file_url: logoURL })
    }
    if (path.endsWith('/preview')) { previews++; return new Response(null, { status: 422 }) }
    if (path.endsWith('/output')) {
      if (hold) return new Promise((_, reject) => options.signal.addEventListener('abort',
        () => reject(new DOMException('cancel', 'AbortError')), { once: true }))
      return new Response(batch.items[Number(path.split('/').at(-2)) - 1].png)
    }
    if (path.endsWith('/download')) return new Response('zip', { headers: { 'Content-Type': 'application/zip' } })
    if (path.includes('/batches')) {
      if (path.endsWith('/batches')) {
        batch = { ...JSON.parse(options.body), items: [], assets: [] }
        batches.push(batch)
      } else if (path.endsWith('/assets')) {
        batch.assets.push(options.body.get('file').name)
      } else if (options.method === 'PUT') {
        const file = options.body.get('file')
        const override = JSON.parse(options.body.get('override') || '{}')
        // Only the transport is stubbed. Inspect the actual PNG sent by the editor,
        // then return a real RGBA PNG with a distinguishable nontransparent pixel.
        const bmp = await createImageBitmap(file)
        const c = document.createElement('canvas')
        c.width = bmp.width
        c.height = bmp.height
        const ctx = c.getContext('2d')
        ctx.drawImage(bmp, 0, 0)
        bmp.close()
        const background = alpha(c)
        ctx.fillStyle = '#346AF5'
        ctx.fillRect(50, 50, 100, 100)
        const png = await new Promise(resolve => c.toBlob(resolve))
        batch.items[Number(path.split('/').at(-1)) - 1] = { file, override, background, png }
      }
      const n = batch.expected_count, done = path.endsWith('/start')
      return Response.json({ batch_id: String(batches.length), expected_count: n, total: n, uploaded: done ? n : 0,
        status: done ? 'done' : 'uploading', failed: 0, cancelled: 0, succeeded: done ? n : 0,
        items: done ? batch.items.map(({ file, png }, i) => ({
          index: i + 1, original_name: file.name, output_name: file.name, status: 'done', format: 'png',
          output_bytes: png.size, warnings: [], output_url: '/api/studio/batches/1/items/' + (i + 1) + '/output',
        })) : [] })
    }
    return Response.json({ logos: [], recipes: [], fonts: [], default_font_id: '' })
  }

  flushSync(() => root.render(createElement(App)))
  await until(() => $('.workflow-option'))
  click(all('.workflow-option').find(b => b.textContent.includes('模板替换')))
  await enter()
  check(!$('.poster-designer') && button('图片批处理').ariaPressed === 'true', 'default mode')
  upload($('.studio-batch-workspace input[type=file]'), title)
  await until(() => $('.studio-thumb'))
  mode('海报设计')
  await until(() => canvas()?.clientWidth > 0)
  const prior = previews
  check($('.studio-batch-workspace').hidden && alpha(canvas()) === 255, 'white page')
  check(all('.poster-dimensions input').map(input => input.value).join() === '1080,1920', 'initial size')
  check(all('.poster-colors button').length === 11 && el('[title="删除当前页"]').disabled, 'palette and last-page guard')
  for (const element of [$('.poster-designer'), $('.poster-top'), $('.poster-body'), $('.poster-viewport')]) {
    check(element.scrollWidth <= element.clientWidth + 1, 'overflow in ' + element.className)
  }
  const width = el('.poster-dimensions input')
  width.focus()
  edit(width, '5000')
  flushSync(() => width.blur())
  check(el('.poster-error') && el('.poster-zoom').textContent.includes('1080'), 'invalid size kept original canvas')
  click(el('.poster-presets button'))
  click(el('.poster-colors button'))
  check(el('.poster-canvas-frame.is-transparent') && alpha(canvas()) === 0, 'transparent background')
  check(key('z', true) && alpha(canvas()) === 255 && key('y', true) && alpha(canvas()) === 0, 'canvas shortcuts')

  press('水印')
  upload(el('[aria-label=保存水印]'), logo)
  await until(() => el('.poster-gallery img') && el('.studio-text-selection') && !el('.poster-body').inert)
  click(el('[title=左上]'))
  press('添加')
  upload(el('[aria-label=本地图片]'), new File(['x'], 'bad.svg', { type: 'image/svg+xml' }))
  await until(() => el('[role=alert]')?.textContent.includes('PNG'))
  check(!el('.poster-gallery img'), 'invalid file did not add a sticker')
  upload(el('[aria-label=本地图片]'), title, second)
  await until(() => all('.poster-gallery img').length === 2 && !el('.poster-body').inert)
  check(key('Delete'), 'delete selected sticker')
  press('文字')
  press('添加文字')
  edit(el('textarea'), '满28减13')
  press('图层')
  click(el('[title=锁定图层]'))
  check(!key('Delete') && all('.poster-designer .studio-stack-row').length === 3, 'locked layer protected')
  click(el('[title=解锁图层]'))
  click(el('[title=复制本页]'))
  await until(() => all('.poster-thumb canvas.poster-checker').length === 2)
  const thumbs = () => all('.poster-thumb canvas').map(c => c.toDataURL())
  check(thumbs()[0] === thumbs()[1] && alpha(canvas(), canvas().width / 2, canvas().height / 2) > 0, 'copy preview')
  press('图层')
  click(el('.studio-stack-row [title="图片 2"]'))
  edit(el('input[aria-label=旋转]'), '26')
  upload(el('[aria-label=替换图层图片]'), second)
  await until(() => !el('.poster-body').inert && el('input[aria-label=旋转]')?.value === '26')
  press('文字')
  click(el('.poster-text-row'))
  edit(el('textarea'), '免费领券')
  press('页面')
  check(thumbs()[0] !== thumbs()[1], 'live thumbnails')
  for (const [i, title] of ['满28减13', '免费领券'].entries()) {
    click(all('.poster-thumb')[i])
    press('文字')
    click(el('.poster-text-row'))
    check(el('textarea').value === title, 'independent page content')
    press('页面')
  }
  press('导出到模板图')
  check(el('.poster-dialog[open]') && el('[name=poster-range]').checked && !el('[name=poster-merge]'), 'range only')
  click(el('.poster-confirm'))
  check(button('图片批处理').disabled, 'export blocks mode switch')
  await until(() => el('.poster-return'))
  check(batch.expected_count === 2 && batch.assets.length === 2, 'two pages and only two referenced stickers')
  check(!batch.recipe.compression.enabled && batch.recipe.compression.output_format === 'png'
    && !batch.recipe.compression.preserve_format, 'lossless submission')
  for (const [i, item] of batch.items.entries()) {
    const [text] = Object.values(item.override.texts)
    const layers = Object.values(item.override.watermarks)
    check(text.added && text.stroke_enabled && text.content === ['满28减13', '免费领券'][i], 'outlined text')
    check(item.background === 0 && item.file.type === 'image/png', 'clear source PNG')
    check(layers.length === 2 && layers[0].logo_id === 'shop' && layers[1].scale_pct === 45 &&
      layers[1].rotation === (i ? 26 : 0), 'persistent logo and replacement geometry')
  }
  check(previews === prior && !writes && !permissions, 'isolated editor')
  press('返回主页面合成')
  await until(() => $('.studio-shell[hidden]') && all('.template-order li').length === 2)
  const previewsInQueue = all('.drop-zone img[alt=模板图预览]')
  check(previewsInQueue.length === 2, 'both template files previewed')
  for (const img of previewsInQueue) {
    await img.decode()
    const c = document.createElement('canvas')
    c.getContext('2d').drawImage(img, 0, 0)
    check(img.naturalWidth === 1080 && img.naturalHeight === 1920 && alpha(c) === 0 && alpha(c, 70, 70) === 255,
      'PNG alpha survived workbench file transfer')
  }
  check(!key('Delete') && !key('z', true), 'hidden shortcuts')
  await enter()
  check(el('textarea').value === '免费领券', 'active layer retained across workbench')
  mode('图片批处理')
  check($('.studio-thumb') && $('.poster-designer').hidden, 'batch queue retained')
  click(button('水印', '.studio-rail button'))
  check($('.studio-logo-tile img').alt === '店标', 'shared logo list')
  key('Delete')
  key('z', true)
  mode('海报设计')
  check(el('textarea').value === '免费领券' && all('.poster-thumb').length === 2, 'shortcuts do not cross modes')
  press('导出到模板图')
  check(el('[name=poster-merge]').checked, 'append by default')
  click(all('[name=poster-range]')[1])
  click(all('[name=poster-merge]')[1])
  hold = true
  click(el('.poster-confirm'))
  await until(() => el('.poster-notice')?.textContent.includes('正在读取成品'))
  press('取消导入')
  await until(() => !el('.poster-body').inert)
  check(all('.template-order li').length === 2, 'cancel kept prior templates')
  hold = false
  const more = name => { click(el('.poster-export summary')); press(name) }
  more('下载当前页 (PNG)')
  await until(() => downloads.length === 1 && !el('.poster-body').inert)
  check(downloads[0] === '海报设计-02.png' && batch.expected_count === 1, 'single png')
  more('下载全部 (ZIP)')
  await until(() => downloads.length === 2 && !el('.poster-body').inert)
  check(downloads[1].endsWith('.zip') && batch.expected_count === 2, 'zip')
  click(el('[title=删除当前页]'))
  more('导出到商品图')
  check(!el('.poster-dialog'), 'one page and empty target goes directly')
  await until(() => el('.poster-return'))
  check(el('.poster-notice').textContent.includes('商品图') && !writes && !permissions, 'product handoff')
  URL.revokeObjectURL(logoURL)
  root.unmount()
}

test('poster limits guard the workbench without blocking a valid replacement', {
  skip: !chrome && 'Set CHROME_BIN to run the poster capacity test',
}, t => runStudioBrowser(t, exerciseLimits, [1024]))

async function exerciseLimits({ createElement, createRoot, flushSync, TemplateStudio, $, all, click, button, check, until }) {
  const root = createRoot($('#root'))
  let requests = 0
  window.fetch = async url => {
    if (url.endsWith('/batches')) requests++
    return Response.json({ max_files: 2, max_batch_bytes: 1e6, max_pixels: 1e6, fonts: [], logos: [], recipes: [] })
  }
  const render = (workbenchBusy, workbenchTemplateCount) => flushSync(() => root.render(createElement(TemplateStudio, {
    open: true, onClose() {}, onImportFromStudio() { throw Error('unexpected import') },
    workbenchBusy, workbenchTemplateCount,
  })))
  render(true, 999)
  click(button('海报设计'))
  await until(() => $('.poster-notice')?.textContent.includes('合成'))
  check(button('导出到模板图').disabled, 'busy disables direct handoff')
  render(false, 999)
  click($('.poster-page-actions [title=新增空白页]'))
  await until(() => $('.poster-page-actions [title=复制本页]').disabled)
  click(button('导出到模板图'))
  check($('.poster-confirm').disabled && $('.poster-dialog [role=alert]').textContent.includes('1000'), 'append would overflow')
  click(all('[name=poster-range]')[1])
  check(!$('.poster-confirm').disabled, 'one page still fits')
  render(false, 1000)
  check($('.poster-confirm').disabled, 'queue count change rechecked')
  click(all('[name=poster-merge]')[1])
  check(!$('.poster-confirm').disabled, 'replacement is possible')
  render(true, 1000)
  check($('.poster-confirm').disabled && !requests, 'busy state rechecked inside the dialog')
  root.unmount()
}
