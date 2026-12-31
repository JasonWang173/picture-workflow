'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')

const MiB = 1024 * 1024
const fingerprintChunk = 4 * MiB // Keep in sync with web/src/namingFiles.ts.
const key = value => value.toLowerCase()
const extension = value => key(path.extname(value).slice(1))
const mimeTypes = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', jpe: 'image/jpeg', jfif: 'image/jpeg', png: 'image/png',
  apng: 'image/apng', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', avif: 'image/avif',
  heic: 'image/heic', heif: 'image/heif', hif: 'image/heif', tif: 'image/tiff', tiff: 'image/tiff',
  svg: 'image/svg+xml', ico: 'image/x-icon', jp2: 'image/jp2', jxl: 'image/jxl',
  mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v', webm: 'video/webm',
  avi: 'video/x-msvideo', mkv: 'video/x-matroska', mpeg: 'video/mpeg', mpg: 'video/mpeg',
}
// A page can narrow the picker's filter but cannot grant itself executable output types.
const media = new Set([...Object.keys(mimeTypes),
  ...'j2k dib dds pcx ppm pgm pbm psd tga dng cr2 cr3 arw nef wmv flv mpe rmvb rm ts mts m2ts 3gp 3g2 mxf ogv vob asf m2v f4v m4s'.split(' ')])
const exportsAllowed = new Set([...media, 'json', 'txt', 'csv', 'zip'])
const protectedPaths = ['SystemRoot', 'windir', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData']
  .map(name => process.env[name]).filter(Boolean).map(dir => key(path.resolve(dir)))
const conflict = '目标文件已存在，原图已保留'
const modified = '原图已被外部修改，未覆盖，请重新导入'
const errors = {
  EACCES: '权限不足，请检查文件夹的读写权限', EROFS: '存储设备只读，无法写入',
  EPERM: '文件被其他软件占用或权限不足', EBUSY: '文件被其他软件占用，请关闭后重试',
  ENOSPC: '磁盘空间不足', ENOENT: '文件或目录已移动或删除，请重新选择',
  EEXIST: conflict, ENAMETOOLONG: '文件名或路径过长', ENOTDIR: '目标路径不是文件夹',
}

function validName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 255 &&
    !/[\x00-\x1f<>:"/\\|?*]|[ .]$|\.asar$/i.test(name) &&
    !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(name)
}

function checkTarget(name, allowed = media) {
  if (!validName(name) || !allowed.has(extension(name))) throw new Error('文件名无效或文件格式不受支持')
}

function localPath(value, { allowDriveRoot = false } = {}) {
  // Reject traversal, device prefixes, alternate data streams and UNC paths before normalization.
  if (typeof value !== 'string' || !path.isAbsolute(value) ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(value))) throw new Error('请使用本机绝对路径')
  const parts = value.slice(path.parse(value).root.length).split(/[\\/]/).filter(Boolean)
  if (parts.some(name => !validName(name))) throw new Error('路径无效，禁止越界访问')
  const resolved = path.resolve(value)
  const normalized = key(resolved)
  if ((!parts.length && !allowDriveRoot) || /^(?:Windows|Program Files(?: \(x86\))?|ProgramData|\$Recycle\.Bin|System Volume Information)$/i.test(parts[0] || '') ||
      protectedPaths.some(root => normalized === root || normalized.startsWith(root + path.sep))) {
    throw new Error('禁止访问系统目录或磁盘根目录')
  }
  return resolved
}

function assertMatches(stat, { expectedSize, expectedMtimeMs }) {
  if ((expectedSize !== undefined && expectedSize !== stat.size) ||
      (expectedMtimeMs !== undefined && (!Number.isFinite(expectedMtimeMs) || Math.abs(expectedMtimeMs - stat.mtimeMs) > 2))) {
    throw new Error(modified)
  }
}

// Only renderer-supplied dates need a rounding allowance. Internal snapshots
// are full-precision stats, so even a rapid same-size edit invalidates a grant.
function assertSame(stat, original) {
  if (original.dev !== stat.dev || original.ino !== stat.ino ||
      original.size !== stat.size || original.mtimeMs !== stat.mtimeMs) throw new Error(modified)
}

const sha256 = bytes => createHash('sha256').update(bytes).digest()
// Keep temporary names short so Windows 260-char MAX_PATH and shell.trashItem
// keep working even for files inside deeply nested folders.
const tempPath = (target, kind) => path.join(path.dirname(target),
  '.' + randomUUID().slice(0, 12) + '.pw-' + kind)

async function readExact(file, bytes, position) {
  for (let offset = 0; offset < bytes.length;) {
    const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, position + offset)
    if (!bytesRead) throw new Error('文件读取不完整，请重新导入')
    offset += bytesRead
  }
}

// One bounded buffer even for multi-GB videos. Partial reads must not change chunk boundaries.
async function digest(file, size, fingerprint = false) {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(Math.min(fingerprintChunk, size))
  for (let start = 0; start < size; start += fingerprintChunk) {
    const chunk = buffer.subarray(0, Math.min(buffer.length, size - start))
    await readExact(file, chunk, start)
    hash.update(fingerprint ? sha256(chunk) : chunk)
  }
  return hash.digest('hex')
}

function createFileBridge({ trashItem, io = fs } = {}) {
  // Only native pickers / webUtils-backed drops can register inputs. Keep canonical paths
  // here rather than using a caller-supplied spelling for any filesystem operation.
  const files = new Map()
  const dirs = new Map()

  async function inspect(value, directory, stat, { resolveCanonical = false, allowDriveRoot = false } = {}) {
    const absolute = localPath(value, { allowDriveRoot: allowDriveRoot || resolveCanonical })
    stat ??= await io.lstat(absolute)
    if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) {
      throw new Error('禁止访问符号链接或无效的文件类型')
    }
    const real = localPath(await io.realpath(absolute), { allowDriveRoot })
    if (!resolveCanonical && key(real) !== key(absolute)) throw new Error('路径包含链接或已被重定向，禁止访问')
    return { absolute: real, stat }
  }

  async function source({ sourcePath, ...expected }) {
    const saved = files.get(key(localPath(sourcePath)))
    if (!saved) throw new Error('文件未授权，请重新选择原文件')
    const current = await inspect(saved.absolute, false)
    assertSame(current.stat, saved.stat)
    assertMatches(current.stat, expected)
    return current
  }

  function remember(entry) {
    files.set(key(entry.absolute), entry)
    const parent = path.dirname(entry.absolute)
    if (!dirs.has(key(parent))) dirs.set(key(parent), { absolute: parent, canOverwrite: false })
  }

  async function registerFiles(paths, { extensions = [] } = {}) {
    const filter = new Set(extensions.map(ext => key(ext).replace(/^\./, '')))
    const selected = new Map()
    const result = []
    async function visit(value, prefix, dropIndex, isDirectory, nested = false) {
      const absolute = localPath(value, { allowDriveRoot: !nested })
      const stat = isDirectory === undefined ? await io.lstat(absolute) : undefined
      if (isDirectory ?? stat.isDirectory()) {
        const dir = await inspect(absolute, true, stat, { resolveCanonical: !nested })
        const subpath = prefix + path.basename(dir.absolute) + '/'
        let entries
        try {
          entries = await io.readdir(dir.absolute, { withFileTypes: true })
        } catch (err) {
          if (nested) return
          throw err
        }
        for (const entry of entries) {
          if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory()) || !validName(entry.name)) continue
          if (entry.isFile() && !accept(entry.name)) continue
          try {
            await visit(path.join(dir.absolute, entry.name), subpath, undefined, entry.isDirectory(), true)
          } catch {
            // Skip unreadable descendants or transiently removed files instead of aborting the whole folder.
          }
        }
        return
      }
      if (!accept(absolute) || selected.has(key(absolute))) return
      const entry = await inspect(absolute, false, stat, { resolveCanonical: !nested })
      if (selected.has(key(entry.absolute))) return
      selected.set(key(entry.absolute), entry)
      const name = path.basename(entry.absolute)
      result.push({
        nativePath: entry.absolute, relativePath: prefix + name, name,
        size: entry.stat.size, lastModified: Math.trunc(entry.stat.mtimeMs),
        mimeType: mimeTypes[extension(name)] || 'application/octet-stream',
        ...(dropIndex === undefined ? {} : { dropIndex }),
      })
    }
    function accept(name) {
      const ext = extension(name)
      return media.has(ext) && (!filter.size || filter.has(ext))
    }
    for (const [i, value] of paths.entries()) await visit(value, '', i, undefined, false)
    for (const entry of selected.values()) remember(entry)
    return result
  }

  async function registerDirectory(value, options) {
    const { absolute: rootPath } = await inspect(value, true, undefined, { resolveCanonical: true })
    return { rootPath, rootName: path.basename(rootPath), files: await registerFiles([rootPath], options) }
  }

  async function registerExportDirectory(value) {
    const { absolute: dirPath } = await inspect(value, true, undefined, { resolveCanonical: true })
    dirs.set(key(dirPath), { absolute: dirPath, canOverwrite: true })
    return { dirPath, dirName: path.basename(dirPath) }
  }

  async function withFile({ absolute, stat }, fn) {
    const handle = await io.open(absolute, 'r')
    try {
      assertSame(await handle.stat(), stat)
      const result = await fn(handle)
      assertSame(await handle.stat(), stat)
      return result
    } finally {
      await handle.close()
    }
  }

  async function read(sourcePath, start, end, limit) {
    const entry = await source({ sourcePath })
    if (end === undefined) end = entry.stat.size
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 ||
        end < start || end > entry.stat.size || end - start > limit) {
      throw new Error('读取范围无效或过大，请分片读取')
    }
    return withFile(entry, async handle => {
      const bytes = new Uint8Array(end - start)
      await readExact(handle, bytes, start)
      return bytes
    })
  }

  async function fingerprintFile(req) {
    const entry = await source(req)
    return withFile(entry, handle => digest(handle, entry.stat.size, true))
  }

  async function authorizeReveal(value) {
    const id = key(localPath(value))
    const folder = dirs.get(id)
    if (folder) return (await inspect(folder.absolute, true)).absolute
    return (await source({ sourcePath: value })).absolute
  }

  async function existing(target) {
    const wanted = key(path.basename(target))
    const dir = path.dirname(target)
    const matches = (await io.readdir(dir)).filter(name => key(name) === wanted)
    if (matches.length > 1) throw new Error(conflict)
    if (matches.length) return path.join(dir, matches[0])
    // Also catch Windows short aliases that aren't returned in the directory listing.
    try {
      await io.lstat(target)
      throw new Error(conflict)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }

  async function outputTarget({ dirPath, relativePath, conflictPolicy = 'error' }) {
    const dir = dirs.get(key(localPath(dirPath, { allowDriveRoot: true })))
    if (!dir) throw new Error('目录未授权，请先选择导出目录')
    const parts = typeof relativePath === 'string' ? relativePath.split(/[\\/]/) : []
    if (!parts.length || !parts.every(validName)) throw new Error('相对路径无效，禁止越界访问')
    const name = parts.pop()
    // A single photo grants creation of sibling media only. Subfolders and
    // sidecars require an explicit export-directory selection.
    if (parts.length && !dir.canOverwrite) throw new Error('子目录未授权，请先选择导出目录')
    checkTarget(name, dir.canOverwrite ? exportsAllowed : media)
    if (!['error', 'rename', 'overwrite'].includes(conflictPolicy)) throw new Error('无效的重名处理方式')
    let parent = (await inspect(dir.absolute, true, undefined, { allowDriveRoot: !dir.canOverwrite })).absolute
    for (const part of parts) {
      const child = path.join(parent, part)
      try { await io.mkdir(child) } catch (error) { if (error.code !== 'EEXIST') throw error }
      parent = (await inspect(child, true)).absolute
    }
    const target = path.join(parent, name)
    const prior = await existing(target)
    if (!prior) return { target }
    if (conflictPolicy === 'overwrite' && dir.canOverwrite) {
      const original = await inspect(prior, false)
      return { target: original.absolute, original }
    }
    if (conflictPolicy !== 'rename') throw new Error(conflict)
    const { name: stem, ext } = path.parse(name)
    const taken = new Set((await io.readdir(parent)).map(key))
    for (let n = 1; ; n++) {
      const suffix = ' (' + n + ')' + ext
      const trimmed = stem.slice(0, Math.max(1, 255 - suffix.length)).replace(/[ .]+$/, '') || 'file'
      const next = trimmed + suffix
      checkTarget(next, exportsAllowed)
      if (!taken.has(key(next))) return { target: path.join(parent, next) }
    }
  }

  // rename() on Windows can replace an existing destination without warning.
  // Reserve new names exclusively, including on FAT/exFAT. Windows requires
  // the empty file handle to be closed before rename, so recheck its identity.
  async function moveToVacant(from, target) {
    const handle = await io.open(target, 'wx')
    let marker
    try {
      marker = await handle.stat()
    } finally {
      await handle.close()
    }
    try {
      if (marker.size !== 0) throw new Error(conflict)
      assertSame(await io.lstat(target), marker)
      await io.rename(from, target)
    } catch (error) {
      // Never remove a file another program has placed at the reserved path.
      const current = await io.lstat(target).catch(() => undefined)
      if (current && current.dev === marker.dev && current.ino === marker.ino &&
          current.size === 0 && current.mtimeMs === marker.mtimeMs) {
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await io.unlink(target)
            break
          } catch (cleanupErr) {
            if (cleanupErr.code === 'ENOENT' || attempt === 2) break
            await new Promise(resolve => setTimeout(resolve, 40))
          }
        }
      }
      throw error
    }
  }

  // The same rollback rule applies to same-name replacement and case-only renames.
  async function moveAside(original, kind, commit) {
    const backup = tempPath(original, kind)
    await io.rename(original, backup)
    try {
      await commit(backup)
      return backup
    } catch (error) {
      try {
        if (await existing(original)) throw new Error(conflict)
        await io.rename(backup, original)
      } catch {
        throw new Error('无法恢复原名，原文件已安全保留在 ' + backup)
      }
      throw error
    }
  }

  async function renameFile(req) {
    checkTarget(req.targetName)
    const { absolute, stat } = await source(req)
    const targetPath = path.join(path.dirname(absolute), req.targetName)
    if (absolute === targetPath) return { targetPath }
    const prior = await existing(targetPath)
    if (prior && prior !== absolute) throw new Error(conflict)
    if (key(absolute) === key(targetPath)) {
      await moveAside(absolute, 'case', backup => moveToVacant(backup, targetPath))
    } else {
      await moveToVacant(absolute, targetPath)
    }
    files.delete(key(absolute))
    const updated = await inspect(targetPath, false)
    if (updated.stat.size !== stat.size) throw new Error(modified)
    remember(updated)
    return { targetPath }
  }

  async function retire(entry, oldPath, trash) {
    try {
      const old = await inspect(oldPath, false)
      assertSame(old.stat, entry.stat)
      if (trash) await trashItem(oldPath)
      else await io.unlink(oldPath)
      return { trashedSource: trash }
    } catch {
      // The verified output is already committed. Reporting a failure would invite a
      // second overwrite. Keep the exact backup location available for recovery.
      return {
        trashedSource: false,
        warning: '成品已写入，旧原图未能' + (trash ? '移入回收站' : '删除') + '，请手动检查并清理 ' + oldPath,
      }
    }
  }

  function validateBytes({ bytes, sha256: hash }) {
    if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 256 * MiB) {
      throw new Error('写入内容为空或过大')
    }
    if (sha256(bytes).toString('hex') !== hash) throw new Error('写入内容 SHA-256 校验失败')
  }

  async function publish({ target, original }, req, trash) {
    const tmp = tempPath(target, 'tmp')
    const handle = await io.open(tmp, 'wx')
    let committed = false
    try {
      try {
        await handle.writeFile(req.bytes)
        await handle.sync()
      } finally {
        await handle.close()
      }
      const staged = await inspect(tmp, false)
      if (staged.stat.size !== req.bytes.length ||
          await withFile(staged, file => digest(file, staged.stat.size)) !== req.sha256) {
        throw new Error('临时文件大小或 SHA-256 校验失败，未覆盖原图')
      }
      const prior = await existing(target)
      if (prior && prior !== original?.absolute) throw new Error(conflict)
      let oldPath = original?.absolute
      let oldEntry = original
      if (original) {
        const current = await inspect(oldPath, false)
        assertSame(current.stat, original.stat)
      }
      if (oldPath && key(target) === key(oldPath)) {
        oldPath = await moveAside(oldPath, 'old', async backup => {
          const movedOld = await inspect(backup, false)
          if (movedOld.stat.size !== original.stat.size || movedOld.stat.mtimeMs !== original.stat.mtimeMs) {
            throw new Error(modified)
          }
          oldEntry = movedOld
          await moveToVacant(tmp, target)
        })
      } else {
        await moveToVacant(tmp, target)
      }
      committed = true
      if (original) files.delete(key(original.absolute))
      const published = await inspect(target, false)
      if (published.stat.size === staged.stat.size) remember(published)
      else remember({ absolute: target, stat: staged.stat })
      const retired = oldEntry ? await retire(oldEntry, oldPath, trash) : {}
      return { targetPath: target, ...retired }
    } finally {
      if (!committed) await io.unlink(tmp).catch(error => { if (error.code !== 'ENOENT') throw error })
    }
  }

  async function overwriteFile(req) {
    const original = await source(req)
    checkTarget(req.targetName)
    validateBytes(req)
    const target = path.join(path.dirname(original.absolute), req.targetName)
    const prior = await existing(target)
    if (prior && prior !== original.absolute) throw new Error(conflict)
    return publish({ target, original }, req, req.trashOriginal !== false)
  }

  async function writeFileToDirectory(req) {
    validateBytes(req)
    return publish(await outputTarget(req), req, req.trashExisting !== false)
  }

  async function copyFileToDirectory(req) {
    const original = await source(req)
    const { target } = await outputTarget({ ...req, conflictPolicy: 'error' })
    const tmp = tempPath(target, 'tmp')
    let committed = false
    let createdTmp = false
    try {
      await io.copyFile(original.absolute, tmp, fs.constants.COPYFILE_EXCL)
      createdTmp = true
      await io.chmod(tmp, 0o666).catch(() => {})
      const staged = await inspect(tmp, false)
      if (staged.stat.size !== original.stat.size) throw new Error('导出文件大小不一致')
      if (req.verify) {
        const hash = entry => withFile(entry, file => digest(file, entry.stat.size))
        if (await hash(original) !== await hash(staged)) throw new Error('导出文件内容不一致')
      }
      await source(req)
      if (await existing(target)) throw new Error(conflict)
      await moveToVacant(tmp, target)
      committed = true
      const copied = await inspect(target, false)
      if (copied.stat.size === staged.stat.size) remember(copied)
      else remember({ absolute: target, stat: staged.stat })
      return { targetPath: target }
    } catch (error) {
      if (error.code !== 'EEXIST') createdTmp = true
      throw error
    } finally {
      if (!committed && createdTmp) {
        await io.chmod(tmp, 0o666).catch(() => {})
        await io.unlink(tmp).catch(error => { if (error.code !== 'ENOENT') throw error })
      }
    }
  }

  // Keep operations from multiple IPC calls ordered. Never leave the queue rejected
  // after a failed write, and never interleave a read with a two-step replacement.
  let pending = Promise.resolve()
  function serialize(fn) {
    return (...args) => {
      const task = pending.then(() => fn(...args))
      // Don't retain the previous read's bytes while the user is idle.
      pending = task.then(() => {}, () => {})
      return task.catch(error => {
        if (errors[error.code]) throw new Error(errors[error.code], { cause: error })
        throw error
      })
    }
  }

  return {
    registerFiles: serialize(registerFiles),
    registerDirectory: serialize(registerDirectory),
    registerExportDirectory: serialize(registerExportDirectory),
    readAuthorizedFile: serialize(value => read(value, 0, undefined, 256 * MiB)),
    readFileSlice: serialize((value, start, end) => read(value, start, end, 8 * MiB)),
    fingerprintFile: serialize(fingerprintFile),
    overwriteFile: serialize(overwriteFile),
    renameFile: serialize(renameFile),
    writeFileToDirectory: serialize(writeFileToDirectory),
    copyFileToDirectory: serialize(copyFileToDirectory),
    authorizeReveal: serialize(authorizeReveal),
    clearGrants: serialize(() => { files.clear(); dirs.clear() }),
  }
}

module.exports = { createFileBridge }
