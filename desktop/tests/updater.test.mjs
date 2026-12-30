import { EventEmitter } from 'node:events'
import test from 'node:test'
import assert from 'node:assert/strict'
import { setupUpdater, updateFeed, validateInstaller } from '../src/updater.cjs'

const site = 'https://cwb.ainiankj.com'
const local = 'http://127.0.0.1:8310'
function manifest(version = '1.0.10') {
  const path = 'FrameFood-Setup-' + version + '.exe'
  const sha512 = Buffer.alloc(64, 9).toString('base64')
  return { version, path, sha512, files: [{ url: path, sha512, size: 40000 }] }
}

function fixture({ version, packaged = true, pending = false, choices = [], available = true } = {}) {
  const state = { pending, checks: 0, downloads: 0, prompts: [], titles: [], progress: [] }
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    setProgressBar: p => state.progress.push(p),
    getTitle: () => '工坊',
    setTitle: title => state.titles.push(title),
  })
  const updater = Object.assign(new EventEmitter(), {
    setFeedURL: options => { state.feed = options },
    async checkForUpdates() {
      state.checks++
      return { isUpdateAvailable: available, updateInfo: manifest(version) }
    },
    async downloadUpdate() {
      state.downloads++
      this.emit('download-progress', { percent: 57.2 })
    },
    quitAndInstall: (...args) => { state.install = args; assert.equal(state.locked, true) },
  })
  const dialog = { async showMessageBox(parent, options) {
    assert.equal(parent, win)
    state.prompts.push(options.message)
    return { response: choices.shift() ?? 1 }
  } }
  const check = setupUpdater({
    app: { isPackaged: packaged, getVersion: () => '1.0.2' },
    origin: site, env: {}, dialog, win,
    writes: { hasPendingMutations: () => state.pending, setInstalling: v => { state.locked = v } },
    getUpdater: () => updater,
    schedule: (fn, delay) => { state.scheduled = fn; state.delay = delay },
  })
  return { state, check, win, updater }
}

test('only a packaged production client or explicit loopback test feed can check', async () => {
  assert.equal(updateFeed(true, site), site + '/api/desktop/updates')
  assert.equal(updateFeed(true, local), null)
  assert.equal(updateFeed(true, local, local + '/feed'), local + '/feed')
  assert.equal(updateFeed(false, site, local), null)
  for (const bad of ['file:///updates', 'https://cwb.ainiankj.com.other/', 'http://remote:8888', 'https://user@example.com']) {
    assert.equal(updateFeed(true, site, bad), null)
  }
  const { state, check } = fixture({ packaged: false })
  assert.equal(state.scheduled, undefined)
  await check()
  assert.equal(state.checks, 0)
  assert.match(state.prompts[0], /未启用/)
})

test('silent check is delayed, download requires consent, semver compares numerically', async () => {
  const { state, updater, win } = fixture()
  assert.equal(state.delay, 8000)
  assert.equal(state.checks, 0)
  assert.equal(updater.autoDownload, false)
  assert.equal(updater.autoInstallOnAppQuit, true)
  assert.equal(updater.disableDifferentialDownload, false)
  assert.equal(state.feed.useMultipleRangeRequest, false)
  await state.scheduled()
  assert.equal(state.downloads, 0)
  assert.match(state.prompts[0], /v1\.0\.10.+v1\.0\.2/)
  win.emit('closed')
  assert.equal(updater.listenerCount('download-progress'), 0)
})

test('manual checks report current version or network failures, automatic checks stay quiet', async () => {
  for (const version of ['1.0.1', '1.0.2', '1.0.2-beta.1']) {
    const { check, state } = fixture({ version })
    await state.scheduled()
    assert.equal(state.prompts.length, 0)
    await check()
    assert.match(state.prompts[0], /当前已是最新版本 v1\.0\.2/)
  }
  const { updater, check, state } = fixture()
  updater.checkForUpdates = async () => { throw Error('private URL') }
  await state.scheduled()
  assert.equal(state.prompts.length, 0)
  await check()
  assert.match(state.prompts[0], /检查网络/)
  assert.doesNotMatch(state.prompts[0], /private/)
})

test('pending local writes block restart, downloaded installer is reused after the wait', async () => {
  const { state, check } = fixture({ pending: true, choices: [0, 0, 0, 0] })
  await Promise.all([check(), check()])
  assert.equal(state.install, undefined)
  assert.match(state.prompts.at(-1), /正在写入本机文件/)
  assert.deepEqual(state.progress, [0, 57.2 / 100, -1])
  assert.match(state.titles[1], /57%/)
  assert.equal(state.titles.at(-1), '工坊')
  state.pending = false
  await check()
  assert.deepEqual(state.install, [true, true])
  assert.equal(state.checks, 1)
  assert.equal(state.downloads, 1)
})

test('deferral leaves auto install on, installer error releases the IPC lock', async () => {
  const { state, check, updater } = fixture({ choices: [0, 1, 0] })
  await check()
  assert.equal(state.install, undefined)
  assert.equal(updater.autoInstallOnAppQuit, true)
  updater.quitAndInstall = () => updater.emit('error', Error('unavailable'))
  await check()
  assert.equal(state.locked, false)
  assert.match(state.prompts.at(-1), /无法启动安装程序/)
})

test('missing hashes and foreign artifacts are rejected, corrupt download never requests a restart', async () => {
  const info = manifest()
  assert.throws(() => validateInstaller({ ...info, sha512: '' }))
  assert.throws(() => validateInstaller({ ...info, files: [{ ...info.files[0], url: 'https://example.org/file.exe' }] }))
  const { updater, check, state } = fixture({ choices: [0] })
  updater.downloadUpdate = async () => { throw Object.assign(Error('bad bytes'), { code: 'ERR_CHECKSUM_MISMATCH' }) }
  await check()
  assert.equal(state.install, undefined)
  assert.match(state.prompts.at(-1), /校验失败/)
  assert.equal(state.progress.at(-1), -1)
})
