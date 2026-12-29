import test from 'node:test'
import { chrome, runStudioBrowser } from './studio-browser.mjs'

test('poster batch template uses the live slot, preserves original stickers and supports reversible edits in Chrome', {
  skip: !chrome && 'Set CHROME_BIN to exercise the batch poster editor',
}, t => runStudioBrowser(t, exercisePosterBatch, [1440, 390]))

async function exercisePosterBatch({ createElement, createRoot, flushSync, TemplateStudio, $, all, button, click, check, until }) {
  const panel = selector => $('.poster-designer ' + selector)
  const field = title => panel('[aria-label="' + title + '"]')
  const canvas = () => panel('.poster-canvas-frame canvas')
  const thumbs = () => all('.poster-thumb canvas')
  const queue = () => all('.batch-queue li')
  const press = label => click(button(label, '.poster-designer button'))
  const pixel = (node, y) => node.getContext('2d').getImageData(node.width / 2, node.height * y, 1, 1).data
  const edit = (input, value) => {
    const proto = Object.getPrototypeOf(input)
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, value)
    flushSync(() => input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })))
  }
  const shortcut = (key, ctrlKey = true, shiftKey = false) => {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ctrlKey, shiftKey })
    flushSync(() => document.activeElement.dispatchEvent(event))
    check(event.defaultPrevented, 'keyboard shortcut ' + key)
  }
  const inputFiles = (name, files) => {
    const data = new DataTransfer()
    for (const file of files) data.items.add(file)
    if (name) {
      const input = field(name)
      input.files = data.files
      flushSync(() => input.dispatchEvent(new Event('change', { bubbles: true })))
    } else {
      const event = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data })
      flushSync(() => canvas().dispatchEvent(event))
      check(event.defaultPrevented, 'file drop must prevent navigation')
    }
  }
  // Chrome does hit testing. Synthetic PointerEvents do not have a native capture owner,
  // so route subsequent moves to the element that the editor explicitly captured.
  const gesture = async (target, dx, dy, { y = .5, shiftKey = false, pointerType = innerWidth === 390 ? 'touch' : 'mouse', during } = {}) => {
    const r = target.getBoundingClientRect()
    const x0 = r.left + r.width / 2, y0 = r.top + r.height * y
    const hit = document.elementFromPoint(x0, y0)
    check(target.contains(hit), 'pointer must hit ' + (target.ariaLabel || target.className) + ', got ' + hit?.outerHTML.slice(0, 150))
    const capture = Element.prototype.setPointerCapture
    let owner
    Element.prototype.setPointerCapture = function (id) { if (id === 14) owner = this }
    const emit = (kind, t) => {
      const event = new PointerEvent(kind, { isPrimary: true, bubbles: true, cancelable: true, pointerId: 14,
        pointerType, shiftKey, buttons: kind === 'pointerup' ? 0 : 1, clientX: x0 + dx * t, clientY: y0 + dy * t })
      flushSync(() => (owner || hit).dispatchEvent(event))
    }
    try {
      emit('pointerdown', 0)
      check(owner, 'drag must capture pointer')
      for (const t of [.25, .5, 1]) emit('pointermove', t)
      // React schedules continuous pointer events separately from discrete pointerup.
      if (during) {
        await until(() => panel('.poster-drag-hud'))
        during()
      }
      emit('pointerup', 1)
      check(!panel(':is(.poster-drag-hud,.studio-snap-x,.studio-snap-y)'), 'drag feedback clears')
    } finally {
      Element.prototype.setPointerCapture = capture
    }
  }
  const drag = (fromY, toY) => gesture(canvas(), 0, canvas().getBoundingClientRect().height * (toY - fromY), { y: fromY })
  async function sticker(name, width, height, color) {
    const c = document.createElement('canvas')
    c.width = width
    c.height = height
    const ctx = c.getContext('2d')
    ctx.fillStyle = color
    ctx.fillRect(0, 0, width, height)
    return new File([await new Promise(resolve => c.toBlob(resolve))], name + '.png', { type: 'image/png' })
  }
  const wide = await sticker('横版', 360, 120, '#ff0000')
  const square = await sticker('方版', 180, 180, '#00ff00')
  const cloud = URL.createObjectURL(await sticker('竖版', 120, 240, '#0000ff'))
  let saved
  const uploads = []
  window.fetch = async (url, opts = {}) => {
    const path = new URL(url, location.href).pathname
    if (path.endsWith('/limits')) return Response.json({ formats: ['PNG'], max_files: 1000, max_pixels: 24e6,
      max_logo_bytes: 20e6, max_file_bytes: 20e6, max_batch_bytes: 100e6 })
    if (path.endsWith('/logos')) {
      if (opts.method === 'POST') uploads.push(path)
      return Response.json({ logos: [{ id: 'stored', category: 'poster_asset', name: '竖版', file_url: cloud }] })
    }
    if (path.endsWith('/poster-presets')) {
      if (opts.method !== 'POST') return Response.json({ presets: saved ? [saved] : [] })
      saved = { ...JSON.parse(opts.body), id: 'master', updated_at: 'v1' }
      return Response.json(saved, { status: 201 })
    }
    return Response.json({ fonts: [], default_font_id: '', recipes: [] })
  }

  const root = createRoot($('#root'))
  flushSync(() => root.render(createElement(TemplateStudio, { open: true, onClose() {} })))
  click(button('海报设计', '.studio-batch-workspace button'))
  await until(() => canvas()?.clientWidth > 150)
  click(field('透明底'))
  press('批量套版')
  for (const selector of ['.poster-tools', '.poster-drawer', '.poster-batch']) {
    const node = panel(selector)
    check(node.clientWidth > 0 && node.scrollWidth <= node.clientWidth + 1, 'no horizontal overflow in ' + selector)
  }
  const overlay = () => panel('.poster-batch-overlay')
  check(overlay().matches('.is-editable') && getComputedStyle(overlay()).pointerEvents === 'auto'
    && getComputedStyle(overlay()).touchAction === 'none', 'slot receives and owns drag gestures')
  edit(field('距顶部滑杆'), '25')
  edit(field('宽度百分比'), '70')
  press('水平居中')
  const rect = overlay().getBoundingClientRect(), frame = canvas().getBoundingClientRect()
  check(Math.abs(rect.width - frame.width * .7) < 1 && Math.abs(rect.left - frame.left - frame.width * .15) < 1
    && Math.abs(rect.top - frame.top - frame.height * .25) < 1, 'live slot geometry')
  check(pixel(canvas(), .36)[3] === 0, 'overlay never paints the template')
  click(panel('.batch-option input'))
  check(!overlay(), 'slot can be hidden')
  press('预设')
  press('保存当前页为预设')
  press('确认保存')
  await until(() => saved && !panel('dialog'))
  check(saved.batch_slot.x_pct === 15 && saved.batch_slot.y_pct === 25 && saved.batch_slot.w_pct === 70, 'persist slot')
  press('批量套版')
  edit(field('距顶部百分比'), '50')
  edit(field('选择海报预设'), saved.id)
  check(field('距顶部百分比').value === '25' && overlay(), 'preset restores slot in batch drawer')

  const preview = () => panel('img.poster-batch-preview')
  const values = () => ['距左侧', '距顶部', '宽度', '高度'].map(name => field(name + '百分比').valueAsNumber)
  const slotIs = (expected, message) => {
    const actual = values()
    check(actual.every((v, i) => Math.abs(v - expected[i]) < .05), message + ': ' + actual.join(', '))
  }
  const checkPreview = (aspect, fitWidth = false) => {
    const box = overlay().getBoundingClientRect(), image = preview().getBoundingClientRect()
    const width = fitWidth ? box.width : Math.min(box.width, box.height * aspect)
    check(Math.abs(image.width - width) < 1 && Math.abs(image.height - width / aspect) < 1
      && Math.abs(image.x + image.width / 2 - (box.x + box.width / 2)) < 1
      && Math.abs(image.y + image.height / 2 - (box.y + box.height / 2)) < 1, 'preview tracks actual sticker placement')
  }
  inputFiles(null, [square, new File(['ignored'], 'notes.txt'), wide])
  await until(() => queue().length === 2 && !panel('.poster-body').inert)
  check(panel('.poster-notice').textContent.includes('跳过 1') && pixel(canvas(), .36)[3] === 0, 'drop queues only images')
  await preview().decode()
  const style = getComputedStyle(preview())
  check(preview().src === queue()[0].querySelector('img').src && style.pointerEvents === 'none'
    && Number(style.opacity) > 0 && Number(style.opacity) < 1, 'first sticker is a translucent, non-interactive preview')
  checkPreview(1)
  edit(field('贴纸适配方式'), 'width')
  checkPreview(1, true)
  edit(field('贴纸适配方式'), 'contain')
  click(field('移除贴纸 方版.png'))
  await preview().decode()
  check(preview().src === queue()[0].querySelector('img').src, 'preview follows queue head')
  checkPreview(3)

  const original = [15, 25, 70, 22]
  const hud = () => panel('.poster-drag-hud')?.textContent ?? ''
  // The first 2 and 4 CSS pixels still snap to the original center. A subsequent
  // change must start its own history item, not merge into the fit-mode edit.
  await gesture(overlay(), 8, 0)
  check(values()[0] > 15, 'horizontal drag breaks away from center')
  shortcut('z')
  slotIs(original, 'undo after initially snapped frames')
  check(field('贴纸适配方式').value === 'contain', 'undo leaves preceding fit-mode edit intact')
  // Undo clears the import notice. Let ResizeObserver refit the canvas before computing deltas.
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  const { width: w, height: h } = canvas().getBoundingClientRect()
  await gesture(overlay(), w * .05, h * .08, { during() {
    slotIs([20, 33, 70, 22], 'live drag updates slot inputs')
    check(field('距顶部滑杆').offsetWidth > 0 && Math.abs(field('距顶部滑杆').valueAsNumber - 33) < .1,
      'sliders stay visible and track drag')
    check(/X.*Y/.test(hud()), 'free drag shows coordinates')
    checkPreview(3)
  } })
  await gesture(overlay(), -w * .05 + 1, h * .06 - 1, { pointerType: 'mouse', during() {
    slotIs([15, 39, 70, 22], 'snap both axes from near center')
    check(panel('.studio-snap-x') && panel('.studio-snap-y') && hud().includes('居中'), 'snap guides and HUD')
    checkPreview(3)
    check(pixel(canvas(), .5)[3] === 0, 'preview drag does not write any sticker pixels')
  } })
  shortcut('z')
  slotIs([20, 33, 70, 22], 'one undo rolls back just the second drag')
  shortcut('z')
  slotIs(original, 'one undo rolls back the entire first drag')

  for (const dir of ['nw', 'ne', 'sw', 'se', 'n', 's', 'w', 'e']) {
    const handle = field('缩放替换槽位 ' + dir)
    const west = dir.includes('w'), north = dir.includes('n')
    await gesture(handle, w * .05, h * .04, { during() {
      slotIs([west ? 20 : 15, north ? 29 : 25, west ? 65 : dir.includes('e') ? 75 : 70,
        north ? 18 : dir.includes('s') ? 26 : 22], dir + ' moves only the dragged edges')
      const [, , width, height] = values()
      check(hud() === Math.round(width * 1080 / 100) + ' × ' + Math.round(height * 1920 / 100) + ' px',
        dir + ' HUD reports output pixels, independent of zoom')
      checkPreview(3)
    } })
    shortcut('z')
    slotIs(original, dir + ' resize is one undo step')
  }
  await gesture(field('缩放替换槽位 se'), w * .06, h * .07, { shiftKey: true })
  const [, , wider, taller] = values()
  check(wider > 70 && Math.abs(wider / taller - 70 / 22) < .002, 'Shift locks aspect for corner drag')
  shortcut('z')
  slotIs(original, 'undo constrained resize')
  shortcut('ArrowRight', false)
  slotIs([15.09, 25, 70, 22], 'nudge slot one output pixel')
  shortcut('ArrowDown', false, true)
  slotIs([15.09, 25.52, 70, 22], 'Shift nudges ten output pixels')
  shortcut('z')
  shortcut('z')
  slotIs(original, 'undo keyboard nudges')

  await gesture(field('缩放替换槽位 se'), -w, -h)
  slotIs([15, 25, 5, 5], 'corner drag clamps at minimum size')
  const badge = overlay().querySelector('span')
  check(badge.scrollWidth <= badge.clientWidth + 1, 'preview badge fits even on the smallest slot')
  await gesture(overlay(), w * .1, h * .15)
  slotIs([25, 40, 5, 5], 'tiny slot still has a draggable center')
  shortcut('z')
  shortcut('z')
  slotIs(original, 'undo move and resize from minimum size')

  check(queue().length === 1 && field('批量贴纸文件夹').webkitdirectory, 'remove item and directory input')
  inputFiles('批量贴纸文件夹', [square])
  await until(() => queue().length === 2 && !panel('.poster-body').inert)
  press('图片库')
  await panel('.batch-library img').decode()
  click(panel('.batch-library .poster-gallery-thumb'))
  check(queue().length === 3 && !uploads.length, 'library image goes directly into queue')
  press('页面')
  press('批量套版')
  for (const img of all('.batch-queue img')) await img.decode()
  check(queue().length === 3 && panel('.poster-batch footer input').checked, 'preserve draft across tools')
  press('一键生成 3 页并展开预览')
  check(!overlay() && thumbs().length === 3 && field('第 1 页').getAttribute('aria-current') === 'page', 'expand and select')
  check(all('.poster-batch-name').map(n => n.textContent).join() === '横版,方版,竖版', 'file order and names')
  check(thumbs().every((c, i) => pixel(c, .36)[i] === 255 && pixel(c, .9)[3] === 0), 'each sticker over transparent canvas')
  shortcut('z')
  check(thumbs().length === 1 && pixel(canvas(), .36)[3] === 0, 'one undo restores master')
  shortcut('y')
  check(thumbs().length === 3 && pixel(canvas(), .36)[0] === 255, 'redo retains local blobs')
  await until(() => canvas()?.clientWidth > 150)
  await drag(.36, .68)
  check(all('.poster-designer .studio-handle').length === 9 && panel('.poster-batch-sync button'), 'editable ordinary page')
  shortcut('ArrowRight', false)
  check(pixel(canvas(), .68)[0] === 255 && thumbs().slice(1).every(c => pixel(c, .68)[3] === 0), 'local edit only')
  click(panel('.poster-batch-sync button'))
  check(thumbs().every((c, i) => pixel(c, .68)[i] === 255), 'synchronize only when requested')
  shortcut('z')
  check(pixel(canvas(), .68)[0] === 255 && thumbs().slice(1).every(c => pixel(c, .36)[3] === 255), 'undo sync as a group')

  // The selected original must remain editable even after dragging across the blue slot.
  shortcut('Escape', false)
  press('批量套版')
  check(!panel('.studio-text-selection'), 'ordinary layer starts deselected')
  await drag(.68, .47)
  const top = field('缩放图层 n').getBoundingClientRect()
  check(overlay().getBoundingClientRect().bottom > top.top && document.elementFromPoint(top.x + top.width / 2,
    top.y + top.height / 2) === field('缩放图层 n'), 'selected layer handles remain above the slot')
  check(pixel(canvas(), .47)[0] === 255, 'ordinary layer can be dragged from outside the slot')
  press('批量套版')
  const target = field('贴纸替换目标')
  edit(target, target.options[1].value)
  check(getComputedStyle(overlay()).pointerEvents === 'none' && !field('缩放替换槽位 se'), 'replacement slot is read-only')
  await drag(.47, .62)
  const followed = overlay().getBoundingClientRect(), surface = canvas().getBoundingClientRect()
  check(Math.abs(followed.top + followed.height / 2 - (surface.top + surface.height * .62)) < 1
    && pixel(canvas(), .62)[0] === 255, 'reference box follows the directly edited original')

  press('页面')
  click(field('第 2 页'))
  press('批量套版')
  press('批量换文案')
  edit(field('批量文案'), '第一场\n\n第二场')
  check(!panel('.poster-batch footer input').checked, 'append from a generated page')
  press('一键生成 2 页并展开预览')
  check(thumbs().length === 5 && field('第 3 页').getAttribute('aria-current') === 'page', 'text pages inserted after current')
  press('文字')
  click(panel('.poster-text-row'))
  check(field('文字内容').value === '第一场', 'generated text remains editable')
  edit(field('文字内容'), '改后的文案')
  press('页面')
  click(field('第 4 页'))
  press('文字')
  click(panel('.poster-text-row'))
  check(field('文字内容').value === '第二场', 'sibling retains its own content')

  if (innerWidth === 1440) {
    // Start a fresh document and count real canvas repaints, not React renders.
    flushSync(() => root.render(createElement(TemplateStudio, { key: 'large', open: true, onClose() {} })))
    click(button('海报设计', '.studio-batch-workspace button'))
    await until(() => canvas()?.clientWidth > 150)
    click(field('透明底'))
    press('批量套版')
    inputFiles('批量贴纸文件', Array.from({ length: 50 }, (_, i) =>
      new File([wide], '贴纸-' + i + '.png', { type: 'image/png' })))
    await until(() => queue().length === 50 && !panel('.poster-body').inert)
    press('一键生成 50 页并展开预览')
    await until(() => thumbs().length === 50 && canvas()?.clientWidth > 150)
    check(thumbs().every(c => pixel(c, .22)[0] === 255), 'all 50 thumbnails loaded')
    const paints = new Set()
    const ctx = CanvasRenderingContext2D.prototype
    const clear = ctx.clearRect
    ctx.clearRect = function (...args) {
      if (this.canvas.closest('.poster-thumb')) paints.add(this.canvas)
      return clear.apply(this, args)
    }
    try {
      click(field('第 25 页'))
      await until(() => canvas()?.clientWidth > 150)
      check(!paints.size, 'page switch reuses 50 thumbnails')
      await drag(.22, .7)
      check(paints.size === 1 && paints.has(thumbs()[24]) && pixel(thumbs()[24], .7)[0] === 255,
        'editing repaints just the selected page')
      shortcut('z')
      check(pixel(thumbs()[24], .22)[0] === 255, 'page 25 restored')
    } finally {
      ctx.clearRect = clear
    }
  }
  root.unmount()
  URL.revokeObjectURL(cloud)
}
