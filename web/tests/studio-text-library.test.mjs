import test from 'node:test'
import { chrome, runStudioBrowser } from './studio-browser.mjs'

async function exerciseTextLibrary({ createElement, createRoot, flushSync, TemplateStudio, $, all, click, button, check, until }) {
  const edit = (node, value) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value)
    flushSync(() => node.dispatchEvent(new Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })))
  }
  const style = { font_id: 'noto-sans-sc-bold', font_size_pct: 12, font_size_base: 'short_edge', align: 'left',
    color: '#FFDD37', opacity: 1, line_height: 1.3, stroke_enabled: true, stroke_color: '#000000', stroke_size: 11 }
  const snippets = [
    { id: 'first', title: '主标', content: '免费领券\n立享优惠', category: '促销', style, updated_at: 'v1' },
    { id: 'second', title: '声明', content: '名额有限', category: '规则', style: { ...style, color: '#D72F48', stroke_size: 2 }, updated_at: 'v1' },
  ]
  let deletedVersion, putVersion
  window.confirm = () => true
  window.fetch = async (url, opts = {}) => {
    const { pathname: path, searchParams } = new URL(url, location.href)
    if (path.endsWith('/limits')) return Response.json({ formats: ['PNG'], max_files: 20, max_pixels: 24e6,
      max_logo_bytes: 20e6, max_file_bytes: 20e6, max_batch_bytes: 100e6 })
    if (path.includes('/text-snippets')) {
      if (opts.method === 'POST') {
        const item = { ...JSON.parse(opts.body), id: 'id-' + snippets.length, updated_at: 'v1' }
        snippets.push(item)
        return Response.json(item)
      }
      const index = snippets.findIndex(item => path.endsWith('/' + item.id))
      if (opts.method === 'PUT') {
        const data = JSON.parse(opts.body)
        putVersion = data.expected_updated_at
        if (putVersion !== snippets[index].updated_at) return Response.json({ detail: '已更新' }, { status: 409 })
        Object.assign(snippets[index], data, { updated_at: 'v2' })
        return Response.json(snippets[index])
      }
      if (opts.method === 'DELETE') {
        deletedVersion = searchParams.get('expected_updated_at')
        snippets.splice(index, 1)
        return Response.json({ ok: true })
      }
      return Response.json({ snippets })
    }
    return Response.json({ fonts: [], default_font_id: '', recipes: [], logos: [], presets: [] })
  }
  const root = createRoot($('#root'))
  flushSync(() => root.render(createElement(TemplateStudio, { open: true, onClose() {} })))
  click(button('海报设计'))
  await until(() => $('.poster-designer .poster-canvas-frame canvas')?.clientWidth)
  const poster = label => click(button(label, '.poster-tools button'))
  const batch = () => click(button('文字', '.studio-rail button'))
  let scope = '.poster-designer '
  const find = selector => $(scope + selector)
  const field = label => find('[aria-label="' + label + '"]')
  const card = title => field('添加文字 ' + title)?.closest('article')
  const noOverflow = node => check(node.clientWidth > 0 && node.scrollWidth <= node.clientWidth + 1
    && document.documentElement.scrollWidth <= innerWidth, 'overflow or hidden ' + node.className)
  const expectText = text => {
    check(field('文字内容')?.value === text, 'content in ' + scope)
    check(field('自定义字色')?.value === '#ffdd37' && field('粗细滑杆')?.value === '11'
      && find('[title=左对齐]')?.ariaPressed === 'true', 'color, stroke and alignment in ' + scope)
  }
  poster('文字')
  await until(() => card('主标'))
  noOverflow(find('.studio-text-library'))
  const preview = card('主标').querySelector('.studio-snippet-preview > span')
  check(getComputedStyle(preview).color === 'rgb(255, 221, 55)' && parseFloat(getComputedStyle(preview).webkitTextStrokeWidth) > 0,
    'miniature styled preview')
  edit(field('文字库分类'), '规则')
  check(card('声明') && !card('主标'), 'category')
  edit(field('搜索文字库'), '领券')
  check(!find('.studio-snippet-card'), 'search + category')
  edit(field('文字库分类'), '')
  check(!card('声明') && card('主标'), 'content search')
  edit(field('搜索文字库'), '')
  click(field('添加文字 主标'))
  expectText(snippets[0].content)
  poster('文字')
  click(card('声明').querySelector('.studio-snippet-fill'))
  if (innerWidth < 821) poster('属性')
  expectText('名额有限')
  check(all('.poster-text-row').length === 1, 'fill must not add layers')
  click(find('.studio-save-snippet'))
  noOverflow(find('.studio-snippet-dialog[open]'))
  edit(field('文案标题'), '新主标')
  edit(field('文案分类'), '门店')
  click(find('.studio-snippet-submit'))
  await until(() => !find('.studio-snippet-dialog') && snippets.length === 3)
  const saved = snippets[2]
  check(saved.content === '名额有限' && saved.category === '门店' && saved.style.font_id === style.font_id
    && saved.style.color === style.color && saved.style.line_height === 1.3 && saved.style.stroke_size === 11
    && !['id', 'locked', 'offset_y_pct', 'z_index', 'content'].some(key => key in saved.style), 'save a portable style')
  click(button('图片批处理', '.poster-designer button'))
  scope = '.studio-batch-workspace '
  const transfer = new DataTransfer()
  const png = await new Promise(resolve => document.createElement('canvas').toBlob(resolve))
  transfer.items.add(new File([png], 'shop.png', { type: 'image/png' }))
  const input = find('input[type=file]')
  input.files = transfer.files
  flushSync(() => input.dispatchEvent(new Event('change', { bubbles: true })))
  await until(() => find('.studio-thumb'))
  batch()
  await until(() => card('新主标'))
  noOverflow(find('.studio-text-library'))
  click(field('添加文字 新主标'))
  expectText('名额有限')
  batch()
  click(card('主标').querySelector('.studio-snippet-fill'))
  if (!field('文字内容')) click(button('编辑当前文字', scope + 'button'))
  expectText(snippets[0].content)
  batch()
  click(field('编辑文案 新主标'))
  edit(field('文案标题'), '品牌文案')
  click(find('.studio-snippet-submit'))
  await until(() => card('品牌文案') && !find('.studio-snippet-dialog'))
  check(putVersion === 'v1' && saved.style.stroke_size === 11, 'edit with optimistic version')
  click(field('编辑文案 品牌文案'))
  saved.updated_at = 'v3'
  edit(field('文案内容'), '团队冲突时保留草稿')
  click(find('.studio-snippet-submit'))
  await until(() => find('.studio-snippet-dialog [role=alert]'))
  check(putVersion === 'v2' && saved.content === '名额有限' && field('文案内容').value === '团队冲突时保留草稿'
    && find('.studio-snippet-submit').textContent === '另存为新文案', 'conflict retains draft')
  click(find('.studio-snippet-submit'))
  await until(() => !find('.studio-snippet-dialog') && snippets.length === 4)
  check(snippets[3].content === '团队冲突时保留草稿', 'save a copy on conflict')
  click(field('删除文案 品牌文案'))
  await until(() => deletedVersion === 'v3' && all(scope + '.studio-snippet-card').length === 3)
  check(snippets[2].content === '团队冲突时保留草稿', 'delete by id and latest version')
  flushSync(() => root.unmount())
}

test('Poster and batch editors share styled text, content-only fills and versioned library CRUD',
  { skip: !chrome && 'Set CHROME_BIN to run browser tests' },
  t => runStudioBrowser(t, exerciseTextLibrary, [1440, 390]))
