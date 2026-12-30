import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { build } from 'rolldown'
import { chrome, runStudioBrowser } from './studio-browser.mjs'

async function load(name) {
  const { output } = await build({
    input: fileURLToPath(new URL(`../src/${name}.ts`, import.meta.url)),
    write: false, platform: 'node', output: { format: 'esm' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(output[0].code).toString('base64'))
}
const studio = await load('studioFiles')
const { canExportToLocalFolder, exportStudioBatchToLocalFolder, pickLocalExportDirectory } = await load('studioRequest')
const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 123)
const jpg = Uint8Array.of(255, 216, 255, 225, 12, 10, 255, 217)
const checksum = data => createHash('sha256').update(data).digest('hex')
const outputs = [jpg, png]
const meta = ['C:\\照片', 'D:\\商品'].map((folder, i) => ({
  nativePath: folder + '\\同名.png', relativePath: '同名.png', name: '同名.png',
  size: png.length, lastModified: 1000 + i, mimeType: 'image/png',
}))

function fixture(t) {
  const reads = [], writes = [], copies = []
  const bridge = {
    isDesktop: true, bridgeVersion: 1,
    async pickFiles(options) {
      assert.equal(options.multiple, true)
      assert.ok(options.extensions.includes('png'))
      return meta
    },
    async readAuthorizedFile(path) { reads.push(path); return png },
    async readFileSlice(path, start, end) { return png.slice(start, end) },
    async overwriteFile(req) {
      writes.push(req)
      return writes.length === 1
        ? { targetPath: 'C:\\照片\\同名.jpg', trashedSource: false, warning: '旧图未移入回收站' }
        : { targetPath: req.sourcePath, trashedSource: true }
    },
    async pickExportDirectory() { return { dirPath: 'D:\\导出', dirName: '导出' } },
    async writeFileToDirectory(req) { copies.push(req); return { targetPath: req.dirPath + '\\' + req.relativePath } },
  }
  const original = { window: globalThis.window, fetch: globalThis.fetch, createImageBitmap: globalThis.createImageBitmap }
  t.after(() => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete globalThis[name]
      else globalThis[name] = value
    }
  })
  globalThis.window = {
    pictureWorkflowDesktop: bridge,
    showDirectoryPicker() { assert.fail('Unexpected browser directory picker') },
    showOpenFilePicker() { assert.fail('Unexpected browser file picker') },
  }
  globalThis.createImageBitmap = async () => ({ width: 30, height: 20, close() {} })
  globalThis.fetch = async path => new Response(outputs[Number(path.split('/').at(-2)) - 1])
  const batch = { batch_id: 'batch', status: 'done', items: meta.map((entry, i) => ({
    index: i + 1, status: 'done', original_name: entry.name, original_bytes: entry.size, format: i ? 'png' : 'jpeg',
    output_name: i ? 'other.png' : 'server.jpg', output_bytes: outputs[i].length, width: 30, height: 20,
    output_url: `/api/studio/batches/batch/items/${i + 1}/output`,
  })) }
  return { bridge, batch, reads, writes, copies }
}

test('desktop studio picker limits are checked before reads, folders load only the selection and drops retain File identity', async t => {
  const { bridge, reads } = fixture(t)
  await assert.rejects(studio.pickStudioInputs(false, 1), /还可添加 1 张/)
  bridge.pickDirectory = async () => ({
    rootPath: 'C:\\照片', rootName: '照片', files: [10, 2].map(i => ({
      ...meta[0], nativePath: `C:\\照片\\${i}\\同名.png`, relativePath: `照片/${i}/同名.png`,
    })),
  })
  const folder = await studio.pickStudioInputs(true, 1)
  assert.deepEqual(folder.map(i => i.path), ['照片/2/同名.png', '照片/10/同名.png'])
  assert.deepEqual(reads, [])
  const [picked] = await studio.loadStudioSelection([folder[1]])
  assert.deepEqual(reads, ['C:\\照片\\10\\同名.png'])
  assert.deepEqual(new Uint8Array(await picked.file.arrayBuffer()), png)
  const file = new File([png], meta[1].name, { lastModified: meta[1].lastModified })
  const files = [file]
  bridge.resolveDroppedFiles = async items => {
    await Promise.resolve()
    assert.equal(items[0], file)
    return [{ ...meta[1], dropIndex: 0 }]
  }
  const pending = studio.droppedStudioInputs({ files }, 1)
  files.length = 0
  const [dropped] = await pending
  assert.equal(dropped.file, file)
  assert.equal(dropped.nativePath, meta[1].nativePath)
  assert.equal(reads.length, 1)
  bridge.pickFiles = async () => null
  await assert.rejects(studio.pickStudioInputs(false, 1), { name: 'AbortError' })
})

test('studio overwrites each selected original in place without prompts, verifies metadata and reports recycle warnings', async t => {
  const { batch, writes } = fixture(t)
  const files = await studio.pickStudioInputs(false, 2)
  const jobs = files.map((source, i) => ({ source, item: batch.items[i], targetName: i ? '同名.png' : '同名.jpg' }))
  const access = await studio.inspectOriginalAccess(jobs)
  assert.deepEqual(studio.accessCounts(access), { granted: 2, prompt: 0, denied: 0, missing: 0 })
  assert.deepEqual(access.needsFolder, [])
  const signal = new AbortController().signal
  await studio.authorizeOriginals(access, signal, () => assert.fail('Unexpected browser permission request'))
  const completed = [], stages = [], messages = []
  await studio.overwriteStudioOriginals(batch, jobs, signal, msg => messages.push(msg), job => completed.push(job),
    (job, stage, warning) => stages.push([job.item.index, stage, warning]))
  assert.deepEqual(completed, jobs)
  assert.ok(messages.some(msg => msg.includes('2 / 2')))
  assert.deepEqual(stages, [[1, 'committed', undefined], [1, 'verified', '旧图未移入回收站'],
    [2, 'committed', undefined], [2, 'verified', undefined]])
  assert.deepEqual(writes, jobs.map((job, i) => ({
    sourcePath: meta[i].nativePath, targetName: job.targetName, bytes: outputs[i], sha256: checksum(outputs[i]),
    expectedSize: meta[i].size, expectedMtimeMs: meta[i].lastModified, trashOriginal: true,
  })))
  delete window.pictureWorkflowDesktop
  assert.match(studio.overwriteIssue(files), /未关联原文件/)
})

test('studio blocks duplicate paths, bad dimensions, oversize results and stale output links before native writes', async t => {
  const { batch, writes } = fixture(t)
  const [source] = await studio.pickStudioInputs(false, 2)
  const job = { source, item: batch.items[0], targetName: 'same.jpg' }
  const run = (jobs = [job]) => studio.overwriteStudioOriginals(batch, jobs, new AbortController().signal, () => {}, () => {})
  await assert.rejects(run([job, job]), /重复导入/)
  await assert.rejects(run([job, { ...job, source: { ...source, nativePath: 'c:\\照片\\同名.png' } }]), /重复导入/)
  job.item.width++
  await assert.rejects(run(), /尺寸/)
  job.item.target_kb = 0
  await assert.rejects(run(), /体积超限/)
  job.item.target_kb = null
  job.item.output_url = 'https://invalid.example/other'
  await assert.rejects(run(), /地址与任务不一致/)
  assert.deepEqual(writes, [])
})

test('desktop folder export uses the preselected directory once, never overwrites, and rejects injected paths', async t => {
  const { batch, bridge, copies } = fixture(t)
  delete window.showDirectoryPicker
  assert.equal(canExportToLocalFolder(), true)
  const parentDir = await pickLocalExportDirectory()
  bridge.pickExportDirectory = async () => null
  batch.items[1].output_name = '嵌套/other.png'
  const result = await exportStudioBatchToLocalFolder(batch, { parentDir })
  assert.equal(result.succeeded, 1)
  assert.equal(result.folderName, '导出')
  assert.match(result.failed[0].reason, /文件名无效/)
  assert.equal(copies.length, 1)
  assert.equal(copies[0].dirPath, 'D:\\导出')
  assert.equal(copies[0].relativePath, 'server.jpg')
  assert.equal(copies[0].conflictPolicy, 'rename')
  assert.equal(copies[0].sha256, checksum(jpg))
  await assert.rejects(pickLocalExportDirectory(), { name: 'AbortError' })
  delete window.pictureWorkflowDesktop
  assert.equal(canExportToLocalFolder(), false)
})

test('desktop studio UI binds selected folder photos, requires confirmation once and shows recycle failure details', {
  skip: !chrome && 'Set CHROME_BIN to run the studio editor test',
}, t => runStudioBrowser(t, exerciseDesktopStudio, [1440]))

async function exerciseDesktopStudio({ createElement, createRoot, flushSync, TemplateStudio, $, all, click, button, check, until }) {
  const canvas = document.createElement('canvas')
  canvas.width = 128
  canvas.height = 96
  const image = Uint8Array.from(atob(canvas.toDataURL().split(',')[1]), ch => ch.charCodeAt(0))
  const files = ['A', 'B'].map(folder => ({
    nativePath: 'D:\\图片\\' + folder + '\\商品.png', relativePath: '图片/' + folder + '/商品.png',
    name: '商品.png', mimeType: 'image/png', size: image.length, lastModified: 1,
  }))
  let picks = 0
  const writes = []
  window.showDirectoryPicker = () => { throw Error('Unexpected browser permission prompt') }
  window.pictureWorkflowDesktop = {
    isDesktop: true, bridgeVersion: 1,
    async pickDirectory() { picks++; return { rootPath: 'D:\\图片', rootName: '图片', files } },
    async readAuthorizedFile() { return image },
    async overwriteFile(req) {
      writes.push(req)
      return { targetPath: req.sourcePath, trashedSource: writes.length === 1, warning: writes.length === 2 ? '请检查回收站' : undefined }
    },
  }
  window.fetch = async (path, opts) => {
    if (path.endsWith('limits')) return Response.json({ formats: ['PNG'], max_files: 3, max_file_bytes: 1e6,
      max_pixels: 3e7, max_batch_bytes: 1e7 })
    if (path.endsWith('preflight')) {
      const { compression } = JSON.parse(opts.body)
      return Response.json({ compression, missing: {}, unavailable: [],
        target_bytes: compression.enabled ? compression.target_kb * 1000 : null })
    }
    if (path.endsWith('/output')) return new Response(image)
    if (path.includes('/batches')) {
      const done = path.endsWith('/start')
      const items = files.map(({ name }, index) => ({
        index: index + 1, status: 'done', original_name: name, original_bytes: image.length,
        output_url: '/api/studio/batches/batch/items/' + (index + 1) + '/output',
        output_name: 'copy.png', output_bytes: image.length, format: 'png', width: 128, height: 96,
        warnings: [], target_kb: 300,
      }))
      return Response.json({ batch_id: 'batch', status: done ? 'done' : 'uploading', items: done ? items : [],
        total: 2, expected_count: 2, uploaded: done ? 2 : 0, succeeded: done ? 2 : 0, failed: 0, cancelled: 0 })
    }
    return Response.json({ fonts: [], default_font_id: '', logos: [], recipes: [] })
  }
  const root = createRoot($('#root'))
  flushSync(() => root.render(createElement(TemplateStudio, { open: true, onClose() {} })))
  await until(() => button('添加文件夹') && !button('添加文件夹').disabled)
  click(button('添加文件夹'))
  await until(() => all('.studio-pick-grid img').length === 2)
  check($('.studio-picker-dialog').textContent.includes('已绑定本机路径'), 'no native folder prompt')
  click(button('添加选中图片 (2)'))
  await until(() => all('.studio-thumb').length === 2)
  click($('.studio-topbar-right .studio-btn-primary'))
  click(button('覆盖原图'))
  const format = $('.studio-export-modal .studio-format')
  format.value = 'original'
  flushSync(() => format.dispatchEvent(new Event('change', { bubbles: true })))
  await until(() => $('.studio-export-modal .studio-modal-actions button:enabled'))
  check($('.studio-access').textContent.includes('已绑定 2 张本机原图'), 'native access summary')
  click($('.studio-export-modal .studio-modal-actions button'))
  await until(() => $('.studio-overwrite-dialog[open]'))
  const confirmation = $('.studio-overwrite-dialog').textContent
  check(!writes.length && confirmation.includes('Windows 回收站') &&
    files.every(file => confirmation.includes(file.nativePath)), 'confirmation must distinguish identical filenames')
  click(button('确认覆盖原图'))
  await until(() => $('.studio-batch-panel')?.textContent.includes('请检查回收站'))
  check(picks === 1 && writes.length === 2 && writes.every((req, i) => req.sourcePath === files[i].nativePath &&
    req.trashOriginal) && button('导出成品').disabled, 'unexpected extra prompts or repeatable writes')
  root.unmount()
}
