import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { build } from 'rolldown'
import { chrome, runStudioBrowser } from './studio-browser.mjs'

const require = createRequire(import.meta.url)
const bundle = await build({
  input: fileURLToPath(new URL('../src/compositionArchiveStore.ts', import.meta.url)),
  write: false, platform: 'node', external: ['react'], output: { format: 'esm' },
})
const source = bundle.output.find((item) => item.type === 'chunk').code
  .replaceAll('"react"', JSON.stringify(pathToFileURL(require.resolve('react')).href))
const { getArchiveSnapshot, readCompositionArchive, updateArchiveRecords } =
  await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)

test('reopening uses the list cache and an in-flight refresh preserves newer changes', async (context) => {
  let now = Date.parse('2026-11-13T12:00:00Z')
  context.mock.method(Date, 'now', () => now)
  const active = { id: '1', section: 'history', saved_at: new Date(now).toISOString(), expires_at: new Date(now + 120_000).toISOString() }
  const expired = { ...active, id: 'expired', expires_at: new Date(now - 1).toISOString() }
  let resolveRead
  const fetch = context.mock.method(globalThis, 'fetch', () => new Promise((resolve) => { resolveRead = resolve }))

  const first = readCompositionArchive()
  assert.equal(readCompositionArchive(), first)
  resolveRead(Response.json({ items: [active, expired] }))
  await first
  assert.deepEqual(getArchiveSnapshot().items, [active])
  await readCompositionArchive()
  assert.equal(fetch.mock.callCount(), 1)

  now += 61_000
  const refresh = readCompositionArchive()
  assert.equal(getArchiveSnapshot().loading, true)
  assert.deepEqual(getArchiveSnapshot().items, [active])
  const moved = { ...active, section: 'trash' }
  const downloaded = { ...active, id: '2' }
  updateArchiveRecords([moved, downloaded])
  resolveRead(Response.json({ items: [active] }))
  await refresh
  assert.deepEqual(getArchiveSnapshot().items, [moved, downloaded])
  assert.equal(fetch.mock.callCount(), 2)

  const forced = readCompositionArchive(true)
  resolveRead(new Response(null, { status: 503 }))
  await forced
  assert.deepEqual(getArchiveSnapshot().items, [moved, downloaded])
  assert.ok(getArchiveSnapshot().error)
  now += 60_000
  const afterExpiry = readCompositionArchive()
  assert.deepEqual(getArchiveSnapshot().items, [])
  resolveRead(Response.json({ items: [] }))
  await afterExpiry
})

test('same legacy image IDs from different devices remain distinct in shared updates', async (context) => {
  const now = Date.now()
  const one = { id: 'same-id', archive_key: 'owner-one~same-id', section: 'history', saved_at: new Date(now).toISOString(), expires_at: new Date(now + 60000).toISOString() }
  const two = { ...one, archive_key: 'owner-two~same-id' }
  context.mock.method(globalThis, 'fetch', async () => Response.json({ items: [one, two] }))
  await readCompositionArchive(true)
  assert.equal(getArchiveSnapshot().items.length, 2)
  updateArchiveRecords([{ ...one, section: 'trash' }])
  assert.deepEqual(getArchiveSnapshot().items.map(item => [item.archive_key, item.section]), [[one.archive_key, 'trash'], [two.archive_key, 'history']])
})

test('naming drafts follow the account and archive actions respect per-item permissions on desktop and mobile', {
  skip: !chrome && 'Set CHROME_BIN to run the account workflow test',
}, t => runStudioBrowser(t, exerciseAccountTools, [1440, 390], true))

async function exerciseAccountTools({ createElement, createRoot, flushSync, App, $, all, click, button, check, until }) {
  // The two same-origin frames share sessionStorage. Each starts with a different account.
  const username = innerWidth > 960 ? 'zs' : 'ls'
  sessionStorage.setItem('workbench-tab-confirmed-user', username)
  const account = { username, display_name: username }
  const date = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
  const saved_at = new Date().toISOString(), expires_at = new Date(Date.now() + 86400000).toISOString()
  const writes = [], reads = [], downloads = []
  localStorage.removeItem('space-station:theme')
  const batches = [
    { title: date + '-' + username + '（1）', owner: username, count: 55 },
    { title: date + '-bob（2）', owner: 'bob', count: 1 },
    { title: date + '（3）', owner: '', count: 1 },
  ]
  const records = batches.flatMap(({ title, owner, count }, number) =>
    Array.from({ length: count }, (_, i) => ({
      id: 'item' + number + '-' + i, archive_key: 'source~' + number + '-' + i, name: (owner || 'legacy') + i + '.jpg',
      username: owner, can_manage: owner === username, template_name: i < 49 ? '春日' : '晚茶', product_name: '拿铁' + i,
      section: 'history', saved_at, expires_at, download_folder: title,
    })))
  records.push({ ...records[0], id: 'old', archive_key: 'source~old', section: 'trash', name: '旧海报.jpg' })
  const allTrash = () => records.filter(r => r.section === 'trash')
  const revoke = URL.revokeObjectURL.bind(URL)
  const revoked = []
  URL.revokeObjectURL = url => { revoked.push(url); revoke(url) }
  HTMLAnchorElement.prototype.click = function () { downloads.push([this.href, this.download]) }
  let failZip = false
  const namingProducts = [], namingRules = []
  window.fetch = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url, location.href)
    if (pathname === '/api/auth/session') return Response.json({ account })
    if (pathname === '/api/naming/rules') {
      if (init.method === 'POST') {
        const rule = { ...JSON.parse(init.body), id: namingRules.length ? 'team' + namingRules.length : 'team', builtin: false }
        namingRules.push(rule)
        return Response.json({ rule }, { status: 201 })
      }
      return Response.json({ rules: [{ id: 'guangyi', name: '广义新视频', builtin: true }, ...namingRules] })
    }
    if (pathname === '/api/naming/products') {
      if (init.method === 'POST') {
        const body = JSON.parse(init.body)
        check(Object.keys(body).sort().join() === 'product,product_id', 'only product metadata leaves browser')
        const product = { ...body, id: 'tea' }
        namingProducts.splice(0, namingProducts.length, product)
        return Response.json({ product })
      }
      return Response.json({ products: namingProducts })
    }
    if (pathname === '/api/composition-archive') {
      reads.push(searchParams)
      check(searchParams.get('scope') === 'team' && !searchParams.has('viewer'), 'shared team request')
      const visible = records.filter(item => item.section === searchParams.get('section'))
      const templates = rows => ['春日', '晚茶'].map(name => ({ name, count: rows.filter(r => r.template_name === name).length })).filter(t => t.count)
      if (searchParams.get('view') === 'page') {
        check(searchParams.get('limit') === '48' && searchParams.has('batch'), 'page size and batch')
        const offset = Number(searchParams.get('cursor')) || 0
        const filter = searchParams.get('template_name')
        const rows = visible.filter(r => r.download_folder === searchParams.get('folder') &&
          r.product_name.includes(searchParams.get('q') || ''))
        const hits = rows.filter(item => !filter || item.template_name === filter)
        return Response.json({ items: hits.slice(offset, offset + 48), templates: templates(rows), total: hits.length,
          next_cursor: hits.length > offset + 48 ? String(offset + 48) : null })
      }
      check(searchParams.get('previews') === '7', 'seven directory previews')
      const folders = batches.map(({ title, owner }, i) => {
        const rows = visible.filter(item => item.download_folder === title)
        return { day: date, folder: title, batch: String(i + 1).padStart(12, '0'), count: rows.length,
          username: i === 0 ? undefined : owner, preview_items: rows.slice(0, 7), more_preview_key: rows[7]?.archive_key,
          latest_at: saved_at, templates: templates(rows) }
      }).filter(folder => folder.count)
      return Response.json({ folders })
    }
    if (pathname.startsWith('/api/composition-archive/') && init.method === 'POST') {
      const body = JSON.parse(init.body)
      writes.push({ pathname, ...body })
      if (pathname.endsWith('/export-zip')) {
        if (failZip) return Response.json({ detail: '体积超限，请分批下载' }, { status: 400 })
        return new Response(new Blob(['zip']), { headers: {
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent('今日合成.zip'),
        } })
      }
      const succeeded = records.filter(item => body.entry_keys.includes(item.archive_key))
      check(succeeded.every(item => item.can_manage), 'never attempt to mutate read-only records')
      for (const item of succeeded) item.section = pathname.endsWith('/restore') ? 'history' : 'trash'
      return Response.json({ succeeded, failed: [], skipped: [] })
    }
    return Response.json({ version: null, templates: [], logos: [], recipes: [], items: [], fonts: [], folders: [],
      total: 0, available: false, formats: ['PNG'], max_files: 10, max_file_bytes: 1e6, max_pixels: 3e7 })
  }
  window.confirm = () => true
  const root = createRoot($('#root'))
  flushSync(() => root.render(createElement(App)))
  await until(() => button('命名器'))
  const workbench = $('main.app-shell')
  const key = name => flushSync(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })))
  click(button('命名器'))
  await until(() => $('.naming-studio-page') && !button('规则管理')?.disabled)
  const naming = () => $('.naming-studio-page')
  check(workbench.inert && !workbench.contains(naming()) && location.hash === '#naming-tool', 'full screen naming workspace')
  check($('.nm-rules strong').textContent === '广义新视频' && !$('dialog[open]'), 'only built-in rule, no blocker')
  function namingFits() {
    for (const selector of ['.naming-studio-page', '.naming-studio-page .ss-atmosphere', '.nm-header', '.nm-scroll', '.nm-editor', '.nm-queue',
      '.nm-footer', '.nm-review', '.nm-manager', '.nm-rule-body', '.nm-preview', '.nm-folder', '.nm-confirm',
      '.nm-builder', '.nm-inspector', '.nm-chain', '.nm-form-preview', '.nm-parse', '.nm-dynamic',
      '.nm-segments', '.nm-focus-hint', '.nm-fullname', '.nm-tools', '.nm-rules', '.nm-bottom', '.nm-presets']) {
      const node = $(selector)
      if (!node) continue
      const r = node.getBoundingClientRect()
      check(r.left >= -1 && r.right <= innerWidth + 1 && node.scrollWidth <= node.clientWidth,
        selector + ' overflows ' + [r.left, r.right, node.scrollWidth, node.clientWidth])
    }
    const box = selector => $(selector).getBoundingClientRect()
    check(box('.nm-header').bottom <= box('.nm-scroll').top + 1 && box('.nm-footer').top >= box('.nm-scroll').bottom - 1, 'separate navigation and dock')
    check(innerWidth > 880 ? box('.nm-editor').right < box('.nm-queue').left : box('.nm-editor').bottom < box('.nm-queue').top, 'responsive layout')
  }
  namingFits()
  const fields = () => all('.nm-fields input')
  const typeText = (input, text) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text)
    flushSync(() => input.dispatchEvent(new Event('input', { bubbles: true })))
  }
  const fill = (index, text) => typeText(fields()[index], text)
  const glassTheme = async dark => {
    const next = dark ? '晨光玻璃' : '暗夜玻璃'
    await until(() => getComputedStyle(naming()).backgroundColor === (dark ? 'rgb(9, 11, 14)' : 'rgb(245, 241, 234)'))
    check($('.nm-tools button').getAttribute('aria-label') === next &&
      $('.nm-theme-text').textContent === (dark ? '晨光玻璃' : '透光黑晶'), 'theme control name and visible label')
    check(!!$('.nm-theme-text').offsetWidth === (innerWidth > 660), 'icon-only theme switch on mobile')
    check(getComputedStyle($('.nm-editor')).backdropFilter.includes('blur(26px)'), 'naming glass CSS active')
    namingFits()
  }
  await glassTheme(false)
  check($('.nm-preview').getBoundingClientRect().bottom <= $('.nm-dynamic').getBoundingClientRect().top, 'preview above fields')
  const assertLinked = (index, label) => {
    const input = fields()[index]
    flushSync(() => input.focus())
    const target = $('.nm-segments.has-focus .is-focused')
    const badge = $('.nm-focus-badge')
    const control = input.closest('label')
    check(target && control.dataset.tone && target.dataset.tone === control.dataset.tone &&
      control.dataset.kind === target.dataset.kind && badge?.dataset.tone === control.dataset.tone &&
      badge.textContent === '正在修改：' + label, 'linked focus for ' + label)
    const dot = getComputedStyle(control.querySelector('.nm-tone-dot'))
    check(dot.width === '8px' && dot.backgroundColor === getComputedStyle(target).color, 'linked tone for ' + label)
    return target
  }
  const product = assertLinked(0, '商品名称')
  const placeholderToken = product.querySelector('.nm-segment-text')
  fill(0, '茶')
  const typed = product.querySelector('.nm-segment-text')
  check(typed !== placeholderToken && typed.textContent === '茶', 'typing refreshes token')
  if (matchMedia('(prefers-reduced-motion: no-preference)').matches) {
    check(getComputedStyle(product).animationName === 'nm-token-pop' &&
      getComputedStyle(typed).animationName === 'nm-token-type', 'spring on focus and each character')
  }
  await until(() => getComputedStyle($('.nm-segments [data-kind=fixed]')).opacity === '0.56')
  check(getComputedStyle(fields()[0]).borderColor === getComputedStyle(product).color &&
    getComputedStyle(fields()[0]).boxShadow !== 'none', 'input ring matches preview')
  fill(0, '超长商品'.repeat(16))
  const longToken = product.querySelector('.nm-segment-text')
  namingFits()
  fill(0, '')
  check(longToken !== product.querySelector('.nm-segment-text'), 'deleting refreshes token')
  assertLinked(1, '创作者')
  assertLinked(2, '商品ID')
  flushSync(() => fields()[2].blur())
  check(!$('.nm-segments.has-focus') && !$('.nm-focus-badge'), 'blur clears spotlight')
  if (matchMedia('(pointer: fine) and (prefers-reduced-motion: no-preference)').matches) {
    const editor = $('.nm-editor')
    editor.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', clientX: 155, clientY: 252 }))
    const shine = getComputedStyle(editor, '::before')
    check(editor.style.getPropertyValue('--hop') === '1' && shine.backgroundImage.includes('radial-gradient') &&
      shine.maskImage === 'none', 'glass follows mouse across the entire panel')
    editor.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }))
    check(!editor.style.getPropertyValue('--hop'), 'glass resets on exit')
  }
  click(button('规则管理'))
  check($('.nm-manager[open]').textContent.includes('内置保护') && !button('删除', '.nm-manager button'), 'built-in protected')
  click(button('以此为蓝本复制新建'))
  check(all('.nm-block').length === 7 && !$('.nm-builder input').value, 'copy protected rule to an unnamed draft')
  click(button('新建空白规则'))
  check(!$('.nm-block'), 'fresh blank chain')
  click(button('追加积木'))
  click(button('原文件名', '.nm-choices button'))
  click(button('追加积木'))
  check(button('原文件名', '.nm-choices button').disabled, 'unique identities')
  click(button('左移', '.nm-reorder button'))
  check(all('.nm-block')[0].dataset.kind === 'fixed', 'move left')
  click(button('右移', '.nm-reorder button'))
  click(button('删除此块'))
  check(all('.nm-block').length === 1 && $('.nm-block').dataset.kind === 'original', 'delete selected block')
  namingFits()
  key('Escape')
  check(!$('.nm-manager') && naming(), 'close only manager')
  check(fields()[1].value === username && fields()[1].placeholder === '例如 ' + username, 'creator prefill')
  fill(0, '茶')
  fill(1, '')
  click(button('清除本组'))
  check(fields()[1].value === username, 'clear fills an empty creator')
  fill(0, '茶')
  fill(1, 'ww')
  click(button('清除本组'))
  check(fields()[1].value === 'ww', 'clear keeps a manual creator')
  check(!button('选择文件', '.nm-drop button').matches(':disabled') &&
    !button('选择文件夹', '.nm-drop button').matches(':disabled'), 'select files without metadata')
  const transfer = new DataTransfer()
  for (const n of [10, 2]) transfer.items.add(new File(['sample' + n], 'clip' + n + '.mp4'))
  flushSync(() => $('.nm-drop').dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: transfer, cancelable: true })))
  const sourceNames = () => all('.nm-editor .nm-names small').map(s => s.textContent).join()
  await until(() => sourceNames() === 'clip10.mp4,clip2.mp4')
  check($('.nm-stage').disabled, 'cannot stage without fields')
  click(button('按原名自然排序'))
  check(sourceNames() === 'clip2.mp4,clip10.mp4', 'natural order')
  click($('[aria-label="下移 clip2.mp4"]'))
  check(sourceNames() === 'clip10.mp4,clip2.mp4', 'move down')
  click($('[aria-label="上移 clip2.mp4"]'))
  check(sourceNames() === 'clip2.mp4,clip10.mp4', 'move up')
  fill(0, ' 茶 ')
  check(fields()[0].value === ' 茶 ' && $('.nm-segments .is-invalid'), 'literal spaces preserved')
  click(button('一键清除空格/全角字符'))
  const clipboardData = new DataTransfer()
  clipboardData.setData('text/plain', '１２\n3')
  flushSync(() => fields()[2].dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true })))
  check(!fields()[2].value && $('.nm-field-error').textContent.includes('换行符'), 'reject multiline paste')
  click(button('一键清除空格/全角字符'))
  check(fields()[0].value === '茶' && fields()[2].value === '123', 'explicit cleanup')
  click(button('+ 收藏当前商品'))
  await until(() => $('.nm-presets button'))
  fill(0, '水')
  fill(2, '999')
  click($('.nm-presets button'))
  check(fields()[0].value === '茶' && fields()[2].value === '123', 'catalog fills both fields')
  click($('.nm-advanced summary'))
  assertLinked(3, '日期')
  fill(3, '20260229')
  check($('.nm-stage').disabled, 'impossible date')
  fill(3, '20280229')
  assertLinked(4, '序号')
  fill(4, '12')
  check($('.nm-fullname').textContent.includes('20280229-12+123.mp4'), 'advanced preview')
  namingFits()
  await until(() => !$('.nm-stage').disabled)
  check($('.nm-preview').textContent.includes('-AN-ww-'), 'manual creator in preview')
  click($('.nm-stage'))
  check(fields()[1].value === 'ww' && !fields()[0].value, 'next group creator')
  click(button('检查全部命名'))
  await until(() => $('.nm-review .nm-report'))
  check($('.nm-review-name').textContent.includes('20280229-12+123.mp4'), 'checked names match')
  namingFits()
  key('Escape')
  check(!$('.nm-review') && naming(), 'close only check')
  click(button('编辑', '.nm-group button'))
  fill(0, '水')
  click(button('保存修改'))
  check($('.nm-group').textContent.includes('水') && $('.nm-group').textContent.includes('20280229'), 'save edit with date')
  click(button('编辑', '.nm-group button'))
  click(button('取消编辑'))
  check(fields()[1].value === username && $('.nm-group').textContent.includes('ww'), 'cancel keeps original group')
  click(button('清空本次任务'))
  check(fields()[1].value === username && !$('.nm-group'), 'new task creator')
  click(button('规则管理'))
  typeText($('.nm-builder input'), '投放')
  typeText($('.nm-parse input'), '20261225-美团买药-感冒立减_001.mp4')
  click(button('智能拆成积木'))
  check(all('.nm-block').map(b => b.dataset.kind).join() === 'date,fixed,fixed,seq', 'example parsed')
  check($('.nm-form-preview').textContent.includes('无需填写表单'), 'fully automatic preview')
  click(all('.nm-block')[2])
  click(button('手动输入项', '.nm-choices button'))
  typeText($('.nm-field-properties input'), '活动主题')
  click($('.nm-inspector input[type=checkbox]'))
  click(all('.nm-join')[1])
  check($('.nm-form-preview').textContent.includes('美团买药_活动主题_002.jpg'), 'preview updated')
  namingFits()
  click(button('保存并使用'))
  await until(() => !$('.nm-manager') && $('.nm-rules select')?.value === 'team')
  check(all('.nm-dynamic input').length === 1 && $('.nm-dynamic label').textContent === '活动主题' &&
    !$('.nm-catalog') && !$('#nm-products'), 'custom rule has one field and no old slots')
  check(namingRules[0].blocks[2].group_by && !JSON.stringify(namingRules[0]).includes('感冒立减'), 'only rule metadata saved')
  assertLinked(0, '活动主题')
  fill(0, '感冒立减')
  check($('.nm-segments .is-focused')?.textContent === '感冒立减', 'field preview focus')
  click($('.nm-advanced summary'))
  flushSync(() => fields()[1].focus())
  fill(1, '20261225')
  check($('.nm-segments .is-focused')?.textContent === '20261225', 'date preview focus')
  flushSync(() => fields()[2].focus())
  fill(2, '3')
  check($('.nm-segments .is-focused')?.textContent === '003', 'seq preview focus')
  const freeFiles = new DataTransfer()
  freeFiles.items.add(new File(['1'], 'video.MOV'))
  freeFiles.items.add(new File(['2'], 'frame.jpg'))
  flushSync(() => $('.nm-drop').dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: freeFiles, cancelable: true })))
  await until(() => !$('.nm-stage').matches(':disabled'))
  check($('.nm-fullname').textContent === '20261225-美团买药_感冒立减_003.MOV', 'mixed joiners and case')
  click($('.nm-stage'))
  check($('.nm-group-head strong').textContent === '感冒立减', 'group uses first custom field')
  click(button('检查全部命名'))
  await until(() => $('.nm-review .nm-report'))
  check(all('.nm-review-name')[1].textContent === '20261225-美团买药_感冒立减_004.jpg' &&
    !$('.nm-review .nm-export').disabled, 'custom names approved')
  key('Escape')
  click(button('清空本次任务'))
  click($('[aria-label="暗夜玻璃"]'))
  await glassTheme(true)
  assertLinked(0, '活动主题')
  flushSync(() => fields()[0].blur())
  check(naming().classList.contains('theme-dark') && localStorage.getItem('space-station:theme') === 'dark', 'naming dark theme')
  const original = new File(['original'], '片段-20260222-01+009.mp4')
  const handle = { name: original.name, kind: 'file', getFile: async () => original, isSameEntry: async other => other === handle }
  let writeAttempts = 0
  window.showDirectoryPicker = async () => ({
    name: '工作目录', async *values() { yield handle },
    async getFileHandle(name, options) {
      if (options?.create) writeAttempts++
      if (name === original.name) return handle
      throw new DOMException('missing', 'NotFoundError')
    },
    async requestPermission() { writeAttempts++; return 'denied' },
  })
  click(button('选择文件夹', '.nm-drop button'))
  await until(() => $('.nm-folder[open]'))
  namingFits()
  key('Escape')
  check(!$('.nm-folder') && naming(), 'close only folder')
  click(button('从原文件夹选取'))
  await until(() => $('.nm-folder-list input'))
  click($('.nm-folder-list input'))
  click($('.nm-folder .nm-export'))
  await until(() => $('.nm-names small') && !$('.nm-editor').disabled)
  fill(0, '封面')
  click($('.nm-stage'))
  click(button('规则管理'))
  check(button('删除', '.nm-manager button').disabled && $('.nm-manager').textContent.includes('待导出清单正在使用'), 'cannot delete active rule')
  key('Escape')
  click(button('检查全部命名'))
  await until(() => $('.nm-review .nm-report'))
  click(button('核对原路径改名', '.nm-review button'))
  await until(() => $('.nm-confirm[open]'))
  namingFits()
  check(!$('.nm-confirm .nm-export').disabled && !$('.nm-id-warning') && !writeAttempts, 'ID-free rule only asks for final rename confirmation')
  key('Escape')
  const chooseRule = value => {
    const picker = $('.nm-rules select')
    picker.value = value
    flushSync(() => picker.dispatchEvent(new Event('change', { bubbles: true })))
  }
  chooseRule('guangyi')
  click(button('编辑', '.nm-group button'))
  fill(0, '封面')
  fill(2, '123')
  click(button('保存修改'))
  click(button('检查全部命名'))
  await until(() => $('.nm-review .nm-report'))
  click(button('核对原路径改名', '.nm-review button'))
  await until(() => $('.nm-confirm[open]'))
  check($('.nm-confirm .nm-export').disabled && !writeAttempts, 'old ID change requires confirmation')
  click($('.nm-id-warning input'))
  check(!$('.nm-confirm .nm-export').disabled && !writeAttempts, 'checking ID does not write')
  key('Escape')
  check(!$('.nm-confirm') && naming() && !writeAttempts, 'escape cancels rename without write access')
  click(button('清空本次任务'))
  click(button('规则管理'))
  typeText($('.nm-builder input'), '归档')
  typeText($('.nm-parse input'), '原名-审核版.jpg')
  click(button('智能拆成积木'))
  click(button('原文件名', '.nm-choices button'))
  namingFits()
  click(button('保存并使用'))
  await until(() => !$('.nm-manager') && $('.nm-rules select')?.value === 'team1')
  check($('.nm-automatic') && !$('.nm-dynamic') && !$('.nm-advanced'), 'automatic rule has no form or advanced inputs')
  flushSync(() => $('.nm-drop').dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: freeFiles, cancelable: true })))
  await until(() => !$('.nm-stage').matches(':disabled'))
  click($('.nm-stage'))
  check($('.nm-group-head strong').textContent === '第 1 组 · 归档', 'automatic group label')
  click(button('检查全部命名'))
  await until(() => $('.nm-review .nm-report'))
  check(all('.nm-review-name').map(n => n.textContent).join() === 'video-审核版.MOV,frame-审核版.jpg' &&
    $('.nm-review .nm-report').textContent.includes('无需编号') && !$('.nm-review .nm-export').disabled, 'automatic names approved')
  namingFits()
  key('Escape')
  click(button('清空本次任务'))
  chooseRule('team')
  key('Escape')
  check(!naming() && !location.hash && !workbench.inert && document.activeElement === button('命名器'), 'restore focus')

  const page = () => $('.space-station-page')
  const cards = () => all('.ss-poster-card')
  const press = label => click(button(label, '.space-station-page button'))
  const search = text => {
    const input = $('.ss-search input')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text)
    flushSync(() => input.dispatchEvent(new Event('input', { bubbles: true })))
  }
  function fits() {
    for (const selector of ['.space-station-page', '.ss-scroll', '.ss-floating-header', '.ss-grid', '.ss-selection-dock', '.ss-lightbox']) {
      const node = $(selector)
      if (!node) continue
      const rect = node.getBoundingClientRect()
      check(rect.width > 0 && rect.left >= -1 && rect.right <= innerWidth + 1 && node.scrollWidth <= node.clientWidth + 1,
        'layout ' + selector + ' ' + [rect.left, rect.right, node.scrollWidth, node.clientWidth])
    }
    const card = cards()[0]
    if (card && !$('.ss-lightbox')) {
      const art = card.querySelector('.ss-art'), r = art.getBoundingClientRect()
      check(Math.abs(r.width / r.height - 9 / 14) < .01, '9:14 cover')
      if (r.top > 0 && r.bottom < innerHeight) check(art.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)), 'art is clickable')
    }
  }
  click($('.archive-entry'))
  await until(() => cards().length === 7)
  check(location.hash === '#space-station' && workbench.inert && !workbench.contains(page()), 'independent full-screen workspace')
  check(page().classList.contains('theme-dark'), 'station inherits naming theme')
  click($('[aria-label="晨光玻璃"]'))
  check(page().classList.contains('theme-light') && $('.ss-tabs [aria-pressed=true]').textContent === '我的作品', 'direct to my work')
  check(getComputedStyle($('.ss-headline h1')).color === getComputedStyle(page()).color, 'heading inherits station contrast')
  check($('.ss-dates').textContent.includes('全部 7 天') && $('.ss-dates').textContent.includes('今天1批 · 55张'), 'day summaries')
  check($('.ss-more-card strong').textContent === '+48' && $('.ss-more-card img').src.endsWith('0-7/image?thumb=1'), 'eighth expansion tile')
  check(cards().every(card => card.querySelector('img').src.endsWith('?thumb=1')) && !reads.some(p => p.get('view') === 'page'), 'no page fan-out')
  fits()
  click($('[aria-label="暗夜玻璃"]'))
  check(page().classList.contains('theme-dark') && localStorage.getItem('space-station:theme') === 'dark', 'dark theme persists')
  check(getComputedStyle($('.ss-headline h1')).color === getComputedStyle(page()).color, 'dark heading contrast')
  click($('.ss-more-card'))
  await until(() => cards().length === 48)
  fits()
  check($('.ss-page-footer').textContent.includes('已加载 48 / 55 张'), 'first page')
  const filters = () => all('[aria-label="按模板筛选"] button')
  click(filters()[2])
  await until(() => cards().length === 6)
  check(filters().length === 3 && reads.at(-1).get('template_name') === '晚茶', 'filter matches records beyond the loaded page')
  search('拿铁51')
  await until(() => cards().length === 1)
  press('打包筛选结果 ZIP')
  await until(() => downloads.length === 1)
  check(writes[0].mode === 'batch' && writes[0].q === '拿铁51' && writes[0].template_name === '晚茶'
    && writes[0].batch === '000000000001' && downloads[0][1] === '今日合成.zip', 'server-filtered original ZIP and UTF-8 filename')
  search('')
  await until(() => cards().length === 6)
  click(filters()[0])
  await until(() => cards().length === 48)
  click($('.ss-page-footer button'))
  await until(() => cards().length === 55)
  check(!$('.ss-page-footer button'), 'cursor loads remaining images')
  press('纯享看图')
  check(cards()[0].dataset.veil === 'true', 'persistent labels')
  press('全选已加载')
  check($('.ss-selection-dock').textContent.includes('已选 55 张') && all('.ss-stack img').length === 3, 'select loaded items')
  press('取消选择')
  click(cards()[0].querySelector('.ss-check-orb'))
  flushSync(() => cards()[3].querySelector('.ss-check-orb').dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })))
  check($('.ss-selection-dock').textContent.includes('已选 4 张'), 'range selection')
  fits()
  press('打包下载 ZIP')
  await until(() => !$('.ss-selection-dock'))
  check(writes.at(-1).entry_keys.length === 4 && writes.at(-1).mode === 'selected', 'selected ZIP')
  click($('.ss-art'))
  await until(() => $('.ss-stage img')?.naturalWidth === 1080)
  check(all('.ss-filmstrip img').length === 15 && all('.ss-filmstrip img').every(img => img.src.endsWith('?thumb=1')), 'windowed filmstrip')
  check($('.ss-stage img').src.endsWith('0-0/image') && $('.ss-lightbox a').href.endsWith('/image?download=true'), 'original preview and download')
  fits()
  key('ArrowRight')
  check($('.ss-stage img').src.endsWith('0-1/image'), 'next original')
  key('ArrowLeft')
  check($('.ss-stage img').src.endsWith('0-0/image'), 'previous original')
  key('Escape')
  check(!$('.ss-lightbox') && $('.ss-focus-header'), 'escape closes only lightbox')
  key('Escape')
  await until(() => $('.ss-more-card'))
  press('团队画廊')
  check(cards().length === 8 && !page().textContent.includes('legacy0.jpg'), 'team excludes unassigned by default')
  check(all('.ss-members button')[1].textContent.includes(username + ' · 我'), 'self is first')
  click(all('.ss-members button').at(-1))
  check(cards().length === 1 && cards()[0].textContent.includes('legacy0.jpg') && !cards()[0].querySelector('.ss-card-veil button'), 'legacy read-only')
  press('全部成员')
  const other = cards().find(card => card.textContent.includes('bob0.jpg'))
  check(other.querySelector('a').href.endsWith('/image?download=true') && !other.querySelector('.ss-card-veil button'), 'others downloadable but immutable')
  click(other.querySelector('.ss-art'))
  await until(() => $('.ss-lightbox') && !$('.ss-lightbox [aria-label="移入回收站"]'))
  check($('.ss-lightbox a') && $('.ss-stage img').src.endsWith('/image'), 'other original in darkroom')
  key('Escape')
  click(cards()[0].querySelector('.ss-check-orb'))
  click(other.querySelector('.ss-check-orb'))
  check($('.ss-move').disabled && $('.ss-move').textContent.includes('含他人素材'), 'mixed selection prevents deletion')
  fits()
  failZip = true
  press('打包下载 ZIP')
  await until(() => $('.ss-toast')?.textContent.includes('体积超限'))
  check($('.ss-selection-dock'), 'failed export preserves selection')
  failZip = false
  press('打包下载 ZIP')
  await until(() => downloads.length === 3 && !$('.ss-selection-dock'))
  check(writes.at(-1).entry_keys.includes('source~1-0'), 'other users can be in ZIP')
  press('我的作品')
  click($('.ss-card-veil button'))
  await until(() => allTrash().length === 2 && $('.ss-more-card strong')?.textContent === '+47')
  press('回收站')
  await until(() => cards().length === 2)
  check(cards().every(card => !card.querySelector('a') && card.querySelector('.ss-card-veil button')), 'only restore in trash')
  click($('.ss-check-orb'))
  press('批量恢复')
  await until(() => allTrash().length === 1 && cards().length === 1)
  press('一键恢复')
  await until(() => !allTrash().length && !cards().length)
  check(writes.at(-1).pathname.endsWith('/batch/restore') && writes.at(-1).entry_keys.length === 1, 'restore remaining batch')
  key('Escape')
  check(!page() && !location.hash && !workbench.inert && $('main.app-shell') === workbench, 'return to mounted workbench')
  location.hash = 'space-station'
  await until(() => page()?.classList.contains('theme-dark'))
  click($('[aria-label="晨光玻璃"]'))
  check(page().classList.contains('theme-light'), 'toggle light theme')
  location.hash = ''
  await until(() => !page() && revoked.includes(downloads[0][0]))
  location.hash = 'naming-tool'
  await until(() => naming()?.classList.contains('theme-light'))
  check($('.nm-rules select').value === 'team' && workbench.inert, 'remember rule and station theme on hash navigation')
  click($('.nm-back'))
  check(!naming() && !workbench.inert && $('main.app-shell') === workbench, 'return without remounting')
  root.unmount()
}
