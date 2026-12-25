import test from 'node:test'
import { chrome, runStudioBrowser } from './studio-browser.mjs'

test('poster hover, selection and live transform feedback in desktop and mobile Chrome', {
  skip: !chrome && 'Set CHROME_BIN to run poster feedback checks',
}, t => runStudioBrowser(t, exerciseFeedback, [1440, 390]))

async function exerciseFeedback({ createElement, createRoot, flushSync, TemplateStudio, $, all, button, click, check, until }) {
  const el = selector => $('.poster-designer ' + selector)
  const press = name => click(button(name, '.poster-designer button'))
  const selection = () => el('.studio-text-selection')
  const hover = () => el('.poster-hover-box')
  const hud = () => el('.poster-drag-hud')
  window.fetch = async url => {
    const path = new URL(url, location.href).pathname
    if (path.endsWith('/limits')) return Response.json({ formats: ['PNG'], max_files: 20, max_pixels: 24e6,
      max_logo_bytes: 20e6, max_file_bytes: 20e6, max_batch_bytes: 100e6 })
    return Response.json({ logos: [], fonts: [], default_font_id: '', recipes: [], presets: [] })
  }
  const root = createRoot($('#root'))
  flushSync(() => root.render(createElement(TemplateStudio, { open: true, onClose() {} })))
  click(button('海报设计'))
  await until(() => el('.poster-canvas-frame canvas')?.clientWidth > 0)
  click(el('[aria-label="透明底"]'))
  press('添加')
  const logo = document.createElement('canvas')
  logo.width = logo.height = 320
  const ctx = logo.getContext('2d')
  ctx.fillStyle = '#fff'
  ctx.roundRect(0, 0, 320, 320, 64)
  ctx.fill()
  const data = new DataTransfer()
  data.items.add(new File([await new Promise(resolve => logo.toBlob(resolve))], 'white.png', { type: 'image/png' }))
  const input = el('[aria-label="本地图片"]')
  input.files = data.files
  flushSync(() => input.dispatchEvent(new Event('change', { bubbles: true })))
  await until(() => selection() && !el('.poster-body').inert)

  const canvas = el('.poster-canvas-frame canvas')
  const before = canvas.toDataURL()
  press('深格')
  press('页面')
  // The wrapping toolbar resizes the viewport asynchronously via ResizeObserver.
  const viewport = el('.poster-viewport')
  await until(() => {
    const fit = Math.min((viewport.clientWidth - 100) / 1080, (viewport.clientHeight - 84) / 1920)
    return Math.abs(canvas.getBoundingClientRect().height - 1920 * fit) < 1
  })
  for (const name of ['.poster-zoom', '.poster-drawer', '.poster-canvas-frame']) {
    const node = el(name), bounds = node.getBoundingClientRect()
    check(node.clientWidth > 0 && node.scrollWidth <= node.clientWidth + 1
      && bounds.left >= 0 && bounds.right <= innerWidth + 1, 'no overflow in ' + name)
  }
  const frame = canvas.getBoundingClientRect()
  const scale = frame.width / 1080
  const box = () => selection().getBoundingClientRect()
  const center = rect => [rect.left + rect.width / 2, rect.top + rect.height / 2]
  const initial = box()
  const [cx, cy] = center(initial)
  const outline = getComputedStyle(selection())
  check(outline.outlineWidth === '2px' && outline.boxShadow.includes('inset')
    && all('.poster-designer .studio-handle').length === 9, 'double outline and nine handles')
  // Synthetic events have no native pointer capture. Route subsequent events to the canvas.
  canvas.setPointerCapture = () => {}
  const send = (type, x, y, node = canvas, extra = {}) => flushSync(() => node.dispatchEvent(new PointerEvent(type, {
    pointerType: 'mouse', pointerId: 14, isPrimary: true, bubbles: true, clientX: x, clientY: y, ...extra,
  })))
  const move = (x, y) => send('pointermove', x, y)
  const deselect = () => send('pointerdown', frame.left + 2, frame.top + 2)
  const cursor = () => getComputedStyle(canvas).cursor
  deselect()
  move(cx, cy)
  await until(hover)
  const highlighted = hover().getBoundingClientRect()
  check(!selection() && cursor() === 'pointer' && getComputedStyle(hover()).pointerEvents === 'none', 'editable hover')
  for (const k of ['left', 'top', 'width', 'height']) {
    check(Math.abs(highlighted[k] - initial[k]) < 1, 'hover ' + k + ' expected ' + initial[k] + ', got ' + highlighted[k])
  }
  send('pointerout', cx, cy, canvas, { relatedTarget: canvas.parentElement })
  await until(() => !hover())
  check(!hover() && cursor() === 'default', 'pointer leave clears hover')
  move(cx, cy)
  await until(hover)
  move(frame.left + 2, frame.top + 2)
  await until(() => !hover())
  check(!hover() && cursor() === 'default', 'blank space clears hover')
  send('pointerdown', cx, cy)
  check(!hud() && !hover() && canvas.toDataURL() === before, 'selection and dark grid leave white logo pixels intact')
  move(cx + 15, cy + 18)
  await until(hud)
  const [x, y] = center(box())
  check(hud()?.textContent === 'X ' + Math.round((x - frame.left) / scale) + ' · Y ' + Math.round((y - frame.top) / scale)
    && cursor() === 'grabbing' && getComputedStyle(hud()).pointerEvents === 'none', 'live coordinates in canvas pixels')
  check(hud().getBoundingClientRect().bottom < box().top, 'badge above selection')
  move(cx + 2, cy + 20)
  await until(() => hud().textContent === '已水平居中')
  move(cx + 20, cy + 2)
  await until(() => hud().textContent === '已垂直居中')
  move(cx, frame.top + initial.height / 2 + 1)
  await until(() => box().top <= frame.top + 1)
  check(hud().getBoundingClientRect().top > box().bottom, 'badge flips below a layer near the top')
  move(cx + 2, cy + 2)
  await until(() => hud().textContent === '已居中')
  check(el('.studio-snap-y')
    && getComputedStyle(el('.studio-snap-x')).backgroundColor === 'rgb(255, 59, 127)', 'both center guides')
  send('pointerup', cx, cy)
  check(!hud() && !el('.studio-snap-x') && !el('.studio-snap-y'), 'release clears badge and guides')

  const grab = handle => {
    const node = el('.studio-handle.' + handle)
    const point = center(node.getBoundingClientRect())
    send('pointerdown', ...point, node)
    return point
  }
  for (const handle of ['se', 'e']) {
    const [x, y] = grab(handle)
    move(x + 12, y + 12)
    await until(hud)
    const size = hud()?.textContent.match(/^(\d+) × (\d+) px$/)
    check(size && Math.abs(Number(size[1]) - box().width / scale) < 1
      && Math.abs(Number(size[2]) - box().height / scale) < 1, 'real pixel dimensions for ' + handle)
    send('pointerup', x + 12, y + 12)
    check(!hud(), 'resize feedback clears')
  }
  const [rx, ry] = center(box())
  const [, top] = grab('rotate')
  const radius = ry - top
  move(rx + radius / 2, ry - radius * Math.cos(Math.PI / 6))
  await until(hud)
  check(hud()?.textContent === '30°', 'live rotation angle')
  const rotation = selection().style.transform
  send('pointercancel', rx, ry)
  check(!hud(), 'cancellation clears feedback')
  deselect()
  move(rx, ry)
  await until(hover)
  check(hover()?.style.transform === rotation, 'hover follows rotation')
  press('图层')
  click(el('[title="锁定图层"]'))
  deselect()
  move(rx, ry)
  await until(hover)
  check(hover() && cursor() === 'default', 'locked layer has no edit cursor')
  root.unmount()
}
