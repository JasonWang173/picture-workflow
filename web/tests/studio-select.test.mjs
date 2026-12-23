import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'rolldown'

const chrome = process.env.CHROME_BIN || [
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  `${process.env.ProgramFiles}/Google/Chrome/Application/chrome.exe`,
  `${process.env.LOCALAPPDATA}/Google/Chrome/Application/chrome.exe`,
  `${process.env['ProgramFiles(x86)']}/Microsoft/Edge/Application/msedge.exe`,
].find(existsSync)

test('Studio option rows override the workbench palette, including in a modal dialog', {
  skip: !chrome && 'Set CHROME_BIN to run the browser style test',
}, t => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-select-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }))
  const fixture = join(dir, 'select.html')
  const styles = ['styles', 'idleHistoryWall', 'naming', 'templateStudio'].map(name =>
    `<link rel="stylesheet" href="${new URL(`../src/${name}.css`, import.meta.url)}">`).join('')
  writeFileSync(fixture, `<!doctype html>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src file:; script-src 'unsafe-inline'">
    ${styles}
    <select><option>Portrait</option><option>Landscape</option></select>
    <div class="studio-shell">
      <select class="studio-select studio-format"><option>Original</option><option>JPG</option><option disabled>PNG</option></select>
      <div class="studio-view-controls"><select><option>Fit</option><option>50%</option></select></div>
      <dialog><select><optgroup label="Unit"><option>KB</option><option>MB</option></optgroup></select></dialog>
    </div>
    <script>
      document.querySelector('dialog').showModal()
      const rows = Array.from(document.querySelectorAll('option:not(:checked), optgroup'), row => {
        const css = getComputedStyle(row)
        return [css.color, css.backgroundColor, css.colorScheme]
      })
      document.body.textContent = JSON.stringify(rows)
    </script>`)
  const html = execFileSync(chrome, [
    '--headless', '--force-dark-mode', '--disable-background-networking', '--no-first-run',
    `--user-data-dir=${join(dir, 'profile')}`, '--dump-dom', pathToFileURL(fixture).href,
  ], { windowsHide: true, encoding: 'utf8', timeout: 15000, stdio: 'pipe' })
  const [workbench, format, disabled, zoom, group, unit] = JSON.parse(html.match(/<body>(.+)<\/body>/)[1])
  assert.deepEqual(workbench.slice(0, 2), ['rgb(216, 214, 206)', 'rgb(28, 31, 28)'])
  for (const row of [format, zoom, group, unit]) {
    assert.deepEqual(row, ['rgb(27, 35, 55)', 'rgb(255, 255, 255)', 'light'])
  }
  assert.notEqual(disabled[0], format[0])
  assert.equal(disabled[1], format[1])
})

// Exercise the real React editor and workbench CSS in a fixed viewport. Only the
// picker handles and HTTP responses are simulated. No native permissions are used.
function browserControls(flushSync) {
  const $ = selector => document.querySelector(selector)
  const all = selector => [...document.querySelectorAll(selector)]
  const wait = () => new Promise(resolve => setTimeout(resolve, 30))
  const click = button => {
    if (!button || button.disabled) throw Error('Unavailable button ' + button?.textContent)
    button.focus()
    flushSync(() => button.click())
  }
  const button = (text, selector = 'button') => all(selector).find(el => el.textContent.trim() === text)
  const check = (ok, description) => { if (!ok) throw Error(description) }
  const rect = selector => $(selector).getBoundingClientRect()
  check(innerHeight === 900 && innerWidth === Number(location.search.slice(1)), 'unexpected frame dimensions')
  const until = (predicate, timeoutMs = 10000) => new Promise((resolve, reject) => {
    if (predicate()) return resolve()
    let settled = false
    const finish = ok => {
      if (settled) return
      settled = true
      observer.disconnect()
      clearInterval(poller)
      clearTimeout(timer)
      if (ok) resolve()
      else reject(Error('timed out: ' + ($('[role=alert]')?.textContent
        || $('.studio-overwrite-dialog [role=status]')?.textContent
        || $('.studio-export-modal [role=status]')?.textContent || predicate)))
    }
    const probe = () => { if (predicate()) finish(true) }
    const observer = new MutationObserver(probe)
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true })
    const poller = setInterval(probe, 25)
    const timer = setTimeout(() => finish(predicate()), timeoutMs)
  })
  return { $, all, wait, click, button, check, rect, until }
}

async function exerciseStudio({ createElement, createRoot, flushSync, TemplateStudio, $, all, wait, click, button, check, rect, until }) {
  const canvas = document.createElement('canvas')
  canvas.width = 128
  canvas.height = 96
  const png = Uint8Array.from(atob(canvas.toDataURL().split(',')[1]), ch => ch.charCodeAt(0))
  // Exercise all three acknowledgement variants across the existing viewports.
  const { rename, warnings, acknowledgement } = {
    1440: { rename: false, warnings: ['PNG 已量化颜色'], acknowledgement: '已核对 2 张画质或尺寸提示' },
    900: { rename: true, warnings: [], acknowledgement: '同意清理 2 张变名后的旧图' },
    390: { rename: true, warnings: ['PNG 已量化颜色'], acknowledgement: '已核对 2 张画质或尺寸提示，同意清理 2 张变名后的旧图' },
  }[innerWidth]
  let requests = 0
  let writes = 0
  const handles = ['白.png', '蓝.PNG'].map(name => ({
    name, kind: 'file', getFile: async () => new File([png], name, { type: 'image/png', lastModified: 1 }),
    isSameEntry(other) { return other === this },
    async queryPermission() { return this.granted ? 'granted' : 'prompt' },
    async requestPermission() {
      if (++requests === 2) throw new DOMException('expired', 'SecurityError')
      this.granted = true
      return 'granted'
    },
    async createWritable() { return { async write() {}, async close() { writes++ } } },
  }))
  window.showOpenFilePicker = async () => handles
  window.showDirectoryPicker = async () => ({
    kind: 'directory', name: '图库', async *values() { yield* handles },
    queryPermission: async () => 'granted',
    resolve: async handle => [handle.name],
    async getFileHandle(name) {
      const handle = handles.find(file => file.name === name)
      if (!handle) throw new DOMException('missing', 'NotFoundError')
      return handle
    },
  })
  window.fetch = async (path, opts) => {
    if (path.endsWith('limits')) return Response.json({ formats: ['PNG'], max_files: 3, max_file_bytes: 1e6,
      max_pixels: 3e7, max_batch_bytes: 1e7 })
    if (path.endsWith('preflight')) {
      const { compression } = JSON.parse(opts.body)
      return Response.json({ compression, missing: {}, unavailable: [],
        target_bytes: compression.enabled ? compression.target_kb * 1000 : null })
    }
    if (path.endsWith('/output')) return new Response(png)
    if (path.includes('/batches')) {
      const id = '1234567890abcdef'
      const done = path.endsWith('/start')
      const items = handles.map(({ name }, i) => ({
        index: i + 1, status: 'done', original_name: name, original_bytes: png.length,
        output_url: '/api/studio/batches/' + id + '/items/' + (i + 1) + '/output',
        output_name: 'copy.png', output_bytes: png.length, format: 'png', width: 128, height: 96,
        warnings, target_kb: 300,
      }))
      return Response.json({ batch_id: id, status: done ? 'done' : 'uploading', items: done ? items : [],
        total: 2, expected_count: 2, uploaded: done ? 2 : 0, succeeded: done ? 2 : 0, failed: 0, cancelled: 0 })
    }
    return Response.json({ fonts: [], default_font_id: '', logos: [], recipes: [] })
  }
  const root = createRoot($('#root'))
  flushSync(() => root.render(createElement(TemplateStudio, { onClose() {} })))
  await wait()
  click(button('添加图片'))
  for (let i = 0; i < 30 && !$('.studio-canvas-frame'); i++) await wait()
  check(all('.studio-thumb').length === 2 && $('.studio-view-controls'), 'multi-image import')
  check(all('.studio-import-row').length === 1 && $('.studio-topbar .studio-edit-scope'), 'one import and scope')
  click(button('添加文件夹'))
  await wait()
  const picks = all('.studio-pick-grid input')
  check(picks.length === 2 && !picks[0].checked && $('.studio-pick-grid').textContent.includes('图库/白.png'), 'relative names and remaining quota')
  click(button('全选', '.studio-picker-dialog button'))
  check(button('添加选中图片 (2)').disabled, 'over quota')
  click(picks[0])
  check(!button('添加选中图片 (1)').disabled, 'one selected')
  click(button('取消', '.studio-picker-dialog button'))
  check(all('.studio-thumb').length === 2, 'cancel preserves queue')
  check($('.studio-topbar').scrollWidth <= innerWidth, 'top bar overflow')
  const nav = text => button(text, '.studio-rail-btn')
  check(!nav('全部'), 'no duplicate all tab')
  click(nav('文字'))
  const drawer = rect('.studio-drawer')
  const stage = rect('.studio-stage-wrap')
  const add = button('添加文字')
  click(add)
  const panel = rect('.studio-inspector')
  check(rect('.studio-drawer').width === 0 && panel.x === drawer.x && stage.width === rect('.studio-stage-wrap').width, 'single param column')
  if (innerWidth > 760) {
    check(rect('.studio-rail').width === 56 && panel.x >= stage.right - 1, 'three columns')
    check(stage.width > panel.width && $('.studio-inspector-content').scrollHeight <= $('.studio-inspector-content').clientHeight + 1,
      'text panel overflow ' + $('.studio-inspector-content').scrollHeight + '/' + $('.studio-inspector-content').clientHeight)
  } else check(panel.top >= stage.bottom - 1 && stage.width === innerWidth, 'narrow lower panel')
  check(all('.studio-looks button').length === 4 && !$('.studio-advanced').open, 'compact presets')
  const editor = $('textarea[aria-label="文字内容"]')
  editor.focus()
  editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(editor, '中文输入')
  flushSync(() => editor.dispatchEvent(new InputEvent('input', { bubbles: true, data: '中文输入', isComposing: true })))
  editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', isComposing: true, bubbles: true }))
  editor.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中文输入' }))
  await wait()
  check(document.activeElement === editor && editor.value === '中文输入' && $('.studio-thumb.is-active').textContent.includes('白'), 'IME focus or queue changed')
  click(button('背景', '[role=tab]'))
  check(!$('.studio-looks') && all('[role=tabpanel]').length === 1, 'one effect at a time')
  click($('[aria-label="返回工具列表"]'))
  check(document.activeElement === add && !$('.studio-inspector'), 'return focus')
  click(nav('裁剪'))
  await wait()
  check(all('.studio-section-body > .studio-preset-grid .studio-preset-btn').length === 4 &&
    !$('.studio-crop-fine').open, 'four crop presets')
  check(all('.studio-crop-window i').length === 8, 'eight crop handles')
  click(button('完成裁剪'))
  check(!$('.studio-crop-window'), 'finish crop')
  click($('.studio-topbar-right .studio-btn-primary'))
  await wait()
  click(button('覆盖原图'))
  await wait()
  const format = $('.studio-export-modal .studio-format')
  const change = value => {
    format.value = value
    flushSync(() => format.dispatchEvent(new Event('change', { bubbles: true })))
  }
  change('original')
  await wait()
  const modal = $('.studio-export-modal')
  check(modal.open && modal.textContent.includes('需浏览器确认授权 2 张'), 'permission count')
  check(modal.textContent.includes('白.png → 白.png') && !modal.querySelector('.studio-naming'), 'default original name')
  change('png')
  await wait()
  check(modal.textContent.includes('蓝.PNG → 蓝.PNG') && !modal.textContent.includes('张散图'), 'same encoding keeps the full filename')
  change('jpeg')
  await wait()
  check(modal.textContent.includes('白.png → 白.jpg') && modal.textContent.includes('其中 2 张散图'), 'conversion needs parent')
  click(modal.querySelector('.studio-review-first input'))
  await wait()
  check(modal.querySelector('.studio-naming') && modal.textContent.includes('001'), 'custom numbering')
  check(requests === 0, 'opening the panel prompted')
  check(modal.scrollWidth <= modal.clientWidth + 1, 'export panel overflow')
  if (!rename) click(modal.querySelector('.studio-review-first input'))
  change('original')
  await until(() => !modal.querySelector('.studio-modal-actions button')?.disabled)
  click(modal.querySelector('.studio-modal-actions button'))
  if (!rename) {
    await until(() => button('继续授权'))
    check(requests === 2 && !writes, 'expiry should pause the batch')
    click(button('继续授权'))
  }
  await until(() => $('.studio-overwrite-dialog[open]'))
  const label = $('.studio-overwrite-dialog label').textContent.trim()
  check(label === acknowledgement, 'unexpected acknowledgement: ' + label)
  check(!writes && button('确认覆盖原图').disabled, 'separate risk acknowledgement')
  click($('.studio-overwrite-dialog input'))
  check(!button('确认覆盖原图').disabled, 'acknowledgement enables confirmation')
  if (rename) return root.unmount()
  check(requests === 3, 'only the pending file should request permission again')
  check($('[aria-label="查看成品 白.png"]') && !$('.studio-result-grid').textContent.includes('copy.png'),
    'review must show the actual overwrite targets')
  click(button('确认覆盖原图'))
  await until(() => $('.studio-batch-panel')?.textContent.includes('已验证 2 张'))
  check(writes === 2 && requests === 3 && button('导出成品').disabled, 'idempotent completion')
  root.unmount()
}

test('Studio uses one settings panel, preserves IME focus and previews safe exports on wide, medium and narrow screens', {
  skip: !chrome && 'Set CHROME_BIN to run the browser editor test',
}, t => runStudioBrowser(t, exerciseStudio, [1440, 900, 390]))

test('Four distinct images share batch edits, automatically refresh previews and submit matching settings', {
  skip: !chrome && 'Set CHROME_BIN to run the browser editor test',
}, t => runStudioBrowser(t, exerciseBatch, [1440]))

async function exerciseBatch({ createElement, createRoot, flushSync, TemplateStudio, $, all, wait, click, button, check, until }) {
  const nav = name => click(button(name, '.studio-rail-btn'))
  const choose = i => click(all('.studio-thumb')[i])
  const field = label => $('[aria-label="' + label + '"]')
  const set = (el, value) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value)
    flushSync(() => el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })))
  }
  const limit = () => $('#studio-compression-limit')
  const size = () => $('.studio-output-size').title
  const local = () => click(button('仅当前图'))
  const batch = () => click(button('批量编辑'))
  const save = () => click($('.studio-topbar-right .studio-btn-primary'))
  const badges = () => all('.studio-thumb').map(el => el.querySelector('i') ? '1' : '0').join('')
  const inputs = []
  for (const i of [0, 1, 2, 3]) {
    const canvas = document.createElement('canvas')
    canvas.width = 400 + i * 45
    canvas.height = 310 + i * 20
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = ['red', 'green', 'blue', 'orange'][i]
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    const blob = await new Promise(resolve => canvas.toBlob(resolve))
    inputs.push(new File([blob], i + '.png', { type: 'image/png', lastModified: i }))
  }
  window.showOpenFilePicker = async () => inputs.map(file => ({
    name: file.name, kind: 'file', getFile: async () => file, queryPermission: async () => 'granted',
    isSameEntry(other) { return this === other },
  }))
  const team = { id: 'team', name: 'Team', updated_at: 'v2', recipe: {
    compression: { target_kb: 250, output_format: 'png' }, texts: [{ id: 'team-title', content: 'Team' }],
  } }
  const logo = { id: 'brand', name: 'Brand', file_url: URL.createObjectURL(inputs[0]) }
  let release, created
  const previews = [], preflight = [], uploaded = []
  window.fetch = async (path, opts = {}) => {
    if (path.endsWith('/limits')) return Response.json({ formats: ['PNG'], max_files: 10, max_file_bytes: 1e6,
      max_pixels: 3e7, max_batch_bytes: 1e7 })
    if (path.endsWith('/preview')) {
      const body = opts.body
      const file = body.get('image')
      const recipe = JSON.parse(body.get('recipe'))
      const override = JSON.parse(body.get('override'))
      const config = { ...recipe.compression, ...override?.compression }
      const bytes = (config.target_kb * 100) + Number(file.name[0])
      previews.push({ name: file.name, recipe, override, signal: opts.signal, bytes })
      // Hold one old request even after abort, so controller identity must guard the UI.
      if (config.target_kb === 170) await new Promise(resolve => { release = resolve })
      const meta = { bytes, original_bytes: file.size, width: 800, height: 800,
        format: config.output_format === 'original' ? 'png' : config.output_format,
        target_kb: config.enabled ? config.target_kb : null }
      return new Response(new Uint8Array(bytes), { headers: { 'X-Studio-Metadata': encodeURIComponent(JSON.stringify(meta)) } })
    }
    if (path.endsWith('/preflight')) {
      const { compression } = JSON.parse(opts.body)
      preflight.push(compression)
      return Response.json({ compression, missing: {}, unavailable: [], target_bytes: compression.enabled ? compression.target_kb * 1000 : null })
    }
    if (path.includes('/batches')) {
      if (path.endsWith('/batches')) created = JSON.parse(opts.body)
      if (opts.method === 'PUT') uploaded[Number(path.split('/').pop()) - 1] = {
        name: opts.body.get('file').name, override: JSON.parse(opts.body.get('override')),
      }
      const done = path.endsWith('/start')
      const items = inputs.map((f, i) => ({ index: i + 1, original_name: f.name, original_bytes: f.size,
        status: 'done', output_name: i + '.jpg', format: 'jpeg', output_bytes: 15000 + i, width: 800, height: 800 }))
      return Response.json({ batch_id: '1234567890abcdef', expected_count: 4, total: 4, failed: 0, cancelled: 0,
        status: done ? 'done' : 'uploading', uploaded: done ? 4 : 0, succeeded: done ? 4 : 0, items: done ? items : [] })
    }
    return Response.json({ logos: [logo], fonts: [], default_font_id: '', recipes: [team] })
  }
  const root = createRoot($('#root'))
  flushSync(() => root.render(createElement(TemplateStudio, { onClose() {} })))
  await wait()
  click(button('添加图片'))
  await until(() => all('.studio-thumb').length === 4)
  check(limit().value === '300' && !button('确认'), 'default or manual confirmation')
  local()
  choose(1)
  nav('配方')
  click(button('一键套用'))
  nav('文件')
  check(limit().value === '250' && badges() === '0100', 'local recipe')
  choose(0)
  check(limit().value === '300', 'local recipe leaked')
  batch()
  nav('配方')
  window.confirm = () => true
  click(button('一键套用'))
  check(badges() === '0000', 'team reset')
  click(button('撤销'))
  check(badges() === '0100', 'undo team recipe')
  click(button('重做'))
  nav('文件')
  for (let i = 0; i < 4; i++) {
    choose(i)
    check(limit().value === '250' && $('.studio-format').value === 'png', 'team output ' + i)
  }
  local()
  choose(1)
  set(limit(), '180')
  click(field('缩小优先'))
  set($('.studio-format'), 'jpeg')
  check($('.studio-compression-card [role=status]').textContent.includes('仅当前图'), 'local scope')
  await until(() => size().endsWith('→ 18001 字节'))
  check(previews.at(-1).override.compression.target_kb === 180, 'local preview ignored cap')
  choose(2)
  click(field('开启图片压缩'))
  check(limit().disabled && badges() === '0110', 'local off')
  choose(0)
  batch()
  check(limit().value === '250' && !limit().disabled && field('清晰度优先').checked && badges() === '0110', 'scope erased edits')
  save()
  await until(() => $('.studio-check strong'))
  check(preflight.length === 3 && preflight.some(c => !c.enabled) && preflight.some(c => c.target_kb === 180 &&
    c.output_format === 'jpeg' && c.strategy === 'compact'), 'mixed preflight')
  click(button('覆盖原图'))
  await until(() => $('.studio-export-modal').textContent.includes('1.png → 1.jpg'))
  check($('.studio-export-modal').textContent.includes('0.png → 0.png'), 'mixed original names')
  click(button('取消', '.studio-export-modal button'))
  click(field('清晰度优先'))
  click(button('统一为本图格式'))
  click(button('统一为本图上限'))
  check(badges() === '0000', 'same value reapply left stale badges')
  set(limit(), '9')
  save()
  check(!$('.studio-export-modal') && limit().getAttribute('aria-invalid') === 'true', 'invalid cap must block saving')
  flushSync(() => limit().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  check(limit().value === '250', 'restore valid cap')
  limit().focus()
  set(limit(), '1')
  set(limit(), '15')
  set(limit(), '150')
  click(button('撤销'))
  check(limit().value === '250', 'one undo for whole input')
  click(button('重做'))
  check(limit().value === '150', 'redo cap')
  set(limit(), '170')
  await until(() => release)
  const old = previews.at(-1)
  choose(1)
  choose(3)
  choose(2)
  set(limit(), '150')
  await until(() => size().endsWith('→ 15002 字节'))
  check(old.signal.aborted && previews.at(-2) === old, 'switches failed to debounce/abort')
  release()
  await wait()
  check(size().endsWith('→ 15002 字节') && !$('.studio-server-preview-img'), 'late preview overwrote the active file')
  set(field('大小单位'), 'MB')
  check(limit().value === '0.15', 'decimal units')
  set(field('大小单位'), 'KB')
  click(field('开启图片压缩'))
  choose(3)
  check(limit().disabled, 'batch off')
  click(field('开启图片压缩'))
  set($('.studio-format'), 'original')
  choose(0)
  check($('.studio-format').value === 'original', 'original format')
  nav('裁剪')
  click(all('.studio-preset-btn')[3])
  nav('水印')
  click($('.studio-logo-tile'))
  click(field('左上'))
  nav('文字')
  click(button('编辑当前文字'))
  set(field('文字内容'), 'Before')
  click(field('居中'))
  local()
  choose(1)
  set(field('文字内容'), 'Local')
  click($('[title="右对齐"]'))
  nav('裁剪')
  click(all('.studio-preset-btn')[2])
  click($('[title="水平翻转"]'))
  nav('水印')
  click(button('编辑当前水印'))
  set(field('不透明度'), '42')
  click(button('全屏水印'))
  nav('图层')
  click(field('上移水印 1'))
  click(field('隐藏Local'))
  click(field('锁定Local'))
  choose(0)
  batch()
  click(field('锁定Before'))
  click(field('解锁Before'))
  click(field('隐藏Before'))
  click(field('显示Before'))
  click(field('上移水印 1'))
  nav('裁剪')
  click(all('.studio-preset-btn')[3])
  set(field('放大'), '120')
  await until(() => button('完成裁剪'))
  click(button('完成裁剪'))
  await until(() => $('.studio-canvas-frame canvas')?.width === 800)
  // Dispatch a real pointer sequence, simulating only native pointer capture.
  const canvas = $('.studio-canvas-frame canvas')
  canvas.setPointerCapture = () => {}
  const box = canvas.getBoundingClientRect()
  for (const [event, x] of [['pointerdown', .1], ['pointermove', .14], ['pointerup', .14]]) {
    flushSync(() => canvas.dispatchEvent(new PointerEvent(event, { isPrimary: true, pointerId: 7,
      clientX: box.left + x * box.width, clientY: box.top + box.height * .8, bubbles: true })))
  }
  flushSync(() => canvas.dispatchEvent(new MouseEvent('dblclick', { bubbles: true,
    clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 })))
  const inline = field('画布文字编辑')
  set(inline, 'Cancel me')
  flushSync(() => inline.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  check(field('文字内容').value === 'Before', 'cancel shared text')
  choose(1)
  check(field('文字内容').value === 'Local', 'cancel must restore local text')
  choose(0)
  nav('水印')
  click(button('编辑当前水印'))
  click(button('单个水印'))
  set(field('大小'), '20')
  set(field('不透明度'), '85')
  nav('文字')
  click(button('编辑当前文字'))
  set(field('文字内容'), 'Final')
  click($('[title="左对齐"]'))
  click(field('亮黄黑边'))
  set(field('旋转'), '15')
  set(field('超宽处理'), 'shrink')
  click(button('背景', '[role=tab]'))
  click($('[role=tabpanel] input[type=checkbox]'))
  click(button('投影', '[role=tab]'))
  click($('[role=tabpanel] input[type=checkbox]'))
  click($('[title="复制文字"]'))
  nav('图层')
  click(field('删除Final'))
  check(all('.studio-stack-row').length === 2, 'batch duplicate/delete')
  nav('文件')
  set($('.studio-format'), 'jpeg')
  click(field('缩小优先'))
  set(limit(), '151')
  set(limit(), '150')
  check(badges() === '0100' && $('.studio-compression-card').textContent.includes('已应用到全部 4 张'), 'scope or badges')
  const last = []
  for (let i = 0; i < 4; i++) {
    choose(i)
    check(limit().value === '150' && field('缩小优先').checked && $('.studio-format').value === 'jpeg', 'file controls ' + i)
    await until(() => size().endsWith('→ ' + (15000 + i) + ' 字节'))
    const row = previews.at(-1)
    last.push(row)
    const { resize_crop: crop, texts, watermarks, compression } = row.recipe
    const [txt] = texts, [wm] = watermarks
    check(row.name === inputs[i].name && compression.strategy === 'compact' && compression.target_kb === 150 &&
      compression.output_format === 'jpeg' && crop.preset === '800x800' && crop.zoom_pct === 120 &&
      crop.offset_x_pct < 0, 'preview settings ' + i)
    check(texts.length === 1 && txt.content === 'Final' && txt.align === 'left' && txt.rotation === 15 &&
      txt.overflow_mode === 'shrink' && txt.enabled && !txt.locked && txt.stroke_enabled && txt.bg_enabled &&
      txt.shadow_enabled, 'text settings ' + i)
    check(watermarks.length === 1 && wm.z_index > txt.z_index && wm.anchor === 'top_left' && wm.mode === 'single' &&
      wm.opacity === .85 && wm.scale_pct === 20 && wm.logo_id === 'brand', 'logo and stacking ' + i)
    check(JSON.stringify(row.override) === JSON.stringify(i === 1 ? { resize_crop: { flip_horizontal: true } } : null),
      'unrelated override ' + i + ' ' + JSON.stringify(row.override))
  }
  const count = previews.length
  choose(1)
  click(field('成品预览'))
  await until(() => $('.studio-server-preview-img'))
  check(previews.length === count && size().endsWith('→ 15001 字节'), 'cached precision preview')
  click(button('返回实时编辑'))
  preflight.length = 0
  save()
  await until(() => $('.studio-check strong'))
  click($('.studio-review-first input'))
  click(button('纯序号'))
  set(field('名称前缀'), 'Batch')
  set(field('起始序号'), '12')
  click($('.studio-export-modal .studio-modal-actions button'))
  await until(() => $('.studio-batch-head')?.textContent.includes('成功 4 张'))
  check(preflight.length === 1 && JSON.stringify(preflight[0]) === JSON.stringify(created.recipe.compression), 'preflight mismatch')
  check(created.expected_count === 4 && created.name_prefix === 'Batch' && created.sequence_start === 12 &&
    created.naming_mode === 'sequence', 'batch naming')
  last.forEach((row, i) => check(JSON.stringify(row.recipe) === JSON.stringify(created.recipe) &&
    JSON.stringify(row.override) === JSON.stringify(uploaded[i].override) && row.name === uploaded[i].name, 'batch differs ' + i))
  root.unmount()
  URL.revokeObjectURL(logo.file_url)
}

async function runStudioBrowser(t, exercise, widths) {
  const entry = fileURLToPath(new URL('../src/studio-browser-test.ts', import.meta.url))
  const result = await build({
    input: entry, platform: 'browser', write: false, output: { format: 'iife' },
    transform: { define: { 'process.env.NODE_ENV': '"production"' } },
    onLog(level, log, fallback) { if (log.code !== 'MODULE_LEVEL_DIRECTIVE') fallback(level, log) },
    plugins: [{
      name: 'studio-browser-test',
      resolveId(id) { if (id === entry) return id },
      load(id) {
        if (id !== entry) return
        return `import { createElement } from 'react'
          import { createRoot } from 'react-dom/client'
          import { flushSync } from 'react-dom'
          import TemplateStudio from './TemplateStudio'
          function finish(status) { parent.postMessage({ width: innerWidth, status }, '*') }
          (${exercise})({ createElement, createRoot, flushSync, TemplateStudio, ...(${browserControls})(flushSync) })
            .then(() => finish('pass'), err => finish(err.stack || String(err)))`
      },
    }],
  })
  const editorCode = result.output[0].code
  const cssFiles = Object.fromEntries(
    ['styles', 'idleHistoryWall', 'naming', 'templateStudio'].map(name => [
      `/css/${name}.css`,
      readFileSync(fileURLToPath(new URL(`../src/${name}.css`, import.meta.url)), 'utf8'),
    ]),
  )
  const styles = Object.keys(cssFiles).map(href => `<link rel="stylesheet" href="${href}">`).join('')
  const editorHtml = `<!doctype html><meta charset="utf-8">${styles}<body><div id="root"></div>
    <script>window.onerror = status => parent.postMessage({ width: innerWidth, status }, '*')</script><script src="/editor.js"></script>`
  const runnerHtml = `<!doctype html><meta charset="utf-8"><body><script>
    const widths = ${JSON.stringify(widths)}
    const report = status => fetch('/done', { method: 'POST', body: status }).catch(() => {})
    const run = () => {
      const frame = document.createElement('iframe')
      frame.width = widths.shift()
      frame.height = 900
      frame.src = '/editor.html?' + frame.width
      document.body.replaceChildren(frame)
    }
    window.onmessage = ({ data }) => {
      if (data.status === 'pass' && widths.length) run()
      else report(data.status === 'pass' ? 'pass' : data.width + 'px ' + data.status)
    }
    run()
  </script>`

  let resolveDone
  const done = new Promise(resolve => { resolveDone = resolve })
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname
    if (req.method === 'POST' && path === '/done') {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', chunk => { body += chunk })
      req.on('end', () => { res.end('ok'); resolveDone(body) })
      return
    }
    if (path === '/viewports.html') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(runnerHtml)
    if (path === '/editor.html') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(editorHtml)
    if (path === '/editor.js') return res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }).end(editorCode)
    if (cssFiles[path]) return res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' }).end(cssFiles[path])
    res.writeHead(404).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  // Run in real wall-clock time on localhost so off-thread Blob/WebCrypto calls
  // are never starved by Chrome's --virtual-time-budget timer fast-forwarding.
  const dir = mkdtempSync(join(tmpdir(), 'studio-editor-'))
  const child = spawn(chrome, [
    '--headless', '--force-dark-mode', '--disable-background-networking', '--disable-extensions', '--no-first-run',
    '--force-device-scale-factor=1', '--window-size=1536,1000',
    `--user-data-dir=${join(dir, 'profile')}`, `http://127.0.0.1:${port}/viewports.html`,
  ], { windowsHide: true, stdio: 'ignore' })
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill()
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 2000)
        child.once('exit', () => { clearTimeout(timer); resolve() })
      })
    }
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch {}
  })
  const outcome = await Promise.race([
    done,
    new Promise((_, reject) => child.once('exit', code => reject(Error('Chrome exited early: ' + code)))),
    new Promise((_, reject) => setTimeout(() => reject(Error('Browser editor test timed out after 30s')), 30000).unref()),
  ])
  const line = outcome.match(/at exercise\w+ .*editor\.js:(\d+):/)
  const failedStep = line ? editorCode.split('\n')[Number(line[1]) - 1]?.trim() : ''
  assert.equal(outcome, 'pass', [outcome, failedStep].filter(Boolean).join('\n'))
}
