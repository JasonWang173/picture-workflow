import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'rolldown'

export const chrome = process.env.CHROME_BIN || [
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  `${process.env.ProgramFiles}/Google/Chrome/Application/chrome.exe`,
  `${process.env.LOCALAPPDATA}/Google/Chrome/Application/chrome.exe`,
  `${process.env['ProgramFiles(x86)']}/Microsoft/Edge/Application/msedge.exe`,
].find(existsSync)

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


export async function runStudioBrowser(t, exercise, widths, withApp = false) {
  const entry = fileURLToPath(new URL('../src/studio-browser-test.ts', import.meta.url))
  const result = await build({
    input: entry, platform: 'browser', write: false, output: { format: 'iife', codeSplitting: false },
    moduleTypes: { '.css': 'empty' }, // CSS is served by the test server below.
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
          import Studio from './TemplateStudio'
          const TemplateStudio = props => createElement(Studio, { account: { username: 'zs', display_name: 'zs' }, ...props })
          ${withApp ? "import App from './App'; import { StudioExport } from './StudioExport'" : ''}
          function finish(status) { parent.postMessage({ width: innerWidth, status }, '*') }
          (${exercise})({ createElement, createRoot, flushSync, TemplateStudio, ${withApp ? "App, StudioExport," : ""} ...(${browserControls})(flushSync) })
            .then(() => finish('pass'), err => finish(err.stack || String(err)))`
      },
    }],
  })
  const editorCode = result.output[0].code
  const cssFiles = Object.fromEntries(
    ['styles', 'loginScreen', 'idleHistoryWall', 'naming', 'templateStudio', 'posterDesigner', 'posterBatch', 'studioDraw', 'styles/liquidGlass', 'namingGlass'].map(name => [
      `/css/${name}.css`,
      readFileSync(fileURLToPath(new URL(`../src/${name}.css`, import.meta.url)), 'utf8'),
    ]),
  )
  const styles = Object.keys(cssFiles).filter(href => href !== '/css/posterDesigner.css').map(href => `<link rel="stylesheet" href="${href}">`).join('')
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
    if (path.startsWith('/api/composition-archive/') && path.endsWith('/image')) {
      const width = req.url.includes('thumb=1') ? 270 : 1080
      const tone = ['#9a5425', '#21514a', '#b44326', '#254867'][Number(path.match(/(\d)\/image$/)?.[1] || 0) % 4]
      return res.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${width * 14 / 9}" viewBox="0 0 270 420">
          <rect width="270" height="420" fill="${tone}"/><circle cx="135" cy="230" r="112" fill="#ffcf92"/>
          <text x="24" y="70" fill="white" font-size="34">新品上市</text></svg>`)
    }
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
