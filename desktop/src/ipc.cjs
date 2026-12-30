'use strict'
const { dialog, ipcMain, shell } = require('electron')
const { createFileBridge } = require('./fileBridge.cjs')
const { trustedSender } = require('./policy.cjs')

function registerBridge(win, origin, preferences) {
  const files = createFileBridge({ trashItem: path => shell.trashItem(path) })
  const contents = win.webContents
  async function pick(kind, options = {}) {
    const folder = kind !== 'files'
    const exporting = kind === 'export'
    const properties = folder ? ['openDirectory'] : options.multiple === false ? ['openFile'] : ['openFile', 'multiSelections']
    const extensions = (options.extensions ?? []).map(ext => ext.replace(/^\./, '')).filter(ext => /^[0-9a-z]{1,12}$/i.test(ext))
    // A remote page can suggest a previously granted location, never an arbitrary network path.
    let defaultPath = preferences.getDirectory()
    if (exporting && options.defaultPath) {
      defaultPath = await files.authorizeReveal(options.defaultPath).catch(() => defaultPath)
    }
    const result = await dialog.showOpenDialog(win, {
      title: options.title || (exporting ? '选择导出目录' : folder ? '选择素材文件夹' : '选择本机素材'),
      properties,
      ...(!folder && extensions.length && { filters: [{ name: '支持的素材', extensions }] }),
      ...(exporting && { defaultPath }),
    })
    if (result.canceled || !result.filePaths.length) return null
    if (exporting) {
      const directory = await files.registerExportDirectory(result.filePaths[0])
      preferences.saveDirectory(directory.dirPath)
      return directory
    }
    if (folder) return files.registerDirectory(result.filePaths[0], { extensions })
    return files.registerFiles(result.filePaths, { extensions })
  }

  // Deliberately omit all internal registration primitives from the public API.
  const methods = {
    pickFiles: options => pick('files', options),
    pickDirectory: options => pick('folder', options),
    pickExportDirectory: options => pick('export', options),
    resolveDroppedFiles: files.registerFiles,
    readAuthorizedFile: files.readAuthorizedFile,
    readFileSlice: files.readFileSlice,
    fingerprintFile: files.fingerprintFile,
    overwriteFile: files.overwriteFile,
    renameFile: files.renameFile,
    writeFileToDirectory: files.writeFileToDirectory,
    copyFileToDirectory: files.copyFileToDirectory,
    showItemInFolder: async target => shell.showItemInFolder(await files.authorizeReveal(target)),
    clearGrants: () => files.clearGrants(),
  }

  // Let a two-step rename or replacement finish even if the window closes mid-write.
  const mutations = new Set(['overwriteFile', 'renameFile', 'writeFileToDirectory', 'copyFileToDirectory'])
  let pending = 0, closing = false, installing = false
  for (const [name, method] of Object.entries(methods)) {
    ipcMain.handle('framefood:' + name, async (event, ...args) => {
      if (installing || closing || !trustedSender(event, contents, origin)) return { error: '当前窗口无法使用本机文件' }
      if (mutations.has(name)) pending++
      try {
        return { value: await method(...args) }
      } catch (error) {
        return { error: error.message || '本机文件操作失败' }
      } finally {
        if (mutations.has(name)) pending--
        if (closing && pending === 0 && !win.isDestroyed()) win.close()
      }
    })
  }
  win.on('close', event => {
    if (pending) {
      closing = true
      event.preventDefault()
    }
  })
  win.on('closed', () => {
    for (const name of Object.keys(methods)) ipcMain.removeHandler('framefood:' + name)
  })
  return {
    hasPendingMutations: () => pending > 0,
    isClosingOrInstalling: () => installing || closing,
    clearGrants: () => files.clearGrants().catch(() => {}),
    // Prevent an IPC call from starting between quitAndInstall and Electron's close event.
    setInstalling: value => { installing = value },
  }
}

module.exports = { registerBridge }
