import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'

export type TemplatePreview = {
  id: string
  url: string
  template_index: number
  template_name: string
  product_index: number
  product_name: string
}

export function orderedPreviews(images: TemplatePreview[]) {
  const templates = new Map<number, TemplatePreview>()
  for (const image of images) {
    if (!templates.has(image.template_index)) templates.set(image.template_index, image)
  }
  return [...templates.values()].sort((a, b) => a.template_index - b.template_index)
}

const CAROUSEL_WINDOW = 5

// Keep only a few slides mounted even for hundreds of templates, and never duplicate
// cards when fewer than CAROUSEL_WINDOW unique templates have arrived.
export function previewWindow(images: TemplatePreview[], firstId: string | null) {
  if (images.length < CAROUSEL_WINDOW) return images
  const start = Math.max(0, images.findIndex(image => image.id === firstId))
  return Array.from({ length: CAROUSEL_WINDOW }, (_, index) => images[(start + index) % images.length])
}

type PreviewSlide = { key: number; image: TemplatePreview }

export function advancePreviewSlides(slides: PreviewSlide[], images: TemplatePreview[]): PreviewSlide[] {
  if (!slides.length || !images.length) return []
  const last = slides[slides.length - 1]
  const remaining = slides.slice(1)
  const visibleIds = new Set(remaining.map(slide => slide.image.id))
  const startIndex = images.findIndex(image => image.id === last.image.id)
  let nextImage = images[(startIndex + 1 + images.length) % images.length]
  if (images.length > remaining.length) {
    for (let step = 1; step <= images.length; step++) {
      const candidate = images[(startIndex + step + images.length) % images.length]
      if (!visibleIds.has(candidate.id)) {
        nextImage = candidate
        break
      }
    }
  }
  // Only replace the card that has left the viewport; all visible cards keep
  // their DOM/image nodes, including across new status responses.
  return [...remaining, { key: last.key + 1, image: nextImage }]
}

function MovingPreviews({ images, onPreview }: { images: TemplatePreview[]; onPreview: (image: TemplatePreview) => void }) {
  const trackRef = useRef<HTMLDivElement>(null)
  const latestImages = useRef(images)
  const [slides, setSlides] = useState(() => previewWindow(images, null).map((image, key) => ({ image, key })))
  useLayoutEffect(() => { latestImages.current = images }, [images])
  useLayoutEffect(() => {
    const track = trackRef.current
    if (!track) return
    let animation: Animation | undefined
    let previousStep = 0
    const animate = () => {
      const first = track.children[0] as HTMLElement | undefined
      const next = track.children[1] as HTMLElement | undefined
      if (!first || !next) return
      const step = next.offsetLeft - first.offsetLeft
      if (step <= 0 || step === previousStep) return
      const progress = Number(animation?.effect?.getComputedTiming().progress) || 0
      if (animation) { animation.onfinish = null; animation.cancel() }
      previousStep = step
      // Browser-native transform animation, with no per-frame React/JS work.
      // Keep the same pixels/second on desktop and mobile; reduced motion uses
      // a gentler speed while retaining the requested automatic playback.
      const speed = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 16 : 32
      const duration = step / speed * 1000
      animation = track.animate([
        { transform: 'translate3d(0, 0, 0)' },
        { transform: `translate3d(${-step}px, 0, 0)` },
      ], { duration, easing: 'linear', fill: 'forwards' })
      animation.currentTime = progress * duration
      animation.onfinish = () => {
        // Recycle after the old segment has finished (and is still holding its
        // end position), then start the next segment before the next paint.
        flushSync(() => setSlides(current => advancePreviewSlides(current, latestImages.current)))
      }
    }
    animate()
    const observer = new ResizeObserver(animate)
    observer.observe(track)
    return () => {
      observer.disconnect()
      if (animation) { animation.onfinish = null; animation.cancel() }
    }
  }, [slides])
  return <div className="live-preview-track" ref={trackRef}>
    {slides.map((slide, index) => <PreviewCard key={slide.key} image={slide.image} focusable={index === 0} onPreview={onPreview} />)}
  </div>
}

function PreviewCard({ image, focusable, onPreview }: { image: TemplatePreview; focusable: boolean; onPreview: (image: TemplatePreview) => void }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const failed = failedUrl === image.url
  return (
    <button className="live-preview-card" type="button" tabIndex={focusable ? 0 : -1} onClick={() => failed ? setFailedUrl(null) : onPreview(image)} aria-label={`${failed ? '重试加载' : '放大查看'}模板 ${image.template_index}「${image.template_name}」的合成预览`}>
      <span className="live-preview-image">
        {failed ? <span className="live-preview-image-error">预览暂时无法加载<br />点击重试</span>
          : <img src={image.url} alt={`模板 ${image.template_index} 的合成效果`} decoding="async" onError={() => setFailedUrl(image.url)} />}
      </span>
      <span className="live-preview-meta">
        <strong title={image.template_name}>模板 {image.template_index} · {image.template_name}</strong>
        <span className="live-preview-detail"><small title={image.product_name}>商品 {image.product_index} · {image.product_name}</small>{!failed && <span className="live-preview-zoom">点击放大 ↗</span>}</span>
      </span>
    </button>
  )
}

export function TemplatePreviewCarousel({ images, templateCount, playing = true, canStop = false, onPreview }: {
  images: TemplatePreview[]
  templateCount: number
  playing?: boolean
  canStop?: boolean
  onPreview: (image: TemplatePreview) => void
}) {
  const previews = useMemo(() => orderedPreviews(images), [images])
  if (!previews.length) return null
  const multiple = previews.length > 1
  const canLoop = previews.length >= CAROUSEL_WINDOW
  const moving = canLoop && playing
  const waitingMore = previews.length < templateCount
  const footerText = !playing
    ? '正在优先生成各模板首张成品…'
    : moving
      ? '自动循环预览 · 后台继续上传与合成 · 完成后自动结束'
      : multiple
        ? waitingMore
          ? `已生成 ${previews.length} / ${templateCount} 个模板首张预览 · 其余模板正在陆续生成…`
          : '各模板首张成品已生成 · 后台继续上传与合成'
        : '首张成品已生成 · 后台继续上传与合成'
  return (
    <section className={`live-previews ${moving ? 'is-carousel' : multiple ? 'is-preparing-previews' : 'is-single'}`} aria-label="各模板合成预览" aria-live="off">
      <div className="live-preview-heading">
        <div><span className="section-label">实时预览</span><h3>各模板首张合成效果</h3></div>
        <span className="live-preview-count">{previews.length} / {templateCount} 个模板</span>
      </div>
      <p className="live-preview-description">{canStop ? '点击放大查看，可单独停止该模板的后续合成。' : '展示本次任务的首张合成成品，可点击放大查看。'}</p>
      <div className="live-preview-viewport" style={moving ? undefined : { overflowX: 'auto' }}>
        {moving ? <MovingPreviews images={previews} onPreview={onPreview} /> : <div className="live-preview-track" style={multiple ? { margin: '0 auto' } : undefined}>
          {previews.slice(0, CAROUSEL_WINDOW).map((image, index) => <PreviewCard key={image.id} image={image} focusable={index === 0} onPreview={onPreview} />)}
        </div>}
      </div>
      <div className="live-preview-footer">
        <span className="live-preview-status-dot" aria-hidden="true" />
        <span>{footerText}</span>
      </div>
    </section>
  )
}
