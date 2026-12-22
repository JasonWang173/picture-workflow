import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { mkdtemp, readFile, writeFile, stat, mkdir, readdir, rm, rename } from 'node:fs/promises'
import { basename, join, relative, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { build } from 'rolldown'

async function load(name) {
  const result = await build({
    input: fileURLToPath(new URL('../src/' + name + '.ts', import.meta.url)),
    write: false, platform: 'node', output: { format: 'esm' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(result.output[0].code).toString('base64'))
}
const { overwriteStudioOriginals, overwriteIssue, pickStudioInputs, droppedStudioInputs } = await load('studioFiles')
const { exportStudioBatchToLocalFolder } = await load('studioRequest')

// Real filesystem, with the browser's staged write/close contract. Each test owns its root.
function entry(path) {
  return {
    path, kind: 'file', name: basename(path),
    async isSameEntry(other) { return other.path === path },
    async requestPermission() { return 'granted' },
    async getFile() {
      return new File([await readFile(path)], basename(path), { lastModified: (await stat(path)).mtimeMs })
    },
    async createWritable() {
      const swap = path + '.swap'
      return {
        async write(data) { await writeFile(swap, Buffer.from(await data.arrayBuffer())) },
        async abort() { await rm(swap, { force: true }) },
        async close() { await rename(swap, path) },
      }
    },
  }
}
function folder(path) {
  return {
    path, name: basename(path), kind: 'directory',
    async requestPermission() { return 'granted' },
    async resolve(handle) {
      const parts = relative(path, handle.path).split(sep)
      return parts[0] === '..' ? null : parts
    },
    async *values() {
      for (const item of await readdir(path, { withFileTypes: true })) {
        yield (item.isDirectory() ? folder : entry)(join(path, item.name))
      }
    },
    async getDirectoryHandle(name) {
      const next = join(path, name)
      assert.ok((await stat(next)).isDirectory())
      return folder(next)
    },
    async getFileHandle(name, opts) {
      const file = join(path, name)
      if (opts?.create) await writeFile(file, '', { flag: 'wx' })
      const info = await stat(file).catch(() => { throw new DOMException('missing', 'NotFoundError') })
      if (!info.isFile()) throw new DOMException('folder', 'TypeMismatchError')
      return entry(file)
    },
    async removeEntry(name) { await rm(join(path, name)) },
  }
}

const jpeg = Uint8Array.of(255, 216, 255, 225, 12, 10, 255, 217)
const png = Uint8Array.of(137,80,78,71,13,10,26,10,1,2)
const output = n => Buffer.from([...(n === 3 ? jpeg : png), n])
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'studio-files-'))
  const oldFetch = globalThis.fetch
  const oldWindow = globalThis.window
  t.after(async () => {
    globalThis.fetch = oldFetch
    if (oldWindow) globalThis.window = oldWindow
    else delete globalThis.window
    await rm(home, { recursive: true, force: true })
  })
  const base = join(home, '原图')
  const dest = join(home, '导出')
  for (const dir of [join(base, 'A'), join(base, 'B'), dest]) await mkdir(dir, { recursive: true })
  const paths = [join(base,'A','同名.png'), join(base,'B','同名.png'), join(base,'photo.JPG')]
  for (const [i,path] of paths.entries()) await writeFile(path, i === 2 ? jpeg : png)
  const root = folder(base)
  globalThis.window = { showDirectoryPicker: async () => root }
  const inputs = await pickStudioInputs(true, 10)
  const batch = { batch_id: '1234567890abcdef', status: 'done', items: [] }
  const jobs = inputs.map((source,i) => {
    const index = i + 1
    const item = { index, status: 'done', original_name: source.file.name, original_bytes: source.file.size,
      output_name: index === 3 ? 'copy.jpg' : 'copy.png', format: index === 3 ? 'jpeg' : 'png',
      output_url: '/api/studio/batches/' + batch.batch_id + '/items/' + index + '/output',
      output_bytes: output(index).length }
    batch.items.push(item)
    return { source: { ...source, uid: String(index) }, item }
  })
  const controller = new AbortController()
  const completed = []
  const run = (targets = jobs) => overwriteStudioOriginals(batch, targets, controller.signal,
    () => {}, job => completed.push(job.item.index))
  globalThis.fetch = async url => new Response(output(Number(url.split('/').at(-2))))
  const originals = async () => {
    for (const [i,path] of paths.entries()) assert.deepEqual(await readFile(path), Buffer.from(i === 2 ? jpeg : png))
  }
  return { root, dest, batch, jobs, completed, controller, paths, run, originals }
}

test('a stale oversize row blocks overwrite before any write and cannot reach folder export', async t => {
  const { batch, jobs, dest, completed, run, originals } = await fixture(t)
  Object.assign(jobs[2].item, { output_bytes: 80000, target_kb: 80 })
  await assert.rejects(run(), /体积超限/)
  assert.deepEqual(completed, [])
  await originals()
  await assert.rejects(exportStudioBatchToLocalFolder(batch, { indices: [3], parentDir: folder(dest) }), /没有可导出/)
  assert.deepEqual(await readdir(dest), [])
})

test('overwrite keeps exact paths, extensions, nested same-name files and unrelated originals', async t => {
  const { root, dest, run, paths, completed } = await fixture(t)
  await writeFile(join(dest, '同名.png'), png)
  await run()
  assert.deepEqual(completed, [1, 2, 3])
  for (const [i,path] of paths.entries()) {
    assert.deepEqual(await readFile(path), output(i+1))
  }
  assert.deepEqual((await readdir(root.path, { recursive: true })).sort(),
    ['A', 'B', 'photo.JPG', join('A','同名.png'), join('B','同名.png')].sort())
  assert.deepEqual(await readFile(join(dest, '同名.png')), Buffer.from(png))
})

test('rejected access, duplicate, changed source, mismatched format and stale batch never replace an original', async t => {
  const { root, jobs, run, originals, paths, completed } = await fixture(t)
  root.requestPermission = async () => 'denied'
  await assert.rejects(run(), /权限/)
  root.requestPermission = async () => 'granted'
  await assert.rejects(run([jobs[0], jobs[0]]), /重复/)
  jobs[2].item.format = 'png'
  await assert.rejects(run(), /格式/)
  jobs[2].item.format = 'jpeg'
  jobs[2].item.original_name = 'elsewhere.JPG'
  await assert.rejects(run(), /信息/)
  await originals()
  jobs[2].item.original_name = 'photo.JPG'
  await writeFile(paths[2], Buffer.from('external'))
  await assert.rejects(run(), /已被修改/)
  assert.deepEqual(completed, [])
  assert.deepEqual(await readFile(paths[0]), Buffer.from(png))
  assert.equal(await readFile(paths[2], 'utf8'), 'external')
})

test('multiple loose files require the actual containing folder, even with matching filenames elsewhere', async t => {
  const { root, jobs, run, originals, dest, completed } = await fixture(t)
  for (const job of jobs) job.source.root = undefined
  globalThis.window.showDirectoryPicker = async () => folder(dest)
  await assert.rejects(run(), /包含/)
  await originals()
  globalThis.window.showDirectoryPicker = async () => root
  await run()
  assert.equal(completed.length, 3)
})

test('failed download, failed close and interrupted stream leave the original intact', async t => {
  const { jobs, paths, run, originals, controller, completed } = await fixture(t)
  const job = jobs[0]
  job.source.root = undefined
  const ok = globalThis.fetch
  globalThis.fetch = async () => new Response('<html>bad</html>')
  await assert.rejects(run([job]), /格式或大小/)
  globalThis.fetch = ok
  const handle = job.source.handle
  const open = handle.createWritable
  handle.createWritable = async () => ({ ...await open(), close: async () => { throw new Error('磁盘满') } })
  await assert.rejects(run([job]), /磁盘满/)
  await originals()
  handle.createWritable = async () => ({ ...await open(), write: async () => { controller.abort() } })
  await assert.rejects(run([job]), /取消/)
  await originals()
  assert.deepEqual(completed, [])
  assert.deepEqual(await readdir(join(paths[0], '..')), ['同名.png'])
})

test('unreadable or incorrectly sized output is rejected before opening the original for writing', async t => {
  const { jobs, run, originals, completed } = await fixture(t)
  const previous = globalThis.createImageBitmap
  t.after(() => {
    if (previous) globalThis.createImageBitmap = previous
    else delete globalThis.createImageBitmap
  })
  const job = jobs[0]
  job.source.root = undefined
  job.source.handle.createWritable = async () => assert.fail('must not open the source')
  globalThis.createImageBitmap = async () => { throw new Error('corrupt') }
  await assert.rejects(run([job]), /解码/)
  globalThis.createImageBitmap = async () => ({ width: 10, height: 12, close() {} })
  await assert.rejects(run([job]), /尺寸/)
  assert.deepEqual(completed, [])
  await originals()
})

test('a file changed before close is not clobbered and a partially committed batch stops', async t => {
  const { root, run, paths, completed } = await fixture(t)
  const openDir = root.getDirectoryHandle
  root.getDirectoryHandle = async name => {
    const dir = await openDir(name)
    if (name !== 'B') return dir
    const handle = entry(paths[1])
    dir.getFileHandle = async () => ({
      ...handle, createWritable: async () => ({
        ...await handle.createWritable(), write: () => writeFile(paths[1], 'external'),
      }),
    })
    return dir
  }
  await assert.rejects(run(), /已被修改/)
  assert.deepEqual(completed, [1])
  assert.deepEqual(await readFile(paths[0]), output(1))
  assert.equal(await readFile(paths[1], 'utf8'), 'external')
  assert.deepEqual(await readFile(paths[2]), Buffer.from(jpeg))
})

test('folder export writes directly, resolves existing and concurrent names and retries just failed files', async t => {
  const { batch, dest, originals } = await fixture(t)
  await writeFile(join(dest, 'copy.png'), 'keep')
  await mkdir(join(dest, 'copy_1.png'))
  const ok = globalThis.fetch
  globalThis.fetch = async url => url.endsWith('/2/output') ? new Response(null, { status: 404 }) : ok(url)
  const first = await exportStudioBatchToLocalFolder(batch,{ pickDirectory: async () => folder(dest) })
  assert.equal(first.folderName, '导出')
  assert.deepEqual(first.failed.map(i => i.index), [2])
  assert.equal(first.succeeded, 2)
  globalThis.fetch = ok
  const both = await Promise.all([1,2].map(() => exportStudioBatchToLocalFolder(batch, {
    parentDir: folder(dest), indices: [2],
  })))
  assert.ok(both.every(r => r.succeeded === 1))
  assert.equal(await readFile(join(dest,'copy.png'),'utf8'), 'keep')
  assert.deepEqual((await readdir(dest)).sort(), ['copy.jpg','copy.png','copy_1.png','copy_2.png','copy_3.png','copy_4.png'])
  await originals()
})

test('fallback imports cannot overwrite, drop handles come directly from the browser', async t => {
  const { jobs } = await fixture(t)
  const { handle, file } = jobs[0].source
  assert.match(overwriteIssue([{ file }]), /原文件/)
  assert.match(overwriteIssue([{ file: new File([png],'a.webp'), handle }]), /JPG/)
  const entries = await droppedStudioInputs({ files:[file],items:[{kind:'file',getAsFileSystemHandle:async()=>handle}] },10)
  assert.equal(entries[0].handle, handle)
  assert.equal(await pickStudioInputs(false, 10), null)
  globalThis.window.showOpenFilePicker = async () => [handle]
  assert.equal((await pickStudioInputs(false, 10))[0].handle, handle)
})
