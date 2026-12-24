import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'rolldown'
import { chrome, runStudioBrowser } from './studio-browser.mjs'

async function load(name) {
  const { output } = await build({
    input: fileURLToPath(new URL('../src/' + name + '.ts', import.meta.url)),
    write: false, platform: 'node', output: { format: 'esm' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(output[0].code).toString('base64'))
}
const { createDefaultRecipe, createDefaultWatermark, createDefaultText, editStudio, mergeRecipeOverride,
  pruneEmptyOverride, applyStudioRecipe } = await load('studioRecipe')
const { resolveWatermarkSize, computeRotatedBounds, computeAnchorPosition } = await load('studioCanvas')
const { isTextEntryElement, transformLayer, nudgeLayer } = await load('studioTransform')

test('image dimensions mirror the renderer under independent scale, natural ratio and the 4096 cap', () => {
  const size = y => resolveWatermarkSize(1080, 1920, 500, 250, 40, 'short_edge', y)
  assert.deepEqual(size(), { targetW: 432, targetH: 216 })
  assert.deepEqual(size(null), size())
  assert.deepEqual(size(15), { targetW: 432, targetH: 162 })
  assert.deepEqual(resolveWatermarkSize(4096, 720, 1, 1, 100, 'width', 200), { targetW: 2048, targetH: 4096 })
  assert.deepEqual(resolveWatermarkSize(64, 64, 500, 1, 1, 'width', 1), { targetW: 4, targetH: 4 })
})

test('local ratio reset survives JSON, null is pruned only for a natural shared image', () => {
  const wm = createDefaultWatermark({ id: 'logo', scale_y_pct: 80 })
  const text = createDefaultText({ id: 'txt', stretch_x: 1.4, stretch_y: .8 })
  const base = { recipe: { ...createDefaultRecipe(), watermarks: [wm], texts: [text] }, overrides: {} }
  const patch = scale_y_pct => ({ watermarks: { logo: { scale_y_pct } } })
  for (const v of [null, undefined]) {
    const reset = editStudio(base, 'p', true, patch(v))
    const override = JSON.parse(JSON.stringify(pruneEmptyOverride(reset.overrides.p)))
    assert.deepEqual(override, patch(null))
    assert.equal(mergeRecipeOverride(base.recipe, override).watermarks[0].scale_y_pct, null)
    assert.equal(base.recipe.watermarks[0].scale_y_pct, 80)
    assert.deepEqual(editStudio(reset, 'p', true, patch(80)).overrides, {})
    const shared = editStudio(reset, null, false, patch(v))
    assert.deepEqual(shared.overrides, {})
    const stretched = editStudio(shared, 'p', true, patch(175))
    assert.deepEqual(stretched.overrides.p, patch(175))
    assert.deepEqual(editStudio(stretched, 'p', true, patch(v)).overrides, {})
  }
  const applied = applyStudioRecipe(base, 'p', { ...createDefaultRecipe(),
    watermarks: [createDefaultWatermark({ id: 'logo' })], texts: [createDefaultText({ id: 'txt' })] }, 'old', '1')
  const result = mergeRecipeOverride(base.recipe, applied.overrides.p)
  assert.equal(result.watermarks[0].scale_y_pct, null)
  assert.deepEqual([result.texts[0].stretch_x, result.texts[0].stretch_y], [1, 1])
})

test('editing fields own their native keys, switches, swatches and sliders do not', () => {
  for (const tagName of ['TEXTAREA', 'SELECT']) assert.ok(isTextEntryElement({ tagName }))
  for (const type of ['text', 'number', 'password', 'email']) assert.ok(isTextEntryElement({ tagName: 'INPUT', type }))
  for (const type of ['range', 'checkbox', 'radio', 'color', 'button', 'file', 'reset', 'submit']) {
    assert.equal(isTextEntryElement({ tagName: 'INPUT', type }), false)
  }
  for (const tagName of ['BUTTON', 'CANVAS']) assert.equal(isTextEntryElement({ tagName }), false)
  assert.ok(isTextEntryElement({ tagName: 'SPAN', isContentEditable: true }))
  assert.equal(isTextEntryElement(null), false)
})

test('rotated side drags preserve the opposite edge, corner scale clamps both axes together and nudges are exact', () => {
  const layer = createDefaultWatermark({ scale_pct: 40, scale_y_pct: 20, rotation: 37, anchor: 'center' })
  const box = { id: layer.id, x: 300, y: 400, w: 400, h: 200, kind: 'watermark', rotation: 37, anchor: 'center' }
  const c = Math.cos(37 * Math.PI / 180), s = Math.sin(37 * Math.PI / 180)
  for (const [handle, dx, dy, w, h] of [['e', c, s, 500, 200], ['w', -c, -s, 500, 200],
    ['s', -s, c, 400, 300], ['n', s, -c, 400, 300]]) {
    const next = transformLayer({ layer, box, handle, width: 1000, height: 1000, dx: dx * 100, dy: dy * 100 })
    const size = resolveWatermarkSize(1000, 1000, 2, 1, next.scale_pct ?? layer.scale_pct, 'width', next.scale_y_pct)
    assert.deepEqual(size, { targetW: w, targetH: h })
    const bounds = computeRotatedBounds(w, h, layer.rotation)
    const p = computeAnchorPosition(1000, 1000, bounds.width, bounds.height, 'center', next.offset_x_pct, next.offset_y_pct)
    assert.ok(Math.abs(p.x + bounds.width / 2 - (500 + dx * 50)) <= 1)
    assert.ok(Math.abs(p.y + bounds.height / 2 - (500 + dy * 50)) <= 1)
  }
  for (const [delta, w, h] of [[10000, 200, 100], [-10000, 2, 1]]) {
    const patch = transformLayer({ box, layer, width: 1000, height: 1000, handle: 'se', dx: delta, dy: delta })
    assert.equal(patch.scale_pct, w)
    assert.equal(patch.scale_y_pct, h)
  }
  for (const rotation of [15, 37, 59, 90, -30]) {
    const bounds = computeRotatedBounds(401, 210, rotation)
    const source = { ...box, x: 200 + (bounds.width - 401) / 2, y: 100 + (bounds.height - 210) / 2,
      w: 401, h: 210, rotation }
    const move = nudgeLayer(source, 1080, 1920, 1, -10)
    assert.deepEqual(computeAnchorPosition(1080, 1920, bounds.width, bounds.height, box.anchor,
      move.offset_x_pct, move.offset_y_pct), { x: 201, y: 90 })
  }
  const offset = nudgeLayer({ ...box, rotation: 0 }, 1000, 1000, -1, 10)
  assert.deepEqual([offset.offset_x_pct, offset.offset_y_pct], [-.1, 1])
})

test('poster and batch editing gestures, gallery layout and keyboard isolation in headless Chrome', {
  skip: !chrome && 'Set CHROME_BIN to run the editor gestures',
}, t => runStudioBrowser(t, exercisePolish, [1440, 390]))

async function exercisePolish({ createElement, createRoot, flushSync, TemplateStudio, $, all, button, click, check, until }) {
  const root = createRoot($('#root'))
  const poster = selector => $('.poster-designer ' + selector)
  const field = name => poster('[aria-label="' + name + '"]')
  const press = name => click(button(name, '.poster-designer button'))
  const edit = (input, value) => {
    input.focus()
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, String(value))
    flushSync(() => input.dispatchEvent(new Event('input', { bubbles: true })))
  }
  const key = (key, ctrlKey = false, shiftKey = false) => {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ctrlKey, shiftKey })
    flushSync(() => document.activeElement.dispatchEvent(event))
    return event.defaultPrevented
  }
  const transfer = (...files) => {
    const data = new DataTransfer()
    for (const file of files) data.items.add(file)
    return data
  }
  const upload = (input, ...files) => {
    input.files = transfer(...files).files
    flushSync(() => input.dispatchEvent(new Event('change', { bubbles: true })))
  }
  const canvas = () => poster('.poster-canvas-frame canvas')
  const drop = (type, ...files) => {
    const event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer(...files) })
    flushSync(() => canvas().dispatchEvent(event))
    check(event.defaultPrevented, type + ' must prevent navigation')
  }
  const box = () => poster('.studio-text-selection').getBoundingClientRect()
  const drag = (handle, dx, dy, shiftKey = false, batch = false) => {
    const scope = batch ? '.studio-batch-workspace ' : '.poster-designer '
    const target = $(scope + '.studio-handle.' + handle)
    check(target, 'available ' + scope + handle)
    const r = target.getBoundingClientRect()
    const c = batch ? $('.studio-canvas-frame canvas') : canvas()
    // Synthetic pointer IDs cannot be captured by the browser. Route move/up to the capture target.
    c.setPointerCapture = () => {}
    const send = (node, type, fraction) => flushSync(() => node.dispatchEvent(new PointerEvent(type, {
      isPrimary: true, pointerId: 14, bubbles: true, shiftKey,
      clientX: r.left + r.width / 2 + dx * fraction, clientY: r.top + r.height / 2 + dy * fraction,
    })))
    send(target, 'pointerdown', 0)
    send(c, 'pointermove', .5)
    send(c, 'pointermove', 1)
    send(c, 'pointerup', 1)
  }
  const inputs = []
  for (const [i, w] of [180, 360, 480].entries()) {
    const c = document.createElement('canvas')
    c.width = w
    c.height = 150 + 105 * i
    const ctx = c.getContext('2d')
    ctx.fillStyle = ['red', 'blue', 'green'][i]
    ctx.fillRect(1, 1, w - 2, c.height - 2)
    inputs.push(new File([await new Promise(resolve => c.toBlob(resolve))], 'photo' + i + '.png', { type: 'image/png' }))
  }
  const logo = URL.createObjectURL(inputs[0])
  let submitted, source, imported
  const assets = []
  window.fetch = async (url, opts = {}) => {
    const path = new URL(url, location.href).pathname
    if (path.endsWith('/limits')) return Response.json({ formats: ['PNG'], max_files: 20, max_pixels: 24e6,
      max_logo_bytes: 20e6, max_file_bytes: 20e6, max_batch_bytes: 100e6 })
    if (path.endsWith('/logos')) return Response.json({ logos: [{ id: 'brand', name: '店标', file_url: logo }] })
    if (path.endsWith('/preview')) return new Response(null, { status: 422 })
    if (path.endsWith('/output')) return new Response(source)
    if (path.includes('/batches')) {
      if (path.endsWith('/assets')) assets.push(opts.body.get('file').name)
      if (opts.method === 'PUT') {
        source = opts.body.get('file')
        submitted = JSON.parse(opts.body.get('override'))
      }
      const done = path.endsWith('/start')
      return Response.json({ batch_id: 'a', expected_count: 1, total: 1, uploaded: Number(done), status: done ? 'done' : 'uploading',
        failed: 0, cancelled: 0, succeeded: Number(done), items: done ? [{ index: 1, status: 'done', format: 'png',
          output_url: '/api/studio/batches/a/items/1/output', output_name: 'poster.png', output_bytes: source.size, warnings: [] }] : [] })
    }
    return Response.json({ fonts: [], default_font_id: '', recipes: [] })
  }
  flushSync(() => root.render(createElement(TemplateStudio, { open: true, onClose() {},
    async onImportFromStudio(target, files) {
      imported = { target, files }
      return { total: files.length, added: files.length }
    },
  })))
  click(button('海报设计'))
  await until(() => canvas()?.clientWidth > 0)
  click(poster('.poster-colors button'))
  press('添加')
  const href = location.href
  upload(field('本地图片'), ...inputs.slice(0, 2))
  await until(() => all('.poster-gallery-item').length === 2)
  drop('dragenter', inputs[2])
  await until(() => $('.poster-designer.is-dropping'))
  drop('dragover', inputs[2])
  drop('drop', inputs[2], new File(['skip'], 'other.txt', { type: 'text/plain' }))
  await until(() => all('.poster-gallery-item').length === 3 && !poster('.poster-body').inert)
  check(poster('[role="alert"]')?.textContent.includes('已跳过 1'), 'non-image files skipped')
  click(field('关闭错误'))
  check(location.href === href && !$('.poster-designer.is-dropping'), 'safe drop')
  if (innerWidth > 820) {
    for (const img of all('.poster-gallery img')) await img.decode()
    const drawer = poster('.poster-drawer').getBoundingClientRect()
    for (const img of all('.poster-gallery img')) {
      const r = img.getBoundingClientRect()
      check(!img.draggable && r.width > 0 && r.height > 0 && r.width < 200 && r.height < 200 &&
        r.left >= drawer.left && r.right <= drawer.right && r.top >= drawer.top && r.bottom <= drawer.bottom, 'gallery bounds')
    }
    for (const control of [poster('.poster-export > button'), field('大小滑杆')]) {
      const r = control.getBoundingClientRect()
      check(control.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)), 'controls unblocked')
    }
    check(all('.poster-designer .studio-handle').length === 9, 'nine handles')
  }
  const before = box()
  click(field('移除素材 photo2.png'))
  check(all('.poster-gallery-item').length === 2 && box().width === before.width, 'removal leaves layer')
  const slider = field('大小滑杆')
  edit(slider, 55)
  check(document.activeElement === slider && key('Delete') && !poster('.studio-text-selection'), 'delete after slider')
  check(key('z', true), 'undo after slider')
  press('图层')
  click(poster('[title="图片 3"]'))
  check(field('大小').value === '55', 'undo retained file')
  if (innerWidth > 820) {
    const start = box()
    drag('e', 38, 0)
    const wide = box()
    check(wide.width > start.width + 35 && Math.abs(wide.height - start.height) < 1 &&
      Math.abs(wide.left - start.left) < 1, 'horizontal stretch')
    drag('s', 0, 35)
    check(box().height > wide.height + 31 && Math.abs(box().width - wide.width) < 1, 'vertical stretch')
    press('恢复原始比例')
    check(Math.abs(box().width / box().height - 4 / 3) < .02, 'natural ratio restored')
    drag('w', -16, 0)
  } else edit(field('高度滑杆'), 38)
  const left = box().left
  const scale = canvas().getBoundingClientRect().width / 1080
  check(key('ArrowRight', false, true) && Math.abs(box().left - left - 10 * scale) < .15, 'ten pixel nudge')
  check(key('ArrowLeft') && Math.abs(box().left - left - 9 * scale) < .15, 'one pixel nudge')
  press('文字')
  press('添加文字')
  const title = '满二十八立减十三'
  edit(field('文字内容'), title)
  check(!key('Delete') && !key('Backspace') && !key('z', true) && field('文字内容').value === title, 'textarea owns keys')
  edit(field('字号'), 104)
  check(!key('Delete'), 'number input owns keys')
  if (innerWidth > 820) {
    const start = box()
    drag('e', -start.width * .5, 0)
    check(box().height > start.height * 1.5 && Math.abs(box().left - start.left) < 1, 'text wraps from visible width')
    drag('w', -start.width * .8, 0)
    check(box().height <= start.height + 1, 'text expands')
    drag('e', -35, 0, true)
    check(+field('横向拉伸').value < 100, 'shift drags glyphs')
    drag('n', 0, -14)
    check(+field('纵向拉伸').value > 100, 'vertical glyphs')
  }
  edit(field('横向拉伸滑杆'), 124)
  edit(field('纵向拉伸滑杆'), 145)
  press('恢复比例')
  check(+field('横向拉伸').value === 100 && +field('纵向拉伸').value === 100, 'reset glyphs')
  const labelBox = box(), frame = canvas().getBoundingClientRect()
  const tx = (labelBox.x + labelBox.width / 2 - frame.x) / frame.width
  const ty = (labelBox.y + labelBox.height / 2 - frame.y) / frame.height
  click(field('删除图层'))
  check(!field('文字内容') && key('z', true), 'explicit deletion and undo')
  press('添加')
  const c = canvas(), rect = c.getBoundingClientRect()
  flushSync(() => c.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: rect.x + rect.width * tx,
    clientY: rect.y + rect.height * ty })))
  await until(() => field('文字内容') && document.activeElement === field('文字内容'))
  check(field('文字内容').selectionEnd === title.length && field('文字内容').selectionStart === 0, 'double click selects text')
  edit(field('最大宽度滑杆'), 48)
  check(key('Backspace') && !field('文字内容') && key('z', true), 'backspace from slider and undo')
  const wheel = ctrlKey => {
    const e = new WheelEvent('wheel', { deltaY: -40, bubbles: true, cancelable: true, ctrlKey })
    flushSync(() => c.dispatchEvent(e))
    return e.defaultPrevented
  }
  check(!wheel(false) && wheel(true), 'only modified wheel prevented')
  await until(() => c.getBoundingClientRect().width > rect.width * 1.1)
  press('导出到模板图')
  await until(() => imported && poster('.poster-return'))
  const marks = Object.values(submitted.watermarks)
  check(marks[0].offset_x_pct !== marks[1].offset_x_pct && marks[2].scale_y_pct > 0, 'staggered images + stretch submitted')
  check(Object.values(submitted.texts)[0].max_width_pct === 48, 'text wrap width submitted')
  check(assets.length === 3 && assets.includes('photo2.png'), 'removed thumbnail retained for export')
  const bmp = await createImageBitmap(imported.files[0])
  const ctx = document.createElement('canvas').getContext('2d')
  ctx.drawImage(bmp, 0, 0)
  check(imported.target === 'templates' && bmp.width === 1080 && bmp.height === 1920 &&
    ctx.getImageData(0, 0, 1, 1).data[3] === 0, 'lossless background handoff')
  bmp.close()

  press('图片批处理')
  upload($('.studio-batch-workspace input[type=file]'), inputs[2], inputs[1])
  await until(() => all('.studio-thumb').length === 2)
  const nav = label => click(button(label, '.studio-rail button'))
  nav('文字')
  click(button('添加文字'))
  edit($('.studio-textarea'), title)
  edit($('[aria-label=粗细滑杆]'), 8)
  check(key('Delete') && !$('.studio-textarea') && key('z', true), 'batch text delete and undo')
  nav('文字')
  click(button('编辑当前文字'))
  check($('.studio-textarea').value === title, 'batch text restored')
  nav('水印')
  click($('.studio-logo-tile'))
  await until(() => $('.studio-canvas-frame .studio-handle.e'))
  if (innerWidth > 820) {
    const r = $('.studio-text-selection').getBoundingClientRect()
    drag('w', -20, 0, false, true)
    const resized = $('.studio-text-selection').getBoundingClientRect()
    check(resized.width > r.width + 17 && Math.abs(resized.height - r.height) < 1, 'batch image scaling')
  }
  edit($('[aria-label=高度滑杆]'), 28)
  check(key('Backspace') && !$('[aria-label=水印属性]') && key('z', true), 'batch watermark delete and undo')
  nav('水印')
  click(button('编辑当前水印'))
  check($('[aria-label=高度]').value === '28', 'batch watermark restored')
  click($('[aria-label=删除图层]'))
  check(!$('[aria-label=水印属性]') && key('ArrowRight'), 'batch queue arrows retained')
  root.unmount()
  URL.revokeObjectURL(logo)
}
