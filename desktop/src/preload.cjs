'use strict'
const { contextBridge, ipcRenderer, webUtils } = require('electron')

const argument = key => process.argv.findLast(arg => arg.startsWith(key + '='))?.slice(key.length + 1)
if (process.isMainFrame && location.origin === argument('--framefood-origin')) {
  const invoke = async (name, ...args) => {
    const response = await ipcRenderer.invoke('framefood:' + name, ...args)
    if (response.error) throw new Error(response.error)
    return response.value
  }

  // Only paths observed by the isolated world during a real OS drop can be granted.
  // Calling the public method with a path string or a synthetic File grants nothing.
  let dropped = new Set()
  window.addEventListener('drop', event => {
    if (!event.isTrusted) return
    const rawFiles = event.dataTransfer?.files?.length
      ? Array.from(event.dataTransfer.files)
      : Array.from(event.dataTransfer?.items ?? [])
        .filter(item => item.kind === 'file')
        .map(item => item.getAsFile())
        .filter(Boolean)
    const paths = new Set(rawFiles.map(file => webUtils.getPathForFile(file)).filter(Boolean))
    dropped = paths
    setTimeout(() => paths.clear(), 0)
  }, true)

  contextBridge.exposeInMainWorld('pictureWorkflowDesktop', {
    isDesktop: true,
    bridgeVersion: 1,
    appVersion: argument('--framefood-version'),
    platform: process.platform,
    pickFiles: options => invoke('pickFiles', options),
    pickDirectory: options => invoke('pickDirectory', options),
    pickExportDirectory: options => invoke('pickExportDirectory', options),
    resolveDroppedFiles: async (files, options) => {
      if (!Array.isArray(files)) throw new Error('无效的拖入内容')
      const paths = Array.from(files, file => webUtils.getPathForFile(file))
      if (paths.some(path => !dropped.has(path))) throw new Error('请从资源管理器拖入本机文件或文件夹')
      return invoke('resolveDroppedFiles', paths, options)
    },
    readAuthorizedFile: path => invoke('readAuthorizedFile', path),
    readFileSlice: (path, start, end) => invoke('readFileSlice', path, start, end),
    fingerprintFile: request => invoke('fingerprintFile', request),
    overwriteFile: request => invoke('overwriteFile', request),
    renameFile: request => invoke('renameFile', request),
    writeFileToDirectory: request => invoke('writeFileToDirectory', request),
    copyFileToDirectory: request => invoke('copyFileToDirectory', request),
    showItemInFolder: path => invoke('showItemInFolder', path),
    clearGrants: () => invoke('clearGrants'),
  })
}
