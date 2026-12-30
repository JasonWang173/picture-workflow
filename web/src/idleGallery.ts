import { apiFetch } from './authEvents'
export type GalleryOrientation = 'landscape' | 'portrait'
export type GalleryImage = { id: string; name: string; url: string; thumb_url: string; expires_at: number; width?: number | null; height?: number | null; orientation?: GalleryOrientation | null }
export type GalleryPage = { day: string | null; today: string; version: string; sync_version?: string; total: number; source_total?: number; template_total?: number; next_offset: number | null; refresh_at: string; items: GalleryImage[]; orientations?: { landscape: number; portrait: number; unknown: number } }
export type GalleryTile = GalleryImage & { src: string; key: number; width: number; height: number }
export const GALLERY_BATCH_MS = 24000
export function galleryOrientations(page: GalleryPage): GalleryOrientation[] {
  return (['landscape', 'portrait'] as const).filter(value => (page.orientations?.[value] || 0) > 0)
}
/** Fit the entire source inside a slot matching this batch's orientation. */
export function galleryPhotoSize(width: number, height: number, orientation: GalleryOrientation = 'landscape') {
  const ratio = width > 0 && height > 0 ? width / height : 1
  const slotRatio = orientation === 'portrait' ? 1080 / 1920 : 1280 / 720
  return ratio > slotRatio
    ? { width: '100%', height: `${slotRatio / ratio * 100}%` }
    : { width: `${ratio / slotRatio * 100}%`, height: '100%' }
}
export function galleryLayout(width: number, height: number, orientation: GalleryOrientation = 'landscape') {
  let columns = orientation === 'portrait'
    ? width >= 1080 ? 6 : width >= 760 ? 5 : width >= 520 ? 4 : width >= 380 ? 3 : 2
    : width >= 1080 ? 5 : width >= 760 ? 4 : width >= 520 ? 3 : 2
  const gap = width < 520 ? 10 : 16
  const planeHeight = Math.max(360, height) * 1.08
  // Reserve the side margins needed by perspective and hover lift, including
  // tall desktop panels. Complete photos must not be cut off at either side.
  const maxDepth = planeHeight / 2 * Math.sin(19 * Math.PI / 180) - 120 + 32
  const planeWidth = Math.max(240, width) * .9 * Math.min(1, (1200 - maxDepth) / 1200)
  const ratio = orientation === 'portrait' ? 1080 / 1920 : 1280 / 720
  const slotHeight = () => (planeWidth - gap * (columns - 1)) / columns / ratio
  const rowCount = () => Math.ceil(planeHeight / (slotHeight() + gap)) + 2
  while (columns > 2 && (rowCount() > 24 || rowCount() * columns > 96)) columns--
  const tileHeight = slotHeight()
  // Only the viewport and two offscreen rows, regardless of archive size.
  const slots = Math.min(24, rowCount())
  return { columns, gap, tileHeight, planeWidth, planeHeight, slots }
}
const CACHE_KEY = 'frame-food:idle-gallery:v1'

export function clearCachedGallery(): void {
  try { localStorage.removeItem(CACHE_KEY) } catch { /* Storage may be disabled. */ }
}

export function validGalleryPage(value: GalleryPage, now = Date.now()): GalleryPage {
  if (!value || !Array.isArray(value.items) || !Number.isFinite(value.total) || typeof value.version !== 'string') throw new Error('Invalid gallery')
  return { ...value, items: value.items.filter(item => /^[a-f0-9]{32}$/.test(item.id) && item.expires_at > now
    && item.url === `/api/idle-gallery/${item.id}/image` && item.thumb_url === `/api/idle-gallery/${item.id}/preview`) }
}

export function cachedGallery(): GalleryPage | null {
  try {
    const page = validGalleryPage(JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'))
    // Re-evaluate the chosen day at midnight; stale pictures never represent a new day.
    return Date.parse(page.refresh_at) > Date.now() && page.items.length ? page : null
  } catch { return null }
}

async function requestContent<T>(url: string, signal: AbortSignal, read: (response: Response) => Promise<T>, timeout = 15000): Promise<T> {
  signal.throwIfAborted()
  const controller = new AbortController()
  const stop = () => controller.abort()
  signal.addEventListener('abort', stop, { once: true })
  const timer = setTimeout(stop, timeout)
  try {
    const response = await apiFetch(url, { signal: controller.signal })
    if (!response.ok) throw new Error('Gallery warming')
    return await read(response)
  } finally { clearTimeout(timer); signal.removeEventListener('abort', stop) }
}

export async function fetchGallery(signal: AbortSignal, offset = 0, orientation?: GalleryOrientation): Promise<GalleryPage> {
  const filter = orientation ? `&orientation=${orientation}` : ''
  const page = validGalleryPage(await requestContent<GalleryPage>(`/api/idle-gallery?offset=${offset}&limit=36${filter}`, signal, response => response.json()))
  if (!offset && !orientation) {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(page)) } catch { /* Storage may be disabled. */ }
  }
  return page
}

export async function refreshGallery(previous: GalleryPage | null, signal: AbortSignal): Promise<GalleryPage> {
  const latest = await requestContent<{ version: string; refresh_at: string }>('/api/idle-gallery/version', signal, response => response.json(), 8000)
  if (typeof latest.version !== 'string' || !/^[a-f0-9]{16}$/.test(latest.version)) throw new Error('Invalid gallery version')
  if (previous?.sync_version === latest.version && Date.parse(previous.refresh_at) > Date.now()
      && previous.items.every(item => item.expires_at > Date.now())) return previous
  return fetchGallery(signal)
}

export function galleryReminder(page: Pick<GalleryPage, 'day' | 'today'>) {
  if (!page.day) return '今天的好作品，从这里开始。'
  const yesterday = new Date(`${page.today}T00:00:00+08:00`)
  yesterday.setTime(yesterday.getTime() - 86400000)
  const day = new Date(yesterday.getTime() + 8 * 3600000).toISOString().slice(0, 10)
  return page.day === day ? '昨天做过啦，别做重咯！' : `${page.day} 做过啦，别做重咯！`
}

/** One metadata page and only live tile blobs, independent of the day's total size. */
export class GalleryFeed {
  private page: GalleryPage
  private index = 0
  private serial: Promise<unknown> = Promise.resolve()
  private key = 0
  private urls = new Set<string>()
  private closed = false
  private warm: { item: GalleryImage; blob: Blob }[] = []
  private warmIndex = 0
  private retryAt = 0
  private retries = 0
  constructor(page: GalleryPage, private orientation?: GalleryOrientation) {
    // A filtered stream starts with its own server page, never the mixed page.
    this.page = orientation ? { ...page, items: [], next_offset: 0 } : page
  }
  next(signal: AbortSignal): Promise<GalleryTile> {
    const run = this.serial.catch(() => {}).then(async () => {
      signal.throwIfAborted()
      if (this.closed) throw new DOMException('Stopped', 'AbortError')
      let picture: { item: GalleryImage; blob: Blob } | undefined
      let fetched = false
      if (Date.now() >= this.retryAt) {
        try {
          if (this.index >= this.page.items.length) {
            const page = await fetchGallery(signal, this.page.next_offset ?? 0, this.orientation)
            if (page.version !== this.page.version) throw new Error('Gallery changed')
            this.page = page
            this.index = 0
          }
          const item = this.page.items[this.index]
          if (!item || item.expires_at <= Date.now()) throw new Error('No current pictures')
          const blob = await requestContent(item.thumb_url, signal, response => response.blob(), this.warm.length ? 1800 : 15000)
          picture = { item, blob }
          fetched = true
          this.index++
          this.retries = 0
        } catch (error) {
          signal.throwIfAborted()
          this.retryAt = Date.now() + 3000
          // Never let one missing OSS file stall the entire day's rotation.
          if (++this.retries >= 3) { this.index++; this.retries = 0 }
          if (!this.warm.length) throw error
        }
      }
      if (!picture) {
        this.warm = this.warm.filter(value => value.item.expires_at > Date.now())
        picture = this.warm[this.warmIndex++ % this.warm.length]
      }
      if (!picture) throw new Error('No current pictures')
      const { item, blob } = picture
      signal.throwIfAborted()
      const src = URL.createObjectURL(blob)
      this.urls.add(src)
      try {
        const image = new Image()
        image.src = src
        await image.decode()
        signal.throwIfAborted()
        if (this.closed) throw new DOMException('Stopped', 'AbortError')
        if (item.expires_at <= Date.now()) throw new Error('Gallery image expired')
        // A near-square portrait can round to a square 960px preview. Use the
        // server's measured original proportions only for that ambiguous case.
        const originalOrientation = item.width && item.height ? (item.width >= item.height ? 'landscape' : 'portrait') : item.orientation
        const actualOrientation = image.naturalWidth === image.naturalHeight && originalOrientation
          ? originalOrientation : image.naturalWidth >= image.naturalHeight ? 'landscape' : 'portrait'
        if (this.orientation && actualOrientation !== this.orientation) {
          this.warm = this.warm.filter(value => value.item.id !== item.id)
          throw new Error('Gallery orientation changed')
        }
        // A successful HTTP response may still contain a damaged image. Only
        // decoded, nonexpired photos may be reused when the network is slow.
        if (fetched) {
          this.warm.push(picture)
          if (this.warm.length > 12) this.warm.shift()
        }
        return { ...item, src, key: this.key++, width: image.naturalWidth, height: image.naturalHeight }
      } catch (error) { this.release(src); throw error }
    })
    this.serial = run
    return run
  }
  release(src: string) { if (this.urls.delete(src)) URL.revokeObjectURL(src) }
  open() { this.closed = false }
  close() { this.closed = true; for (const src of this.urls) URL.revokeObjectURL(src); this.urls.clear(); this.warm = [] }
}

export function advanceGalleryTiles(tiles: GalleryTile[], next: GalleryTile, down: boolean) {
  return down ? [next, ...tiles.slice(0, -1)] : [...tiles.slice(1), next]
}

export function rotateGalleryTiles(tiles: GalleryTile[], down: boolean) {
  if (tiles.length < 2) return tiles
  return down ? [tiles[tiles.length - 1], ...tiles.slice(0, -1)] : [...tiles.slice(1), tiles[0]]
}
