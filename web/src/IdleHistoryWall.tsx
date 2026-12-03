import { type CSSProperties, type PointerEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { advanceGalleryTiles, rotateGalleryTiles, cachedGallery, fetchGallery, GalleryFeed, galleryLayout, galleryPhotoSize, galleryReminder, galleryOrientations, GALLERY_BATCH_MS, type GalleryOrientation, type GalleryPage, type GalleryTile, type GalleryImage } from './idleGallery'

function WallColumn({ feed, index, slots, active, loading, orientation, onReady, onPreview }: { feed: GalleryFeed; index: number; slots: number; active: boolean; loading: boolean; orientation: GalleryOrientation; onReady: (index: number, ready: boolean) => void; onPreview: (image: GalleryImage) => void }) {
  const down = index % 2 === 1
  const [tiles, setTiles] = useState<GalleryTile[]>([])
  const [pointerHovered, setPointerHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const hovered = pointerHovered || focused
  const track = useRef<HTMLDivElement>(null)
  const animation = useRef<Animation | null>(null)
  const controller = useRef<AbortController | null>(null)
  const ready = useRef<GalleryTile | null>(null)
  const current = useRef(tiles)
  current.current = tiles
  const playing = useRef(active && !hovered)
  playing.current = active && !hovered
  useEffect(() => { onReady(index, tiles.length >= slots) }, [onReady, index, tiles.length, slots])

  useEffect(() => () => {
    current.current.forEach(tile => feed.release(tile.src))
    if (ready.current) feed.release(ready.current.src)
  }, [feed])

  useEffect(() => {
    if (current.current.length > slots) {
      current.current.slice(slots).forEach(tile => feed.release(tile.src))
      setTiles(current.current.slice(0, slots))
    }
  }, [slots, feed])

  // Blobs already on screen must also obey retention when the catalog is
  // unreachable. Clearing these rows lets the feed replace them with live work.
  useEffect(() => {
    const discardExpired = () => {
      const now = Date.now()
      const expired = current.current.filter(tile => tile.expires_at <= now)
      if (expired.length) {
        expired.forEach(tile => feed.release(tile.src))
        setTiles(previous => previous.filter(tile => tile.expires_at > now))
      }
      if (ready.current && ready.current.expires_at <= now) {
        feed.release(ready.current.src)
        ready.current = null
      }
    }
    // A background tab may throttle timers. Recheck before resuming its wall.
    discardExpired()
    const expires = Math.min(...tiles.filter(tile => tile.expires_at > Date.now()).map(tile => tile.expires_at))
    if (!Number.isFinite(expires)) return
    const timer = setTimeout(discardExpired, Math.max(0, Math.min(2_147_483_647, expires - Date.now() + 1)))
    return () => clearTimeout(timer)
  }, [tiles, feed, active])

  // Bounded viewport rows plus one prepared successor per column.
  useEffect(() => {
    if (!loading) return
    const abort = new AbortController()
    controller.current = abort
    let timer: ReturnType<typeof setTimeout>
    async function fill() {
      try {
        if (current.current.length < slots) {
          const tile = await feed.next(abort.signal)
          if (abort.signal.aborted) { feed.release(tile.src); return }
          setTiles(previous => [...previous, tile])
          return
        }
        if (!ready.current) {
          const tile = await feed.next(abort.signal)
          if (abort.signal.aborted) { feed.release(tile.src); return }
          ready.current = tile
        }
      } catch { /* A cold cache or deleted record is retried without a broken card. */ }
      if (!abort.signal.aborted) timer = setTimeout(fill, 2500)
    }
    void fill()
    return () => { abort.abort(); clearTimeout(timer) }
    // Rotating existing tiles must not abort an in-flight slow preview request.
  }, [loading, feed, tiles.length, slots])

  useLayoutEffect(() => {
    const element = track.current
    if (!element || tiles.length < slots) return
    let resize: ResizeObserver
    let previousStep = 0
    let finishing = false
    let retry: ReturnType<typeof setTimeout>
    const recycle = () => {
      if (!playing.current || !controller.current || controller.current.signal.aborted) {
        retry = setTimeout(recycle, 250)
        return
      }
      if (ready.current && ready.current.expires_at <= Date.now()) {
        feed.release(ready.current.src)
        ready.current = null
      }
      if (!ready.current) {
        // Keep the wall moving from already decoded photos while the next
        // source loads. Reuse their keys/blobs; none of these URLs is released.
        flushSync(() => setTiles(previous => rotateGalleryTiles(previous, down)))
        return
      }
      const next = ready.current
      ready.current = null
      const removed = down ? tiles[tiles.length - 1] : tiles[0]
      flushSync(() => setTiles(previous => advanceGalleryTiles(previous, next, down)))
      feed.release(removed.src)
    }
    const start = () => {
      const first = element.children[0] as HTMLElement
      const second = element.children[1] as HTMLElement
      const step = second.offsetTop - first.offsetTop
      if (!step || step === previousStep || finishing) return
      previousStep = step
      const fraction = Number(animation.current?.effect?.getComputedTiming().progress) || 0
      animation.current?.cancel()
      const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
      const variation = 1 + .45 * (((index * .6180339887 + .35) % 1) * 2 - 1)
      const duration = step / (reduced ? 6 : 42 * variation) * 1000
      const move = element.animate([
        { transform: `translate3d(0, ${down ? -step : 0}px, 0)` },
        { transform: `translate3d(0, ${down ? 0 : -step}px, 0)` },
      ], { duration, easing: 'linear', fill: 'forwards' })
      animation.current = move
      move.currentTime = fraction * duration
      // ResizeObserver outlives the render that created it. Read the current
      // pause state, including after a picker/modal or visibility change.
      if (!playing.current) move.pause()
      move.onfinish = () => { finishing = true; recycle() }
    }
    start()
    resize = new ResizeObserver(start)
    resize.observe(element)
    return () => { resize.disconnect(); clearTimeout(retry); if (animation.current) { animation.current.onfinish = null; animation.current.cancel(); animation.current = null } }
    // Pause without recreating the animation or losing its fractional position.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tiles, feed, down, index, slots])
  useEffect(() => {
    const move = animation.current
    if (move && move.playState !== 'finished') { if (active && !hovered) move.play(); else move.pause() }
  }, [active, hovered, tiles])

  return <div className="history-wall-column" style={{ '--wall-stagger': -((index * .37) % 1) } as CSSProperties}
    onFocusCapture={event => setFocused((event.target as HTMLElement).matches('.history-wall-tile:focus-visible'))}
    onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false) }}>
    <div className="history-wall-track" ref={track}>
      {tiles.map(tile => <button key={tile.key} className="history-wall-tile" type="button" onClick={() => onPreview(tile)} aria-label={`放大查看 ${tile.name}`}
        onPointerEnter={event => { if (event.pointerType !== 'touch') setPointerHovered(true) }} onPointerLeave={() => setPointerHovered(false)}>
        <span className="history-wall-photo" style={galleryPhotoSize(tile.width, tile.height, orientation)}><img src={tile.src} alt={tile.name} decoding="async" draggable="false" /></span>
      </button>)}
    </div>
  </div>
}

function WallScene({ page, active, shown, orientation, size, onReady, onPreview }: { page: GalleryPage; active: boolean; shown: boolean; orientation: GalleryOrientation; size: { width: number; height: number }; onReady: (orientation: GalleryOrientation, ready: boolean) => void; onPreview: (image: GalleryImage) => void }) {
  const [feed] = useState(() => new GalleryFeed(page, orientation))
  const [columnsReady, setColumnsReady] = useState<Record<number, boolean>>({})
  const layout = galleryLayout(size.width, size.height, orientation)
  const ready = Array.from({ length: layout.columns }, (_, index) => columnsReady[index]).every(Boolean)
  const columnReady = useCallback((index: number, value: boolean) => {
    setColumnsReady(previous => previous[index] === value ? previous : { ...previous, [index]: value })
  }, [])
  useEffect(() => { feed.open(); return () => feed.close() }, [feed])
  useEffect(() => { onReady(orientation, ready) }, [onReady, orientation, ready])
  return <div className={`history-wall-plane history-wall-scene${shown ? ' is-shown' : ''}`} data-orientation={orientation} aria-hidden={!shown} inert={!shown} style={{ '--history-tile-height': `${layout.tileHeight}px`, '--wall-gap': `${layout.gap}px`, '--wall-plane-width': `${layout.planeWidth}px`, '--wall-plane-height': `${layout.planeHeight}px` } as CSSProperties}>
    {Array.from({ length: layout.columns }, (_, index) => <WallColumn key={index} feed={feed} index={index} slots={layout.slots} active={active && shown} loading={active} orientation={orientation} onReady={columnReady} onPreview={onPreview} />)}
  </div>
}

function WallPictures({ page, active, interacting, size, onOrientation, onPreview }: { page: GalleryPage; active: boolean; interacting: boolean; size: { width: number; height: number }; onOrientation: (orientation: GalleryOrientation) => void; onPreview: (image: GalleryImage) => void }) {
  const available = galleryOrientations(page)
  const [chosen, setChosen] = useState<GalleryOrientation>(available[0] || 'landscape')
  const current = available.includes(chosen) ? chosen : available[0]
  const [ready, setReady] = useState<Partial<Record<GalleryOrientation, boolean>>>({})
  const remaining = useRef(GALLERY_BATCH_MS)
  const firstReady = useRef(false)
  const sceneReady = useCallback((orientation: GalleryOrientation, value: boolean) => {
    setReady(previous => previous[orientation] === value ? previous : { ...previous, [orientation]: value })
  }, [])
  const next = available.find(value => value !== current)
  useEffect(() => {
    if (current && ready[current]) firstReady.current = true
    // A cold landscape cache must not hide an already prepared portrait batch.
    if (active && !interacting && !firstReady.current && next && ready[next]) {
      const timer = setTimeout(() => {
        remaining.current = GALLERY_BATCH_MS
        setChosen(next)
      }, 1500)
      return () => clearTimeout(timer)
    }
  }, [active, interacting, current, next, ready])
  useEffect(() => { if (current) onOrientation(current) }, [current, onOrientation])
  useEffect(() => {
    if (!active || interacting || !current || !next || !ready[current] || !ready[next]) return
    const started = performance.now()
    let switched = false
    const timer = setTimeout(() => {
      switched = true
      remaining.current = GALLERY_BATCH_MS
      setChosen(next)
    }, remaining.current)
    return () => {
      clearTimeout(timer)
      if (!switched) remaining.current = Math.max(0, remaining.current - (performance.now() - started))
    }
  }, [active, interacting, current, next, ready])
  return <>{available.map(orientation => <WallScene key={orientation} page={page} orientation={orientation} shown={orientation === current} active={active} size={size} onReady={sceneReady} onPreview={onPreview} />)}</>
}

export function IdleHistoryWall({ paused = false, onPreview }: { paused?: boolean; onPreview: (image: GalleryImage) => void }) {
  const root = useRef<HTMLElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const pointerFrame = useRef(0)
  const [page, setPage] = useState(cachedGallery)
  const [visible, setVisible] = useState(!document.hidden)
  const [intersecting, setIntersecting] = useState(true)
  const [size, setSize] = useState({ width: 880, height: 700 })
  const [orientation, setOrientation] = useState<GalleryOrientation>('landscape')
  const [pointerInteracting, setPointerInteracting] = useState(false)
  const [focusInteracting, setFocusInteracting] = useState(false)
  const interacting = pointerInteracting || focusInteracting
  const active = !paused && visible && intersecting
  useEffect(() => {
    const visibility = () => setVisible(!document.hidden)
    document.addEventListener('visibilitychange', visibility)
    const element = root.current!
    const observer = new IntersectionObserver(([entry]) => setIntersecting(entry.isIntersecting))
    const resize = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      setSize(previous => previous.width === width && previous.height === height ? previous : { width, height })
    })
    observer.observe(element); resize.observe(viewport.current!)
    return () => { document.removeEventListener('visibilitychange', visibility); observer.disconnect(); resize.disconnect(); cancelAnimationFrame(pointerFrame.current) }
  }, [])
  const drift = (event?: PointerEvent<HTMLDivElement>) => {
    cancelAnimationFrame(pointerFrame.current)
    if (!active || matchMedia('(prefers-reduced-motion: reduce)').matches || event?.pointerType === 'touch') return
    const element = viewport.current!
    const rect = element.getBoundingClientRect()
    const x = event ? (event.clientX - rect.left) / rect.width - .5 : 0
    const y = event ? (event.clientY - rect.top) / rect.height - .5 : 0
    // Pointer-only updates: resting motion stays on the browser compositor.
    pointerFrame.current = requestAnimationFrame(() => {
      element.style.setProperty('--wall-turn', `${-14 + x * 4.8}deg`)
      element.style.setProperty('--wall-tilt', `${16 - y * 4.8}deg`)
    })
  }
  useEffect(() => {
    if (!active) return
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      let delay = 5000
      try {
        const latest = await fetchGallery(abort.signal)
        setPage(previous => previous?.version === latest.version && previous.today === latest.today && JSON.stringify(previous.orientations) === JSON.stringify(latest.orientations) ? previous : latest)
        delay = Math.max(1000, Math.min(latest.total && !latest.orientations?.unknown ? 60000 : 5000, Date.parse(latest.refresh_at) - Date.now()))
      } catch { /* Valid local metadata can remain on screen during an outage. */ }
      if (!abort.signal.aborted) timer = setTimeout(refresh, delay)
    }
    void refresh()
    return () => { abort.abort(); clearTimeout(timer) }
  }, [active])

  return <section className="idle-history-wall" ref={root} aria-label="最近已导出的合成作品" aria-live="off">
    <header className="history-wall-heading"><div><span>THE DAILY REWIND</span><h3>灵感回放，浮光掠影。</h3>{page && galleryOrientations(page).length > 0 && <p className="history-wall-batch-label"><i className={orientation} aria-hidden="true" />{orientation === 'landscape' ? '横版作品' : '竖版作品'}<b>·</b>分组回放</p>}</div><small><i aria-hidden="true" />{page?.day || '作品回顾'}{page?.total ? ` · ${page.total} 张` : ''}</small></header>
    <div className="history-wall-viewport" ref={viewport} onPointerMove={drift}
      onPointerLeave={() => { drift(); setPointerInteracting(false) }}
      onPointerOver={event => { if (event.pointerType !== 'touch') setPointerInteracting(!!(event.target as HTMLElement).closest('.history-wall-tile')) }}
      onFocusCapture={event => setFocusInteracting((event.target as HTMLElement).matches('.history-wall-tile:focus-visible'))}
      onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocusInteracting(false) }}>
      {page && galleryOrientations(page).length ? <WallPictures key={`${page.version}:${page.today}`} page={page} active={active} interacting={interacting} size={size} onOrientation={setOrientation} onPreview={onPreview} /> : <div className="history-wall-empty"><span aria-hidden="true">✦</span><strong>{page?.total ? '作品回顾，即将登场' : '留一格，给你的下一张好作品'}</strong><p>已导出的合成作品会在这里自动回顾</p></div>}
    </div>
    <footer className="history-wall-reminder"><span className="history-wall-stamp" aria-hidden="true">✦<small>REWIND</small></span><div><strong>{galleryReminder(page || { day: null, today: '' })}</strong><p>{page?.total ? '先看一眼，灵感不重样。悬停细看 · 点击放大' : '选择素材，开始今天的创作。'}</p></div><span className="history-wall-arrow" aria-hidden="true">↗</span></footer>
  </section>
}
