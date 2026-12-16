import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { build } from 'rolldown'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const require = createRequire(import.meta.url)
const result = await build({ input: fileURLToPath(new URL('../src/TemplatePreviewCarousel.tsx', import.meta.url)),
  write: false, platform: 'node', external: ['react', 'react-dom', 'react/jsx-runtime'], output: { format: 'esm' } })
let code = result.output.find(item => item.type === 'chunk').code
for (const module of ['react', 'react-dom', 'react/jsx-runtime']) code = code.replaceAll(JSON.stringify(module), JSON.stringify(pathToFileURL(require.resolve(module)).href))
const { orderedPreviews, previewWindow, advancePreviewSlides, TemplatePreviewCarousel } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
const preview = index => ({ id: String(index), template_index: index, template_name: `模板${index}`,
  product_index: 1, product_name: '商品一', url: `/api/batches/123456abcdef/previews/${index}` })

test('one preview per template stays in template order despite out of order completion', () => {
  assert.deepEqual(orderedPreviews([preview(3), preview(1), preview(2), preview(1)]).map(image => image.template_index), [1, 2, 3])
})

test('template stop is offered only after opening the active preview, without a change to slide markup', async () => {
  const render = canStop => renderToStaticMarkup(createElement(TemplatePreviewCarousel, {
    images: [preview(1), preview(2), preview(3)], templateCount: 3, canStop, onPreview: () => {},
  }))
  assert.equal(render(true).split('</p>')[1], render(false).split('</p>')[1])
  assert.match(render(true), /单独停止/)
  assert.doesNotMatch(render(false), /单独停止/)
  const result = await build({ input: fileURLToPath(new URL('../src/TemplateStop.tsx', import.meta.url)),
    write: false, platform: 'node', external: ['react', 'react/jsx-runtime'], output: { format: 'esm' } })
  let source = result.output.find(item => item.type === 'chunk').code
  for (const mod of ['react', 'react/jsx-runtime']) source = source.replaceAll(JSON.stringify(mod), JSON.stringify(pathToFileURL(require.resolve(mod)).href))
  const { TemplateStop } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
  const batch = { batchId: '123456abcdef', templateDone: [5, 1, 1], total: 15, stoppedTemplates: [2], templateIndex: 3, status: 'processing' }
  const controls = (index, overrides = {}) => renderToStaticMarkup(createElement(TemplateStop, {
    batch: { ...batch, ...overrides }, index, signal: new AbortController().signal,
  }))
  assert.match(controls(1), /已处理完/)
  assert.match(controls(2), /已停止/)
  assert.match(controls(3), /停止该模板/)
  assert.doesNotMatch(controls(3, { phase: 'waiting_upload' }), /<button/)
  assert.equal(controls(1, { templateDone: undefined }), '')
})

test('carousel loops seamlessly using a bounded window and preserves its anchor when new previews arrive', () => {
  assert.deepEqual(previewWindow([], null), [])
  assert.deepEqual(previewWindow([preview(1)], null), [preview(1)])
  assert.deepEqual(previewWindow([preview(1), preview(2)], '2').map(image => image.id), ['2', '1', '2', '1', '2'])
  const many = Array.from({ length: 1000 }, (_, i) => preview(i + 1))
  assert.deepEqual(previewWindow(many, '999').map(image => image.id), ['999', '1000', '1', '2', '3'])
  assert.equal(previewWindow([preview(1), preview(2), preview(3)], '2')[0].id, '2')
})

test('empty preview stage is absent and generated results play automatically without playback controls', () => {
  const render = images => renderToStaticMarkup(createElement(TemplatePreviewCarousel, { images, templateCount: 3, onPreview: () => {} }))
  assert.equal(render([]), '')
  const single = render([preview(1)])
  assert.match(single, /is-single/)
  assert.equal((single.match(/<img /g) || []).length, 1)
  assert.doesNotMatch(single, /暂停播放/)
  const multiple = render([preview(2), preview(1)])
  assert.match(multiple, /is-carousel/)
  assert.match(multiple, /2 \/ 3 个模板/)
  assert.doesNotMatch(multiple, /暂停播放|继续播放|上一个模板预览|下一个模板预览/)
  assert.match(multiple, /自动循环预览/)
  assert.match(multiple, /完成后自动结束/)
  assert.match(multiple, /aria-live="off"/)
  assert.equal((multiple.match(/<img /g) || []).length, 5)
})

test('recycling preserves visible card identities and includes newly completed template samples', () => {
  let slides = previewWindow([preview(1), preview(2)], null).map((image, key) => ({ image, key }))
  const next = advancePreviewSlides(slides, [preview(1), preview(2), preview(3)])
  for (let i = 0; i < 4; i++) assert.equal(next[i], slides[i + 1])
  assert.equal(next[4].key, 5)
  assert.equal(next[4].image.id, '2')
  slides = advancePreviewSlides(next, [preview(1), preview(2), preview(3)])
  assert.equal(slides[4].image.id, '3')
  const seen = new Set()
  for (let i = 0; i < 30; i++) {
    slides = advancePreviewSlides(slides, [preview(1), preview(2), preview(3)])
    seen.add(slides[0].image.id)
    assert.equal(slides.length, 5)
    assert.equal(new Set(slides.map(slide => slide.key)).size, 5)
  }
  assert.deepEqual([...seen].sort(), ['1', '2', '3'])
})

test('automatic motion starts after the template sample pass', () => {
  const pending = renderToStaticMarkup(createElement(TemplatePreviewCarousel, {
    images: [preview(1), preview(2)], templateCount: 3, playing: false, onPreview: () => {},
  }))
  assert.match(pending, /is-preparing-previews/)
  assert.doesNotMatch(pending, /is-carousel/)
  assert.equal((pending.match(/<img /g) || []).length, 2)
  assert.match(pending, /正在优先生成各模板首张成品/)
})
