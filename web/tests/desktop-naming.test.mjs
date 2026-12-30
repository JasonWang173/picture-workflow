import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'rolldown'
import { chrome, runStudioBrowser } from './studio-browser.mjs'

async function load(name) {
  const result = await build({
    input: fileURLToPath(new URL('../src/' + name + '.ts', import.meta.url)),
    write: false, platform: 'node', output: { format: 'esm' },
  })
  const js = result.output.find(item => item.type === 'chunk').code
  return import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'))
}

const { collectFiles, emptySession, inspect, namingType, remember, restore } = await load('naming')
const { droppedMedia, folderItems, pickNativeFolder, pickNativeMedia, selectedMedia } = await load('namingFolders')
const { prepareRename, prepareUndo } = await load('namingRename')
const { exportApproved, PartialExportError } = await load('namingExport')

const noop = () => {}
const noPicker = () => assert.fail('Unexpected browser directory picker')
const size = 1024 ** 3
const metadata = letter => ({
  size, name: 'sample.mp4', lastModified: 331, mimeType: 'video/mp4',
  nativePath: letter + ':\\shared\\sample.mp4', relativePath: 'shared/sample.mp4',
})
const originals = [metadata('D'), metadata('E')]
const paths = originals.map(item => item.nativePath)

function desktop(t, overrides = {}) {
  const fingerprints = new Map([[paths[0], '1'.repeat(64)], [paths[1], '2'.repeat(64)]])
  const moves = []
  const bridge = {
    isDesktop: true, bridgeVersion: 1,
    async pickFiles({ extensions, multiple }) {
      assert.ok(multiple && extensions.includes('mp4') && extensions.includes('cr3'))
      return originals
    },
    async readAuthorizedFile() { assert.fail('Attempt to read the entire video') },
    async readFileSlice(path, from, to) {
      assert.ok(fingerprints.has(path))
      assert.deepEqual([from, to], [size - 1, size])
      return Uint8Array.of(42)
    },
    async fingerprintFile({ sourcePath, expectedSize, expectedMtimeMs }) {
      assert.equal(expectedSize, size)
      assert.equal(expectedMtimeMs, 331)
      assert.ok(fingerprints.has(sourcePath))
      return fingerprints.get(sourcePath)
    },
    async renameFile(req) {
      const { sourcePath, targetName } = req
      const targetPath = sourcePath.slice(0, sourcePath.lastIndexOf('\\') + 1) + targetName
      assert.ok(fingerprints.has(sourcePath))
      assert.ok(!fingerprints.has(targetPath))
      moves.push(req)
      fingerprints.set(targetPath, fingerprints.get(sourcePath))
      fingerprints.delete(sourcePath)
      return { targetPath }
    },
    ...overrides,
  }
  globalThis.window = { pictureWorkflowDesktop: bridge, showDirectoryPicker: noPicker }
  t.after(() => { delete globalThis.window })
  return { bridge, moves }
}

async function review() {
  const empty = emptySession('lh')
  const { added, invalid } = await collectFiles(empty, await pickNativeMedia(), noop)
  assert.deepEqual(invalid, [])
  assert.deepEqual(added.map(src => src.nativePath), paths)
  const group = { product: '咖啡', creator: 'lh', date: '20261230', id: '123', sources: added }
  const session = { ...empty, type: namingType, groups: [group] }
  const { approval, issues } = await inspect(session, noop)
  assert.deepEqual(issues, [])
  return { session, approval }
}

test('desktop naming uses native metadata to rename equal basenames across drives and undo without another picker', async t => {
  const { moves } = desktop(t)
  const { session, approval } = await review()
  const plan = await prepareRename(session, approval, noop, noPicker)
  assert.equal(moves.length, 0)
  assert.deepEqual(plan.pairs.map(pair => pair.from), paths)
  const progress = []
  const result = await plan.apply(session, n => progress.push(n))
  assert.equal(result.error, '')
  assert.deepEqual(progress, [1, 2])
  assert.deepEqual(moves, approval.rows.map(({ name }, index) => ({
    sourcePath: paths[index], targetName: name, expectedSize: size, expectedMtimeMs: 331,
  })))
  await assert.rejects(plan.apply(session, noop), /清单已改变/)
  assert.deepEqual((await inspect(result.session, noop)).issues, [])
  const undo = await prepareUndo(result.session, result.undo, noop)
  const restored = await undo.apply(result.session, noop)
  assert.equal(restored.completed, 2)
  assert.equal(restored.undo, undefined)
  assert.deepEqual(restored.session.groups[0].sources.map(src => src.nativePath), paths)
  assert.deepEqual((await inspect(restored.session, noop)).issues, [])
})

test('desktop naming handles a mid-batch conflict and offers undo only for completed moves', async t => {
  const { bridge } = desktop(t)
  const { session, approval } = await review()
  const move = bridge.renameFile
  bridge.renameFile = req => {
    if (req.sourcePath === paths[1]) throw new Error('目标文件已存在')
    return move(req)
  }
  const plan = await prepareRename(session, approval, noop, noPicker)
  const result = await plan.apply(session, noop)
  assert.equal(result.completed, 1)
  assert.match(result.error, /目标文件已存在/)
  const undo = await prepareUndo(result.session, result.undo, noop)
  assert.equal(undo.pairs.length, 1)
  const restored = await undo.apply(result.session, noop)
  assert.deepEqual(restored.session.groups[0].sources.map(src => src.nativePath), paths)
})

test('native folder selection and mixed drops keep distinct paths, reuse dropped files and omit local paths from storage', async t => {
  const video = new File(['video'], 'sample.mp4', { lastModified: 331 })
  const folder = new File([], 'shared')
  let selected = originals[0]
  desktop(t, {
    async pickDirectory() { return { rootName: 'shared', files: [selected] } },
    async resolveDroppedFiles(files) {
      assert.deepEqual(files, [video, folder])
      return [{ ...originals[0], size: video.size, dropIndex: 0 }, originals[1]]
    },
  })
  const dropped = await droppedMedia({ files: [video, folder] })
  assert.equal(dropped[0].file, video)
  assert.deepEqual(dropped.map(input => input.nativePath), paths)
  const listing = await pickNativeFolder()
  const [input] = await selectedMedia(listing, [selected.relativePath])
  assert.equal(input.nativePath, paths[0])
  const { session } = await review()
  session.groups[0].sources.pop()
  assert.equal(folderItems(listing, session)[0].usedBy, '咖啡')
  selected = originals[1]
  assert.equal(folderItems(await pickNativeFolder(), session)[0].usedBy, undefined)
  let raw
  globalThis.sessionStorage = { setItem(key, value) { raw = value }, getItem() { return raw } }
  t.after(() => { delete globalThis.sessionStorage })
  assert.ok(remember(session))
  assert.doesNotMatch(raw, /nativePath|D:/)
  assert.equal(restore().groups[0].sources[0].file, undefined)
})

test('desktop naming exports by native copy and retries only failed rows in the same new folder', async t => {
  const copies = []
  let picks = 0
  desktop(t, {
    async pickExportDirectory() { picks++; return { dirPath: 'D:\\exports', dirName: 'exports' } },
    async copyFileToDirectory(req) {
      copies.push(req)
      if (copies.length === 2) throw new Error('空间不足')
    },
  })
  const { session, approval } = await review()
  const error = await exportApproved(session, approval, noop, noPicker, true).catch(err => err)
  assert.ok(error instanceof PartialExportError)
  assert.equal(error.retry.failures[0].reason, '空间不足')
  const folder = await exportApproved(session, approval, noop, noPicker, false, error.retry)
  assert.equal(picks, 1)
  assert.equal(copies.length, 3)
  assert.deepEqual(copies[1], copies[2])
  assert.deepEqual(copies.slice(0, 2), approval.rows.map(({ name }, index) => ({
    sourcePath: paths[index], expectedSize: size, expectedMtimeMs: 331,
    dirPath: 'D:\\exports', relativePath: folder + '/' + name, verify: true,
  })))
})

test('desktop naming UI confirms native moves across drives and undo with no second folder picker', {
  skip: !chrome && 'Set CHROME_BIN to run the desktop naming UI test',
}, t => runStudioBrowser(t, exerciseNativeNaming, [1024], true))

async function exerciseNativeNaming({ createElement, createRoot, flushSync, App, $, all, click, button, check, until }) {
  const account = { username: 'lh', display_name: 'lh' }
  sessionStorage.setItem('workbench-tab-confirmed-user', account.username)
  window.fetch = async url => new URL(url, location.href).pathname === '/api/auth/session'
    ? Response.json({ account })
    : Response.json({ rules: [], products: [], templates: [], logos: [], recipes: [], items: [], fonts: [], folders: [],
      total: 0, available: false, formats: ['PNG'], max_files: 10, max_file_bytes: 1e6, max_pixels: 3e7 })
  const moves = []
  let picks = 0
  window.showDirectoryPicker = () => { throw Error('unexpected permission dialog') }
  window.pictureWorkflowDesktop = {
    isDesktop: true, bridgeVersion: 1,
    async pickFiles() {
      picks++
      return ['D', 'E'].map(letter => ({
        name: 'sample.mp4', size: 1e9, lastModified: 42, mimeType: 'video/mp4',
        nativePath: letter + ':\\clips\\sample.mp4', relativePath: 'sample.mp4',
      }))
    },
    async fingerprintFile({ sourcePath }) { return sourcePath[0].repeat(64) },
    async readFileSlice() { return Uint8Array.of(42) },
    async renameFile(req) {
      moves.push(req)
      return { targetPath: req.sourcePath.slice(0, 9) + req.targetName }
    },
  }
  const root = createRoot($('#root'))
  flushSync(() => root.render(createElement(App)))
  await until(() => button('命名器'))
  click(button('命名器'))
  await until(() => $('.naming-studio-page') && !button('规则管理')?.disabled)
  for (const [i, value] of [[0, '咖啡'], [2, '123']]) {
    const field = all('.nm-fields input')[i]
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value)
    flushSync(() => field.dispatchEvent(new Event('input', { bubbles: true })))
  }
  click(button('选择文件', '.nm-drop button'))
  await until(() => !$('.nm-stage').matches(':disabled'))
  click($('.nm-stage'))
  click(button('检查全部命名'))
  await until(() => $('.nm-review .nm-report'))
  click(button('原位重命名', '.nm-review button'))
  await until(() => $('.nm-confirm[open]'))
  check(moves.length === 0 && all('.nm-confirm li').length === 2, 'show both source locations before moving')
  click($('.nm-confirm .nm-export'))
  await until(() => $('.nm-undo button'))
  click($('.nm-undo button'))
  await until(() => $('.nm-confirm[open]'))
  click($('.nm-confirm .nm-export'))
  await until(() => $('.nm-notice')?.textContent.includes('已恢复'))
  check(picks === 1 && moves.length === 4 && moves.slice(2).every(m => m.targetName === 'sample.mp4'), 'single picker, native undo')
  root.unmount()
}
