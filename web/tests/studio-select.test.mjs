import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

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
