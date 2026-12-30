import { apiFetch } from './authEvents'
import {
  desktopFile, desktopOverwrite, desktopWrite, pickDesktopFiles, resolveDesktopDrop, type DesktopPickedFile,
} from './desktopBridge'

const formats = 'jpg jpeg jpe jfif png apng gif webp avif bmp dib ico tif tiff heic heif hif jp2 j2k ppm pgm pbm pcx tga dds psd'.split(' ')
const originals = new WeakMap<File, DesktopPickedFile & { lazy: boolean }>()
export const conversionPath = (file: File) => originals.get(file)?.nativePath

export async function desktopPhotos(folder: boolean, dropped?: File[]) {
  const picked = dropped ? await resolveDesktopDrop(dropped, formats) : await pickDesktopFiles(folder, formats)
  if (!picked) return null
  return Promise.all(picked.map(async meta => {
    const file = await desktopFile(meta, dropped, true)
    originals.set(file, { ...meta, lazy: meta.dropIndex === undefined || dropped?.[meta.dropIndex] !== file })
    return file
  }))
}

// Only the active upload group (or a visible thumbnail) needs image bytes.
export async function loadPhoto(file: File) {
  const meta = originals.get(file)
  return meta?.lazy ? desktopFile(meta) : file
}

type Output = {
  id: string; name: string; input_name: string; input_bytes?: number
  width: number; height: number; display_width?: number; display_height?: number; bytes: number; url: string
}
export type PhotoTarget = { image: Output; original: File; sourcePath: string; targetName: string }
export type PhotoMode = 'replace' | 'save'

// The server encodes the 1-based upload index as the ID. Missing / failed
// conversions leave gaps. Never infer the mapping from result order or names.
export function photoTargets(images: Output[], uploaded: File[], jobId: string): PhotoTarget[] {
  const targets: PhotoTarget[] = []
  const seen = new Set<string>()
  for (const image of images) {
    if (!/^\d{9}$/.test(image.id) || image.url !== '/api/converter/' + jobId + '/images/' + image.id) continue
    const file = uploaded[Number(image.id) - 1]
    const extension = image.name.match(/\.(jpg|png|webp)$/i)?.[0]
    if (!file || !extension || file.name !== image.input_name ||
        (image.input_bytes !== undefined && image.input_bytes !== file.size)) continue
    const sourcePath = conversionPath(file)
    if (!sourcePath || seen.has(sourcePath.toLowerCase())) continue
    seen.add(sourcePath.toLowerCase())
    const sameFormat = file.name.toLowerCase().endsWith(extension.toLowerCase()) ||
      (extension.toLowerCase() === '.jpg' && /\.(jpe?g|jfif)$/i.test(file.name))
    const targetName = sameFormat ? file.name : file.name.replace(/\.[^.]+$/, '') + extension
    targets.push({ image, original: file, sourcePath, targetName })
  }
  return targets
}

export async function writePhoto(target: PhotoTarget, mode: PhotoMode) {
  const { image, original, sourcePath, targetName } = target
  const response = await apiFetch(image.url, { signal: AbortSignal.timeout(120_000), redirect: 'error' })
  if (!response.ok) throw new Error('无法下载转换结果，请稍后重试')
  const blob = await response.blob()
  if (!blob.size || blob.size !== image.bytes) throw new Error('成品大小不符，未写入')
  const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' })
  try {
    const expectedWidth = image.display_width ?? image.width
    const expectedHeight = image.display_height ?? image.height
    const matchesDisplay = bitmap.width === expectedWidth && bitmap.height === expectedHeight
    const matchesRaw = bitmap.width === image.width && bitmap.height === image.height
    if (!matchesDisplay && !(image.display_width === undefined && matchesRaw)) {
      throw new Error('成品尺寸不符，未写入')
    }
  } finally { bitmap.close() }

  if (mode === 'replace') return desktopOverwrite(sourcePath, original, targetName, blob)
  const sep = Math.max(sourcePath.lastIndexOf('\\'), sourcePath.lastIndexOf('/'))
  const rawDir = sourcePath.slice(0, sep)
  const dirPath = /^[a-z]:$/i.test(rawDir) ? rawDir + '\\' : rawDir
  return { ...await desktopWrite(dirPath, targetName, blob, 'rename'), warning: undefined }
}
