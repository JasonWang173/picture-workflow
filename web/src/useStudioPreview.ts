import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ImageOverride, StudioRecipe } from './studioRecipe'
import { requestStudioPreview, type StudioLogoRecord, type StudioPreviewResult } from './studioRequest'

type Source = { uid: string; file: File }
type Cached = { key: string; result: StudioPreviewResult }

// Only measure the visible image. The precision view reuses that same render
// without replacing the editable canvas when a background request completes.
export function useStudioPreview(
  source: Source | null, queue: Source[], recipe: StudioRecipe, override: ImageOverride | undefined,
  effective: StudioRecipe, logos: StudioLogoRecord[], assets: Map<string, File>, auto: boolean,
) {
  const key = useMemo(() => JSON.stringify(effective), [effective])
  const cache = useRef(new Map<string, Cached>())
  const active = useRef<AbortController | null>(null)
  const [measured, setMeasured] = useState<StudioPreviewResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [viewing, setViewing] = useState(false)

  useLayoutEffect(() => {
    const entries = cache.current
    return () => {
      for (const { result } of entries.values()) URL.revokeObjectURL(result.url)
      entries.clear()
    }
  }, [logos])

  useEffect(() => {
    const keep = new Set(queue.map(item => item.uid))
    for (const [uid, { result }] of cache.current) {
      if (keep.has(uid)) continue
      URL.revokeObjectURL(result.url)
      cache.current.delete(uid)
    }
  }, [queue])

  useLayoutEffect(() => {
    const cached = source && cache.current.get(source.uid)
    setMeasured(cached?.key === key ? cached.result : null)
    setBusy(false)
    setViewing(false)
    setFailure('')
    return () => {
      active.current?.abort()
      active.current = null
    }
  }, [source, key, logos])

  const measure = useCallback(async () => {
    if (!source || active.current || measured) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setFailure('')
    try {
      const result = await requestStudioPreview({
        file: source.file, recipe, override, tempWatermarks: assets, signal: controller.signal,
      })
      if (active.current !== controller) {
        URL.revokeObjectURL(result.url)
        return
      }
      // One result per image, bounded by both entry count and total blob size.
      const entries = cache.current
      const previous = entries.get(source.uid)
      if (previous) URL.revokeObjectURL(previous.result.url)
      entries.delete(source.uid)
      let bytes = result.bytes
      for (const item of entries.values()) bytes += item.result.bytes
      for (const [uid, item] of entries) {
        if (entries.size < 8 && bytes <= 24 * 1024 * 1024) break
        bytes -= item.result.bytes
        URL.revokeObjectURL(item.result.url)
        entries.delete(uid)
      }
      entries.set(source.uid, { key, result })
      setMeasured(result)
    } catch (err) {
      if (active.current === controller) setFailure(err instanceof Error ? err.message : '预览失败')
    } finally {
      if (active.current === controller) {
        active.current = null
        setBusy(false)
      }
    }
  }, [source, key, recipe, override, assets, measured])

  useLayoutEffect(() => {
    if (!auto || !source || measured || busy || failure) return
    const timer = window.setTimeout(measure, 450)
    return () => window.clearTimeout(timer)
  }, [auto, source, measured, busy, failure, measure])

  return {
    measured, busy, failure, preview: viewing ? measured : null, error: viewing ? failure : '',
    open: () => { setViewing(true); void measure() },
    close: () => setViewing(false),
  }
}
