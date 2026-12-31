import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'rolldown'

async function load(name) {
  const { output } = await build({ input: fileURLToPath(new URL('../src/' + name + '.ts', import.meta.url)),
    write: false, platform: 'node', output: { format: 'esm' } })
  return import('data:text/javascript;base64,' + Buffer.from(output[0].code).toString('base64'))
}

const { normalizeRecipe, createDefaultRecipe, createDefaultText, createDefaultWatermark, moveStudioLayer,
  editStudio, removeStudioLayer, mergeRecipeOverride, orderedLayers, renderedFormat, hasCutout, applyStudioRecipe,
  copyImageSettings, fontLayers } = await load('studioRecipe')
const { shapeBox, createDefaultShape } = await load('studioShapes')
const { transformLayer } = await load('studioTransform')
const { createPosterPage, applyPresetToPage, pageToStudioRecipe, duplicatePosterPage, posterOverride } = await load('posterDesigner')
const { workbenchSubmission } = await load('studioPreflight')

const stateFor = shape => ({ recipe: { ...createDefaultRecipe(), shapes: [shape] }, overrides: {} })
const output = (state, id) => mergeRecipeOverride(state.recipe, state.overrides[id])
const ids = recipe => orderedLayers(recipe).map(({ layer }) => layer.id)

test('Legacy recipes, single-image recipes and mixed layer ordering share a stable stack', () => {
  const legacy = createDefaultRecipe()
  delete legacy.shapes
  legacy.texts = [createDefaultText({ id: 'text', z_index: 1000 })]
  legacy.watermarks = [createDefaultWatermark({ id: 'logo', z_index: 0 })]
  assert.deepEqual(normalizeRecipe(legacy).shapes, [])
  const next = { ...legacy, shapes: [createDefaultShape('circle', { id: 'spot' })] }
  let state = applyStudioRecipe({ recipe: legacy, overrides: {} }, 'local', next, 'preset', 'v1')
  assert.deepEqual(ids(output(state, 'other')), ['logo', 'text'])
  assert.deepEqual(ids(output(state, 'local')), ['logo', 'spot', 'text'])
  state = moveStudioLayer(state, 'local', true, 'shapes', 'spot', 1)
  assert.deepEqual(ids(output(state, 'local')), ['logo', 'text', 'spot'])
  state = editStudio(state, 'local', true, { shapes: { spot: { locked: true } } })
  assert.equal(moveStudioLayer(state, 'local', true, 'shapes', 'spot', -1), state)
  state = removeStudioLayer(state, 'local', true, 'shapes', 'spot')
  assert.deepEqual(ids(output(state, 'local')), ['logo', 'text'])
})

test('Only changed shape fields are local. Copying them keeps the destination compression and shared updates', () => {
  const original = stateFor(createDefaultShape('rounded_rect', { id: 'window' }))
  const candidate = structuredClone(original.recipe)
  candidate.shapes[0].fill_mode = 'cutout'
  let state = applyStudioRecipe(original, 'A', candidate, 'item', 'v1')
  assert.deepEqual(state.overrides.A.shapes, { window: { fill_mode: 'cutout' } })
  state = editStudio(state, 'B', true, { compression: { target_kb: 225 } })
  state = copyImageSettings(state, 'A', ['B'], ['shapes'])
  state = editStudio(state, null, false, { shapes: { window: { rotation: 29 } } })
  assert.equal(output(state, 'B').compression.target_kb, 225)
  assert.equal(output(state, 'B').shapes[0].rotation, 29)
  assert.equal(renderedFormat(state.recipe, state.overrides.B), 'png')
  assert.equal(renderedFormat(state.recipe), 'original')
  assert.equal(hasCutout(output(removeStudioLayer(state, 'A', true, 'shapes', 'window'), 'A')), false)
  assert.ok(hasCutout(output(state, 'B')))
  assert.equal(hasCutout({ shapes: [{ ...candidate.shapes[0], opacity: 0 }] }), false)
})

test('Workbench forces lossless PNG only for sources whose effective layers actually cut a hole', async () => {
  const state = stateFor(createDefaultShape('rect', { id: 'slot', fill_mode: 'cutout' }))
  state.recipe.compression.output_format = 'jpeg'
  state.overrides.b = { shapes: { slot: { enabled: false } } }
  const queue = ['a', 'b'].map(uid => ({ uid, file: new File(['x'], uid + '.jpg', { type: 'image/jpeg' }) }))
  const submission = await workbenchSubmission(queue, state, new AbortController().signal)
  assert.equal(output(submission, 'a').compression.output_format, 'png')
  assert.equal(output(submission, 'a').compression.enabled, false)
  assert.equal(output(submission, 'b').compression.output_format, 'original')
  assert.equal(state.recipe.compression.output_format, 'jpeg')
  assert.equal(state.overrides.a, undefined)
})

test('All eight handles keep the opposite pivot fixed on rotated shapes, with freely stretched edges', () => {
  const width = 1000, height = 800
  const layer = createDefaultShape('rect', { anchor: 'top_left', width_pct: 40, height_pct: 25,
    offset_x_pct: 20, offset_y_pct: 30, rotation: 90, lock_aspect: true })
  const box = shapeBox(layer, width, height)
  for (const handle of ['n', 's', 'w', 'e', 'ne', 'nw', 'se', 'sw']) {
    const x = handle.includes('w') ? -1 : handle.includes('e') ? 1 : 0
    const y = handle.includes('n') ? -1 : handle.includes('s') ? 1 : 0
    const pivot = b => [b.x + b.w / 2 + y * b.h / 2, b.y + b.h / 2 - x * b.w / 2]
    const patch = transformLayer({ box, layer, handle, width, height, dx: -y * 20, dy: x * 40 })
    const next = shapeBox({ ...layer, ...patch }, width, height)
    assert.equal(next.w, x ? 440 : 400, handle)
    assert.equal(next.h, y ? 220 : 200, handle)
    assert.deepEqual(pivot(next), pivot(box), handle)
  }
  const corner = { box, layer: { ...layer, lock_aspect: false }, handle: 'se', width, height, dx: 0, dy: 100 }
  assert.equal(transformLayer(corner).height_pct, 25)
  const constrained = transformLayer({ ...corner, shift: true })
  assert.equal(constrained.width_pct / 40, constrained.height_pct / 25)
  assert.deepEqual(constrained, transformLayer({ ...corner, layer }))
  const rotate = { box, layer, handle: 'rotate', width, height, startX: box.x + box.w / 2 + 100,
    startY: box.y + box.h / 2, dx: 0, dy: 36 }
  assert.equal(transformLayer(rotate).rotation, 110)
  assert.equal(transformLayer({ ...rotate, shift: true }).rotation, 105)
})

test('Poster preset load, page copy and per-page export preserve independent vectors and callout fonts', () => {
  const page = createPosterPage()
  const legacy = { ...page, id: 'preset', updated_at: 'v1' }
  delete legacy.shapes
  assert.deepEqual(applyPresetToPage(page, legacy).shapes, [])
  const ink = createDefaultShape('brush_solid')
  const preset = { ...legacy, shapes: [ink, createDefaultShape('dimension_bar', { callout_text: '宽 38 厘米' })] }
  const first = applyPresetToPage(page, preset)
  const copy = duplicatePosterPage(first)
  assert.notEqual(copy.shapes[0].id, first.shapes[0].id)
  copy.shapes[0].points[0][1] = 0
  assert.equal(first.shapes[0].points[0][1], .5)
  assert.equal(ink.points[0][1], .5)
  const recipe = pageToStudioRecipe(first)
  assert.deepEqual(fontLayers(recipe), [{ font_id: '', content: '宽 38 厘米' }])
  const patch = posterOverride(copy, 'noto-sans-sc-bold')
  assert.equal(patch.shapes[copy.shapes[1].id].callout_font_id, 'noto-sans-sc-bold')
  assert.equal(patch.shapes[copy.shapes[0].id].added, true)
  assert.throws(() => posterOverride({ ...first, shapes: Array(25).fill(ink) }), /24/)
})
