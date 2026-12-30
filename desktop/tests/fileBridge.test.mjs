import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createFileBridge } from '../src/fileBridge.cjs'

const hash = value => createHash('sha256').update(value).digest()
function payload(value = 'verified output') {
  const bytes = Buffer.from(value)
  return { bytes, sha256: hash(bytes).toString('hex') }
}

async function setup(t, options) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'framefood-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const trash = []
  const bridge = createFileBridge({
    async trashItem(file) {
      trash.push({ file, bytes: await fs.readFile(file) })
      await fs.unlink(file)
    },
    ...options,
  })
  async function write(name, data = 'before') {
    const file = path.join(root, name)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, data)
    return file
  }
  return { root, bridge, write, trash }
}

test('picker and drop preserve order, filter by extension, and associate only real top-level files', async t => {
  const { root, bridge, write } = await setup(t)
  const first = await write('单图.JPG')
  const nested = await write('原片/一/图.jpg')
  const other = await write('原片/two.png')
  await write('原片/skip.exe')
  const folder = path.join(root, '原片')
  const files = await bridge.registerFiles([first, folder], { extensions: ['.JpG', 'exe'] })
  assert.deepEqual(files.map(f => [f.nativePath, f.relativePath, f.dropIndex]), [
    [first, '单图.JPG', 0], [nested, '原片/一/图.jpg', undefined],
  ])
  assert.equal(files[0].mimeType, 'image/jpeg')
  assert.equal(files[0].size, 6)
  assert.equal(files[0].lastModified, Math.trunc((await fs.stat(first)).mtimeMs))
  await assert.rejects(bridge.readAuthorizedFile(other), /未授权/)
  const picked = await bridge.registerDirectory(folder, { extensions: ['png'] })
  assert.equal(picked.rootName, '原片')
  assert.equal(picked.rootPath, folder)
  assert.equal(picked.files[0].nativePath, other)
  assert.equal(await bridge.authorizeReveal(folder), folder)
  assert.equal(Buffer.from(await bridge.readAuthorizedFile(other)).toString(), 'before')
})

test('session grants cannot be guessed, revived in another session, or obtained for protected folders', async t => {
  const { root, bridge, write } = await setup(t)
  const sourcePath = await write('selected.jpg')
  const other = await write('other.jpg')
  await bridge.registerFiles([sourcePath])
  await assert.rejects(createFileBridge().readAuthorizedFile(sourcePath), /未授权/)
  await assert.rejects(bridge.authorizeReveal(other), /未授权/)
  await assert.rejects(bridge.readAuthorizedFile(other), /未授权/)
  await assert.rejects(bridge.renameFile({ sourcePath: other, targetName: 'new.jpg' }), /未授权/)
  await assert.rejects(bridge.overwriteFile({ sourcePath: other, targetName: 'other.jpg', ...payload() }), /未授权/)
  await assert.rejects(bridge.readAuthorizedFile(root + '/child/../selected.jpg'), /越界/)
  await assert.rejects(bridge.registerDirectory(process.env.SystemRoot || '/Windows'), /系统目录/)
  await assert.rejects(bridge.registerFiles([process.env.ProgramData || '/ProgramData']), /系统目录/)
  await assert.rejects(bridge.registerExportDirectory(process.env.ProgramFiles || '/Program Files'), /系统目录/)
  await assert.rejects(bridge.registerDirectory('relative'), /绝对路径/)
  if (process.platform === 'win32') {
    await assert.rejects(bridge.registerDirectory('\\\\server\\share'), /绝对路径/)
    await assert.rejects(bridge.registerDirectory('\\\\?\\C:\\Windows'), /绝对路径/)
  }
})

test('Windows path validation rejects traversal, devices, alternate streams, and executable targets', async t => {
  const { root, bridge, write } = await setup(t)
  const sourcePath = await write('photo.jpg')
  await bridge.registerFiles([sourcePath])
  const invalid = ['.', '..', '', 'a/../test.jpg', 'a\\x.jpg', 'CON.jpg', 'NUL .jpg', 'PRN', 'Aux.png',
    'COM1.jpg', 'Lpt9.png', 'COM¹.jpg', 'image:stream.jpg', 'bad<.jpg', 'x?.jpg', '*', 'a.jpg.', 'a.jpg ', 'run.exe']
  for (const targetName of invalid) {
    await assert.rejects(bridge.renameFile({ sourcePath, targetName }), /文件名/)
    await assert.rejects(bridge.overwriteFile({ sourcePath, targetName, ...payload() }), /文件名/)
  }
  for (const relativePath of ['../x.jpg', '..\\x.jpg', '/x.jpg', '.. /x.jpg', 'C:\\x.jpg', 'CON/x.jpg', 'x.cmd']) {
    await assert.rejects(bridge.writeFileToDirectory({ dirPath: root, relativePath, ...payload() }), /无效/)
  }
  assert.deepEqual(await fs.readdir(root), ['photo.jpg'])
})

test('junctions are skipped during traversal and rejected on export and after authorization', async t => {
  const { root, bridge, write } = await setup(t)
  const sourcePath = await write('in/selected.jpg')
  await write('outside/selected.jpg', 'private')
  const inside = path.join(root, 'in')
  const outside = path.join(root, 'outside')
  const junction = path.join(inside, 'link')
  await fs.symlink(outside, junction, 'junction')
  const { files } = await bridge.registerDirectory(inside)
  assert.deepEqual(files.map(f => f.name), ['selected.jpg'])
  await assert.rejects(bridge.registerDirectory(junction), /链接/)
  await bridge.registerExportDirectory(inside)
  await assert.rejects(bridge.writeFileToDirectory({
    dirPath: inside, relativePath: 'link/escaped.png', ...payload(),
  }), /链接/)
  await fs.rename(inside, path.join(root, 'saved'))
  await fs.symlink(outside, inside, 'junction')
  await assert.rejects(bridge.readAuthorizedFile(sourcePath), /重定向|链接/)
  await assert.rejects(bridge.renameFile({ sourcePath, targetName: 'other.jpg' }), /重定向|链接/)
  assert.deepEqual(await fs.readdir(outside), ['selected.jpg'])
})

test('same-name replacement verifies on disk, trashes the exact old bytes, and grants access to output', async t => {
  const { root, bridge, write, trash } = await setup(t)
  const sourcePath = await write('photo.jpg')
  const [file] = await bridge.registerFiles([sourcePath])
  const result = await bridge.overwriteFile({
    sourcePath, targetName: file.name, expectedSize: file.size, expectedMtimeMs: file.lastModified, ...payload(),
  })
  assert.deepEqual(result, { targetPath: sourcePath, trashedSource: true })
  assert.equal(trash.length, 1)
  assert.match(trash[0].file, /\.pw-old$/)
  assert.equal(trash[0].bytes.toString(), 'before')
  assert.equal(Buffer.from(await bridge.readAuthorizedFile(sourcePath)).toString(), 'verified output')
  assert.deepEqual(await fs.readdir(root), ['photo.jpg'])
})

test('rejects stale source metadata, invalid bytes and hash mismatches without touching originals', async t => {
  const { root, bridge, write, trash } = await setup(t)
  const sourcePath = await write('photo.jpg')
  const [file] = await bridge.registerFiles([sourcePath])
  const req = { sourcePath, targetName: file.name, ...payload() }
  await assert.rejects(bridge.overwriteFile({ ...req, expectedSize: 1 }), /外部修改/)
  await assert.rejects(bridge.overwriteFile({ ...req, expectedMtimeMs: file.lastModified - 3 }), /外部修改/)
  await assert.rejects(bridge.overwriteFile({ ...req, expectedMtimeMs: NaN }), /外部修改/)
  await assert.rejects(bridge.overwriteFile({ ...req, ...payload('') }), /为空/)
  await assert.rejects(bridge.overwriteFile({ ...req, sha256: '0'.repeat(64) }), /SHA-256/)
  await fs.writeFile(sourcePath, 'external edit')
  await assert.rejects(bridge.overwriteFile(req), /外部修改/)
  await assert.rejects(bridge.renameFile({ sourcePath, targetName: 'new.jpg' }), /外部修改/)
  assert.equal((await fs.readFile(sourcePath)).toString(), 'external edit')
  assert.deepEqual(await fs.readdir(root), ['photo.jpg'])
  assert.equal(trash.length, 0)
})

test('same-name commit failure rolls back the staged original and removes temporary files', async t => {
  const io = {
    ...fs, async rename(from, to) {
      if (from.endsWith('.pw-tmp')) throw Object.assign(new Error(), { code: 'EBUSY' })
      return fs.rename(from, to)
    },
  }
  const { root, bridge, write, trash } = await setup(t, { io })
  const sourcePath = await write('ori.jpg')
  await bridge.registerFiles([sourcePath])
  await assert.rejects(bridge.overwriteFile({ sourcePath, targetName: 'ori.jpg', ...payload() }), /占用/)
  assert.equal(Buffer.from(await bridge.readAuthorizedFile(sourcePath)).toString(), 'before')
  assert.deepEqual(await fs.readdir(root), ['ori.jpg'])
  assert.equal(trash.length, 0)
})

test('corrupt temporary bytes detected on readback before original is moved', async t => {
  const io = {
    ...fs, async open(file, mode) {
      const handle = await fs.open(file, mode)
      if (file.endsWith('.pw-tmp') && mode === 'wx') {
        handle.writeFile = bytes => handle.write(Buffer.alloc(bytes.length, 0xff))
      }
      return handle
    },
  }
  const { root, bridge, write, trash } = await setup(t, { io })
  const sourcePath = await write('photo.jpg')
  await bridge.registerFiles([sourcePath])
  await assert.rejects(bridge.overwriteFile({ sourcePath, targetName: 'photo.jpg', ...payload() }), /临时文件/)
  assert.equal(await fs.readFile(sourcePath, 'utf8'), 'before')
  assert.deepEqual(await fs.readdir(root), ['photo.jpg'])
  assert.equal(trash.length, 0)
})

test('cross-folder conversion publishes each result before trashing its own source', async t => {
  const snapshots = []
  const { root, bridge, write } = await setup(t, {
    async trashItem(file) {
      snapshots.push([await fs.readFile(file, 'utf8'), await fs.readFile(file.replace(/png$/, 'jpg'), 'utf8')])
      await fs.unlink(file)
    },
  })
  const paths = [await write('a/1.png', 'a'), await write('b/1.png', 'b')]
  await bridge.registerFiles(paths)
  const results = await Promise.all(paths.map((sourcePath, i) =>
    bridge.overwriteFile({ sourcePath, targetName: '1.jpg', ...payload('result' + i) })))
  assert.deepEqual(snapshots, [['a', 'result0'], ['b', 'result1']])
  for (const [index, dir] of ['a', 'b'].entries()) {
    const target = path.join(root, dir, '1.jpg')
    assert.deepEqual(results[index], { targetPath: target, trashedSource: true })
    assert.equal(await bridge.authorizeReveal(target), target)
    await assert.rejects(bridge.readAuthorizedFile(paths[index]), /未授权/)
    assert.deepEqual(await fs.readdir(path.dirname(target)), ['1.jpg'])
  }
})

test('conversion collision ignores case and never trashes either file', async t => {
  const { root, bridge, write, trash } = await setup(t)
  const sourcePath = await write('same.png')
  const target = await write('same.JPG', 'occupied')
  await bridge.registerFiles([sourcePath])
  await assert.rejects(bridge.overwriteFile({ sourcePath, targetName: 'same.jpg', ...payload() }), /已存在/)
  assert.equal(await fs.readFile(sourcePath, 'utf8'), 'before')
  assert.equal(await fs.readFile(target, 'utf8'), 'occupied')
  assert.equal((await fs.readdir(root)).length, 2)
  assert.equal(trash.length, 0)
})

test('trash failure leaves old and new bytes present and reports the recovery path', async t => {
  const { root, bridge, write } = await setup(t, { async trashItem() { throw new Error('offline') } })
  for (const targetName of ['change.jpg', 'same.png']) {
    const sourcePath = await write(targetName.replace(/jpg$/, 'png'))
    await bridge.registerFiles([sourcePath])
    const result = await bridge.overwriteFile({ sourcePath, targetName, ...payload() })
    assert.equal(result.trashedSource, false)
    assert.match(result.warning, /回收站/)
    assert.equal(await fs.readFile(result.targetPath, 'utf8'), 'verified output')
    const backup = targetName === 'change.jpg' ? sourcePath :
      path.join(root, (await fs.readdir(root)).find(n => n.endsWith('.pw-old')))
    assert.ok(result.warning.includes(backup))
    assert.equal(await fs.readFile(backup, 'utf8'), 'before')
  }
})

test('rename uses native moves, keeps file identity across case changes, and supports Undo', async t => {
  const moves = []
  const io = { ...fs, rename(from, to) { moves.push(to); return fs.rename(from, to) } }
  const { bridge, write } = await setup(t, { io })
  const sourcePath = await write('clip.mov')
  const initial = await fs.stat(sourcePath)
  await write('taken.mov')
  const [file] = await bridge.registerFiles([sourcePath])
  const expected = { expectedSize: file.size, expectedMtimeMs: file.lastModified }
  await assert.rejects(bridge.renameFile({ sourcePath, targetName: 'TAKEN.MOV' }), /已存在/)
  const { targetPath } = await bridge.renameFile({ sourcePath, targetName: 'CLIP.mov', ...expected })
  assert.equal(moves.length, 2)
  assert.match(moves[0], /\.pw-case$/)
  const next = await bridge.renameFile({ sourcePath: targetPath, targetName: 'new.mov', ...expected })
  assert.equal(moves.length, 3)
  await assert.rejects(bridge.readAuthorizedFile(sourcePath), /未授权/)
  const undone = await bridge.renameFile({ sourcePath: next.targetPath, targetName: 'clip.mov', ...expected })
  assert.equal(undone.targetPath, sourcePath)
  assert.equal((await fs.stat(sourcePath)).ino, initial.ino)
  assert.equal(await bridge.authorizeReveal(sourcePath), sourcePath)
})

test('two concurrent attempts to rename to the same target cannot overwrite each other', async t => {
  const { root, bridge, write } = await setup(t)
  const paths = [await write('a.png', 'one'), await write('b.png', 'two')]
  await bridge.registerFiles(paths)
  const results = await Promise.allSettled(paths.map(sourcePath =>
    bridge.renameFile({ sourcePath, targetName: 'photo.png' })))
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected'])
  assert.equal(await fs.readFile(path.join(root, 'photo.png'), 'utf8'), 'one')
  assert.equal(await fs.readFile(paths[1], 'utf8'), 'two')
})

test('a competing writer creating the target after the conflict scan is never clobbered', async t => {
  const io = {
    ...fs, async open(file, mode) {
      if (mode === 'wx' && file.endsWith('late.jpg')) await fs.writeFile(file, 'external', { flag: 'wx' })
      return fs.open(file, mode)
    },
  }
  const { root, bridge, write, trash } = await setup(t, { io })
  const sourcePath = await write('before.png')
  await bridge.registerFiles([sourcePath])
  await assert.rejects(bridge.overwriteFile({ sourcePath, targetName: 'late.jpg', ...payload() }), /已存在/)
  assert.equal(await fs.readFile(path.join(root, 'late.jpg'), 'utf8'), 'external')
  assert.equal(await fs.readFile(sourcePath, 'utf8'), 'before')
  assert.equal((await fs.readdir(root)).length, 2)
  assert.equal(trash.length, 0)
})

test('a failed case-only rename rolls back without leaving a placeholder', async t => {
  const io = {
    ...fs, async rename(from, to) {
      if (from.endsWith('.pw-case')) {
        if (path.basename(to) === 'A.jpg') throw Object.assign(new Error(), { code: 'EACCES' })
      }
      return fs.rename(from, to)
    },
  }
  const { root, bridge, write } = await setup(t, { io })
  const sourcePath = await write('a.jpg')
  await bridge.registerFiles([sourcePath])
  await assert.rejects(bridge.renameFile({ sourcePath, targetName: 'A.jpg' }), /权限/)
  assert.equal(await fs.readFile(sourcePath, 'utf8'), 'before')
  assert.deepEqual(await fs.readdir(root), ['a.jpg'])
})

test('write access distinguishes imported parent from explicit export directory; conflicts are safe', async t => {
  const { root, bridge, write, trash } = await setup(t)
  const sourcePath = await write('photo.jpg')
  const req = { dirPath: root, relativePath: 'photo.jpg', ...payload() }
  await assert.rejects(bridge.writeFileToDirectory(req), /未授权/)
  await bridge.registerFiles([sourcePath])
  await assert.rejects(bridge.writeFileToDirectory(req), /已存在/)
  await assert.rejects(bridge.writeFileToDirectory({ ...req, conflictPolicy: 'overwrite' }), /已存在/)
  await assert.rejects(bridge.writeFileToDirectory({ ...req, relativePath: 'new/x.jpg' }), /子目录未授权/)
  await assert.rejects(bridge.writeFileToDirectory({ ...req, relativePath: 'metadata.json' }), /格式/)
  const renamed = await bridge.writeFileToDirectory({ ...req, conflictPolicy: 'rename' })
  assert.equal(renamed.targetPath, path.join(root, 'photo (1).jpg'))
  assert.equal(await fs.readFile(sourcePath, 'utf8'), 'before')
  assert.equal(await bridge.authorizeReveal(renamed.targetPath), renamed.targetPath)
  const picked = await bridge.registerExportDirectory(root)
  assert.deepEqual(picked, { dirPath: root, dirName: path.basename(root) })
  const nested = await bridge.writeFileToDirectory({ ...req, relativePath: 'new/sub/one.jpg' })
  assert.equal(nested.targetPath, path.join(root, 'new/sub/one.jpg'))
  assert.equal(await fs.readFile(nested.targetPath, 'utf8'), 'verified output')
  await bridge.writeFileToDirectory({ ...req, conflictPolicy: 'overwrite' })
  assert.equal(await fs.readFile(sourcePath, 'utf8'), 'verified output')
  assert.equal(trash[0].bytes.toString(), 'before')
})

test('bounded video slices, chunk-compatible naming fingerprint, and verified export copy', async t => {
  const { root, bridge, write } = await setup(t)
  const size = 4 * 1024 * 1024
  const bytes = Buffer.concat([Buffer.alloc(size, 3), Buffer.alloc(size, 7), Buffer.from('tail')])
  const sourcePath = await write('folder/large.mp4', bytes)
  const [file] = await bridge.registerFiles([sourcePath])
  assert.equal(Buffer.from(await bridge.readFileSlice(sourcePath, file.size - 4, file.size)).toString(), 'tail')
  await assert.rejects(bridge.readFileSlice(sourcePath, 0, file.size), /范围/)
  await assert.rejects(bridge.readFileSlice(sourcePath, -1, 0), /范围/)
  const req = { sourcePath, expectedSize: file.size, expectedMtimeMs: file.lastModified }
  const chunks = [0, size, size * 2].map(start => hash(bytes.subarray(start, start + size)))
  assert.equal(await bridge.fingerprintFile(req), hash(Buffer.concat(chunks)).toString('hex'))
  await bridge.registerExportDirectory(root)
  const dest = { ...req, dirPath: root, relativePath: 'new/new.mp4', verify: true }
  const { targetPath } = await bridge.copyFileToDirectory(dest)
  assert.deepEqual(await fs.readFile(targetPath), bytes)
  assert.equal(await bridge.authorizeReveal(targetPath), targetPath)
  await assert.rejects(bridge.copyFileToDirectory(dest), /已存在/)
  assert.deepEqual(await fs.readFile(sourcePath), bytes)
})

test('large videos cannot be read wholesale via IPC', async t => {
  const { bridge, write } = await setup(t)
  const sourcePath = await write('huge.mov')
  await fs.truncate(sourcePath, 300 * 1024 * 1024)
  await bridge.registerFiles([sourcePath])
  await assert.rejects(bridge.readAuthorizedFile(sourcePath), /范围/)
  assert.equal(Buffer.from(await bridge.readFileSlice(sourcePath, 0, 6)).toString(), 'before')
})
