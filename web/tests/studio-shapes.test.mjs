import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'rolldown'

const { output } = await build({
  input: fileURLToPath(new URL('../src/studioShapes.ts', import.meta.url)),
  write: false, platform: 'node', output: { format: 'esm' },
})
const {
  alignShape, createDefaultShape, finishFreehand, gradientEnds, shapeBox, shapeName, shapePresets, silhouette,
  MAX_FREEHAND_POINTS, MAX_SHAPES,
} = await import('data:text/javascript;base64,' + Buffer.from(output[0].code).toString('base64'))

test('all 25 shape presets have stable category, fill and endpoint defaults', () => {
  const variants = new Set()
  for (const [category, options] of Object.entries(shapePresets)) {
    for (const variant of Object.keys(options)) {
      variants.add(variant)
      const shape = createDefaultShape(variant)
      assert.equal(shape.category, category)
      assert.match(shape.id, /^[A-Za-z0-9_-]{1,64}$/)
      assert.equal(shape.z_index, 500)
      assert.equal(shape.stroke_enabled, category !== 'shape')
      assert.equal(shape.fill_mode, category === 'shape' ? 'solid' : 'none')
      if (category === 'shape') {
        const path = silhouette(shape, 37, 51)
        assert.match(path, /^M.*Z$/)
        assert.doesNotMatch(path, /NaN|undefined|Infinity/)
      }
      if (category === 'callout') assert.ok(shape.callout_text)
      if (category === 'freehand') assert.ok(shape.points.length >= 2)
    }
  }
  assert.equal(variants.size, 25)
  assert.equal(MAX_SHAPES, 24)
  assert.equal(shapeName(createDefaultShape('rect')), '矩形（绿幕）')
  assert.equal(shapeName(createDefaultShape('rounded_rect', { fill_mode: 'cutout' })), '圆角矩形（透明挖空）')
  assert.equal(createDefaultShape('dimension_bar').start_cap, 'bar')
  assert.equal(createDefaultShape('arrow_open').end_cap, 'open_arrow')
  assert.equal(createDefaultShape('brush_dotted').stroke_style, 'dotted')
  assert.equal(createDefaultShape('brush_arrow').end_cap, 'arrow')
  assert.equal(createDefaultShape('brush_highlighter').opacity, .45)
})

test('shape anchors round half up before rotation and flips, matching the Pillow layout', () => {
  const shape = createDefaultShape('circle', { anchor: 'bottom_right', width_pct: 50, height_pct: 25,
    offset_x_pct: -10, offset_y_pct: -5, rotation: 37, flip_x: true, flip_y: true })
  const { x, y, w, h, rotation } = shapeBox(shape, 1081, 1922)
  assert.deepEqual([x, y, w, h, rotation], [432, 1345, 541, 481, 37])
  assert.equal(shapeBox(shape, 100, 80).kind, 'shape')
  const overflow = shapeBox(createDefaultShape('rect', { width_pct: 150 }), 400, 300)
  assert.equal(overflow.overflow, true)
})

test('six-way alignment positions rotated edges without moving the other axis', () => {
  const shape = createDefaultShape('rect', {
    width_pct: 40, height_pct: 20, offset_x_pct: 10, offset_y_pct: -5, rotation: 90,
  })
  const expected = { left: [-140, 210], center: [300, 210], right: [740, 210],
    top: [400, 140], middle: [400, 240], bottom: [400, 340] }
  for (const [side, [x, y]] of Object.entries(expected)) {
    const box = shapeBox({ ...shape, ...alignShape(shape, 1000, 600, side) }, 1000, 600)
    // Unrotated box is 400 × 120 and visible extents are 120 × 400.
    assert.deepEqual([box.x, box.y], [x, y], side)
  }
})

test('a single independent corner changes only the matching path segment', () => {
  const layer = createDefaultShape('rect', { corner_radii_pct: [10, 0, 0, 0] })
  assert.equal(silhouette(layer, 200, 100), 'M10 0 H200 V100 H0 V10 A10 10 0 0 1 10 0Z')
  assert.equal(silhouette({ ...layer, corner_radii_pct: [0, 0, 20, 0] }, 200, 100),
    'M0 0 H200 V80 A20 20 0 0 1 180 100 H0 V0Z')
})

test('gradient projection covers the entire box along the specified canvas direction', () => {
  for (const [angle, expected] of [[0, [0, 50, 200, 50]], [90, [100, 0, 100, 100]],
    [180, [200, 50, 0, 50]], [270, [100, 100, 100, 0]], [45, [25, -25, 175, 125]]]) {
    const ends = gradientEnds(200, 100, angle)
    assert.ok(ends.every((n, i) => Math.abs(n - expected[i]) < 1e-6))
  }
})

test('RDP retains sharp turns and clamps freehand coordinates independently of canvas aspect', () => {
  const pen = createDefaultShape('brush_marker', { stroke_color: '#FF0088' })
  const raw = [[-1, 200], [0, 200], [15, 200], [150, 200], [200, 200], [200, 150], [200, -20]]
  const line = finishFreehand(pen, raw, 300, 600)
  assert.deepEqual(line.points, [[0, 1], [1, 1], [1, 0]])
  assert.equal(line.stroke_color, pen.stroke_color)
  assert.notEqual(line.id, pen.id)
  const { x, y, w, h } = shapeBox(line, 300, 600)
  assert.deepEqual([x, y, w, h], [0, 0, 200, 200])
  assert.equal(finishFreehand(pen, [[0, 0], [0, 0]], 300, 600), null)
  assert.equal(finishFreehand(pen, [[50, 5], [NaN, 0]], 300, 600), null)
})

test('thin strokes keep their true endpoints inside a draggable minimum-size box', () => {
  const brush = createDefaultShape('brush_solid')
  for (const points of [[[10, 200], [920, 200]], [[33, 0], [33, 790]], [[1, 2], [3, 4]]]) {
    const line = finishFreehand(brush, points, 1000, 800)
    const { x, y, w, h } = shapeBox(line, 1000, 800)
    assert.ok(w >= 10 && h >= 8)
    const result = line.points.map(([u, v]) => [Math.round(x + w * u), Math.round(y + h * v)])
    assert.deepEqual(result, points)
  }
})

test('long strokes stay within the normalized point budget and preserve endpoints', () => {
  const points = Array.from({ length: 12000 }, (_, i) => [i / 10, 420 + 220 * Math.sin(i / 6)])
  const layer = finishFreehand(createDefaultShape('brush_arrow'), points, 1200, 900)
  assert.equal(layer.points.length, MAX_FREEHAND_POINTS)
  assert.ok(layer.points.flat().every(v => Number.isFinite(v) && v >= 0 && v <= 1))
  assert.equal(layer.points[0][0], 0)
  assert.ok(layer.points.at(-1)[0] > .999)
})
