import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'rolldown'

async function load(name) {
  const result = await build({
    input: fileURLToPath(new URL(`../src/${name}.ts`, import.meta.url)),
    write: false,
    platform: 'node',
    output: { format: 'esm' },
  })
  const js = result.output.find((item) => item.type === 'chunk').code
  return import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`)
}

const recipeMod = await load('studioRecipe')
const canvasMod = await load('studioCanvas')
const requestMod = await load('studioRequest')
const fontMod = await load('studioFonts')
const checks = await load('studioPreflight')
const styles = await load('studioStyles')
const filesMod = await load('studioFiles')

test('original pixel view stays bounded and overwrite distinguishes lossy changes from PNG hints', () => {
  assert.equal(canvasMod.previewScale(3000, 2000, 8192), 1)
  assert.ok(canvasMod.previewScale(6000, 4000, 8192) ** 2 * 24_000_000 <= 8_000_001)
  const item = { format: 'png', width: 600, height: 400, original_width: 600, original_height: 400,
    quality: null, warnings: ['PNG 为无损格式，已保留无损画质'] }
  assert.deepEqual(requestMod.qualityRisks(item, true), [])
  assert.equal(requestMod.qualityRisks({ ...item, width: 300 }, true).length, 1)
  assert.equal(requestMod.qualityRisks({ ...item, format: 'jpeg', quality: 9 }).length, 1)
  assert.equal(requestMod.qualityRisks({ ...item, warnings: ['文字部分超出画布，可能被裁切。'] }).length, 1)
})

test('a lost response is reconciled without overwriting an already processed image', async () => {
  const original = globalThis.fetch
  const started = { batch_id: 'test', status: 'uploading', items: [], expected_count: 1 }
  const done = { ...started, status: 'done', items: [{ index: 1, original_name: 'x.png', original_bytes: 1, status: 'done' }] }
  let puts = 0
  globalThis.fetch = async (url, opts) => {
    if (url.endsWith('/batches')) return Response.json(started)
    if (opts?.method === 'PUT') {
      puts++
      return Response.json({ detail: 'proxy timeout' }, { status: 504 })
    }
    if (url.endsWith('/start')) return Response.json(done)
    return Response.json({ ...done, status: 'uploading' })
  }
  try {
    const result = await requestMod.runStreamingStudioBatch({
      items: [{ file: new File(['a'], 'x.png') }], recipe: recipeMod.createDefaultRecipe(),
    })
    assert.equal(result.status, 'done')
    assert.equal(puts, 1)
  } finally { globalThis.fetch = original }
})

test('small ZIP failures are visible and large downloads preflight only the selection', async () => {
  const original = globalThis.fetch
  const urls = []
  globalThis.fetch = async url => {
    urls.push(url)
    return Response.json({ detail: '磁盘空间不足' }, { status: 507 })
  }
  try {
    const batch = { batch_id: 'test', items: [1, 40].map((size, i) =>
      ({ index: i + 1, status: 'done', output_bytes: size * 1024 ** 2 })) }
    for (const n of [1, 2]) await assert.rejects(requestMod.downloadStudioZip(batch, [n]), /磁盘空间不足/)
    await requestMod.downloadStudioZip(batch, [])
    assert.deepEqual(urls, ['/api/studio/batches/test/download?indices=1', '/api/studio/batches/test/download?indices=2&check=true'])
  } finally { globalThis.fetch = original }
})

test('partial overwrite ZIP uses only the uncommitted indices and never falls back to the full batch', async t => {
  const oldFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = oldFetch })
  const urls = []
  globalThis.fetch = async url => {
    urls.push(url)
    return Response.json({ detail: '打包失败' }, { status: 503 })
  }
  const items = [1,2,3,4,5].map(index => ({ index, status: 'done', output_bytes: 10, output_url: '/test' }))
  const attempted = new Set([2,3,4,5])
  const download = committed => requestMod.downloadStudioZip({ batch_id: 'test', items },
    requestMod.unwrittenResults(items, attempted, committed).map(i => i.index))
  await assert.rejects(download(new Set([2,4])), /打包失败/)
  await download(attempted)
  assert.deepEqual(urls, ['/api/studio/batches/test/download?indices=3,5'])
})

test('layer stack respects legacy order, local additions, undo and locked layers', () => {
  const recipe = recipeMod.normalizeRecipe({
    watermarks: [{ id: 'a' }, { id: 'b' }], texts: [{ id: 'normal' }, { id: 'locked', locked: true }],
  })
  const order = r => recipeMod.orderedLayers(r).map(e => e.layer.id)
  const state = { recipe, overrides: {} }
  assert.deepEqual(order(recipe), ['a', 'b', 'normal', 'locked'])
  assert.equal(recipeMod.moveStudioLayer(state, '1', false, 'texts', 'locked', -1), state)
  const moved = recipeMod.moveStudioLayer(state, '1', false, 'watermarks', 'b', 1)
  assert.deepEqual(order(moved.recipe), ['a', 'normal', 'b', 'locked'])
  assert.deepEqual(order(recipeMod.normalizeRecipe(JSON.parse(JSON.stringify(moved.recipe)))), order(moved.recipe))
  assert.deepEqual(moved.overrides, {})
  const added = recipeMod.editStudio(state, '1', true, { texts: { special: { content: '仅本张', added: true } } })
  const local = recipeMod.moveStudioLayer(added, '1', true, 'texts', 'special', -1)
  assert.equal(local.recipe, recipe)
  assert.deepEqual(order(recipeMod.mergeRecipeOverride(recipe, local.overrides['1'])), ['a', 'b', 'normal', 'special', 'locked'])
  assert.equal(recipeMod.undoHistory(recipeMod.pushHistory(recipeMod.createHistory(added), local)).present, added)
  const batch = recipeMod.moveStudioLayer(added, '1', false, 'texts', 'special', -1)
  assert.deepEqual(order(batch.recipe), ['a', 'b', 'normal', 'special', 'locked'])
  assert.deepEqual(batch.overrides, {})
})

test('batch edits remove only touched fields on all four images, even on reapplying a shared value', () => {
  const { editStudio, mergeRecipeOverride, createDefaultText, createDefaultWatermark, createDefaultRecipe } = recipeMod
  const recipe = createDefaultRecipe()
  recipe.compression.preserve_format = true
  recipe.texts = [createDefaultText({ id: 'same', locked: false })]
  recipe.watermarks = [createDefaultWatermark({ id: 'same', logo_id: 'first', locked: false })]
  const uids = ['a', 'b', 'c', 'd']
  const settings = {
    compression: { enabled: false, target_kb: 190, strategy: 'compact', output_format: 'png', preserve_format: false },
    resize_crop: { enabled: true, mode: 'custom', width: 900, height: 700, preset: '800x800', ratio: '4:3',
      rotate: 90, flip_horizontal: true, flip_vertical: true, fit: 'contain', zoom_pct: 120, image_pct: 75,
      percent: 55, background_color: '#112233', offset_x_pct: 12, offset_y_pct: -21 },
    texts: { same: { enabled: false, locked: true, content: '早安', color: '#123456', font_id: 'title-bold',
      font_size_pct: 4, align: 'right', stroke_enabled: false, stroke_size: 7, stroke_color: '#321123',
      bg_enabled: true, bg_color: '#123456', bg_opacity: .8, bg_radius_pct: 3, shadow_enabled: true,
      shadow_color: '#112233', shadow_opacity: .7, opacity: .4, anchor: 'top_right', rotation: 20,
      offset_x_pct: -7, offset_y_pct: 4, max_width_pct: 33, overflow_mode: 'shrink',
      tile_enabled: true, tile_spacing_pct: 40, tile_stagger_pct: 22 } },
    watermarks: { same: { enabled: false, locked: true, logo_id: 'second', opacity: .6, anchor: 'center',
      offset_x_pct: 11, offset_y_pct: -12, scale_pct: 24, rotation: 45, mode: 'tile', tile_angle: 9,
      tile_spacing_pct: 31, tile_stagger_pct: 77 } },
  }
  let state = { recipe, overrides: {} }
  for (const uid of uids.slice(1)) state = editStudio(state, uid, true, settings)
  const before = structuredClone(state)
  const effective = uid => mergeRecipeOverride(state.recipe, state.overrides[uid])
  assert.deepEqual(effective('a'), recipe)
  const get = (r, group) => Array.isArray(r[group]) ? r[group][0] : r[group]
  for (const group of Object.keys(settings)) {
    const layer = !!settings[group].same
    for (const field of Object.keys(settings[group].same ?? settings[group])) {
      const changed = { [field]: get(recipe, group)[field] }
      const next = editStudio(state, 'a', false, { [group]: layer ? { same: changed } : changed })
      for (const uid of uids) {
        const expected = effective(uid)
        Object.assign(get(expected, group), changed)
        assert.deepEqual(mergeRecipeOverride(next.recipe, next.overrides[uid]), expected, uid + group + field)
      }
    }
  }
  assert.deepEqual(state, before)
  const restored = JSON.parse(JSON.stringify(state))
  const clean = editStudio(restored, 'a', false, {
    compression: { ...recipe.compression, target_kb: 150 },
    resize_crop: recipe.resize_crop,
    texts: { same: recipe.texts[0] }, watermarks: { same: recipe.watermarks[0] },
  })
  assert.deepEqual(clean.overrides, {})
  assert.equal(clean.recipe.compression.target_kb, 150)
  const h = recipeMod.pushHistory(recipeMod.createHistory(restored), clean)
  assert.deepEqual(recipeMod.undoHistory(h).present, before)
  assert.deepEqual(recipeMod.redoHistory(recipeMod.undoHistory(h)).present, clean)
})

test('batch layer edits promote only the selected local identity and clear stale order on every image', () => {
  const { normalizeRecipe, editStudio, moveStudioLayer, mergeRecipeOverride, orderedLayers, removeStudioLayer } = recipeMod
  const recipe = normalizeRecipe({ watermarks: [{ id: 'a' }], texts: [{ id: 'b' }, { id: 'c' }] })
  const order = r => orderedLayers(r).map(e => e.layer.id)
  let state = { recipe, overrides: {} }
  state = editStudio(state, '1', true, { texts: { local: { added: true, content: '共用', color: '#112233' } } })
  state = recipeMod.copyImageSettings(state, '1', ['2'], ['texts'])
  state = editStudio(state, '2', true, { texts: { local: { content: '独立', opacity: .45 } } })
  state = editStudio(state, '1', true, { watermarks: { sign: { added: true, logo_id: 'sign' } } })
  state = moveStudioLayer(state, '3', true, 'texts', 'b', -1)
  state = moveStudioLayer(state, '1', true, 'texts', 'c', -1)
  state = editStudio(state, '1', false, { texts: { local: { content: '全部' } } })
  state = moveStudioLayer(state, '1', false, 'texts', 'c', 1)
  const effective = uid => mergeRecipeOverride(state.recipe, state.overrides[uid])
  for (const uid of ['1', '2', '3', '4']) {
    const r = effective(uid)
    assert.deepEqual(order(r).filter(id => id !== 'sign'), order(state.recipe))
    assert.equal(r.texts.filter(t => t.id === 'local').length, 1)
    assert.equal(r.texts.find(t => t.id === 'local').content, '全部')
    assert.equal(r.watermarks.some(w => w.id === 'sign'), uid === '1')
  }
  assert.deepEqual(state.overrides['2'], { texts: { local: { opacity: .45 } } })
  assert.equal(state.overrides['3'], undefined)
  state = removeStudioLayer(state, '4', false, 'texts', 'local')
  assert.equal(state.overrides['2'], undefined)
  assert.deepEqual(order(state.recipe), ['a', 'b', 'c'])
  state = recipeMod.copyImageSettings(state, '1', ['3'], ['watermarks'])
  state = removeStudioLayer(state, '1', false, 'watermarks', 'sign')
  assert.deepEqual(state.overrides, {})
})

test('team recipes replace only the chosen scope and stale per-image snapshots cannot block later batch edits', () => {
  const { normalizeRecipe, applyStudioRecipe, editStudio, mergeRecipeOverride } = recipeMod
  const recipe = normalizeRecipe({ texts: [{ id: 'title', content: '旧' }], watermarks: [{ id: 'old' }] })
  const team = normalizeRecipe({ texts: [{ id: 'title', content: '新' }, { id: 'extra', content: '补充' }],
    compression: { target_kb: 150, output_format: 'jpeg' }, resize_crop: { rotate: 180 } })
  const initial = { recipe, overrides: { '1': { resize_crop: { flip_vertical: true } } } }
  const local = applyStudioRecipe(initial, '2', team, 'team', '2')
  assert.equal(local.recipe, recipe)
  assert.equal(local.overrides['1'], initial.overrides['1'])
  const effective = mergeRecipeOverride(recipe, local.overrides['2'])
  assert.equal(effective.watermarks[0].enabled, false)
  assert.deepEqual(effective.texts.map(t => t.content), ['新', '补充'])
  assert.equal(effective.compression.target_kb, 150)
  const changed = editStudio(local, '4', false, { texts: { title: { content: '批量' } }, compression: { target_kb: 120 } })
  for (const uid of ['1', '2', '3', '4']) {
    const r = mergeRecipeOverride(changed.recipe, changed.overrides[uid])
    assert.equal(r.texts[0].content, '批量')
    assert.equal(r.compression.target_kb, 120)
    assert.equal(r.resize_crop.flip_vertical, uid === '1')
  }
  const batch = applyStudioRecipe(changed, null, team, 'team', '3')
  assert.deepEqual(batch, { recipe: team, recipeId: 'team', recipeVersion: '3', overrides: {} })
  const reversed = applyStudioRecipe(batch, '1', { ...team, texts: [...team.texts].reverse() }, 'reverse', '4')
  assert.deepEqual(recipeMod.orderedLayers(mergeRecipeOverride(team, reversed.overrides['1'])).map(x => x.layer.id),
    ['extra', 'title'])
  assert.equal(reversed.recipe, team)
})

test('copy settings replaces only chosen groups, copies local-only layers independently and can reset to shared', () => {
  const recipe = recipeMod.createDefaultRecipe()
  const original = { recipe, overrides: {
    a: { texts: { tx: { added: true, content: '早安' } }, resize_crop: { percent: 125 } },
    b: { texts: { other: { added: true, content: '晚安' } }, watermarks: { logo: { enabled: false } } },
    c: { resize_crop: { percent: 80 } },
  } }
  const next = recipeMod.copyImageSettings(original, 'a', ['b', 'c'], ['texts'])
  assert.deepEqual(next.overrides.b.texts, original.overrides.a.texts)
  assert.notEqual(next.overrides.b.texts.tx, next.overrides.c.texts.tx)
  assert.equal(next.overrides.b.watermarks.logo.enabled, false)
  assert.equal(next.overrides.c.resize_crop.percent, 80)
  assert.equal(next.recipe, original.recipe)
  assert.equal(original.overrides.b.texts.other.content, '晚安')
  const reset = recipeMod.copyImageSettings(next, 'd', ['b', 'c'], ['texts', 'resize_crop'])
  assert.equal(reset.overrides.c, undefined)
  assert.deepEqual(reset.overrides.b, { watermarks: original.overrides.b.watermarks })
  assert.equal(recipeMod.undoHistory(recipeMod.pushHistory(recipeMod.createHistory(original), next)).present, original)
})

test('snap compares rotated bounds to neighbouring layers and canvas, excluding self and locked hit targets', () => {
  const box = { id: 'm', kind: 'text', x: 43, y: 9, w: 20, h: 10, rotation: 90, anchor: 'center' }
  const ref = { ...box, id: 'r', kind: 'watermark', x: 20, y: 22, rotation: 0, locked: true }
  assert.deepEqual(canvasMod.snapLayer(box, [box, ref], 100, 100, 4), { x: 40, y: 7, guides: { x: 50, y: 22 } })
  assert.deepEqual(canvasMod.snapLayer(box, [box, ref], 100, 100, 1).guides, {})
  assert.equal(canvasMod.hitTestCanvas([ref], 27, 25), null)
  assert.equal(canvasMod.hitTestCanvas([ref], 27, 25, true), ref)
})

test('style shelf preserves type effects but never copies text, lock state, position or unrelated stored fields', () => {
  const tx = recipeMod.createDefaultText({ content: '私密文案', locked: true, shadow_enabled: true, stroke_size: 7, z_index: 88 })
  const style = styles.readStyle({ ...tx, unknown: 'unexpected' })
  assert.equal(style.stroke_size, 7)
  assert.equal(style.shadow_enabled, true)
  for (const key of ['id', 'content', 'anchor', 'offset_x_pct', 'rotation', 'locked', 'z_index', 'unknown']) assert.ok(!(key in style))
  for (const invalid of [{ font_size_pct: 501 }, { color: 'url(file)' }, { shadow_opacity: -1 }, { bg_color: 3 }]) {
    assert.equal(styles.readStyle({ ...tx, ...invalid }), null)
  }
})

test('decimal compression units, v1 strategies, undo and disabled settings', () => {
  const parse = recipeMod.parseCompressionTarget
  for (const [value, expected] of [['0.01', 10], ['.08', 80], ['0.15', 150], ['0.3', 300],
    ['1.001', 1001], ['20', 20000], ['0.009', null], ['20.001', null], ['1.0001', null], ['', null], ['1e1', null]]) {
    assert.equal(parse(value, 'MB'), expected)
  }
  assert.equal(parse('150', 'KB'), 150)
  assert.equal(parse('10.1', 'KB'), null)
  assert.equal(parse('20001', 'KB'), null)
  const initial = recipeMod.createDefaultRecipe()
  assert.equal(initial.compression.strategy, 'clarity')
  assert.equal(initial.compression.output_format, 'original')
  const legacy = recipeMod.normalizeRecipe({ compression: { mode: 'quality', quality: 75, target_kb: 150, output_format: 'png' } })
  assert.deepEqual(legacy.compression, { mode: 'quality', enabled: true, quality: 75, target_kb: 150,
    output_format: 'png', strategy: 'compact' })
  assert.match(recipeMod.summarizeRecipeFeatures(legacy).compressionLabel, /缩小优先.*150 KB/)
  const edited = { ...legacy, compression: { ...legacy.compression, mode: 'target_kb', strategy: 'clarity', target_kb: 1001 } }
  const history = recipeMod.pushHistory(recipeMod.createHistory(legacy), edited)
  assert.deepEqual(recipeMod.undoHistory(history).present, legacy)
  assert.match(recipeMod.summarizeRecipeFeatures(edited).compressionLabel, /1\.001 MB/)
  edited.compression.enabled = false
  assert.match(recipeMod.summarizeRecipeFeatures(edited).compressionLabel, /不限制体积/)
  assert.equal(requestMod.formatBytes(1_499_999), '1.499 MB')
  assert.equal(requestMod.previewStudioFilename('x.jpg', 1, 2, '', 'sequence', 1, 'webp'), '001.webp')
})

test('compression input keeps decimal units and v1 ceilings while rejecting incomplete values', () => {
  const { compressionDraft, resolveCompression, normalizeRecipe } = recipeMod
  const cfg = normalizeRecipe({ compression: { output_format: ' JPG ', mode: 'QUALITY', quality: 56, target_mb: 0.15 } }).compression
  assert.equal(cfg.output_format, 'jpeg')
  assert.equal(cfg.target_kb, 150)
  assert.equal('target_mb' in cfg, false)
  const invalid = normalizeRecipe({ compression: { target_mb: 0.0101 } }).compression
  assert.equal(resolveCompression(invalid, compressionDraft(invalid)), null)
  const draft = compressionDraft(cfg, 'MB')
  assert.deepEqual(draft, { value: '0.15', unit: 'MB', strategy: 'compact' })
  assert.equal(resolveCompression(cfg, draft), cfg)
  assert.equal(resolveCompression(cfg, { ...draft, value: '0.009' }), null)
  const changed = resolveCompression(cfg, { ...draft, strategy: 'clarity', value: '0.08' })
  assert.deepEqual(changed, { ...cfg, target_kb: 80, strategy: 'clarity' })
  assert.equal(cfg.target_kb, 150)
  assert.equal(compressionDraft(changed, 'KB').value, '80')
  const disabled = { ...cfg, enabled: false }
  assert.equal(resolveCompression(disabled, { ...draft, value: '' }), disabled)
  assert.equal(requestMod.formatBytes(100044), '100.044 KB')
})

test('preflight validates a cap even with no text and rejects mismatched strategies or byte units', async t => {
  const recipe = recipeMod.createDefaultRecipe()
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  const check = async (bytes, patch) => {
    globalThis.fetch = async (url, opts) => {
      assert.equal(url, '/api/studio/preflight')
      assert.deepEqual(JSON.parse(opts.body), { glyphs: {}, compression: recipe.compression })
      return Response.json({ missing: {}, unavailable: [], target_bytes: bytes,
        compression: { preserve_format: false, ...recipe.compression, ...patch } })
    }
    return checks.preflightBatch([], { recipe, overrides: {} }, {}, new Map(), new Set(), new AbortController().signal, () => {})
  }
  await assert.rejects(check(307200), /预检不一致/)
  await assert.rejects(check(300000, { strategy: 'compact' }), /预检不一致/)
  await check(300000)
  recipe.compression.enabled = false
  await check(null)
})

test('preview rejects metadata from a different file, cap or explicit format', async t => {
  const recipe = recipeMod.createDefaultRecipe()
  recipe.compression.output_format = 'jpeg'
  const file = new File(['abc'], 'x.jpg')
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  for (const patch of [{ original_bytes: 4 }, { target_kb: 80 }, { format: 'png' }, { width: 0 }]) {
    const meta = { width: 1, height: 1, original_bytes: 3, format: 'jpeg', target_kb: 300, ...patch }
    globalThis.fetch = async () => new Response('abc', { headers: { 'X-Studio-Metadata': encodeURIComponent(JSON.stringify(meta)) } })
    await assert.rejects(requestMod.requestStudioPreview({ file, recipe }), /不一致/)
  }
})

test('strict original PNG preview rejects a silent JPEG conversion but accepts an explicit JPG export', async t => {
  const recipe = recipeMod.createDefaultRecipe()
  const file = new File(['abc'], '画面.PNG')
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  const meta = { width: 4, height: 3, original_bytes: 3, format: 'jpeg', target_kb: 300 }
  globalThis.fetch = async () => new Response('abc', { headers: { 'X-Studio-Metadata': encodeURIComponent(JSON.stringify(meta)) } })
  recipe.compression.preserve_format = true
  await assert.rejects(requestMod.requestStudioPreview({ file, recipe }), /不一致/)
  recipe.compression.output_format = 'jpeg'
  recipe.compression.preserve_format = false
  const converted = await requestMod.requestStudioPreview({ file, recipe })
  assert.equal(converted.format, 'jpeg')
  URL.revokeObjectURL(converted.url)
})

test('precision preview, legacy ZIP and failed results reject exact byte limits', async t => {
  const recipe = recipeMod.createDefaultRecipe()
  const file = new File(['abc'], 'x.jpg')
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = async () => new Response(new Uint8Array(300000))
  await assert.rejects(requestMod.requestStudioPreview({ file, recipe }), /体积超限/)
  globalThis.fetch = async () => { throw new Error('unexpected network') }
  const items = [{ index: 1, status: 'done', target_kb: 300, output_bytes: 300000 },
    { index: 2, status: 'failed', error: '成品体积超限，已锁定尺寸' }]
  assert.equal(requestMod.filterResults(items, 'over').length, 2)
  await assert.rejects(requestMod.downloadStudioZip({ batch_id: 'x', items }, [1]), /体积超限/)
})

test('filtered exports never widen a selection, including a cleared selection and exact strict KB threshold', async () => {
  const row = { status: 'done', output_url: '/image', output_bytes: 49999, target_kb: 50 }
  const items = [{ ...row, index: 1 }, { ...row, index: 2, output_bytes: 50000 },
    { index: 3, status: 'failed' }, { index: 4, status: 'cancelled' },
    { ...row, index: 5, target_kb: null, warnings: ['超出 30KB 上限'] }]
  const over = requestMod.filterResults(items, 'over')
  assert.deepEqual(over.map(i => i.index), [2, 5])
  assert.deepEqual(requestMod.filterResults(items, 'unfinished').map(i => i.index), [3, 4])
  assert.deepEqual(requestMod.exportableResults(over, null), [])
  assert.deepEqual(requestMod.exportableResults(over, new Set([1, 5])), [])
  assert.deepEqual(requestMod.exportableResults(items, null), [items[0]])
  assert.deepEqual(requestMod.exportableResults(items, new Set()), [])
  assert.deepEqual(requestMod.exportableResults(items, new Set([3, 4])), [])
  const result = await requestMod.fetchStudioResultsAsFiles({ items }, [2, 3, 4, 5], {
    fetch: () => { throw new Error('ineligible images must never be fetched') },
  })
  assert.deepEqual(result.files, [])
  assert.deepEqual(result.skipped.map(item => item.reason), ['体积超限', '未完成', '未完成', '体积超限'])
  requestMod.triggerStudioZipDownload('id', []) // No document access and no fallback to a full ZIP.
})

test('preflight checks every image using its own edits, deduplicates glyphs and skips hidden watermark files', async () => {
  const recipe = recipeMod.createDefaultRecipe()
  recipe.resize_crop = { ...recipe.resize_crop, enabled: true, mode: 'percent', percent: 400 }
  recipe.watermarks = [
    recipeMod.createDefaultWatermark({ id: 'hidden', source_type: 'temp', enabled: false, asset_key: 'unused' }),
    recipeMod.createDefaultWatermark({ id: 'active', source_type: 'temp', enabled: true, asset_key: 'used' }),
  ]
  recipe.texts = [{ id: 'title', font_id: 'face', content: '咖啡咖啡', enabled: true, opacity: 1 }]
  const limits = { max_file_bytes: 10, max_pixels: 30000000, max_files: 2, max_batch_bytes: 10, formats: ['PNG'] }
  assert.equal(checks.importIssue({ name: 'x.svg', size: 5 }), '不支持此格式')
  assert.equal(checks.importIssue({ name: 'x.png', size: 11 }, limits), '超过单图大小上限')
  assert.deepEqual(checks.usedAssetKeys(recipe), ['used'])
  const queue = ['small', 'large'].map(uid => ({ uid, url: uid, name: uid, file: new File(['xxxx'], uid + '.png') }))
  const temp = new Map([['used', { size: 2 }], ['unused', { size: 1000 }]])
  const packets = []
  const oldFetch = globalThis.fetch
  const oldImage = globalThis.Image
  try {
    globalThis.Image = class {
      set src(value) {
        this.naturalWidth = value === 'small' ? 600 : 1280
        this.naturalHeight = value === 'small' ? 400 : 720
        this.onload()
      }
    }
    globalThis.fetch = async (_, opts) => {
      packets.push(JSON.parse(opts.body))
      return { ok: true, json: async () => ({ missing: {}, unavailable: [], target_bytes: 300000,
        compression: { preserve_format: false, ...recipe.compression } }) }
    }
    const check = (overrides = {}) => checks.preflightBatch(queue, { recipe, overrides }, limits, temp, new Set(),
      new AbortController().signal, () => {})
    const first = await check()
    assert.deepEqual(packets, [{ glyphs: { face: '咖啡' }, compression: recipe.compression }])
    assert.equal(first.usable, 1)
    assert.equal(first.issues[0].uid, 'large')
    assert.match(first.issues[0].reason, /5120/)
    const fixed = { large: { resize_crop: { percent: 100, rotate: 90 } } }
    assert.deepEqual(await check(fixed), { usable: 2, issues: [], error: undefined })
    limits.max_batch_bytes--
    assert.match((await check(fixed)).error, /超过/)
  } finally {
    globalThis.fetch = oldFetch
    if (oldImage) globalThis.Image = oldImage
    else delete globalThis.Image
  }
})

test('handoff and retry patch compression on copies without erasing per-image formats or edits', () => {
  const recipe = recipeMod.createDefaultRecipe()
  recipe.compression.preserve_format = true
  const overrides = {
    a: { compression: { enabled: true, target_kb: 410, strategy: 'compact', output_format: 'png', preserve_format: false } },
    b: { resize_crop: { rotate: 90 } },
    c: { compression: { enabled: false, output_format: 'webp' }, texts: { title: { content: '原文' } } },
  }
  const before = structuredClone({ recipe, overrides })
  const unlimited = recipeMod.withoutCompressionLimit(recipe, overrides)
  assert.deepEqual(unlimited.recipe.compression, { ...recipe.compression, enabled: false })
  assert.deepEqual(unlimited.overrides.a.compression, { ...overrides.a.compression, enabled: false })
  assert.deepEqual(unlimited.overrides.b, overrides.b)
  assert.deepEqual(unlimited.overrides.c, overrides.c)
  const patch = { output_format: 'jpeg', preserve_format: false }
  const jpeg = recipeMod.patchRecipeForRetry(recipe, overrides, patch)
  for (const key of Object.keys(overrides)) {
    const original = recipeMod.mergeRecipeOverride(recipe, overrides[key])
    assert.deepEqual(recipeMod.mergeRecipeOverride(jpeg.recipe, jpeg.overrides[key]),
      { ...original, compression: { ...original.compression, ...patch } })
  }
  assert.deepEqual({ recipe, overrides }, before)
})

test('direct handoff protects transparent padding and WebP alpha independently of file export settings', async () => {
  const recipe = recipeMod.createDefaultRecipe()
  recipe.compression.output_format = 'jpeg'
  const editor = { recipe, overrides: {
    padded: { resize_crop: { enabled: true, fit: 'contain', background_color: 'transparent' } },
    transparent: { compression: { enabled: true, target_kb: 210, output_format: 'jpeg' } },
    opaque: { compression: { enabled: false, output_format: 'png' } },
  } }
  const webp = (uid, chunk, alpha) => {
    const header = Buffer.alloc(25)
    header.write(chunk, 12)
    if (alpha) header[chunk === 'VP8L' ? 24 : 20] = 16
    return { uid, file: new File([header], uid + '.webp') }
  }
  const queue = [
    { uid: 'padded', file: new File(['x'], 'padded.jpg') },
    { uid: 'plain', file: new File(['x'], 'plain.jpg') },
    webp('opaque', 'VP8L', false), webp('transparent', 'VP8X', true), webp('lossless', 'VP8L', true),
  ]
  const original = structuredClone(editor)
  const state = await checks.workbenchSubmission(queue, editor, new AbortController().signal)
  for (const { uid } of queue) {
    const { compression } = recipeMod.mergeRecipeOverride(state.recipe, state.overrides[uid])
    assert.equal(compression.enabled, false)
    const keep = uid === 'plain' || uid === 'opaque'
    assert.equal(compression.output_format, keep ? 'original' : 'png')
    assert.equal(compression.preserve_format, keep)
  }
  assert.equal(state.overrides.transparent.compression.target_kb, 210)
  assert.deepEqual(editor, original)
  await assert.rejects(checks.workbenchSubmission(queue, editor, AbortSignal.abort()), { name: 'AbortError' })
})

test('PNG suggestions use effective output, the 400000-byte boundary and bounded, conclusive alpha headers', async () => {
  const recipe = recipeMod.createDefaultRecipe()
  recipe.compression.preserve_format = true
  const limits = { max_file_bytes: 1e6, max_pixels: 3e7, max_files: 20, max_batch_bytes: 1e7, formats: ['PNG'] }
  const source = (uid, type, chunk, length = 400000) => {
    const bytes = Buffer.alloc(length)
    bytes.write('89504e470d0a1a0a0000000d49484452', 'hex')
    bytes[25] = type
    bytes.write(chunk, 37)
    if (chunk === 'iTXt') {
      bytes.writeUInt32BE(65536, 33)
      bytes.write('tRNS', 65581)
    }
    const file = new File([bytes], uid + '.PNG', { type: 'image/png' })
    const slice = file.slice.bind(file)
    file.slice = (start, end) => { assert.deepEqual([start, end], [0, 65536]); return slice(start, end) }
    return { uid, file, name: file.name, url: uid }
  }
  const queue = [source('rgb', 2, 'IDAT'), source('gray', 0, 'IDAT', 399999), source('palette', 3, 'IDAT'),
    source('alpha', 6, 'IDAT'), source('indexed', 3, 'tRNS'), source('key', 2, 'tRNS'), source('long', 2, 'iTXt'),
    source('unknown', 5, 'IDAT'), source('gray-alpha', 4, 'IDAT')]
  const savedImage = globalThis.Image
  const savedFetch = globalThis.fetch
  const submitted = []
  try {
    globalThis.Image = class { set src(_) { this.naturalWidth = 1080; this.naturalHeight = 1920; this.onload() } }
    globalThis.fetch = async (_, opts) => {
      const { compression } = JSON.parse(opts.body)
      submitted.push(compression)
      return Response.json({ compression: { preserve_format: false, ...compression }, missing: {}, unavailable: [],
        target_bytes: compression.enabled ? compression.target_kb * 1000 : null })
    }
    const inspect = (state, hints) => checks.preflightBatch(queue, state, limits, new Map(), new Set(),
      new AbortController().signal, () => {}, '', undefined, hints)
    assert.equal((await inspect({ recipe, overrides: {} })).opaquePngCount, 3)
    const unlimited = recipeMod.withoutCompressionLimit(recipe, {})
    assert.equal((await inspect(unlimited)).opaquePngCount, 2)
    assert.equal((await inspect(unlimited, 'limited')).opaquePngCount, undefined)
    assert.equal((await inspect({ ...unlimited, overrides: { gray: { compression: { enabled: true } } } }, 'limited')).opaquePngCount, 1)
    const overrides = {
      rgb: { resize_crop: { enabled: true, mode: 'percent', percent: 100, fit: 'contain', background_color: 'transparent' } },
      palette: { compression: { output_format: 'jpeg', enabled: true } },
      gray: { compression: { output_format: 'png', enabled: true } },
    }
    assert.equal((await inspect({ recipe, overrides })).opaquePngCount, 1)
    submitted.length = 0
    const result = await inspect(recipeMod.withoutCompressionLimit(recipe, overrides))
    assert.equal(result.usable, queue.length)
    assert.equal(result.opaquePngCount, undefined)
    assert.equal(submitted.length, 3)
    assert.ok(submitted.every(c => !c.enabled))
  } finally {
    globalThis.fetch = savedFetch
    if (savedImage) globalThis.Image = savedImage
    else delete globalThis.Image
  }
})

test('PNG alpha warnings inspect the RGBA and palette header, results label actual transparency separately', async () => {
  function file(type, chunk) {
    const bytes = Buffer.alloc(64)
    bytes.writeUInt32BE(0x89504e47, 0)
    bytes[25] = type
    bytes.write(chunk, 37)
    return new File([bytes], 'logo.png', { type: 'image/png' })
  }
  assert.equal(await checks.mayHaveAlpha(file(6, 'IDAT')), true)
  assert.equal(await checks.mayHaveAlpha(file(4, 'IDAT')), true)
  assert.equal(await checks.mayHaveAlpha(file(3, 'tRNS')), true)
  assert.equal(await checks.mayHaveAlpha(file(2, 'IDAT')), false)
  assert.equal(await checks.mayHaveAlpha(file(3, 'IDAT')), false)
  assert.equal(requestMod.qualityLabel('png', 100, true), 'PNG 无损 · 含透明区域')
  assert.equal(requestMod.qualityLabel('png', 100, false), 'PNG 无损 · 全图不透明')
  assert.equal(requestMod.qualityLabel('jpeg', 93, false, 0), 'JPG · Q93 · 4:4:4')
  assert.equal(requestMod.formatBytes(299999), '299.999 KB')
  assert.equal(requestMod.formatBytes(300000), '300 KB')
  const recipe = recipeMod.createDefaultRecipe()
  Object.assign(recipe.compression, { output_format: 'png', mode: 'quality', quality: 50 })
  assert.match(recipeMod.summarizeRecipeFeatures(recipe).compressionLabel, /PNG.*每张小于 300 KB/)
  assert.equal(requestMod.qualityLabel('png', null, true), 'PNG 量化 · 含透明区域')
  assert.equal(requestMod.qualityLabel('webp', 78, true), 'WebP · Q78 · 含透明区域')
})

test('original-format naming recognises lossy and lossless WebP alpha from the file header', async () => {
  for (const [chunk, offset] of [['VP8X', 20], ['VP8L', 24], ['VP8 ', 24]]) {
    const bytes = Buffer.alloc(25)
    bytes.write(chunk, 12)
    bytes[offset] = 16
    assert.equal(await checks.webpHasAlpha(new File([bytes], 't.webp')), chunk !== 'VP8 ')
    bytes[offset] = 0
    assert.equal(await checks.webpHasAlpha(new File([bytes], 't.webp')), false)
  }
})

test('deltas replace only changed rows, keep item ordering and cannot leak across batches', () => {
  const initial = { batch_id: 'a', revision: 1, items: [{ index: 2, status: 'done' }, { index: 3, status: 'failed' }] }
  const delta = { batch_id: 'a', revision: 2, delta: true, items: [{ index: 3, status: 'done' }, { index: 1, status: 'failed' }] }
  const merged = requestMod.mergeProgress(initial, delta)
  assert.deepEqual(merged.items.map(i => [i.index, i.status]), [[1, 'failed'], [2, 'done'], [3, 'done']])
  assert.equal(merged.items[1], initial.items[0])
  assert.equal(requestMod.mergeProgress(merged, { ...delta, batch_id: 'b' }).items.length, 2)
  assert.equal(requestMod.previewStudioFilename('a.webp', 1, 1, '', 'original', 1, 'original', true), '001_a.png')
  assert.equal(requestMod.previewStudioFilename('a.jpg', 1, 1, '', 'original', 1, 'jpeg', true), '001_a.jpg')
})

test('recipe history keeps the target and version together through edits and undo/redo', () => {
  const a = { recipeId: 'a', recipeVersion: '1', recipe: recipeMod.createDefaultRecipe(), overrides: {} }
  const history = recipeMod.pushHistory(recipeMod.createHistory(a), { ...a, recipeId: 'b', recipeVersion: '2' })
  const undone = recipeMod.undoHistory(history)
  assert.equal(undone.present.recipeId, 'a')
  assert.equal(recipeMod.editStudio(undone.present, 'image', false, { resize_crop: { rotate: 90 } }).recipeVersion, '1')
  assert.equal(recipeMod.redoHistory(undone).present.recipeId, 'b')
})

test('font gallery searches Chinese names, file names and weights, filters favorites and leaves old metadata usable', () => {
  const fonts = [
    { id: 'western', display_name: 'Arial', file_name: 'arial.ttf', supports_cjk: false, weight: 400 },
    { id: 'noto-sans-sc-black', display_name: '思源黑体 Black', file_name: 'NotoSansSC-VF.ttf', weight: 900 },
    { id: 'ma-shan-zheng', display_name: '马善政楷书', file_name: 'MaShanZheng-Regular.ttf', weight: 400, category: '手写' },
    { id: 'smiley-sans-oblique', display_name: '得意黑', file_name: 'SmileySans-Oblique.ttf', weight: 400, category: '标题' },
  ]
  const matches = (filter, query = '') => fontMod.filterFonts(fonts, filter, query, ['ma-shan-zheng']).map(fontMod.fontName)
  assert.deepEqual(matches('全部'), ['得意黑', '马善政楷书', '思源黑体 特黑', 'Arial'])
  assert.deepEqual(matches('全部', '特黑'), ['思源黑体 特黑'])
  assert.deepEqual(matches('正文', '900'), ['思源黑体 特黑'])
  assert.deepEqual(matches('标题', 'Smiley Sans'), ['得意黑'])
  assert.deepEqual(matches('手写', '楷'), ['马善政楷书'])
  assert.deepEqual(matches('收藏'), ['马善政楷书'])
  assert.deepEqual(matches('收藏', '得意黑'), [])
  assert.deepEqual(matches('西文'), ['Arial'])
  assert.equal(fonts[0].id, 'western')
  assert.deepEqual(fontMod.readFavoriteFonts(), [])
})

test('font loading shares pending work and a failed load can be retried', async () => {
  const saved = ['window', 'FontFace', 'document'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  let calls = 0
  const font = { id: 'test-retry', weight: 400, file_url: '/fonts/mock' }
  try {
    globalThis.window = {}
    globalThis.document = { fonts: new Set() }
    globalThis.FontFace = class {
      async load() {
        if (++calls === 1) throw new Error('offline')
        return this
      }
    }
    const first = canvasMod.ensureStudioFontLoaded(font)
    assert.equal(canvasMod.ensureStudioFontLoaded(font), first)
    assert.equal(await first, false)
    assert.equal(await canvasMod.ensureStudioFontLoaded(font), true)
    assert.equal(await canvasMod.ensureStudioFontLoaded(font), true)
    assert.equal(calls, 2)
    assert.equal(document.fonts.size, 1)
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
})

test('studioRecipe defaults, override merge immutability, feature count and undo/redo history', () => {
  const base = recipeMod.createDefaultRecipe()
  assert.equal(base.version, 1)
  assert.equal(base.compression.enabled, true)
  assert.equal(base.compression.target_kb, 300)
  assert.equal(recipeMod.countEnabledFeatures(base), 1)

  const wm = recipeMod.createDefaultWatermark({ id: 'wm-1', logo_id: 'logo-abc', offset_x_pct: -3, offset_y_pct: -3 })
  const txt = recipeMod.createDefaultText({ id: 'txt-1', content: '默认标语', offset_y_pct: -5 })
  const rich = {
    ...base,
    resize_crop: { ...base.resize_crop, enabled: true, mode: 'preset', preset: '1280x720' },
    watermarks: [wm],
    texts: [txt],
  }
  assert.equal(recipeMod.countEnabledFeatures(rich), 4)

  const summary = recipeMod.summarizeRecipeFeatures(rich)
  assert.deepEqual(summary.featureLabels, ['裁剪/尺寸/旋转', '水印 ×1', '文字 ×1', '图片压缩'])
  assert.match(summary.sizeLabel, /1280 × 720/)
  assert.match(summary.compressionLabel, /清晰度优先.*每张小于 300 KB/)

  // Per-image override merge does NOT mutate base recipe
  const ov = recipeMod.patchImageOverride(undefined, {
    resize_crop: { offset_x_pct: 25, rotate: 90 },
    watermarks: { 'wm-1': { anchor: 'top_left', offset_x_pct: 4 } },
    texts: { 'txt-1': { content: '单图定制文案', offset_y_pct: -12 } },
  })
  assert.equal(recipeMod.hasImageOverride(ov), true)
  assert.equal(recipeMod.hasImageOverride({ resize_crop: {}, watermarks: {}, texts: {} }), false)

  const merged = recipeMod.mergeRecipeOverride(rich, ov)
  assert.equal(rich.resize_crop.offset_x_pct, 0)
  assert.equal(rich.texts[0].content, '默认标语')
  assert.equal(merged.resize_crop.offset_x_pct, 25)
  assert.equal(merged.resize_crop.rotate, 90)
  assert.equal(merged.watermarks[0].anchor, 'top_left')
  assert.equal(merged.watermarks[0].offset_x_pct, 4)
  assert.equal(merged.texts[0].content, '单图定制文案')
  assert.equal(merged.texts[0].offset_y_pct, -12)

  // Immutable Undo/Redo history with bounded cap and replacePresent
  let hist = recipeMod.createHistory(1, 3)
  assert.equal(recipeMod.canUndo(hist), false)
  assert.equal(recipeMod.canRedo(hist), false)
  hist = recipeMod.pushHistory(hist, 2)
  hist = recipeMod.pushHistory(hist, 3)
  hist = recipeMod.pushHistory(hist, 4)
  hist = recipeMod.pushHistory(hist, 5)
  assert.equal(hist.past.length, 3) // bounded at limit=3
  hist = recipeMod.replaceHistoryPresent(hist, 55)
  assert.equal(hist.present, 55)
  assert.equal(hist.past.length, 3)

  hist = recipeMod.undoHistory(hist)
  assert.equal(hist.present, 4)
  assert.equal(recipeMod.canRedo(hist), true)
  hist = recipeMod.redoHistory(hist)
  assert.equal(hist.present, 55)
  hist = recipeMod.undoHistory(hist)
  hist = recipeMod.pushHistory(hist, 99) // clears redo branch
  assert.equal(recipeMod.canRedo(hist), false)
  assert.equal(hist.present, 99)
})

test('studioCanvas coordinates match backend studio_engine.py formulas 1:1', () => {
  // 1. Rotation swap + cover crop focal offset parity with studio_engine._apply_geometry
  const rcCover = {
    ...recipeMod.createDefaultRecipe().resize_crop,
    enabled: true,
    mode: 'custom',
    width: 400,
    height: 400,
    fit: 'cover',
    rotate: 90,
    offset_y_pct: -100,
  }
  // 800x400 rotated 90° -> 400x800; cover into 400x400 -> scaledW=400, scaledH=800, slackY=400.
  const topPlacement = canvasMod.computeImagePlacement(800, 400, rcCover)
  assert.equal(topPlacement.transformedW, 400)
  assert.equal(topPlacement.transformedH, 800)
  assert.equal(topPlacement.cropTop, 0)
  assert.equal(topPlacement.drawY, 0)

  const midPlacement = canvasMod.computeImagePlacement(800, 400, { ...rcCover, offset_y_pct: 0 })
  assert.equal(midPlacement.cropTop, 200)
  assert.equal(midPlacement.drawY, -200)

  const botPlacement = canvasMod.computeImagePlacement(800, 400, { ...rcCover, offset_y_pct: 100 })
  assert.equal(botPlacement.cropTop, 400)
  assert.equal(botPlacement.drawY, -400)

  // Dragging image down by +100px in cover mode shifts crop window up -> offset_y_pct moves from 0 to -50
  const dragged = canvasMod.applyCropDragDelta(midPlacement, 0, 0, 0, 100)
  assert.equal(dragged.offset_y_pct, -50)

  // 2. Contain letterboxing parity
  const rcContain = {
    ...recipeMod.createDefaultRecipe().resize_crop,
    enabled: true,
    mode: 'custom',
    width: 600,
    height: 600,
    fit: 'contain',
    offset_x_pct: 0,
    offset_y_pct: 0,
  }
  const contain = canvasMod.computeImagePlacement(600, 300, rcContain)
  assert.equal(contain.scaledW, 600)
  assert.equal(contain.scaledH, 300)
  assert.equal(contain.drawX, 0)
  assert.equal(contain.drawY, 150)

  // 3. Nine-grid anchor formula parity with studio_engine.compute_anchor_position + inverse round-trip
  const W = 1280
  const H = 720
  const ew = 200
  const eh = 80
  assert.deepEqual(canvasMod.computeAnchorPosition(W, H, ew, eh, 'top_left', 3, 5), {
    x: Math.round(0.03 * W),
    y: Math.round(0.05 * H),
  })
  assert.deepEqual(canvasMod.computeAnchorPosition(W, H, ew, eh, 'bottom_right', -3, -3), {
    x: Math.round(W - ew - 0.03 * W),
    y: Math.round(H - eh - 0.03 * H),
  })
  assert.deepEqual(canvasMod.computeAnchorPosition(W, H, ew, eh, 'center', 0, 0), {
    x: (W - ew) / 2,
    y: (H - eh) / 2,
  })

  for (const anchor of Object.keys(recipeMod.ANCHOR_COORDS)) {
    const pos = canvasMod.computeAnchorPosition(W, H, ew, eh, anchor, -7.5, 11.25)
    const inv = canvasMod.inverseAnchorOffset(W, H, ew, eh, anchor, pos.x, pos.y)
    const roundTrip = canvasMod.computeAnchorPosition(W, H, ew, eh, anchor, inv.offset_x_pct, inv.offset_y_pct)
    assert.ok(Math.abs(roundTrip.x - pos.x) <= 1)
    assert.ok(Math.abs(roundTrip.y - pos.y) <= 1)
  }

  // 4. CJK-aware wrapping & hit-test z-order
  const lines = canvasMod.wrapTextParagraph('招牌红烧肉配秘制梅干菜测试', 60, (s) => s.length * 12)
  assert.equal(lines.length, 3)
  assert.ok(lines.every((l) => l.length <= 5))

  const hit = canvasMod.hitTestCanvas(
    [
      { kind: 'watermark', id: 'wm-1', x: 100, y: 100, w: 120, h: 120, anchor: 'top_left' },
      { kind: 'text', id: 'txt-1', x: 110, y: 110, w: 120, h: 40, anchor: 'top_left' },
    ],
    130,
    125,
  )
  assert.deepEqual({ kind: hit.kind, id: hit.id }, { kind: 'text', id: 'txt-1' })
})

test('ratio crop, original resolution zoom, padded placement and aspect bounds match the renderer', () => {
  const rc = { ...recipeMod.createDefaultRecipe().resize_crop, enabled: true, mode: 'ratio', ratio: '3:4' }
  const pos = (extra = {}) => canvasMod.computeImagePlacement(600, 400, { ...rc, ...extra })
  assert.deepEqual([pos().canvasW, pos().canvasH, pos().cropLeft], [300, 400, 150])
  assert.deepEqual([pos({rotate: 90}).canvasW, pos({rotate: 90}).canvasH], [400, 533])
  assert.equal(pos({ ratio: '3:2', zoom_pct: 200 }).cropLeft, 300)
  assert.equal(pos({ fit: 'stretch' }).scaledW, 300)
  const padded = pos({ ratio: '3:2', fit: 'contain', image_pct: 50 })
  assert.deepEqual([padded.drawX, padded.drawY, padded.scaledW, padded.scaledH], [150, 100, 300, 200])
  for (const ratio of recipeMod.CROP_RATIOS) {
    const { canvasW, canvasH } = canvasMod.resolveCanvasDimensions(6000, 4000, { ...rc, ratio })
    assert.equal(canvasMod.validateCanvasDimensions(canvasW, canvasH), null)
  }
  const old = recipeMod.normalizeRecipe({ texts: [{ id: 't' }], watermarks: [{ id: 'w' }] })
  assert.equal(old.texts[0].tile_enabled, false)
  assert.equal(old.watermarks[0].tile_stagger_pct, 50)
  assert.equal(old.resize_crop.image_pct, 100)
})

test('output filename preview follows server sanitization, padding, start offset and extension', () => {
  const preview = requestMod.previewStudioFilename
  assert.equal(preview('coffee.png', 1, 2, '门店', 'sequence', 999, 'jpeg'), '门店_0999.jpg')
  assert.equal(preview('coffee.png', 2, 2, '门店', 'sequence', 999, 'jpeg'), '门店_1000.jpg')
  assert.equal(preview('../示例:新品.png', 1, 2, '  A/B* ', 'original', 26, 'original'), 'A_B_026_示例_新品.png')
  assert.equal(preview('a.b.jpg', 1, 1, '', 'original', 1, 'png'), '001_a.b.png')
})

test('overwrite naming defaults to the exact source stem and extension case until format or custom naming changes', () => {
  const name = filesMod.targetName
  const custom = { mode: 'sequence', total: 2, start: 999, prefix: '新品' }
  assert.equal(name('A.b.PNG', 2, { format: 'original' }), 'A.b.PNG')
  assert.equal(name('A.b.PNG', 2, { format: 'jpeg' }), 'A.b.jpg')
  assert.equal(name('A.b.JfIf', 1, { format: 'original' }), 'A.b.JfIf')
  assert.equal(name('A.b.JfIf', 1, { format: 'png' }), 'A.b.png')
  assert.equal(name('A.b.JPEG', 2, { format: 'original', custom }), '新品_1000.jpg')
  assert.equal(name('A.b.JPEG', 2, { format: 'png', custom: { ...custom, mode: 'original' } }), '新品_1000_A.b.png')
})

test('text outlines follow the font, retain old recipes and use rotated hit testing', () => {
  const layer = recipeMod.createDefaultText()
  assert.equal(layer.stroke_enabled, true)
  assert.equal(layer.stroke_size, 5)
  assert.equal(layer.bg_enabled, false)
  assert.equal(layer.shadow_enabled, false)
  assert.equal(canvasMod.textStrokeRadius(layer, 800, 80), 1.5)
  assert.equal(canvasMod.textStrokeRadius(layer, 1600, 160), 3)
  assert.equal(canvasMod.textStrokeRadius({ ...layer, stroke_size: 1 }, 600, 40), 0.5)
  assert.equal(canvasMod.textStrokeRadius({ ...layer, stroke_size: 0 }, 600, 40), 0)
  assert.equal(canvasMod.textStrokeRadius({ ...layer, stroke_enabled: false }, 600, 40), 0)
  const old = recipeMod.normalizeRecipe({ texts: [{ id: 'old', stroke_width_pct: 0.3, stroke_enabled: true, bg_enabled: true }] }).texts[0]
  assert.equal(old.stroke_size, undefined)
  assert.equal(old.bg_enabled, true)
  assert.equal(canvasMod.textStrokeRadius(old, 1000, 50), 3)
  const box = { kind: 'text', id: 'txt', x: 0, y: 40, w: 100, h: 20, rotation: 90 }
  assert.equal(canvasMod.hitTestCanvas([box], 50, 15), box)
  assert.equal(canvasMod.hitTestCanvas([box], 15, 50), null)
})

test('single-image edits isolate text, watermark, crop and deletion from the rest of the batch', () => {
  const recipe = { ...recipeMod.createDefaultRecipe(), texts: [recipeMod.createDefaultText({ id: 'shared' })] }
  const { editStudio, mergeRecipeOverride, removeStudioLayer } = recipeMod
  let state = editStudio({ recipe, overrides: {} }, 'first', true, {
    texts: { shared: { color: '#E73749', stroke_size: 15 }, label: { added: true, content: '本图标签', rotation: -20 } },
    watermarks: { local: { added: true, source_type: 'temp', asset_key: 'wm-local' } },
    resize_crop: { enabled: true, mode: 'custom', width: 960, height: 540 },
  })
  const effective = () => mergeRecipeOverride(state.recipe, state.overrides.first)
  assert.equal(effective().texts[1].rotation, -20)
  assert.equal(effective().watermarks[0].asset_key, 'wm-local')
  assert.equal(effective().resize_crop.width, 960)
  assert.deepEqual(mergeRecipeOverride(state.recipe, state.overrides.second), recipe)
  state = editStudio(state, 'first', false, { texts: { shared: { stroke_size: 8 } } })
  assert.equal(effective().texts[0].color, '#E73749')
  assert.equal(effective().texts[0].stroke_size, 8)
  assert.equal(state.recipe.texts[0].stroke_size, 8)
  state = removeStudioLayer(state, 'first', true, 'texts', 'shared')
  assert.equal(effective().texts[0].enabled, false)
  assert.equal(state.recipe.texts[0].enabled, true)
  state = removeStudioLayer(state, 'first', true, 'texts', 'label')
  assert.equal(effective().texts.length, 1)
  state = removeStudioLayer(state, 'first', false, 'texts', 'shared')
  assert.deepEqual(effective().texts, [])
  assert.equal(state.overrides.first.texts, undefined)
})

test('runStreamingStudioBatch uploads temp assets, bounded items with overrides, starts and polls to done', async () => {
  const calls = []
  let pollStep = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method || 'GET'
    const path = String(url)
    calls.push(`${method} ${path}`)
    if (method === 'POST' && path === '/api/studio/batches') {
      return new Response(JSON.stringify({ id: '0123456789abcdef', batch_id: '0123456789abcdef', status: 'uploading', total: 2, uploaded: 0, done: 0, succeeded: 0, failed: 0, items: [] }), { status: 201 })
    }
    if (method === 'POST' && path.endsWith('/assets')) {
      return new Response(JSON.stringify({ asset_key: 'badge-1', width: 64, height: 64, size_bytes: 12 }), { status: 201 })
    }
    if (method === 'PUT' && path.includes('/items/')) {
      const form = init.body
      assert.ok(form instanceof FormData)
      if (path.endsWith('/items/1')) {
        assert.equal(JSON.parse(String(form.get('override'))).resize_crop.offset_x_pct, 20)
      }
      return new Response(JSON.stringify({ batch_id: '0123456789abcdef', index: 1, status: 'queued' }), { status: 200 })
    }
    if (method === 'POST' && path.endsWith('/start')) {
      return new Response(JSON.stringify({ id: '0123456789abcdef', batch_id: '0123456789abcdef', status: 'processing', total: 2, uploaded: 2, done: 1, succeeded: 1, failed: 0, items: [] }), { status: 200 })
    }
    if (method === 'GET' && path === '/api/studio/batches/0123456789abcdef') {
      pollStep += 1
      return new Response(JSON.stringify({
        id: '0123456789abcdef',
        batch_id: '0123456789abcdef',
        status: pollStep >= 1 ? 'done' : 'processing',
        total: 2,
        uploaded: 2,
        done: 2,
        succeeded: 2,
        failed: 0,
        items: [],
      }), { status: 200 })
    }
    throw new Error(`Unexpected fetch: ${method} ${path}`)
  }
  try {
    const recipe = recipeMod.createDefaultRecipe()
    recipe.watermarks = [recipeMod.createDefaultWatermark({ id: 'wm-t', source_type: 'temp', asset_key: 'badge-1' })]
    const uploads = []
    const tempMap = new Map([['badge-1', new File(['png'], 'badge.png', { type: 'image/png' })]])
    const finalStatus = await requestMod.runStreamingStudioBatch({
      items: [
        { file: new File(['a'], 'a.jpg', { type: 'image/jpeg' }), override: { resize_crop: { offset_x_pct: 20 } } },
        { file: new File(['b'], 'b.jpg', { type: 'image/jpeg' }) },
      ],
      recipe,
      tempWatermarks: tempMap,
      namePrefix: '双12',
      onUploadProgress: (done, total) => uploads.push([done, total]),
    })
    assert.equal(finalStatus.status, 'done')
    assert.equal(finalStatus.succeeded, 2)
    assert.deepEqual(uploads, [[1, 2], [2, 2]])
    assert.ok(calls.includes('POST /api/studio/batches/0123456789abcdef/assets'))
    assert.ok(calls.includes('PUT /api/studio/batches/0123456789abcdef/items/1'))
    assert.ok(calls.includes('PUT /api/studio/batches/0123456789abcdef/items/2'))
    assert.ok(calls.includes('POST /api/studio/batches/0123456789abcdef/start'))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('P1/P2 fixes: half-pixel rounding, dimension bounds, watermark cap, PNG warning, and override temp asset', async () => {
  // P2-11: Half-pixel rounding matches backend _round_px (round half up)
  assert.equal(canvasMod.roundPx(40.5), 41)
  assert.equal(canvasMod.roundPx(41.5), 42)
  assert.deepEqual(canvasMod.computeAnchorPosition(101, 101, 20, 20, 'center', 0, 0), { x: 41, y: 41 })
  assert.deepEqual(canvasMod.computeAnchorPosition(103, 103, 20, 20, 'center', 0, 0), { x: 42, y: 42 })

  // P1-10: Dimension parity & 8MP / 4096px validation + watermark MAX_OUTPUT_EDGE clamp
  const percentDims = canvasMod.resolveCanvasDimensions(2500, 2000, {
    ...recipeMod.createDefaultRecipe().resize_crop,
    enabled: true,
    mode: 'percent',
    percent: 200,
  })
  assert.deepEqual({ canvasW: percentDims.canvasW, canvasH: percentDims.canvasH }, { canvasW: 5000, canvasH: 4000 })
  assert.match(canvasMod.validateCanvasDimensions(percentDims.canvasW, percentDims.canvasH), /4096/)
  assert.match(canvasMod.validateCanvasDimensions(3500, 3500), /8\.0MP/)
  assert.equal(canvasMod.validateCanvasDimensions(1280, 720), null)

  // Very tall watermark is proportionally clamped within MAX_OUTPUT_EDGE (4096)
  const wmSize = canvasMod.resolveWatermarkSize(4000, 2000, 100, 500, 50, 'width')
  assert.ok(wmSize.targetW <= 4096 && wmSize.targetH <= 4096)
  assert.equal(wmSize.targetH, 4096)

  // The same strict byte limit applies to PNG.
  const pngRecipe = recipeMod.createDefaultRecipe()
  pngRecipe.compression = { enabled: true, mode: 'target_kb', target_kb: 300, quality: 92, output_format: 'png' }
  const pngSummary = recipeMod.summarizeRecipeFeatures(pngRecipe)
  assert.ok(pngSummary.pngTargetKbWarning)
  assert.match(pngSummary.pngTargetKbWarning, /无损优化.*失败/)
  assert.match(pngSummary.compressionLabel, /PNG.*每张小于 300 KB/)

  // P1-6: Temp watermark disabled in base recipe but enabled via per-image override MUST still be uploaded
  const uploadedAssets = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method || 'GET'
    const path = String(url)
    if (method === 'POST' && path === '/api/studio/batches') {
      return new Response(JSON.stringify({ id: 'aaaa1111bbbb2222', batch_id: 'aaaa1111bbbb2222', status: 'uploading', total: 1, uploaded: 0, done: 0, succeeded: 0, failed: 0, items: [] }), { status: 201 })
    }
    if (method === 'POST' && path.endsWith('/assets')) {
      uploadedAssets.push(String(init.body.get('asset_key')))
      return new Response(JSON.stringify({ asset_key: 'ov-badge', width: 64, height: 64, size_bytes: 12 }), { status: 201 })
    }
    if (method === 'PUT' && path.includes('/items/')) {
      return new Response(JSON.stringify({ batch_id: 'aaaa1111bbbb2222', index: 1, status: 'queued' }), { status: 200 })
    }
    if (method === 'POST' && path.endsWith('/start')) {
      return new Response(JSON.stringify({ id: 'aaaa1111bbbb2222', batch_id: 'aaaa1111bbbb2222', status: 'done', total: 1, uploaded: 1, done: 1, succeeded: 1, failed: 0, items: [] }), { status: 200 })
    }
    if (path.includes('/items/1/output')) {
      return new Response(new Uint8Array([9, 8, 7]), { status: 200 })
    }
    throw new Error(`Unexpected fetch: ${method} ${path}`)
  }
  try {
    const ovRecipe = recipeMod.createDefaultRecipe()
    ovRecipe.watermarks = [
      recipeMod.createDefaultWatermark({ id: 'wm-ov', enabled: false, source_type: 'temp', asset_key: 'ov-badge' }),
    ]
    await requestMod.runStreamingStudioBatch({
      items: [
        {
          file: new File(['img'], 'a.jpg', { type: 'image/jpeg' }),
          override: { watermarks: { 'wm-ov': { enabled: true } } },
        },
      ],
      recipe: ovRecipe,
      tempWatermarks: new Map([['ov-badge', new File(['png'], 'ov.png', { type: 'image/png' })]]),
    })
    assert.deepEqual(uploadedAssets, ['ov-badge'])

  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Round-2 convergence: long word break, odd cover parity, original PNG hint, explicit override clear, and upload 429 retry/abort', async () => {
  // 1. Long spaceless first word breaks character-by-character within maxWidth
  const longLines = canvasMod.wrapTextParagraph('SUPERLONGWORD1234567890', 50, (s) => s.length * 10)
  assert.ok(longLines.length > 1)
  assert.equal(longLines.join(''), 'SUPERLONGWORD1234567890')
  assert.ok(longLines.every((l) => l.length * 10 <= 50))

  // 2. Odd 65x64 -> 64x64 cover crop parity (cropLeft === 1, drawX === -1)
  const oddPlacement = canvasMod.computeImagePlacement(65, 64, {
    ...recipeMod.createDefaultRecipe().resize_crop,
    enabled: true,
    mode: 'custom',
    width: 64,
    height: 64,
    fit: 'cover',
    offset_x_pct: 0,
    offset_y_pct: 0,
  })
  assert.equal(oddPlacement.cropLeft, 1)
  assert.equal(oddPlacement.drawX, -1)

  // 2b. Tilted watermark rotated bounds exact 1px parity with backend studio_engine._rotate_rgba_hq
  assert.deepEqual(canvasMod.computeRotatedBounds(20, 20, -30), { width: 27, height: 27 })
  assert.deepEqual(canvasMod.computeRotatedBounds(100, 40, 45), { width: 99, height: 99 })
  assert.deepEqual(canvasMod.computeRotatedBounds(37, 19, -60), { width: 35, height: 42 })
  assert.deepEqual(canvasMod.computeRotatedBounds(64, 32, 15), { width: 70, height: 47 })
  assert.deepEqual(canvasMod.computeRotatedBounds(51, 29, 90), { width: 29, height: 51 })

  // 3. originalPngHint shown when output_format='original' + target_kb
  const origRec = recipeMod.createDefaultRecipe()
  origRec.compression = { enabled: true, mode: 'target_kb', target_kb: 300, quality: 92, output_format: 'original' }
  const origSummary = recipeMod.summarizeRecipeFeatures(origRec)
  assert.ok(origSummary.originalPngHint)
  assert.match(origSummary.originalPngHint, /PNG/)

  // 4. retryStudioBatchItem sends explicit `{ override: {} }` when clearing (null/{}), omits body when undefined
  const retryBodies = []
  let item1Attempts = 0
  let cancelledBatch = false
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method || 'GET'
    const path = String(url)
    if (path.endsWith('/retry')) {
      retryBodies.push(init.body ?? null)
      return new Response(JSON.stringify({ status: 'queued' }), { status: 200 })
    }
    if (method === 'POST' && path === '/api/studio/batches') {
      return new Response(JSON.stringify({ id: '9999aaaa8888bbbb', batch_id: '9999aaaa8888bbbb', status: 'uploading', total: 2, uploaded: 0, done: 0, succeeded: 0, failed: 0, items: [] }), { status: 201 })
    }
    if (method === 'PUT' && path.endsWith('/items/1')) {
      item1Attempts += 1
      if (item1Attempts === 1) {
        return new Response(JSON.stringify({ detail: 'busy' }), { status: 429, headers: { 'Retry-After': '0.01' } })
      }
      return new Response(JSON.stringify({ status: 'queued' }), { status: 200 })
    }
    if (method === 'PUT' && path.endsWith('/items/2')) {
      return new Response(JSON.stringify({ detail: 'bad file' }), { status: 400 })
    }
    if (method === 'POST' && path.endsWith('/cancel')) {
      cancelledBatch = true
      return new Response(JSON.stringify({ status: 'cancelled' }), { status: 200 })
    }
    throw new Error(`Unexpected fetch: ${method} ${path}`)
  }
  try {
    await requestMod.retryStudioBatchItem('9999aaaa8888bbbb', 1, null)
    await requestMod.retryStudioBatchItem('9999aaaa8888bbbb', 1, {})
    await requestMod.retryStudioBatchItem('9999aaaa8888bbbb', 1)
    assert.deepEqual(retryBodies, ['{"override":{}}', '{"override":{}}', null])

    // 5. Dual-lane upload retries transient 429 on lane 1, and cancels server batch cleanly when lane 2 fails 400
    await assert.rejects(
      () =>
        requestMod.runStreamingStudioBatch({
          items: [
            { file: new File(['a'], 'a.jpg', { type: 'image/jpeg' }) },
            { file: new File(['b'], 'b.jpg', { type: 'image/jpeg' }) },
          ],
          recipe: recipeMod.createDefaultRecipe(),
        }),
      /bad file/,
    )
    assert.equal(cancelledBatch, true)
  } finally {
    globalThis.fetch = originalFetch
  }
})
