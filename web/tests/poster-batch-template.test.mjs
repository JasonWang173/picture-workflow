import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'rolldown'

async function load(name) {
  const { output } = await build({
    input: fileURLToPath(new URL('../src/' + name + '.ts', import.meta.url)),
    write: false, platform: 'node', output: { format: 'esm' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(output[0].code).toString('base64'))
}
const { DEFAULT_BATCH_SLOT, moveBatchSlot, resizeBatchSlot, fitStickerToSlot, slotFromHitBox, generateBatchStickerPages,
  generateBatchTextPages, mergeGeneratedPages, syncBatchPlacementToGroup } = await load('posterBatch')
const { createPosterPage, createPosterHistory, duplicatePosterPage, buildPosterBatchSubmission,
  applyPresetToPage } = await load('posterDesigner')
const { createDefaultText, createDefaultWatermark, pushHistory, undoHistory } = await load('studioRecipe')
const { resolveWatermarkSize, computeAnchorPosition } = await load('studioCanvas')

const initialSlot = Object.freeze({ x_pct: 20, y_pct: 15, w_pct: 40, h_pct: 30, fit_mode: 'width' })

test('slot move uses the original snapshot, clamps both axes and snaps to canvas or fixed layers unless Alt is held', () => {
  const move = (dx, dy, options) => moveBatchSlot(initialSlot, 1000, 2000, dx, dy, options)
  assert.deepEqual(move(-9000, 9000).slot, { ...initialSlot, x_pct: 0, y_pct: 70 })
  assert.deepEqual(move(9000, -9000, { snap: true }).slot, { ...initialSlot, x_pct: 60, y_pct: 0 })
  assert.deepEqual(move(97, 403, { snap: true }), {
    slot: { ...initialSlot, x_pct: 30, y_pct: 35 }, guides: { x: 500, y: 1000 },
  })
  for (const options of [{ snap: false }, { snap: true, altKey: true }, { snap: true, threshold: 2 }]) {
    assert.deepEqual(move(97, 403, options), { slot: { ...initialSlot, x_pct: 29.7, y_pct: 35.15 }, guides: {} })
  }
  const logo = { id: 'logo', kind: 'watermark', locked: true, anchor: 'center', x: 660, y: 1180, w: 60, h: 100 }
  assert.deepEqual(move(58, 282, { snap: true, others: [logo] }), {
    slot: { ...initialSlot, x_pct: 26, y_pct: 29 }, guides: { x: 660, y: 1180 },
  })
})

test('all eight slot handles anchor the opposite side or corner and ignore motion on inactive axes', () => {
  const expected = {
    nw: [30, 25, 30, 20], ne: [20, 25, 50, 20], sw: [30, 15, 30, 40], se: [20, 15, 50, 40],
    n: [20, 25, 40, 20], s: [20, 15, 40, 40], w: [30, 15, 30, 30], e: [20, 15, 50, 30],
  }
  for (const [handle, [x_pct, y_pct, w_pct, h_pct]] of Object.entries(expected)) {
    const result = resizeBatchSlot(initialSlot, 1000, 2000, handle, 100, 200, handle.length === 1)
    assert.deepEqual(result, { x_pct, y_pct, w_pct, h_pct, fit_mode: 'width' }, handle)
  }
  const half = resizeBatchSlot(initialSlot, 2000, 2000, 'nw', 1.1, 1.1)
  assert.equal(half.x_pct + half.w_pct, 60)
  assert.equal(half.y_pct + half.h_pct, 45)
})

test('slot resize stops at five percent or the canvas boundary without moving the anchor', () => {
  for (const handle of ['nw', 'ne', 'sw', 'se', 'n', 's', 'w', 'e']) {
    const west = handle.includes('w'), north = handle.includes('n')
    const horizontal = west || handle.includes('e'), vertical = north || handle.includes('s')
    const resize = delta => resizeBatchSlot(initialSlot, 1081, 1921, handle,
      west ? -delta : delta, north ? -delta : delta)
    assert.deepEqual(resize(-5000), { ...initialSlot, x_pct: west ? 55 : 20, y_pct: north ? 40 : 15,
      w_pct: horizontal ? 5 : 40, h_pct: vertical ? 5 : 30 }, handle)
    assert.deepEqual(resize(5000), { ...initialSlot, x_pct: west ? 0 : 20, y_pct: north ? 0 : 15,
      w_pct: west ? 60 : horizontal ? 80 : 40, h_pct: north ? 45 : vertical ? 85 : 30 }, handle)
  }
})

test('Shift corner resizing scales both dimensions together up to the first limiting edge', () => {
  for (const handle of ['nw', 'ne', 'sw', 'se']) {
    const west = handle.includes('w'), north = handle.includes('n')
    const resize = (dx, dy) => resizeBatchSlot(initialSlot, 1000, 2000, handle, west ? -dx : dx, north ? -dy : dy, true)
    const check = (slot, w, h) => assert.deepEqual(slot, { ...initialSlot, w_pct: w, h_pct: h,
      x_pct: west ? 60 - w : 20, y_pct: north ? 45 - h : 15 }, handle)
    check(resize(130, 0), 44, 33)
    check(resize(-9000, -9000), 6.67, 5)
    if (handle === 'se') check(resize(9000, 9000), 80, 60)
    else check(resize(9000, 9000), 60, 45)
  }
})

function sticker(index, naturalWidth = 720, naturalHeight = 180) {
  return { name: '活动.' + index + '.png', assetKey: 'art' + index, naturalWidth, naturalHeight }
}
function pixels(w, h, input, layer) {
  const { targetW, targetH } = resolveWatermarkSize(w, h, input.naturalWidth, input.naturalHeight,
    layer.scale_pct, layer.scale_base, layer.scale_y_pct)
  const { x, y } = computeAnchorPosition(w, h, targetW, targetH, layer.anchor, layer.offset_x_pct, layer.offset_y_pct)
  return { x, y, w: targetW, h: targetH }
}

test('stickers use native aspect ratio, width scale and subpixel center accuracy in both fit modes', () => {
  for (const [w, h] of [[1080, 1920], [1281, 719], [801, 801]]) {
    for (const fit_mode of ['contain', 'width']) {
      const slot = { x_pct: 13, y_pct: 35, w_pct: 60, h_pct: 30, fit_mode }
      for (const input of [sticker(1), sticker(2, 501, 501), sticker(3, 403, 1200)]) {
        const layer = fitStickerToSlot(w, h, slot, input.naturalWidth, input.naturalHeight)
        assert.equal(layer.scale_y_pct, null)
        assert.equal(layer.scale_base, 'width')
        assert.equal(layer.anchor, 'center')
        const box = pixels(w, h, input, layer)
        assert.ok(Math.abs(box.h - box.w * input.naturalHeight / input.naturalWidth) <= .51)
        assert.ok(Math.abs(box.x + box.w / 2 - w * .43) < 1)
        assert.ok(Math.abs(box.y + box.h / 2 - h * .5) < 1)
        assert.ok(box.w <= Math.ceil(w * .6) && box.h <= Math.ceil(h * (fit_mode === 'contain' ? .3 : .92)))
        assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.w <= w && box.y + box.h <= h)
      }
    }
  }
})

test('slot edges survive integer pixel rounding and tall width mode never runs off the canvas', () => {
  const slot = { ...DEFAULT_BATCH_SLOT, y_pct: 92.49, h_pct: 7.51 }
  const input = sticker(0, 100, 250)
  const bottom = pixels(1080, 1920, input, fitStickerToSlot(1080, 1920, slot, 100, 250))
  assert.ok(bottom.y + bottom.h <= 1920)
  const wide = pixels(1080, 1920, input, fitStickerToSlot(1080, 1920, { ...DEFAULT_BATCH_SLOT, fit_mode: 'width' }, 100, 250))
  assert.ok(wide.h <= Math.ceil(1920 * .92) && wide.h > 1920 * .91 && wide.y >= 0)
  assert.throws(() => fitStickerToSlot(100, 100, slot, 0, 80), /尺寸/)
  assert.throws(() => fitStickerToSlot(1080, 1920, slot, 1, 10000), /过窄/)
  assert.deepEqual(slotFromHitBox(1000, 1000, { x: 960, y: -5, w: 10, h: 10 }),
    { x_pct: 94, y_pct: 0, w_pct: 5, h_pct: 5, fit_mode: 'contain' })
})

function masterPage() {
  const page = createPosterPage({ background: 'transparent' })
  page.watermarks.push(createDefaultWatermark({ id: 'logo', logo_id: 'brand', z_index: 9 }))
  page.texts.push(createDefaultText({ id: 'rules', content: '活动以门店为准', stroke_size: 8,
    font_id: 'special', anchor: 'bottom_center', z_index: 55 }))
  return page
}

test('each sticker replaces only the sample, retaining fixed layers, background and stack order', () => {
  const page = masterPage()
  page.backgroundImage = { sourceType: 'logo', logoId: 'photo' }
  page.watermarks.push(createDefaultWatermark({ id: 'sample', logo_id: 'old', z_index: 27, opacity: .73 }))
  const original = structuredClone(page)
  const inputs = [sticker(1), { ...sticker(2), name: '图'.repeat(50) + '.webp', logoId: 'cloud' }]
  const [a, b] = generateBatchStickerPages(page, inputs, DEFAULT_BATCH_SLOT, 'sample')
  assert.deepEqual(page, original)
  assert.equal(a.batchGroupId, b.batchGroupId)
  assert.equal(a.name, '活动.1')
  assert.equal(b.name, '图'.repeat(40))
  assert.equal(a.watermarks[1].asset_key, 'art1')
  assert.deepEqual([b.watermarks[1].source_type, b.watermarks[1].logo_id, b.watermarks[1].asset_key], ['logo', 'cloud', ''])
  for (const copy of [a, b]) {
    assert.deepEqual(copy.backgroundImage, page.backgroundImage)
    assert.notEqual(copy.backgroundImage, page.backgroundImage)
    assert.equal(copy.background, 'transparent')
    assert.equal(copy.texts[0].content, page.texts[0].content)
    assert.equal(copy.watermarks.length, 2)
    assert.equal(copy.watermarks[0].logo_id, 'brand')
    assert.equal(copy.watermarks[1].id, copy.batchTargetLayerId)
    assert.equal(copy.watermarks[1].z_index, 27)
    assert.equal(copy.watermarks[1].opacity, .73)
  }
  assert.equal(new Set([page, a, b].flatMap(p => [p.id, ...p.texts.map(t => t.id), ...p.watermarks.map(w => w.id)])).size, 12)
  const top = generateBatchStickerPages(page, [sticker(3)])[0]
  assert.ok(top.watermarks.at(-1).z_index > 55)
  assert.notEqual(top.batchGroupId, a.batchGroupId)
  assert.equal(duplicatePosterPage(top).batchGroupId, undefined)
  assert.throws(() => generateBatchStickerPages(page, Array(51).fill(inputs[0])), /50/)
  assert.throws(() => generateBatchStickerPages({ ...page, watermarks: Array(16).fill(page.watermarks[0]) }, inputs), /16/)
  assert.throws(() => generateBatchStickerPages(page, inputs, DEFAULT_BATCH_SLOT, 'missing'), /删除/)
})

test('blank lines are ignored, text replacement keeps styling, new text uses the slot center', () => {
  const page = masterPage()
  const replaced = generateBatchTextPages(page, '  周一  \r\n  \n周二 ', 'rules')
  assert.equal(replaced.length, 2)
  assert.deepEqual(replaced[1].texts[0], { ...page.texts[0], content: '周二', id: replaced[1].batchTargetLayerId })
  const [added] = generateBatchTextPages(page, '新品')
  assert.equal(added.texts.length, 2)
  assert.equal(added.texts[0].content, '活动以门店为准')
  assert.equal(added.texts[1].offset_y_pct, -28)
  assert.equal(added.texts[1].offset_x_pct, 0)
  assert.throws(() => generateBatchTextPages(page, ' \n '), /文案/)
  assert.throws(() => generateBatchTextPages(page, 'a\n'.repeat(51)), /50/)
  assert.throws(() => generateBatchTextPages(page, 'a'.repeat(501)), /500/)
  assert.throws(() => generateBatchTextPages({ ...page, texts: Array(24).fill(page.texts[0]) }, '新增'), /24/)
})

test('presets keep independent slots and both merge choices are reversible as a single history entry', () => {
  const history = createPosterHistory()
  const { pages, activeId } = history.present
  const slot = { ...DEFAULT_BATCH_SLOT, fit_mode: 'width' }
  const master = applyPresetToPage(pages[0], { ...masterPage(), batch_slot: slot })
  assert.deepEqual(master.batchSlot, slot)
  assert.notEqual(master.batchSlot, slot)
  assert.equal(applyPresetToPage(master, masterPage()).batchSlot, undefined)
  const generated = generateBatchStickerPages(master, [sticker(1), sticker(2)])
  assert.equal(generated[0].batchSlot.fit_mode, 'width')
  const tail = createPosterPage()
  for (const replace of [true, false]) {
    const result = mergeGeneratedPages([...pages, tail], activeId, generated, replace)
    assert.equal(result.activeId, generated[0].id)
    assert.deepEqual(result.pages, [...(replace ? [] : pages), ...generated, tail])
    const before = { ...history, present: { pages: [...pages, tail], activeId } }
    assert.deepEqual(undoHistory(pushHistory(before, result)).present, before.present)
  }
  assert.throws(() => mergeGeneratedPages(pages, activeId, generated, false, 2), /总数/)
})

test('sync refits unlocked siblings from their own source dimensions and leaves other groups untouched', () => {
  const master = masterPage()
  const inputs = [sticker(1), sticker(2, 100, 300), sticker(3), sticker(4)]
  const pages = generateBatchStickerPages(master, inputs)
  pages.push(...generateBatchStickerPages(master, [sticker(5)]))
  const [source, peer, locked, removed] = pages
  locked.watermarks[1].locked = true
  removed.watermarks.pop()
  peer.watermarks[1].scale_y_pct = 120
  peer.watermarks[1].opacity = .6
  const box = { id: source.batchTargetLayerId, kind: 'watermark', x: 108, y: 576, w: 648, h: 384 }
  const snapshot = structuredClone(pages)
  const next = syncBatchPlacementToGroup(pages, source, box, wm => inputs.find(s => s.assetKey === wm.asset_key))
  assert.deepEqual(pages, snapshot)
  assert.deepEqual(next[0].watermarks, source.watermarks)
  for (const i of [2, 3, 4]) assert.equal(next[i], pages[i])
  assert.deepEqual(next[1].batchSlot, { x_pct: 10, y_pct: 30, w_pct: 60, h_pct: 20, fit_mode: 'contain' })
  const layer = next[1].watermarks[1]
  assert.equal(layer.opacity, .6)
  assert.equal(layer.scale_y_pct, null)
  assert.deepEqual(pixels(1080, 1920, inputs[1], layer), { x: 368, y: 576, w: 128, h: 384 })
  const doc = { pages, activeId: source.id }
  const history = { ...createPosterHistory(), present: doc }
  assert.deepEqual(undoHistory(pushHistory(history, { ...doc, pages: next })).present, doc)
})

test('50 generated pages share one transparent canvas, keeping every original sticker including cloud references', async t => {
  let blanks = 0
  const previous = globalThis.document
  t.after(() => { if (previous) globalThis.document = previous; else delete globalThis.document })
  globalThis.document = { createElement: () => ({
    getContext: () => ({ clearRect() {}, fillRect() { assert.fail('transparent pages must not be filled') } }),
    toBlob(cb, type) { assert.equal(type, 'image/png'); blanks++; cb(new Blob(['blank'])) },
  }) }
  const inputs = Array.from({ length: 50 }, (_, i) => sticker(i))
  const files = new Map(inputs.map(s => [s.assetKey, new File([s.name], s.name)]))
  const pages = generateBatchStickerPages(masterPage(), inputs)
  const { items, tempWatermarks, recipe } = await buildPosterBatchSubmission(pages, files)
  assert.equal(blanks, 1)
  assert.equal(recipe.compression.output_format, 'png')
  assert.equal(recipe.compression.enabled, false)
  assert.equal(items.length, 50)
  assert.equal(tempWatermarks.size, 50)
  for (const [i, item] of items.entries()) {
    assert.ok(item.file.name.endsWith('-' + inputs[i].name))
    const stamps = Object.values(item.override.watermarks)
    assert.equal(stamps[0].logo_id, 'brand')
    assert.equal(stamps[1].asset_key, inputs[i].assetKey)
    assert.equal(tempWatermarks.get(stamps[1].asset_key), files.get(inputs[i].assetKey))
    assert.ok(!('batchSlot' in item.override))
  }
})
