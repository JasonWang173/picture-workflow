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
const { createPageFromPreset, applyPresetToPage, createPosterPage, buildPosterBatchSubmission } = await load('posterDesigner')
const { createDefaultText, createDefaultWatermark } = await load('studioRecipe')

test('applying a shared preset resets the exported background and assigns independent layer IDs and version', () => {
  const preset = {
    id: 'starter', name: '母版', updated_at: 'version1', width: 750, height: 1000, background: 'transparent',
    texts: [createDefaultText({ stretch_y: 1.2 })], watermarks: [createDefaultWatermark({ logo_id: 'store', scale_y_pct: 22 })],
  }
  const original = createPosterPage({ backgroundImage: { sourceType: 'temp', assetKey: 'sample' } })
  const a = applyPresetToPage(original, preset)
  const b = createPageFromPreset(preset, 2)
  assert.deepEqual([a.id, a.name, a.backgroundImage, a.background], [original.id, original.name, undefined, 'transparent'])
  assert.deepEqual([b.name, b.width, b.height, b.presetId, b.presetUpdatedAt], ['海报设计-02', 750, 1000, 'starter', 'version1'])
  assert.notEqual(b.id, a.id)
  for (const key of ['texts', 'watermarks']) {
    assert.equal(new Set([a, b, preset].map(p => p[key][0].id)).size, 3)
    assert.deepEqual({ ...a[key][0], id: preset[key][0].id }, preset[key][0])
    a[key][0].enabled = false
    assert.ok(b[key][0].enabled && preset[key][0].enabled)
  }
})

test('explicit library backgrounds use original bytes once per source, cover each page and fail closed', async t => {
  const prior = globalThis.fetch
  t.after(() => { globalThis.fetch = prior })
  let reads = 0
  globalThis.fetch = async url => {
    assert.equal(url, '/api/studio/logos/brand/file')
    reads++
    return new Response('unaltered', { headers: { 'Content-Type': 'image/jpeg' } })
  }
  const backgroundImage = { sourceType: 'logo', logoId: 'brand' }
  const pages = [
    createPosterPage({ backgroundImage }),
    createPosterPage({ backgroundImage, width: 750, height: 1000, background: 'transparent' }),
  ]
  const { items, tempWatermarks } = await buildPosterBatchSubmission(pages, new Map())
  assert.equal(reads, 1)
  assert.equal(tempWatermarks.size, 0)
  for (const [i, { file, override }] of items.entries()) {
    assert.equal(file.type, 'image/jpeg')
    assert.equal(await file.text(), 'unaltered')
    assert.deepEqual(override.resize_crop, {
      enabled: true, mode: 'custom', fit: 'cover', width: pages[i].width,
      height: pages[i].height, offset_x_pct: 0, offset_y_pct: 0,
      ...(pages[i].background !== 'transparent' ? { background_color: pages[i].background, composite_background: true } : {}),
    })
  }
  globalThis.fetch = async () => new Response(null, { status: 404 })
  await assert.rejects(buildPosterBatchSubmission(pages, new Map()), /读取图片库背景失败/)
  const missing = createPosterPage({ backgroundImage: { sourceType: 'temp', assetKey: 'gone' } })
  await assert.rejects(buildPosterBatchSubmission([missing], new Map()), /背景图已失效/)
})

test('poster libraries and isolated photo preview in desktop and mobile Chrome', {
  skip: !chrome && 'Set CHROME_BIN to run the poster libraries test',
}, t => runStudioBrowser(t, exercise, [1440, 390]))

async function exercise({ createElement, createRoot, flushSync, TemplateStudio, $, all, button, click, check, until }) {
  const el = selector => $('.poster-designer ' + selector)
  const field = name => el('[aria-label="' + name + '"]')
  const press = label => {
    const control = button(label, '.poster-designer button')
    check(!!control, 'missing button ' + label)
    click(control)
  }
  const edit = (input, value) => {
    const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, value)
    flushSync(() => input.dispatchEvent(new Event('input', { bubbles: true })))
  }
  const upload = async (name, ...files) => {
    const data = new DataTransfer()
    for (const file of files) data.items.add(file)
    const input = field(name)
    input.files = data.files
    flushSync(() => input.dispatchEvent(new Event('change', { bubbles: true })))
    await until(() => !el('.poster-body').inert)
    check(!el('[role=alert]'), 'upload ' + name + ' ' + el('[role=alert]')?.textContent)
  }
  const canvas = () => el('.poster-canvas-frame canvas')
  const pixel = (c, x = .5, y = .5) => c.getContext('2d').getImageData(c.width * x, c.height * y, 1, 1).data
  const bounds = selector => {
    const node = el(selector)
    check(node.clientWidth && node.scrollWidth <= node.clientWidth + 1, 'horizontal overflow in ' + selector)
  }
  const checkGallery = node => {
    const style = getComputedStyle(node)
    check(style.backgroundImage.includes('conic-gradient') && style.backgroundSize === '12px 12px'
      && style.borderTop === '1px solid rgb(213, 221, 233)', 'library thumbnail shows checker and border')
  }
  const checkTone = (tone, color) => {
    const frame = el('.poster-canvas-frame')
    const pressed = all('.poster-checker-tones [aria-pressed=true]')
    check(pressed.length === 1 && pressed[0].querySelector('i').dataset.checker === tone
      && pressed[0].title === '仅切换透明底预览明暗，不影响导出透明 PNG', 'active checker tone ' + tone)
    check(frame.dataset.checker === tone && getComputedStyle(frame).backgroundImage.includes(color), 'checker color ' + tone)
    bounds('.poster-zoom')
    bounds('.poster-canvas-frame')
  }
  async function fixture(name, color, stripe = false) {
    const c = document.createElement('canvas')
    c.width = 360
    c.height = 180
    const ctx = c.getContext('2d')
    ctx.fillStyle = color
    ctx.fillRect(0, 0, 360, 180)
    if (stripe) {
      ctx.fillStyle = '#00ff00'
      ctx.fillRect(125, 0, 110, 180)
    }
    return new File([await new Promise(resolve => c.toBlob(resolve))], name + '.png', { type: 'image/png' })
  }
  const stamp = await fixture('门店', 'red')
  const product = await fixture('示例', 'blue', true)
  const logos = [{ id: 'brand', name: '品牌', category: 'general', file_url: URL.createObjectURL(product) }]
  const calls = [], presets = [], confirmations = []
  let serial = 0, imported = 0, source, submitted, force = false
  async function checkTransparentUpload() {
    const bmp = await createImageBitmap(source)
    check(source.type === 'image/png' && bmp.width === 1080 && bmp.height === 1920
      && !submitted.resize_crop && !('checkerTone' in submitted), 'unmodified PNG base and layer overrides')
    const base = document.createElement('canvas')
    base.width = bmp.width
    base.height = bmp.height
    const ctx = base.getContext('2d')
    ctx.drawImage(bmp, 0, 0)
    bmp.close()
    const rgba = ctx.getImageData(0, 0, base.width, base.height).data
    check(rgba.every(value => value === 0), 'all uploaded RGBA channels including every alpha byte must be zero')
  }
  window.confirm = message => {
    confirmations.push(message)
    return !message.includes('强制') || force
  }
  window.fetch = async (url, opts = {}) => {
    const path = new URL(url, location.href).pathname
    if (path.endsWith('/limits')) return Response.json({ formats: ['PNG'], max_files: 20, max_pixels: 24e6,
      max_logo_bytes: 20e6, max_file_bytes: 20e6, max_batch_bytes: 100e6 })
    if (path.endsWith('/logos')) {
      if (opts.method !== 'POST') return Response.json({ logos })
      const category = opts.body.get('category')
      const logo = { id: 'art' + ++serial, category, name: opts.body.get('name'),
        file_url: URL.createObjectURL(opts.body.get('file')) }
      logos.unshift(logo)
      calls.push(category)
      return Response.json(logo, { status: 201 })
    }
    if (path.includes('/logos/') && opts.method === 'DELETE') {
      if (!url.includes('force=true')) return Response.json({ detail: '海报预设「促销母版」正在使用' }, { status: 409 })
      logos.splice(logos.findIndex(l => path.endsWith('/' + l.id)), 1)
      return Response.json({ status: 'deleted' })
    }
    if (path.includes('/poster-presets')) {
      if (!opts.method) return Response.json({ presets })
      calls.push(opts.method)
      if (opts.method === 'DELETE') {
        presets.splice(presets.findIndex(p => path.endsWith('/' + p.id)), 1)
        return Response.json({ status: 'deleted' })
      }
      const body = JSON.parse(opts.body)
      let id = 'preset' + ++serial
      if (opts.method === 'PUT') {
        const prior = presets.find(p => path.endsWith('/' + p.id))
        if (prior.updated_at !== body.expected_updated_at) return Response.json({ detail: '版本冲突' }, { status: 409 })
        id = prior.id
        presets.splice(presets.indexOf(prior), 1)
      }
      presets.unshift({ ...body, id, updated_at: 'v' + serial })
      return Response.json(presets[0], { status: opts.method === 'PUT' ? 200 : 201 })
    }
    if (path.endsWith('/output')) return new Response(source)
    if (path.includes('/batches')) {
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
  const root = createRoot($('#root'))
  async function mount(key) {
    flushSync(() => root.render(createElement(TemplateStudio, { key, open: true, onClose() {},
      async onImportFromStudio(target, files) {
        check(target === 'templates' && files.length === 1, 'template handoff')
        imported++
        return { total: 1, added: 1 }
      },
    })))
    click(button('海报设计', '.studio-batch-workspace button'))
    await until(() => canvas()?.clientWidth > 0)
    bounds('.poster-tools')
  }
  const checkerKey = 'poster-designer.checker-tone'
  localStorage.removeItem(checkerKey)
  if (innerWidth === 390) localStorage.setItem(checkerKey, 'invalid')
  await mount('fresh')
  check(!el('.poster-checker-tones'), 'white canvas needs no transparency controls')
  click(field('透明底'))
  checkTone('medium', 'rgb(212, 220, 231)')
  const original = canvas().toDataURL()
  press('浅格')
  checkTone('light', 'rgb(243, 245, 249)')
  press('中格')
  checkTone('medium', 'rgb(212, 220, 231)')
  press('深格')
  checkTone('dark', 'rgb(43, 50, 61)')
  check(localStorage.getItem(checkerKey) === 'dark' && el('.poster-thumb canvas').dataset.checker === 'dark'
    && canvas().toDataURL() === original, 'checker preference updates thumbnails without touching pixels')
  press('图片')
  await upload('上传示例商品图', await fixture('半透明', 'rgba(255,255,255,.4)'))
  checkTone('dark', 'rgb(43, 50, 61)')
  await upload('上传示例商品图', product)
  await until(() => el('.poster-photo-chip'))
  check(!el('.poster-checker-tones'), 'opaque photo covers transparent canvas')
  check(pixel(canvas(), .05, .05)[1] === 255, 'cover uses centered crop, not a stretched preview')
  check(el('.poster-photo input').checked && !all('.poster-photo input')[1].checked, 'shared preview, export disabled')
  bounds('.poster-zoom')
  bounds('.poster-properties')
  press('添加')
  await upload('本地图片', stamp)
  click(el('.poster-photo-chip'))
  checkTone('dark', 'rgb(43, 50, 61)')
  check(pixel(canvas(), 0, 0)[3] === 0 && pixel(canvas())[0] === 255, 'hide reference while a layer is selected')
  click(el('.poster-photo-chip'))
  press('添加')
  click(el('.poster-gallery-thumb'))
  press('文字')
  press('添加文字')
  edit(field('文字内容'), '活动以门店规则为准')
  click(el('.studio-inspector [title="下中"]'))
  press('预设')
  press('保存当前页为预设')
  check(el('dialog').textContent.includes('自动把本页本地图片'), 'disclose automatic upload')
  edit(el('dialog input'), '促销母版')
  press('确认保存')
  await until(() => !el('dialog') && el('.poster-preset-card'))
  check(calls.join() === 'poster_asset,POST', 'deduplicate repeated local asset before writing preset')
  const saved = presets[0]
  check(el('.poster-preset-sample').dataset.checker === 'dark' && el('.poster-preset-sample canvas').dataset.checker === 'dark'
    && !('checkerTone' in saved), 'preset preview follows the local preference without storing it')
  check(saved.background === 'transparent' && !saved.backgroundImage && saved.texts[0].anchor === 'bottom_center' && saved.texts[0].content === '活动以门店规则为准'
    && saved.watermarks.length === 2 && saved.watermarks.every(w => w.source_type === 'logo' && w.logo_id === 'art1'
    && !w.asset_key), 'persist editable layers without reference image')
  press('保存当前页为预设')
  check(!el('dialog').textContent.includes('自动把本页本地图片'), 'saved page no longer points at temp assets')
  press('确认保存')
  await until(() => !el('dialog') && calls.includes('PUT'))
  check(calls.join() === 'poster_asset,POST,PUT', 'versioned update without duplicate uploads')
  press('保存当前页为预设')
  press('另存为新预设')
  edit(el('dialog input'), '副本预设')
  press('确认保存')
  await until(() => !el('dialog') && presets.length === 2)
  click(field('删除预设 副本预设'))
  await until(() => presets.length === 1 && !el('.poster-body').inert)
  press('导出到模板图')
  await until(() => imported === 1 && !el('.poster-body').inert)
  await checkTransparentUpload()
  check(pixel(canvas(), 0, 0)[1] === 255, 'reference stays visible but never contaminates submitted RGBA')
  check(Object.values(submitted.watermarks).every(w => w.logo_id === 'art1'), 'template handoff uses durable layers')
  click(field('返回工具列表'))
  press('图片')
  click(all('.poster-photo input')[1])
  check(el('.poster-photo-warning'), 'explicit warning')
  press('导出到模板图')
  await until(() => imported === 2 && !el('.poster-body').inert)
  check(new Uint8Array(await source.arrayBuffer()).join() === new Uint8Array(await product.arrayBuffer()).join() && submitted.resize_crop.fit === 'cover'
    && submitted.resize_crop.mode === 'custom' && submitted.resize_crop.height === 1920, 'original + centered crop')
  press('颜色')
  click(field('透明底'))
  check(!el('.poster-photo-warning') && pixel(canvas(), 0, 0)[3] === 0, 'swatch clears real background')
  click(el('.poster-photo-chip'))
  click(el('[title="新增空白页"]'))
  check(pixel(canvas(), 0, 0)[1] === 255, 'preview for all pages')
  press('预设')
  press('应用到当前页')
  check(el('.poster-canvas-frame.is-transparent'), 'apply replaces white page')
  click(el('.poster-photo-chip'))
  const layered = canvas().toDataURL()
  press('浅格')
  check(canvas().toDataURL() === layered, 'changing the grid leaves both text and logo pixels intact')
  press('深格')
  const undo = () => flushSync(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true })))
  undo()
  check(!el('.poster-canvas-frame.is-transparent'), 'checker changes leave the single undo for the preset intact')
  press('新建一页')
  check(el('.poster-zoom').textContent.includes('第 3 / 3') && el('.poster-canvas-frame.is-transparent'), 'insert and select')
  press('文字')
  click(el('.poster-text-row'))
  check(field('文字内容').value === saved.texts[0].content, 'editable saved text')
  edit(field('文字内容'), '新的内容')
  check(saved.texts[0].content !== field('文字内容').value, 'editing leaves saved preset unchanged')
  await mount('reload')
  press('预设')
  await until(() => el('.poster-preset-card canvas') && pixel(el('.poster-preset-card canvas'), .43, .5)[0] === 255)
  bounds('.poster-drawer')
  press('应用到当前页')
  await until(() => pixel(canvas(), .43, .5)[0] === 255)
  check(pixel(canvas(), 0, 0)[3] === 0 && !el('.poster-photo-chip'), 'reload fetches stickers without reference')
  checkTone('dark', 'rgb(43, 50, 61)')
  press('导出到模板图')
  await until(() => imported === 3 && !el('.poster-body').inert)
  await checkTransparentUpload()
  press('水印')
  checkGallery(el('.poster-gallery-thumb'))
  press('图层')
  check(all('.poster-designer .studio-stack-row').length === 3, 'all layers restored')
  click(el('.studio-stack-row [title="水印 2"]'))
  edit(field('大小滑杆'), '51')
  check(field('大小滑杆').value === '51', 'restored image editable')
  click(field('返回工具列表'))
  press('图片')
  press('从图片库选择')
  const pick = el('.poster-photo .poster-library [title="品牌"]')
  checkGallery(pick)
  await pick.querySelector('img').decode()
  click(pick)
  check(pixel(canvas(), 0, 0)[1] === 255, 'choose library photo for preview')
  press('清除')
  check(!el('.poster-photo-chip') && pixel(canvas(), 0, 0)[3] === 0, 'cleared photo')
  press('添加')
  await upload('本地图片', await fixture('贴纸', 'black'))
  press('添加')
  const thumb = el('.poster-gallery-thumb')
  checkGallery(thumb)
  const r = thumb.getBoundingClientRect(), drawer = el('.poster-drawer').getBoundingClientRect()
  check(r.left >= drawer.left && r.right <= drawer.right && r.top >= drawer.top && r.bottom <= drawer.bottom + 1
    && thumb.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)), 'visible local thumbnail')
  click(field('存入图片库 贴纸.png'))
  await until(() => field('已入库 贴纸.png')?.disabled && !el('.poster-body').inert)
  press('图片库')
  checkGallery(el('.poster-library .poster-gallery-thumb'))
  await upload('上传到图片库', await fixture('鸡翅', 'brown'), await fixture('饮料', 'orange'))
  check(all('.poster-library img').length === 5 && calls.slice(-3).every(c => c === 'poster_asset'), 'multi upload')
  press('水印Logo')
  check(el('.poster-library img').alt === '品牌' && all('.poster-library img').length === 1, 'logo filter')
  press('图片素材')
  check(all('.poster-library img').length === 4, 'asset filter')
  edit(field('搜索图片名称'), '鸡翅')
  check(all('.poster-library img').length === 1, 'keyword search')
  await el('.poster-library img').decode()
  click(el('.poster-library .poster-gallery-thumb'))
  check(field('大小滑杆').value === '45', 'insert library image at 45%')
  press('添加')
  edit(field('搜索图片名称'), '')
  click(field('删除图片 门店'))
  await until(() => !el('.poster-body').inert)
  check(confirmations.at(-1).includes('促销母版') && field('删除图片 门店'), '409 cancel keeps image')
  force = true
  click(field('删除图片 门店'))
  await until(() => !field('删除图片 门店') && !el('.poster-body').inert)
  press('预设')
  check(el('.poster-preset-card .poster-error'), 'forced deletion leaves visible missing-image warning')
  root.unmount()
  for (const l of logos) URL.revokeObjectURL(l.file_url)
}
