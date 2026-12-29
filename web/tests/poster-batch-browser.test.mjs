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
  const shortcut = (key, ctrlKey = true) => {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ctrlKey })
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
  const drag = (fromY, toY) => {
    const c = canvas(), r = c.getBoundingClientRect()
    c.setPointerCapture = () => {} // Synthetic pointer events have no native capture owner.
    for (const kind of ['pointerdown', 'pointermove', 'pointerup']) {
      const event = new PointerEvent(kind, { isPrimary: true, bubbles: true, pointerId: 14, pointerType: 'mouse',
        clientX: r.left + r.width / 2, clientY: r.top + r.height * (kind === 'pointerdown' ? fromY : toY) })
      flushSync(() => c.dispatchEvent(event))
    }
  }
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
  check(overlay() && getComputedStyle(overlay()).pointerEvents === 'none', 'slot overlay leaves canvas interactive')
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

  inputFiles(null, [wide, new File(['ignored'], 'notes.txt'), square])
  await until(() => queue().length === 2 && !panel('.poster-body').inert)
  check(panel('.poster-notice').textContent.includes('跳过 1') && pixel(canvas(), .36)[3] === 0, 'drop queues only images')
  click(field('移除贴纸 方版.png'))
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
  drag(.36, .68)
  check(all('.poster-designer .studio-handle').length === 9 && panel('.poster-batch-sync button'), 'editable ordinary page')
  shortcut('ArrowRight', false)
  check(pixel(canvas(), .68)[0] === 255 && thumbs().slice(1).every(c => pixel(c, .68)[3] === 0), 'local edit only')
  click(panel('.poster-batch-sync button'))
  check(thumbs().every((c, i) => pixel(c, .68)[i] === 255), 'synchronize only when requested')
  shortcut('z')
  check(pixel(canvas(), .68)[0] === 255 && thumbs().slice(1).every(c => pixel(c, .36)[3] === 255), 'undo sync as a group')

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
      drag(.22, .7)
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
