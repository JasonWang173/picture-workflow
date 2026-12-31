import test from 'node:test'
import { chrome, runStudioBrowser } from './studio-browser.mjs'

async function exerciseDrawing({ createElement, createRoot, flushSync, TemplateStudio, $, all, click, button, check, until }) {
  const source = document.createElement('canvas')
  source.width = 640
  source.height = 480
  const base = source.getContext('2d')
  base.fillStyle = 'white'
  base.fillRect(0, 0, source.width, source.height)
  const blob = type => new Promise(resolve => source.toBlob(resolve, type))
  const png = await blob('image/png')
  const handoffs = [], checks = []
  let batch, override
  // Stub only transport. Exercise the actual composited pixels and both request builders.
  window.fetch = async (url, options = {}) => {
    const path = new URL(url, location.href).pathname
    if (path.endsWith('/limits')) return Response.json({ formats: ['JPEG', 'PNG'], max_files: 10,
      max_file_bytes: 10e6, max_logo_bytes: 10e6, max_batch_bytes: 30e6, max_pixels: 30e6 })
    if (path.endsWith('/preflight')) {
      const { compression, shapes } = JSON.parse(options.body)
      checks.push(shapes)
      return Response.json({ compression, missing: {}, unavailable: [], has_cutout: shapes?.[0]?.fill_mode === 'cutout',
        target_bytes: compression.enabled ? compression.target_kb * 1000 : null })
    }
    if (path.endsWith('/preview') || path.endsWith('/output')) return new Response(png)
    if (path.includes('/batches')) {
      if (path.endsWith('/batches')) batch = JSON.parse(options.body)
      if (options.method === 'PUT') override = JSON.parse(options.body.get('override') || '{}')
      const done = path.endsWith('/start')
      return Response.json({ batch_id: '0123456789abcdef', expected_count: 1, total: 1, status: done ? 'done' : 'uploading',
        uploaded: done ? 1 : 0, succeeded: done ? 1 : 0, failed: 0, cancelled: 0, items: done ? [{
          index: 1, original_name: 'example.jpg', output_name: 'example.png', format: 'png', original_bytes: png.size,
          status: 'done', output_bytes: png.size, warnings: [], output_url: '/api/studio/batches/0123456789abcdef/items/1/output',
        }] : [] })
    }
    return Response.json({ logos: [], recipes: [], fonts: [], snippets: [], presets: [], default_font_id: '' })
  }
  const root = createRoot($('#root'))
  flushSync(() => root.render(createElement(TemplateStudio, {
    open: true, onClose() {}, async onImportFromStudio(target, files) {
      handoffs.push({ target, files, recipe: batch.recipe, override })
      return { total: 1, added: 1 }
    },
  })))
  const input = $('.studio-batch-workspace input[type=file]')
  const transfer = new DataTransfer()
  transfer.items.add(new File([await blob('image/jpeg')], 'example.jpg', { type: 'image/jpeg' }))
  input.files = transfer.files
  flushSync(() => input.dispatchEvent(new Event('change', { bubbles: true })))
  const key = (key, ctrlKey = false) => flushSync(() =>
    window.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey, bubbles: true, cancelable: true })))
  const pixel = (c, x = .5, y = .5) => [...c.getContext('2d').getImageData(c.width * x, c.height * y, 1, 1).data]
  async function draw(poster) {
    const scope = poster ? '.poster-designer ' : '.studio-batch-workspace '
    const find = selector => $(scope + selector)
    const label = name => find('[aria-label="' + name + '"]')
    const frame = poster ? '.poster-canvas-frame' : '.studio-canvas-frame'
    const canvas = () => find(frame + ' canvas')
    await until(() => canvas()?.clientWidth && pixel(canvas())[0] === 255)
    click(button('画图', scope + (poster ? '.poster-tools button' : '.studio-rail-btn')))
    check(all(scope + '.draw-presets button').length === 25, 'all presets')
    click(label('圆角矩形'))
    await until(() => all(scope + '.studio-handle').length === 9)
    click(label('填充颜色'))
    check(find('dialog[open] .draw-sv'), '2D color field')
    click(find('dialog[open] [aria-label="#00FF00"]'))
    await until(() => pixel(canvas()).join() === '0,255,0,255')
    click(find('.draw-apply'))
    click(label('透明挖空'))
    await until(() => pixel(canvas())[3] === 0)
    check(pixel(canvas(), .1, .2)[3] === 255, 'surrounding image remains opaque')
    check(document.documentElement.scrollWidth === innerWidth, 'shape inspector page width')
    for (const panel of [find('.studio-draw-panel'), find('.studio-shape-panel')]) {
      check(!panel?.clientWidth || panel.scrollWidth <= panel.clientWidth + 1, 'shape tools fit ' + panel?.className)
    }
    click(label('返回工具列表'))
    click(label('粗马克笔'))
    await until(() => find('.studio-freehand')?.clientWidth)
    const ink = find('.studio-freehand')
    ink.setPointerCapture = () => {} // Synthetic pointers do not create a native capture.
    const r = ink.getBoundingClientRect()
    const pen = (type, x) => flushSync(() => ink.dispatchEvent(new PointerEvent(type, {
      bubbles: true, pointerId: 73, isPrimary: true, pointerType: innerWidth < 500 ? 'touch' : 'pen',
      clientX: r.x + r.width * x, clientY: r.y + r.height / 2, button: 0,
    })))
    pen('pointerdown', .25)
    for (let i = 1; i < 100; i++) pen('pointermove', .25 + i / 200)
    await until(() => pixel(ink)[3] > 0)
    check(pixel(canvas())[3] === 0, 'draft does not modify recipe')
    pen('pointerup', .75)
    await until(() => pixel(canvas())[3] === 255)
    key('z', true)
    await until(() => pixel(canvas())[3] === 0)
    key('y', true)
    await until(() => pixel(canvas())[3] === 255)
    key('Escape')
    await until(() => !find('.studio-freehand') && find('.studio-shape-panel'))
    check(pixel(canvas(), .5, .45)[3] === 0, 'only the stroke covers the cutout')
    check(document.documentElement.scrollWidth === innerWidth, 'drawing page width')
  }
  await draw(false)
  click($('.studio-topbar-right .studio-btn-primary'))
  await until(() => $('.studio-format'))
  const format = $('.studio-format')
  format.value = 'jpeg'
  flushSync(() => format.dispatchEvent(new Event('change', { bubbles: true })))
  await until(() => button('整批切换为 PNG'))
  check($('.studio-export-modal').textContent.includes('透明挖空'), 'flatten warning identifies cutout')
  click(button('整批切换为 PNG'))
  await until(() => $('.studio-format').value === 'png' && !button('整批切换为 PNG'))
  click(button('导入模板图'))
  await until(() => $('.studio-export-modal .studio-modal-actions button')?.disabled === false)
  click($('.studio-export-modal .studio-modal-actions button'))
  await until(() => handoffs.length === 1)
  check(checks.some(s => s?.[0]?.fill_mode === 'cutout'), 'server preflight checks cutout support')
  // The handoff callback resolves before Studio finishes releasing its export lock.
  await until(() => button('海报设计', '.studio-batch-workspace button')?.disabled === false)
  click(button('海报设计', '.studio-batch-workspace button'))
  await draw(true)
  click(button('导出到模板图', '.poster-export button'))
  await until(() => handoffs.length === 2)
  for (const { target, files, recipe, override } of handoffs) {
    const shapes = [...(recipe.shapes || []), ...Object.values(override.shapes || {}).filter(s => s.added)]
    check(target === 'templates' && files[0].type === 'image/png', 'PNG transferred to workbench')
    check(shapes.length === 2 && shapes[0].fill_mode === 'cutout', 'cutout delivered')
    check(shapes[1].points.length === 2 && shapes[1].z_index > shapes[0].z_index, 'simplified stroke above cutout')
  }
  flushSync(() => root.unmount())
}

test('Drawing on photos and posters supports live ink, undo, cutout alpha and PNG handoff on desktop and mobile',
  { skip: !chrome && 'Set CHROME_BIN to run browser tests' },
  t => runStudioBrowser(t, exerciseDrawing, [1440, 390]))
