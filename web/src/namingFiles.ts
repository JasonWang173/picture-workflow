import type { Source } from './naming'
import { getDesktopBridge } from './desktopBridge'

// The digest of fixed-size chunk digests is an internal identity, not a standard
// file checksum. Web Crypto runs asynchronously and only one chunk is read at a time.
const chunkSize = 4 * 1024 * 1024
const fingerprints = new WeakMap<File, string>()

export async function fingerprint(file: File, nativePath?: string): Promise<string> {
  const cached = fingerprints.get(file)
  if (cached) return cached
  // The main process uses the same chunk digest, keeping large videos off IPC.
  const bridge = getDesktopBridge()
  if (nativePath && bridge?.fingerprintFile) {
    const key = await bridge.fingerprintFile({
      sourcePath: nativePath, expectedSize: file.size, expectedMtimeMs: file.lastModified,
    })
    fingerprints.set(file, key)
    return key
  }
  const hashes = new Uint8Array(32 * Math.ceil(file.size / chunkSize))
  for (let start = 0, i = 0; start < file.size; start += chunkSize, i++) {
    const end = Math.min(start + chunkSize, file.size)
    const chunk = await file.slice(start, end).arrayBuffer()
    if (chunk.byteLength !== end - start) throw new Error('文件读取不完整')
    hashes.set(new Uint8Array(await crypto.subtle.digest('SHA-256', chunk)), i * 32)
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', hashes))
  const key = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
  fingerprints.set(file, key)
  return key
}

// A cached fingerprint cannot tell us whether a file is still on disk.
export async function readableFile(source: Source): Promise<File> {
  const file = source.file
  if (!file || file.size !== source.size || file.name !== source.name ||
      file.lastModified !== source.modified || (await file.slice(-1).arrayBuffer()).byteLength !== 1)
    throw new Error('原文件已移动、删除或更改')
  return file
}

export async function sameBytes(original: Blob, copy: Blob) {
  if (original.size !== copy.size) return false
  for (let start = 0; start < original.size; start += chunkSize) {
    const end = Math.min(start + chunkSize, original.size)
    const [a, b] = await Promise.all([original, copy].map(blob => blob.slice(start, end).arrayBuffer()))
    if (a.byteLength !== end - start || b.byteLength !== a.byteLength) return false
    const left = new Uint8Array(a), right = new Uint8Array(b)
    for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false
  }
  return true
}
