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
const { overwriteStudioOriginals, overwriteIssue, pickStudioInputs, droppedStudioInputs,
  selectionIssue, targetName, inspectOriginalAccess, accessCounts, authorizeOriginals, bindOriginalFolder,
} = await load('studioFiles')
const { exportStudioBatchToLocalFolder, unwrittenResults } = await load('studioRequest')

// Real filesystem, with the browser's staged write/close contract. Each test owns its root.
function entry(path) {
  return {
    path, kind: 'file', name: basename(path),
    async isSameEntry(other) { return other.path === path },
    async requestPermission() { return 'granted' },
    async getFile() {
      return new File([await readFile(path)], basename(path), { lastModified: (await stat(path)).mtimeMs })
    },
    async createWritable(options) {
      if (options) assert.equal(options.mode, 'exclusive')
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
    async isSameEntry(other) { return other.path === path },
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
    async removeEntry(name, opts) {
      assert.deepEqual(opts, { recursive: false })
      await rm(join(path, name))
    },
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
  const stages = new Map()
  const run = (targets = jobs) => overwriteStudioOriginals(batch, targets, controller.signal,
    () => {}, job => completed.push(job.item.index), (job, stage) => stages.set(job.item.index, stage))
  globalThis.fetch = async url => new Response(output(Number(url.split('/').at(-2))))
  const originals = async () => {
    for (const [i,path] of paths.entries()) assert.deepEqual(await readFile(path), Buffer.from(i === 2 ? jpeg : png))
  }
  return { root, dest, batch, jobs, completed, controller, stages, paths, run, originals }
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

function loose(jobs) {
  return jobs.map(({ source }) => {
    source.root = undefined
    return { source, targetName: source.file.name }
  })
}

test('multiple loose files in different folders overwrite their own handles with no picker or default numbering', async t => {
  const { jobs, run, paths, stages } = await fixture(t)
  loose(jobs)
  globalThis.window.showDirectoryPicker = async () => assert.fail('direct write must not ask for a directory')
  for (const [i, job] of jobs.entries()) {
    job.targetName = targetName(job.item.original_name, i + 1, { format: 'original' })
    assert.equal(job.targetName, basename(paths[i]))
  }
  await run()
  assert.deepEqual([...stages.values()], ['verified','verified','verified'])
  for (const [i, path] of paths.entries()) assert.deepEqual(await readFile(path), output(i + 1))
})

for (const [name, format] of [
  ['IMG_001.JPG', 'jpeg'], ['A.JPEG', 'jpeg'], ['BANNER.PNG', 'png'], ['C.JpE', 'jpeg'], ['D.JfIf', 'jpeg'],
]) {
  for (const fromFolder of [false, true]) {
    test(`explicit ${format} writes ${fromFolder ? 'folder' : 'loose'} ${name} in place without renaming`, async t => {
      const { dest, jobs, run, stages } = await fixture(t)
      const path = join(dest, name)
      await writeFile(path, format === 'jpeg' ? jpeg : png)
      const handle = entry(path)
      const writer = t.mock.method(handle, 'createWritable')
      const root = fromFolder ? folder(dest) : undefined
      if (root) {
        root.getFileHandle = async (requested, options) => {
          assert.equal(requested, name)
          assert.ok(!options?.create)
          return handle
        }
        root.removeEntry = async () => assert.fail('must not delete the original')
      }
      globalThis.window.showDirectoryPicker = async () => assert.fail('must not ask for another directory')
      const job = jobs.find(({ item }) => item.format === format)
      job.source = { file: await handle.getFile(), handle, root, uid: job.source.uid }
      job.item.original_name = name
      job.targetName = targetName(name, job.item.index, { format })
      const access = await inspectOriginalAccess([job])
      assert.equal(job.targetName, name)
      assert.deepEqual(access.needsFolder, [])
      assert.equal(access.groups[0].handle, root ?? handle)
      await run([job])
      assert.equal(writer.mock.callCount(), 1)
      assert.equal(stages.get(job.item.index), 'verified')
      assert.deepEqual(await readdir(dest), [name])
      assert.deepEqual(await readFile(path), output(job.item.index))
    })
  }
}

test('optional common folder must resolve and match every file before binding any', async t => {
  const { jobs, root, dest, originals } = await fixture(t)
  const plan = await inspectOriginalAccess(loose(jobs))
  const other = folder(dest)
  globalThis.window.showDirectoryPicker = async () => other
  await assert.rejects(bindOriginalFolder(plan, true), /包含/)
  assert.equal(plan.bindings.size, 0)
  await writeFile(join(dest, '同名.png'), png)
  other.resolve = async () => ['同名.png']
  await assert.rejects(bindOriginalFolder(plan, true), /位置/)
  assert.equal(plan.bindings.size, 0)
  globalThis.window.showDirectoryPicker = async () => root
  await bindOriginalFolder(plan, true)
  assert.equal(plan.bindings.size, 3)
  assert.equal(plan.groups.length, 1)
  await originals()
})

test('original fingerprint and modification time are independent guards even for an otherwise valid file', async t => {
  const { jobs, run, originals, completed } = await fixture(t)
  loose(jobs)
  const { handle, file } = jobs[1].source
  const modified = Uint8Array.from(png)
  modified[modified.length - 1] ^= 1
  for (const [bytes, lastModified] of [[modified, file.lastModified], [png, file.lastModified + 1]]) {
    handle.getFile = async () => new File([bytes], file.name, { lastModified })
    await assert.rejects(run(), /已被修改/)
  }
  assert.deepEqual(completed, [])
  await originals()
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
  globalThis.window.showOpenFilePicker = async opts => {
    assert.equal(opts.multiple, true)
    assert.ok(opts.types[0].accept['image/*'].includes('.png'))
    return [handle, jobs[1].source.handle]
  }
  assert.deepEqual((await pickStudioInputs(false, 10)).map(i => i.handle), [handle, jobs[1].source.handle])
})

test('mixed drop freezes all items before yielding and salvages individual rejected, null and throwing items', async t => {
  const { jobs, root } = await fixture(t)
  const files = ['a.png','b.png','c.png','d.png'].map(name => new File([png], name))
  const captured = []
  const getters = [
    () => Promise.reject(new Error('unavailable')), () => null, () => { throw Error('security') },
    () => Promise.resolve(jobs[0].source.handle), () => Promise.resolve(root),
  ]
  const items = getters.map((getter, i) => ({
    kind: 'file', getAsFile() { captured.push('file' + i); return files[i] ?? null },
    getAsFileSystemHandle() { captured.push('handle' + i); return getter() },
  }))
  const pending = droppedStudioInputs({ files, items }, 1)
  assert.equal(captured.length, 10)
  const picked = await pending
  assert.equal(picked.length, 7)
  for (const file of files.slice(0,3)) assert.ok(picked.some(item => item.file === file && !item.handle))
  assert.equal(picked.find(item => !item.root && item.handle).handle, jobs[0].source.handle)
  assert.deepEqual(picked.filter(item => item.root).map(item => item.path), ['原图/A/同名.png','原图/B/同名.png','原图/photo.JPG'])
  assert.equal((await pickStudioInputs(true, 1)).length, 3)
  assert.match(selectionIssue(0,1), /选择/)
  assert.match(selectionIssue(3,1), /还可添加 1 张/)
  assert.equal(selectionIssue(1,1), '')
  await assert.rejects(droppedStudioInputs({ files, items: [] }, 1), /还可添加/)
})

test('permission inspection never prompts, merges equivalent roots and skips previously granted handles', async t => {
  const { root, jobs, controller } = await fixture(t)
  let prompts = 0
  root.queryPermission = async opts => { assert.equal(opts.mode, 'readwrite'); return 'prompt' }
  root.requestPermission = async () => { prompts++; return 'granted' }
  jobs[1].source.root = folder(root.path)
  jobs[2].source.root = undefined
  jobs[2].source.handle.queryPermission = async () => 'granted'
  jobs[2].source.handle.requestPermission = async () => assert.fail('already granted')
  const plan = await inspectOriginalAccess(jobs.map(({ source }) => ({ source, targetName: source.file.name })))
  assert.deepEqual(accessCounts(plan), { granted: 1, prompt: 2, missing: 0, denied: 0 })
  assert.equal(prompts, 0)
  const granted = await authorizeOriginals(plan, controller.signal, () => {})
  assert.equal(granted.get(jobs[1].source.handle), root)
  assert.equal(prompts, 1)
})

test('expired activation resumes from the pending file and prevents concurrent permission or overwrite runs', async t => {
  const { jobs, controller, run, originals } = await fixture(t)
  const targets = loose(jobs)
  const calls = []
  for (const [i, { source }] of targets.entries()) {
    source.handle.requestPermission = async () => {
      calls.push(i)
      if (calls.length === 2) throw new DOMException('expired', 'SecurityError')
      return 'granted'
    }
  }
  const plan = await inspectOriginalAccess(targets)
  const ask = () => authorizeOriginals(plan, controller.signal, () => {})
  await Promise.all([assert.rejects(ask(), { name: 'SecurityError' }), assert.rejects(ask(), /重复/)])
  assert.equal(accessCounts(plan).granted, 1)
  await ask()
  assert.deepEqual(calls, [0,1,1,2])
  targets[1].source.handle.queryPermission = async () => 'denied'
  const rejected = await inspectOriginalAccess([...targets, { source: { file: jobs[0].source.file } }])
  assert.deepEqual(accessCounts(rejected), { denied: 1, missing: 1, prompt: 2, granted: 0 })
  await Promise.all([assert.rejects(run(), /拒绝/), assert.rejects(run(), /重复/)])
  await originals()
})

function convert(job, name) {
  job.targetName = name ?? targetName(job.source.file.name, job.item.index, { format: 'jpeg' })
  Object.assign(job.item, { format: 'jpeg', output_bytes: output(3).length })
  globalThis.fetch = async () => new Response(output(3))
}

test('PNG to JPG inside nested folders verifies new bytes before nonrecursive cleanup and leaves unselected files intact', async t => {
  const { jobs, paths, root, run, stages } = await fixture(t)
  convert(jobs[0])
  convert(jobs[1])
  const deleted = []
  const open = root.getDirectoryHandle
  root.getDirectoryHandle = async name => {
    const dir = await open(name)
    const remove = dir.removeEntry
    dir.removeEntry = async (old, opts) => {
      assert.equal(old, '同名.png')
      assert.deepEqual(await readFile(join(dir.path, '同名.jpg')), output(3))
      assert.equal(stages.get(deleted.length + 1), 'cleanup')
      deleted.push(name)
      await remove(old, opts)
    }
    return dir
  }
  globalThis.window.showDirectoryPicker = async () => assert.fail('already have a root')
  await run(jobs.slice(0,2))
  assert.deepEqual(deleted, ['A','B'])
  assert.deepEqual(await readFile(paths[2]), Buffer.from(jpeg))
  for (const path of paths.slice(0,2)) await assert.rejects(readFile(path), { code: 'ENOENT' })
})

test('only loose renamed items need a directory, mixed direct files can lie outside the selected parent', async t => {
  const { jobs, paths, dest, run, originals } = await fixture(t)
  const targets = loose(jobs)
  const custom = { mode: 'original', prefix: '商品', start: 17, total: 3 }
  const name = targetName('同名.png', 1, { format: 'original', custom })
  assert.equal(name, '商品_017_同名.png')
  jobs[0].targetName = targets[0].targetName = name
  const access = await inspectOriginalAccess(targets)
  assert.equal(access.needsFolder.length, 1)
  globalThis.window.showDirectoryPicker = async () => folder(dest)
  await assert.rejects(run(), /包含/)
  await originals()
  let prompts = 0
  globalThis.window.showDirectoryPicker = async opts => {
    assert.equal(opts.mode, 'readwrite')
    assert.equal(opts.startIn, jobs[0].source.handle)
    prompts++
    return folder(join(paths[0], '..'))
  }
  await run()
  assert.equal(prompts, 1)
  assert.deepEqual(await readFile(join(paths[0], '..', name)), output(1))
  assert.deepEqual(await readFile(paths[1]), output(2))
  assert.deepEqual(await readFile(paths[2]), output(3))
  await assert.rejects(readFile(paths[0]), { code: 'ENOENT' })
})

test('full preflight rejects same-source aliases, traversal, case collisions, existing targets and targets occupied by later originals', async t => {
  const { jobs, root, run, originals, paths, completed } = await fixture(t)
  const alias = { ...jobs[0], source: { ...jobs[0].source, handle: entry(paths[0]), root: undefined, uid: 'other' } }
  await assert.rejects(run([jobs[0], alias]), /重复/)
  for (const name of ['../escape.png', 'A\\outside.png', 'NUL.png', '同名.PNG']) {
    jobs[1].targetName = name
    await assert.rejects(run(), /冲突|无效/)
  }
  jobs[1].targetName = 'Keep.png'
  const existing = join(root.path,'B','KEEP.png')
  await writeFile(existing,'keep')
  await assert.rejects(run(), /已存在/)
  assert.equal(await readFile(existing,'utf8'),'keep')
  const path = join(root.path, 'A', '另一.png')
  await writeFile(path, png)
  const handle = entry(path)
  const next = { source: { handle, root, file: await handle.getFile(), uid: 'other' },
    item: { ...jobs[0].item, original_name: '另一.png' }, targetName: 'NEW.png' }
  jobs[0].targetName = '另一.png'
  await assert.rejects(run([jobs[0],next]), /已存在/)
  jobs[0].targetName = 'new.png'
  await assert.rejects(run([jobs[0],next]), /目标重名/)
  assert.deepEqual(completed, [])
  await originals()
})

test('PNG disguise, wrong output format or late target creation never reaches a destructive write', async t => {
  const { jobs, root, run, originals } = await fixture(t)
  const job = jobs[0]
  job.source.file = new File([jpeg], '同名.png')
  job.item.original_bytes = jpeg.length
  await assert.rejects(run([job]), /格式/)
  job.source.file = await job.source.handle.getFile()
  job.item.original_bytes = png.length
  convert(job, 'wrong.png')
  await assert.rejects(run([job]), /格式/)
  convert(job)
  const outside = join(root.path,'A','同名.jpg')
  globalThis.fetch = async () => { await writeFile(outside,'outside'); return new Response(output(3)) }
  await assert.rejects(run([job]), /已存在/)
  assert.equal(await readFile(outside,'utf8'), 'outside')
  await originals()
})

test('legacy directory batches and unreadable drag handles degrade to snapshots without fabricated write access', async t => {
  await fixture(t)
  const files = [new File([png],'first.png'), new File([png],'second.png')]
  const chunks = files.map(file => [{ isFile: true, file: resolve => resolve(file) }])
  const dir = { name: '降级目录', isDirectory: true,
    createReader: () => ({ readEntries: resolve => resolve(chunks.shift() || []) }) }
  const inputs = await droppedStudioInputs({ files: [], items: [
    { kind: 'file', getAsFile: () => files[0], getAsFileSystemHandle: async () => ({
      kind: 'file', getFile: async () => { throw Error('unreadable') },
    }) },
    { kind: 'file', webkitGetAsEntry: () => dir },
  ] }, 1)
  assert.deepEqual(inputs.map(i => i.path).sort(), ['first.png','降级目录/first.png','降级目录/second.png'])
  assert.ok(inputs.every(i => !i.root && !i.handle))
})

test('renaming a loose PNG to JPG rejects a wrong same-name directory and only asks for a verified parent', async t => {
  const { jobs, root, dest, run, originals, paths } = await fixture(t)
  loose(jobs)
  convert(jobs[0])
  const other = folder(dest)
  await writeFile(join(dest, '同名.png'), png)
  other.resolve = async () => ['同名.png']
  globalThis.window.showDirectoryPicker = async () => other
  await assert.rejects(run([jobs[0]]), /位置/)
  await originals()
  globalThis.window.showDirectoryPicker = async () => { throw new DOMException('pick cancelled', 'AbortError') }
  await assert.rejects(run([jobs[0]]), /取消/)
  await originals()
  globalThis.window.showDirectoryPicker = async () => root
  await run([jobs[0]])
  assert.deepEqual(await readFile(join(root.path, 'A', '同名.jpg')), output(3))
  assert.deepEqual(await readFile(join(dest, '同名.png')), Buffer.from(png))
  await assert.rejects(readFile(paths[0]), { code: 'ENOENT' })
})

for (const failure of ['write', 'close', 'readback', 'remove', 'stop', 'modified', 'revoked']) {
  test('safe replacement retains the old image on ' + failure + ' failure and excludes committed outputs from retry and ZIP', async t => {
    const { jobs, paths, root, run, completed, stages, batch, controller } = await fixture(t)
    const job = jobs[2]
    const target = '海报.jpg'
    job.targetName = target
    const open = root.getFileHandle
    let committed = false
    root.getFileHandle = async (name, opts) => {
      const handle = await open(name, opts)
      if (name !== target) return handle
      const create = handle.createWritable
      handle.createWritable = async options => {
        const stream = await create(options)
        return {
          ...stream,
          async write(data) { if (failure === 'write') throw Error('write'); await stream.write(data) },
          async close() {
            if (failure === 'close') throw Error('close')
            await stream.close()
            committed = true
            if (failure === 'stop') controller.abort()
            if (failure === 'modified') await writeFile(paths[2], 'external change')
            if (failure === 'revoked') root.queryPermission = async () => 'denied'
          },
        }
      }
      if (committed && failure === 'readback') handle.getFile = async () => new File([jpeg], target)
      return handle
    }
    root.removeEntry = async () => { assert.equal(failure, 'remove'); throw Error('remove') }
    await assert.rejects(run([job, jobs[0]]), /write|close|校验|remove|取消|修改|权限/)
    assert.deepEqual(await readFile(paths[2]), Buffer.from(failure === 'modified' ? 'external change' : jpeg))
    assert.deepEqual(await readFile(paths[0]), Buffer.from(png))
    assert.deepEqual(completed, committed ? [3] : [])
    assert.equal(stages.get(3), committed ? failure === 'readback' ? 'committed' : 'cleanup' : undefined)
    if (committed) assert.deepEqual(await readFile(join(root.path, target)), output(3))
    assert.deepEqual(unwrittenResults(batch.items, new Set([3,1]), new Set(completed)).map(i => i.index), committed ? [1] : [1,3])
  })
}
