import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import {
  createPosterPreset, deletePosterPreset, fetchPosterPresets, updatePosterPreset,
  type PosterPresetRecord, type StudioLogoRecord,
} from './studioRequest'
import type { PosterPage } from './posterDesigner.ts'

type Images = Map<string, HTMLImageElement>

export function usePosterPresets(open: boolean, logos: StudioLogoRecord[], files: Map<string, File>,
  saveLogo: (file: File, category?: string) => Promise<StudioLogoRecord>) {
  const [presets, setPresets] = useState<PosterPresetRecord[]>([])
  const [issue, setIssue] = useState('')
  const request = useRef<AbortController | null>(null)
  const available = useMemo(() => new Set(logos.map(l => l.id)), [logos])
  const stored = useRef(new WeakMap<File, string>())
  const refresh = useCallback(async () => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    try {
      const results = await fetchPosterPresets(controller.signal)
      if (!controller.signal.aborted) {
        setPresets(results)
        setIssue('')
      }
    } catch (err) {
      if (!controller.signal.aborted) setIssue(err instanceof Error ? err.message : '读取预设失败')
    }
  }, [])
  useEffect(() => {
    if (open) void refresh()
    return () => request.current?.abort()
  }, [open, refresh])

  function savedId(key: string) {
    const file = files.get(key)
    const id = file && stored.current.get(file)
    return id && available.has(id) ? id : undefined
  }
  async function storeImage(key: string) {
    const file = files.get(key)
    if (!file) throw new Error('本地图片已失效，请重新添加')
    const previous = savedId(key)
    if (previous) return previous
    const logo = await saveLogo(file, 'poster_asset')
    stored.current.set(file, logo.id)
    return logo.id
  }
  async function savePreset(page: PosterPage, name: string, description: string, overwrite: boolean) {
    // One asset can be used by several layers, including hidden ones.
    const ids = new Map<string, string>()
    for (const wm of page.watermarks) {
      if (wm.source_type === 'temp' && !ids.has(wm.asset_key)) ids.set(wm.asset_key, await storeImage(wm.asset_key))
    }
    const watermarks = page.watermarks.map(wm => wm.source_type === 'logo' ? wm : {
      ...wm, source_type: 'logo' as const, logo_id: ids.get(wm.asset_key)!, asset_key: '',
    })
    const { width, height, background, texts } = page
    const payload = { name, description, width, height, background, texts, watermarks, shapes: page.shapes, batch_slot: page.batchSlot ?? null }
    const preset = overwrite && page.presetId
      ? await updatePosterPreset(page.presetId, { ...payload, expected_updated_at: page.presetUpdatedAt })
      : await createPosterPreset(payload)
    setPresets(prev => [preset, ...prev.filter(p => p.id !== preset.id)])
    void refresh()
    return { watermarks, presetId: preset.id, presetUpdatedAt: preset.updated_at }
  }
  async function removePreset(id: string) {
    await deletePosterPreset(id)
    setPresets(prev => prev.filter(p => p.id !== id))
    void refresh()
  }
  return { presets, issue, savedId, storeImage, savePreset, removePreset }
}

// Keep the queue stable while dragging layers, and limit parallel full-size image decodes.
export function usePosterImages(open: boolean, pages: PosterPage[], presets: PosterPresetRecord[],
  logos: StudioLogoRecord[], images: Images, setImages: Dispatch<SetStateAction<Images>>, referenceId?: string) {
  const ids = new Set<string>()
  if (referenceId) ids.add(referenceId)
  for (const p of [...pages, ...presets]) {
    for (const wm of p.watermarks) if (wm.source_type === 'logo') ids.add(wm.logo_id)
  }
  for (const p of pages) if (p.backgroundImage?.logoId) ids.add(p.backgroundImage.logoId)
  const key = [...ids].sort().join(',')
  const cache = useRef(images)
  useEffect(() => { cache.current = images }, [images])
  useEffect(() => {
    if (!open || !key) return
    const wanted = new Set(key.split(','))
    const queue = logos.filter(l => wanted.has(l.id) && !cache.current.has('logo:' + l.id))
    let cancelled = false
    async function worker() {
      while (!cancelled && queue.length) {
        const logo = queue.pop()!
        const img = new Image()
        img.src = logo.file_url || '/api/studio/logos/' + encodeURIComponent(logo.id) + '/file'
        try { await img.decode() } catch { continue }
        if (!cancelled) setImages(prev => new Map(prev).set('logo:' + logo.id, img))
      }
    }
    for (let i = 0; i < 3; i++) void worker()
    return () => { cancelled = true }
  }, [open, key, logos, setImages])
}

