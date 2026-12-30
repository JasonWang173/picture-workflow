import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { build } from 'rolldown'

async function load(name) {
  const { output } = await build({
    input: fileURLToPath(new URL('../src/' + name + '.ts', import.meta.url)),
    write: false, platform: 'node', output: { format: 'esm' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(output[0].code).toString('base64'))
}
const bridge = await load('desktopBridge')
const photo = await load('desktopConversion')
const { dedupeConversionFiles } = await load('conversionRequest')
const meta = ['C:\\foo', 'D:\\bar'].map(dir => ({
  nativePath: dir + '\\测试.png', relativePath: '测试.png', name: '测试.png', mimeType: 'image/png', size: 3, lastModified: 123,
}))
const image = {
  id: '000000002', input_name: '测试.png', input_bytes: 3, name: '000000002_测试.jpg',
  url: '/api/converter/job/images/000000002', width: 4, height: 3, bytes: 4,
}

function setup(t, methods) {
  const old = globalThis.fetch
  globalThis.window = { pictureWorkflowDesktop: { isDesktop: true, bridgeVersion: 1, ...methods } }
  globalThis.fetch = async url => { assert.equal(url, image.url); return new Response('data') }
  globalThis.createImageBitmap = async () => ({ width: 4, height: 3, close() {} })
  t.after(() => { delete globalThis.window; delete globalThis.createImageBitmap; globalThis.fetch = old })
}

test('no bridge or unsupported versions leave the browser path untouched', async t => {
  assert.equal(bridge.isDesktopApp(), false)
  setup(t, { bridgeVersion: 2 })
  assert.equal(bridge.getDesktopBridge(), undefined)
  assert.equal(await bridge.pickDesktopFiles(true), null)
  assert.deepEqual(await bridge.resolveDesktopDrop([]), [])
  assert.deepEqual(photo.photoTargets([image], [], 'job'), [])
})

test('real dropped files are retained and large picker files only read requested slices', async t => {
  const real = new File(['abc'], meta[0].name, { lastModified: 123 })
  const picked = { ...meta[0], size: 2 ** 31 }
  setup(t, {
    readAuthorizedFile: () => assert.fail('unexpected whole-file read'),
    readFileSlice: async (path, start, end) => {
      assert.deepEqual([path, start, end], [picked.nativePath, picked.size - 1, picked.size])
      return Uint8Array.of(99)
    },
    resolveDroppedFiles: async () => [{ ...meta[0], dropIndex: 0 }],
  })
  const [file] = await photo.desktopPhotos(false, [real])
  assert.equal(file, real)
  assert.equal(await photo.loadPhoto(file), real)
  const lazy = await bridge.desktopFile(picked, [], true)
  assert.equal(lazy.size, picked.size)
  assert.deepEqual(new Uint8Array(await lazy.slice(-1).arrayBuffer()), Uint8Array.of(99))
})

test('photo results retain the one-based upload index across identical names, deduplication and skipped rows', async t => {
  const writes = [], reads = []
  setup(t, {
    pickDirectory: async () => ({ files: meta }),
    readAuthorizedFile: async path => { reads.push(path); return Uint8Array.of(1, 2, 3) },
    overwriteFile: async req => { writes.push(req); return { targetPath: req.sourcePath, trashedSource: true } },
    writeFileToDirectory: async req => { writes.push(req); return { targetPath: req.dirPath + '\\测试 (1).jpg' } },
  })
  const inputs = await photo.desktopPhotos(true)
  const { added, skippedDuplicates } = dedupeConversionFiles([], [...inputs, inputs[1]], photo.conversionPath)
  assert.equal(added.length, 2)
  assert.equal(skippedDuplicates, 1)
  assert.deepEqual(reads, [])
  assert.equal((await photo.loadPhoto(added[1])).size, 3)
  assert.deepEqual(reads, [meta[1].nativePath])
  const [target] = photo.photoTargets([image], added, 'job')
  assert.equal(target.sourcePath, meta[1].nativePath)
  assert.equal(target.targetName, '测试.jpg')
  await photo.writePhoto(target, 'replace')
  assert.equal(writes[0].trashOriginal, true)
  assert.equal(writes[0].sourcePath, meta[1].nativePath)
  assert.equal(writes[0].expectedSize, 3)
  assert.equal(writes[0].expectedMtimeMs, 123)
  assert.equal(writes[0].sha256, createHash('sha256').update('data').digest('hex'))
  assert.match((await photo.writePhoto(target, 'save')).targetPath, /\(1\)\.jpg$/)
  assert.equal(writes[1].conflictPolicy, 'rename')
  assert.equal(writes[1].dirPath, 'D:\\bar')
  for (const invalid of [{ id: '0' }, { id: '000000003' }, { input_name: 'other.png' }, { input_bytes: 4 }, { name: 'bad.exe' }]) {
    assert.deepEqual(photo.photoTargets([{ ...image, ...invalid }], added, 'job'), [])
  }
  assert.deepEqual(photo.photoTargets([image], added, 'otherJob'), [])
  assert.deepEqual(photo.photoTargets([{ ...image, id: '000000001' }], added, 'job'), [])
})

test('photo verification blocks damaged results, closes decoded images and permits a retry', async t => {
  let writes = 0, closed = 0
  setup(t, { pickFiles: async () => meta, overwriteFile: async () => { writes++ } })
  const [target] = photo.photoTargets([image], await photo.desktopPhotos(false), 'job')
  globalThis.createImageBitmap = async () => ({ width: 4, height: 3, close: () => closed++ })
  for (const invalid of [{ width: 90 }, { bytes: 8 }]) {
    await assert.rejects(photo.writePhoto({ ...target, image: { ...image, ...invalid } }, 'replace'), /未写入/)
  }
  assert.equal(writes, 0)
  await photo.writePhoto(target, 'replace')
  assert.equal(writes, 1)
  assert.equal(closed, 2)
})
