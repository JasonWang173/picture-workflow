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
async function exerciseStudio({ createElement, createRoot, flushSync, TemplateStudio }) {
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
}, async t => {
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
          (${exerciseStudio})({ createElement, createRoot, flushSync, TemplateStudio })
            .then(() => finish('pass'), err => finish(String(err)))`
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
    const widths = [1440, 900, 390]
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
  assert.equal(outcome, 'pass', outcome)
})
