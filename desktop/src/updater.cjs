'use strict'

const semver = require('semver')
const { production, webURL } = require('./policy.cjs')

function updateFeed(packaged, origin, override) {
  if (!packaged) return null
  if (!override) return origin === production ? production + '/api/desktop/updates' : null
  const url = webURL(override)
  if (!url || url.search || url.hash) return null
  if (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.port) return url.href
  return url.origin === production ? url.href : null
}

// Keep the URL and digest bound to the one NSIS artifact before asking the
// updater to fetch data. electron-updater verifies SHA-512 on both download paths.
function validateInstaller(info) {
  const file = info.files?.[0]
  const name = 'FrameFood-Setup-' + info.version + '.exe'
  if (info.files?.length !== 1 || file.url !== name || info.path !== name ||
      !Number.isSafeInteger(file.size) || file.size <= 0 || file.sha512 !== info.sha512 ||
      typeof info.sha512 !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(info.sha512)) {
    throw new Error('更新清单与安装包信息不符')
  }
}

function setupUpdater({ app, win, origin, writes, dialog, env = process.env,
  getUpdater = () => require('electron-updater').autoUpdater, schedule = setTimeout }) {
  const current = app.getVersion()
  const feed = updateFeed(app.isPackaged, origin, env.DESKTOP_UPDATE_URL)
  const notify = async (message, buttons = ['知道了'], type = 'info') => {
    if (win.isDestroyed()) return false
    const { response } = await dialog.showMessageBox(win, {
      type, title: 'FrameFood 桌面端更新', message, buttons, defaultId: 0, cancelId: buttons.length - 1,
    })
    return response === 0 && !win.isDestroyed()
  }
  if (!feed) return () => notify('此运行环境未启用桌面端更新。请在正式客户端检查更新。')

  const updater = getUpdater()
  updater.logger = null // Avoid logging expiring, signed redirect URLs.
  updater.autoDownload = false
  updater.autoInstallOnAppQuit = true
  updater.allowDowngrade = false
  updater.disableWebInstaller = true
  updater.disableDifferentialDownload = false
  // Request one byte range per GET; the downloader reuses the OSS redirect
  // for subsequent ranges. Keep the built-in publisher check if a future
  // signed release configures publisherName in app-update.yml.
  updater.setFeedURL({ provider: 'generic', url: feed, useMultipleRangeRequest: false })

  let busy = false, ready = '', installing = false, downloading = false
  let previousTitle = ''
  function progress({ percent }) {
    if (!downloading || win.isDestroyed() || !Number.isFinite(percent)) return
    const fraction = Math.max(0, Math.min(1, percent / 100))
    win.setProgressBar(fraction)
    win.setTitle('正在下载桌面端更新 ' + Math.round(fraction * 100) + '% · FrameFood 海报工坊')
  }
  function finishProgress() {
    if (!downloading) return
    downloading = false
    if (win.isDestroyed()) return
    win.setProgressBar(-1)
    win.setTitle(previousTitle)
  }
  async function restart() {
    const now = await notify('新版本 v' + ready + ' 已下载完成，是否立即重启安装？也可在关闭软件时自动安装。',
      ['立即重启更新', '关闭时再装'])
    if (!now) return
    if (writes.hasPendingMutations()) {
      await notify('正在写入本机文件，请等待当前操作完成后再重启安装。')
      return
    }
    writes.setInstalling(true)
    installing = true
    updater.quitAndInstall(true, true)
  }
  function installFailed() {
    // Check/download errors also reject their promises and are handled below.
    if (!installing) return
    installing = false
    writes.setInstalling(false)
    void notify('无法启动安装程序，请稍后重试或从工作台重新下载安装包。', undefined, 'error')
  }
  async function check(manual = true) {
    if (busy || installing || win.isDestroyed()) return
    busy = true
    clearTimeout(timer)
    try {
      if (ready) return await restart()
      const result = await updater.checkForUpdates()
      if (win.isDestroyed()) return
      if (!result) throw new Error('更新服务不可用')
      const info = result.updateInfo
      if (!result.isUpdateAvailable || !semver.gt(info.version, current)) {
        if (manual) await notify('当前已是最新版本 v' + current)
        return
      }
      validateInstaller(info)
      if (!await notify('发现 FrameFood 桌面端新版本 v' + info.version + '（当前 v' + current + '），是否立即下载更新？',
        ['立即下载', '稍后再说'])) return

      previousTitle = win.getTitle()
      downloading = true
      progress({ percent: 0 })
      await updater.downloadUpdate()
      finishProgress()
      ready = info.version
      await restart()
    } catch (error) {
      if (installing) return installFailed()
      if (downloading || manual) {
        const reason = error.code === 'ERR_CHECKSUM_MISMATCH' ? '安装包校验失败，已停止更新。'
          : downloading ? '下载更新失败，请检查网络和磁盘空间后重试。' : '暂时无法检查更新，请检查网络后重试。'
        finishProgress()
        await notify(reason, undefined, 'error')
      }
    } finally {
      busy = false
    }
  }
  updater.on('download-progress', progress)
  updater.on('error', installFailed)
  const timer = schedule(() => check(false), 8000)
  win.once('closed', () => {
    clearTimeout(timer)
    updater.off('download-progress', progress)
    updater.off('error', installFailed)
  })
  return check
}

module.exports = { setupUpdater, updateFeed, validateInstaller }
