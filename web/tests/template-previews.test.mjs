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

test('carousel loops seamlessly using a bounded window without duplicating fewer than 5 templates', () => {
  assert.deepEqual(previewWindow([], null), [])
  assert.deepEqual(previewWindow([preview(1)], null), [preview(1)])
  assert.deepEqual(previewWindow([preview(1), preview(2)], '2').map(image => image.id), ['1', '2'])
  assert.deepEqual(previewWindow([preview(1), preview(2), preview(3), preview(4)], '2').map(image => image.id), ['1', '2', '3', '4'])
  const many = Array.from({ length: 1000 }, (_, i) => preview(i + 1))
  assert.deepEqual(previewWindow(many, '999').map(image => image.id), ['999', '1000', '1', '2', '3'])
  assert.deepEqual(previewWindow([preview(1), preview(2), preview(3), preview(4), preview(5)], '2').map(image => image.id), ['2', '3', '4', '5', '1'])
})

test('empty preview stage is absent, fewer than 5 templates never duplicate, and 5+ templates play automatically', () => {
  const render = (images, templateCount = 3) => renderToStaticMarkup(createElement(TemplatePreviewCarousel, { images, templateCount, onPreview: () => {} }))
  assert.equal(render([]), '')
  const single = render([preview(1)])
  assert.match(single, /is-single/)
  assert.equal((single.match(/<img /g) || []).length, 1)
  assert.doesNotMatch(single, /暂停播放/)
  const twoOfTen = render([preview(2), preview(1)], 10)
  assert.match(twoOfTen, /is-preparing-previews/)
  assert.doesNotMatch(twoOfTen, /is-carousel/)
  assert.match(twoOfTen, /2 \/ 10 个模板/)
  assert.equal((twoOfTen.match(/<img /g) || []).length, 2)
  assert.match(twoOfTen, /已生成 2 \/ 10 个模板首张预览/)
  const fiveOfTen = render([preview(5), preview(2), preview(1), preview(4), preview(3)], 10)
  assert.match(fiveOfTen, /is-carousel/)
  assert.match(fiveOfTen, /5 \/ 10 个模板/)
  assert.doesNotMatch(fiveOfTen, /暂停播放|继续播放|上一个模板预览|下一个模板预览/)
  assert.match(fiveOfTen, /自动循环预览/)
  assert.match(fiveOfTen, /完成后自动结束/)
  assert.match(fiveOfTen, /aria-live="off"/)
  assert.equal((fiveOfTen.match(/<img /g) || []).length, 5)
})

test('recycling preserves visible card identities, never duplicates in viewport, and streams newly arrived templates in order', () => {
  const initialFive = [1, 2, 3, 4, 5].map(preview)
  const tenTemplates = Array.from({ length: 10 }, (_, i) => preview(i + 1))
  let slides = previewWindow(initialFive, null).map((image, key) => ({ image, key }))
  const next = advancePreviewSlides(slides, tenTemplates)
  for (let i = 0; i < 4; i++) assert.equal(next[i], slides[i + 1])
  assert.equal(next[4].key, 5)
  assert.equal(next[4].image.id, '6')
  const seen = new Set(next.map(slide => slide.image.id))
  slides = next
  for (let i = 0; i < 15; i++) {
    slides = advancePreviewSlides(slides, tenTemplates)
    assert.equal(slides.length, 5)
    assert.equal(new Set(slides.map(slide => slide.key)).size, 5)
    assert.equal(new Set(slides.map(slide => slide.image.id)).size, 5)
    seen.add(slides[4].image.id)
  }
  assert.deepEqual([...seen].map(Number).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
})

test('automatic motion starts after the template sample pass', () => {
  const pending = renderToStaticMarkup(createElement(TemplatePreviewCarousel, {
    images: [preview(1), preview(2), preview(3), preview(4), preview(5)], templateCount: 6, playing: false, onPreview: () => {},
  }))
  assert.match(pending, /is-preparing-previews/)
  assert.doesNotMatch(pending, /is-carousel/)
  assert.equal((pending.match(/<img /g) || []).length, 5)
  assert.match(pending, /正在优先生成各模板首张成品/)
})
