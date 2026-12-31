'use strict'
const { app, BrowserWindow, Menu, dialog, screen, session, shell } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { registerBridge } = require('./ipc.cjs')
const { setupUpdater } = require('./updater.cjs')
const { startURL, webURL, windowBounds } = require('./policy.cjs')

function readSettings(file) {
  try {
    return JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), file), 'utf8')) ?? {}
  } catch { return {} }
}

function saveSettings(file, data) {
  try {
    const target = path.join(app.getPath('userData'), file)
    fs.writeFileSync(target + '.tmp', JSON.stringify(data))
    fs.renameSync(target + '.tmp', target)
  } catch (error) { console.warn('未能保存桌面设置', error.message) }
}

function downloads() {
  let { directory } = readSettings('preferences.json')
  const getDirectory = () => typeof directory === 'string' && fs.existsSync(directory) ? directory : app.getPath('downloads')
  const saveDirectory = dir => {
    directory = dir
    saveSettings('preferences.json', { directory: dir })
  }
  session.defaultSession.on('will-download', (_event, item) => {
    const name = path.basename(item.getFilename()).replace(/[<>:"|?*\x00-\x1f]/g, '_') || 'FrameFood'
    item.setSaveDialogOptions({ title: '保存成品', defaultPath: path.join(getDirectory(), name) })
    item.once('done', (_event, state) => {
      if (state === 'completed') saveDirectory(path.dirname(item.getSavePath()))
      if (state === 'interrupted') dialog.showErrorBox('下载中断', '请检查连接和磁盘空间，再重新下载。')
    })
  })
  return { getDirectory, saveDirectory }
}

function setupNavigation(win, start, checkForUpdates, writes) {
  const contents = win.webContents
  let timer, offline = false
  function failed(reason) {
    if (offline || win.isDestroyed()) return
    offline = true
    clearTimeout(timer)
    void win.loadFile(path.join(__dirname, 'offline.html'), { query: { reason, address: start.origin } })
  }
  const load = (url = start.href) => {
    offline = false
    void win.loadURL(url).catch(error => {
      if (error.code !== 'ERR_ABORTED') failed(error.code || '无法连接服务')
    })
  }
  const external = url => {
    if (webURL(url)) void shell.openExternal(url).catch(() => dialog.showErrorBox('无法打开链接', '请检查默认浏览器设置。'))
  }
  contents.on('will-navigate', event => {
    if (webURL(event.url)?.origin === start.origin) return
    event.preventDefault()
    if (offline && event.url.endsWith('/offline.html?retry')) load()
    else external(event.url)
  })
  contents.on('will-redirect', event => {
    if (event.isMainFrame && webURL(event.url)?.origin !== start.origin) {
      event.preventDefault()
      failed('已阻止跳转至站外地址')
    }
  })
  contents.setWindowOpenHandler(({ url }) => {
    if (webURL(url)?.origin === start.origin) load(url)
    else external(url)
    return { action: 'deny' }
  })
  contents.on('did-start-navigation', event => {
    if (!event.isMainFrame || event.isSameDocument || offline) return
    void writes.clearGrants()
    clearTimeout(timer)
    timer = setTimeout(() => failed('连接超时，请检查网络'), 35000)
  })
  contents.on('did-finish-load', () => clearTimeout(timer))
  contents.on('did-stop-loading', () => clearTimeout(timer))
  contents.on('did-fail-load', (_event, code, description, _url, mainFrame) => {
    if (mainFrame) clearTimeout(timer)
    if (mainFrame && code !== -3) failed(description || '网络错误 ' + code)
  })
  contents.on('will-prevent-unload', event => {
    if (writes.isClosingOrInstalling()) {
      event.preventDefault()
      return
    }
    const leave = dialog.showMessageBoxSync(win, {
      type: 'question',
      title: 'FrameFood 海报工坊',
      message: '当前有未完成的任务，确定要离开或关闭窗口吗？',
      buttons: ['仍要离开', '留在当前页'],
      defaultId: 1,
      cancelId: 1,
    })
    if (leave === 0) event.preventDefault()
  })
  win.on('closed', () => clearTimeout(timer))
  const refresh = () => offline ? load() : contents.reload()
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: '工坊', submenu: [
      { label: '当前桌面壳版本 v' + app.getVersion(), enabled: false },
      { label: '检查桌面端更新…', click: () => { void checkForUpdates() } },
      { type: 'separator' },
      { label: '刷新', accelerator: 'F5', click: refresh },
      { label: '重新加载', accelerator: 'Ctrl+R', click: refresh },
      { label: '忽略缓存重新加载', accelerator: 'Ctrl+Shift+R', click: () => offline ? load() : contents.reloadIgnoringCache() },
      { type: 'separator' },
      { label: '退出', role: 'quit' },
    ] },
    { label: '编辑', submenu: [
      { role: 'undo', label: '撤销', registerAccelerator: false },
      { role: 'redo', label: '重做', registerAccelerator: false },
      { type: 'separator' },
      { role: 'cut', label: '剪切', registerAccelerator: false },
      { role: 'copy', label: '复制', registerAccelerator: false },
      { role: 'paste', label: '粘贴', registerAccelerator: false },
      { role: 'selectAll', label: '全选', registerAccelerator: false },
    ] },
    { label: '视图', submenu: [
      { label: '放大', role: 'zoomIn', accelerator: 'Ctrl+=' },
      { label: '缩小', role: 'zoomOut', accelerator: 'Ctrl+-' },
      { label: '实际大小', role: 'resetZoom', accelerator: 'Ctrl+0' },
    ] },
  ]))
  load()
}

function openWindow() {
  const start = startURL(process.argv.slice(1), process.env)
  const state = readSettings('window-state.json')
  const win = new BrowserWindow({
    ...windowBounds(state, screen.getAllDisplays(), screen.getPrimaryDisplay().workArea),
    minWidth: 1024, minHeight: 680, autoHideMenuBar: true,
    title: 'FrameFood 海报工坊', backgroundColor: '#fff9f3',
    icon: path.join(__dirname, '../assets/icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      additionalArguments: ['--framefood-origin=' + start.origin, '--framefood-version=' + app.getVersion()],
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      webSecurity: true, allowRunningInsecureContent: false, webviewTag: false,
    },
  })
  if (state.maximized === true) win.maximize()
  win.on('close', () => saveSettings('window-state.json', { ...win.getNormalBounds(), maximized: win.isMaximized() }))
  const writes = registerBridge(win, start.origin, downloads())
  const checkForUpdates = setupUpdater({ app, win, dialog, origin: start.origin, writes })
  setupNavigation(win, start, checkForUpdates, writes)
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.setAppUserModelId('com.ainiankj.framefood')
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (win?.isMinimized()) win.restore()
    win?.show()
    win?.focus()
  })
  app.on('window-all-closed', () => app.quit())
  app.whenReady().then(openWindow).catch(error => {
    dialog.showErrorBox('无法启动海报工坊', error.message)
    app.quit()
  })
}
