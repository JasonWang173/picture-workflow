import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  applyCropDragDelta,
  ensureStudioFontLoaded,
  hitTestCanvas,
  inverseAnchorOffset,
  renderStudioPreviewCanvas,
  resolveCanvasDimensions,
  validateCanvasDimensions,
  type CanvasHitBox,
  type ImagePlacement,
  type StudioFontInfo,
} from './studioCanvas'
import {
  ANCHOR_GRID,
  canRedo,
  canUndo,
  countEnabledFeatures,
  createDefaultRecipe,
  createDefaultText,
  createDefaultWatermark,
  createHistory,
  hasImageOverride,
  isGeometryActive,
  mergeRecipeOverride,
  normalizeRecipe,
  patchImageOverride,
  PRESET_OPTIONS,
  pushHistory,
  redoHistory,
  replaceHistoryPresent,
  summarizeRecipeFeatures,
  undoHistory,
  type AnchorPoint,
  type ImageOverride,
  type RotateAngle,
  type StudioHistory,
  type StudioRecipe,
  type TextLayer,
  type WatermarkLayer,
} from './studioRecipe'
import {
  cancelStudioBatch,
  canExportToLocalFolder,
  createStudioRecipe,
  deleteStudioLogo,
  deleteStudioRecipe,
  exportStudioBatchToLocalFolder,
  fetchStudioBatchStatus,
  fetchStudioFonts,
  fetchStudioLogos,
  fetchStudioRecipes,
  formatBytes,
  pickLocalExportDirectory,
  pollStudioBatchUntilFinished,
  requestStudioPreview,
  retryStudioBatchItem,
  runStreamingStudioBatch,
  saveStudioBatchToTemplates,
  StudioApiError,
  triggerStudioZipDownload,
  updateStudioRecipe,
  uploadStudioLogo,
  type LocalFolderExportResult,
  type SaveToTemplatesResponse,
  type StudioBatchStatus,
  type StudioLogoRecord,
  type StudioPreviewResult,
  type StudioRecipeRecord,
} from './studioRequest'

type CategoryTab = 'all' | 'recipes' | 'adjust' | 'add' | 'file'
type ExportIntent = 'zip' | 'folder' | 'templates_and_compose' | 'batch_only'

interface StudioQueueImage {
  uid: string
  file: File
  url: string
  name: string
}

interface StudioEditState {
  recipe: StudioRecipe
  overrides: Record<string, ImageOverride>
}

export interface TemplateStudioProps {
  onClose: () => void
  onSavedToTemplates?: (
    templates: SaveToTemplatesResponse['templates'],
    options: { jumpToCompose: boolean },
  ) => Promise<{ ok?: boolean; warning?: string } | void> | { ok?: boolean; warning?: string } | void
}

const QUICK_TEXT_COLORS = ['#FFFFFF', '#111111', '#F46532', '#FFDD33', '#E63946', '#95B87D']
const QUICK_BG_COLORS = ['#FFFFFF', '#000000', '#161816', '#F5EFE3', 'transparent']
const QUICK_TARGET_KBS = [150, 200, 300, 500]

function isSupportedStudioFile(file: File): boolean {
  if (file.type && file.type.startsWith('image/')) return true
  return /\.(?:jpe?g|png|webp|bmp|gif|tiff?|heic|heif|avif)$/i.test(file.name)
}

function loadHtmlImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('图片加载失败'))
    img.src = src
  })
}

export default function TemplateStudio({ onClose, onSavedToTemplates }: TemplateStudioProps) {
  // ---- Catalogs from backend ----
  const [fonts, setFonts] = useState<StudioFontInfo[]>([])
  const [defaultFontId, setDefaultFontId] = useState('')
  const [fontTick, setFontTick] = useState(0)
  const [logos, setLogos] = useState<StudioLogoRecord[]>([])
  const [recipes, setRecipes] = useState<StudioRecipeRecord[]>([])
  const [activeRecipeId, setActiveRecipeId] = useState<string | null>(null)
  const [logoImagesTick, setLogoImagesTick] = useState(0)
  const logoImagesRef = useRef<Map<string, HTMLImageElement>>(new Map())
  const tempWatermarksRef = useRef<Map<string, File>>(new Map())
  const tempWatermarkUrlsRef = useRef<Map<string, string>>(new Map())

  // ---- Image queue ----
  const [queue, setQueue] = useState<StudioQueueImage[]>([])
  const queueRef = useRef<StudioQueueImage[]>([])
  const [selectedUid, setSelectedUid] = useState<string | null>(null)
  const [loadedImage, setLoadedImage] = useState<HTMLImageElement | null>(null)

  // ---- Editable recipe + per-image overrides inside Undo/Redo history ----
  const [history, setHistory] = useState<StudioHistory<StudioEditState>>(() =>
    createHistory<StudioEditState>({ recipe: createDefaultRecipe(), overrides: {} }),
  )
  const editState = history.present
  const baseRecipe = editState.recipe
  const currentOverride = selectedUid ? editState.overrides[selectedUid] : undefined
  const effectiveRecipe = useMemo(
    () => mergeRecipeOverride(baseRecipe, currentOverride),
    [baseRecipe, currentOverride],
  )

  // ---- UI state ----
  const [category, setCategory] = useState<CategoryTab>('all')
  const [openSections, setOpenSections] = useState<Record<string, boolean>>({
    recipes: false,
    resize_crop: true,
    watermarks: false,
    texts: false,
    compression: true,
  })
  const [activeWmId, setActiveWmId] = useState<string | null>(null)
  const [activeTxtId, setActiveTxtId] = useState<string | null>(null)
  const [selectedCanvasLayer, setSelectedCanvasLayer] = useState<{ kind: 'watermark' | 'text'; id: string } | null>(null)
  const [perImageMode, setPerImageMode] = useState(false)
  const [showGuides, setShowGuides] = useState(false)
  const [showOriginal, setShowOriginal] = useState(false)
  const [zoomPct, setZoomPct] = useState<'fit' | 50 | 100 | 150>('fit')
  const [stageDragging, setStageDragging] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  // ---- Server precision preview ----
  const [previewBusy, setPreviewBusy] = useState(false)
  const [serverPreview, setServerPreview] = useState<StudioPreviewResult | null>(null)
  const serverPreviewRef = useRef<StudioPreviewResult | null>(null)

  // ---- Save Recipe modal ----
  const [saveRecipeOpen, setSaveRecipeOpen] = useState(false)
  const [recipeNameInput, setRecipeNameInput] = useState('')
  const [recipeDescInput, setRecipeDescInput] = useState('')
  const [recipeTagInput, setRecipeTagInput] = useState('general')
  const [recipeSaveMode, setRecipeSaveMode] = useState<'create' | 'update'>('create')
  const [recipeSaving, setRecipeSaving] = useState(false)

  // ---- Save All confirmation modal & Batch execution ----
  const [saveAllOpen, setSaveAllOpen] = useState(false)
  const [namePrefix, setNamePrefix] = useState('')
  const [namingMode, setNamingMode] = useState<'original' | 'sequence'>('original')
  const [exportIntent, setExportIntent] = useState<ExportIntent>('zip')
  const [batchRunning, setBatchRunning] = useState(false)
  const [batchUploadProgress, setBatchUploadProgress] = useState<{ done: number; total: number } | null>(null)
  const [batchStatus, setBatchStatus] = useState<StudioBatchStatus | null>(null)
  const [batchViewOpen, setBatchViewOpen] = useState(false)
  const [exportBusy, setExportBusy] = useState('')
  const [folderExportResult, setFolderExportResult] = useState<LocalFolderExportResult | null>(null)
  const [templatePrefixInput, setTemplatePrefixInput] = useState('')
  const [savedTemplatesInfo, setSavedTemplatesInfo] = useState<SaveToTemplatesResponse | null>(null)
  const batchAbortRef = useRef<AbortController | null>(null)
  const batchIdRef = useRef<string | null>(null)
  const batchLaunchItemsRef = useRef<Map<number, { uid: string; override: ImageOverride | undefined }>>(new Map())

  // ---- Canvas & Drag Refs ----
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const hitBoxesRef = useRef<CanvasHitBox[]>([])
  const placementRef = useRef<ImagePlacement | null>(null)
  const dragStateRef = useRef<{
    kind: 'watermark' | 'text' | 'crop'
    id?: string
    anchor?: AnchorPoint
    elemW: number
    elemH: number
    startPointerX: number
    startPointerY: number
    startElemX: number
    startElemY: number
    startOffsetX: number
    startOffsetY: number
  } | null>(null)

  // ---- File inputs ----
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const folderInputRef = useRef<HTMLInputElement | null>(null)
  const logoUploadRef = useRef<HTMLInputElement | null>(null)
  const tempWmUploadRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    queueRef.current = queue
  }, [queue])

  useEffect(() => {
    serverPreviewRef.current = serverPreview
  }, [serverPreview])

  // Clean up object URLs & active abort controller on unmount
  useEffect(() => {
    return () => {
      batchAbortRef.current?.abort()
      queueRef.current.forEach((item) => URL.revokeObjectURL(item.url))
      for (const url of tempWatermarkUrlsRef.current.values()) URL.revokeObjectURL(url)
      if (serverPreviewRef.current) URL.revokeObjectURL(serverPreviewRef.current.url)
    }
  }, [])

  // ---- Initial backend data fetch (fonts, logos, recipes) ----
  useEffect(() => {
    const controller = new AbortController()
    void (async () => {
      try {
        const [fontData, logoList, recipeList] = await Promise.all([
          fetchStudioFonts(controller.signal),
          fetchStudioLogos(undefined, controller.signal),
          fetchStudioRecipes(undefined, controller.signal),
        ])
        if (controller.signal.aborted) return
        setFonts(fontData.fonts)
        setDefaultFontId(fontData.default_font_id)
        setLogos(logoList)
        setRecipes(recipeList)
        // Preload default font via FontFace so canvas matches backend immediately.
        const defFont = fontData.fonts.find((f) => f.id === fontData.default_font_id) || fontData.fonts[0]
        if (defFont) {
          void ensureStudioFontLoaded(defFont).then((ok) => {
            if (ok) setFontTick((t) => t + 1)
          })
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : '模板工坊数据加载失败')
        }
      }
    })()
    return () => controller.abort()
  }, [])

  // Ensure any font referenced by text layers is loaded into browser FontFace
  useEffect(() => {
    if (!fonts.length) return
    const needed = new Set<string>()
    for (const t of effectiveRecipe.texts) {
      if (t.enabled && t.font_id) needed.add(t.font_id)
    }
    if (defaultFontId) needed.add(defaultFontId)
    needed.forEach((fid) => {
      const info = fonts.find((f) => f.id === fid)
      if (info) {
        void ensureStudioFontLoaded(info).then((ok) => {
          if (ok) setFontTick((v) => v + 1)
        })
      }
    })
  }, [effectiveRecipe.texts, fonts, defaultFontId])

  // Ensure any referenced public logo image is loaded for canvas compositing
  useEffect(() => {
    let cancelled = false
    for (const wm of effectiveRecipe.watermarks) {
      if (wm.source_type === 'logo' && wm.logo_id) {
        const key = `logo:${wm.logo_id}`
        if (!logoImagesRef.current.has(key)) {
          const rec = logos.find((l) => l.id === wm.logo_id)
          const src = rec?.file_url || `/api/studio/logos/${encodeURIComponent(wm.logo_id)}/file`
          void loadHtmlImage(src)
            .then((img) => {
              if (!cancelled) {
                logoImagesRef.current.set(key, img)
                setLogoImagesTick((v) => v + 1)
              }
            })
            .catch(() => {})
        }
      }
    }
    return () => {
      cancelled = true
    }
  }, [effectiveRecipe.watermarks, logos])

  // Load selected queue image into HTMLImageElement
  const selectedItem = useMemo(
    () => queue.find((item) => item.uid === selectedUid) || null,
    [queue, selectedUid],
  )

  useEffect(() => {
    if (!selectedItem) {
      setLoadedImage(null)
      return
    }
    let cancelled = false
    void loadHtmlImage(selectedItem.url)
      .then((img) => {
        if (!cancelled) setLoadedImage(img)
      })
      .catch(() => {
        if (!cancelled) {
          setLoadedImage(null)
          setError(`无法预览图片「${selectedItem.name}」，请确认图片格式有效`)
        }
      })
    return () => {
      cancelled = true
    }
  }, [selectedItem])

  // Clear stale server preview whenever recipe, override, or selected image changes
  useEffect(() => {
    setServerPreview((prev) => {
      if (prev) URL.revokeObjectURL(prev.url)
      return null
    })
  }, [effectiveRecipe, selectedUid])

  // Render live Canvas preview
  useEffect(() => {
    if (!canvasRef.current || !loadedImage || serverPreview || batchViewOpen) return
    const result = renderStudioPreviewCanvas({
      canvas: canvasRef.current,
      source: loadedImage,
      recipe: effectiveRecipe,
      logoImages: logoImagesRef.current,
      fonts,
      defaultFontId,
      showGuides,
      showOriginal,
      activeLayer: selectedCanvasLayer,
    })
    hitBoxesRef.current = result.hitBoxes
    placementRef.current = result.placement
  }, [
    loadedImage,
    effectiveRecipe,
    fonts,
    defaultFontId,
    fontTick,
    logoImagesTick,
    showGuides,
    showOriginal,
    selectedCanvasLayer,
    serverPreview,
    batchViewOpen,
  ])

  // ---- State Mutation Helpers (Respecting Per-Image Mode & Undo/Redo) ----
  const commitEdit = useCallback((updater: (prev: StudioEditState) => StudioEditState) => {
    setHistory((h) => pushHistory(h, updater(h.present)))
  }, [])

  const mutateBaseRecipe = useCallback(
    (updater: (recipe: StudioRecipe) => StudioRecipe) => {
      commitEdit((prev) => ({
        ...prev,
        recipe: updater(prev.recipe),
      }))
    },
    [commitEdit],
  )

  const updateResizeCrop = useCallback(
    (patch: Partial<StudioRecipe['resize_crop']>) => {
      const overrideKeys = ['offset_x_pct', 'offset_y_pct', 'rotate', 'flip_horizontal', 'flip_vertical', 'fit', 'background_color'] as const
      const isOverrideOnly =
        perImageMode &&
        selectedUid &&
        Object.keys(patch).every((k) => (overrideKeys as readonly string[]).includes(k))
      if (isOverrideOnly && selectedUid) {
        commitEdit((prev) => {
          const nextOverride = patchImageOverride(prev.overrides[selectedUid], {
            resize_crop: patch as ImageOverride['resize_crop'],
          })
          const overrides = { ...prev.overrides }
          if (nextOverride) overrides[selectedUid] = nextOverride
          else delete overrides[selectedUid]
          return { ...prev, overrides }
        })
      } else {
        mutateBaseRecipe((r) => ({ ...r, resize_crop: { ...r.resize_crop, ...patch } }))
      }
    },
    [perImageMode, selectedUid, commitEdit, mutateBaseRecipe],
  )

  const updateWatermarkLayer = useCallback(
    (id: string, patch: Partial<WatermarkLayer>) => {
      const overrideKeys = ['enabled', 'anchor', 'offset_x_pct', 'offset_y_pct', 'scale_pct', 'opacity', 'rotation'] as const
      const isOverrideOnly =
        perImageMode &&
        selectedUid &&
        Object.keys(patch).every((k) => (overrideKeys as readonly string[]).includes(k))
      if (isOverrideOnly && selectedUid) {
        commitEdit((prev) => {
          const nextOverride = patchImageOverride(prev.overrides[selectedUid], {
            watermarks: { [id]: patch as Record<string, never> },
          })
          const overrides = { ...prev.overrides }
          if (nextOverride) overrides[selectedUid] = nextOverride
          else delete overrides[selectedUid]
          return { ...prev, overrides }
        })
      } else {
        mutateBaseRecipe((r) => ({
          ...r,
          watermarks: r.watermarks.map((w) => (w.id === id ? { ...w, ...patch } : w)),
        }))
      }
    },
    [perImageMode, selectedUid, commitEdit, mutateBaseRecipe],
  )

  const updateTextLayer = useCallback(
    (id: string, patch: Partial<TextLayer>) => {
      const overrideKeys = ['enabled', 'content', 'anchor', 'offset_x_pct', 'offset_y_pct', 'font_size_pct', 'color', 'opacity'] as const
      const isOverrideOnly =
        perImageMode &&
        selectedUid &&
        Object.keys(patch).every((k) => (overrideKeys as readonly string[]).includes(k))
      if (isOverrideOnly && selectedUid) {
        commitEdit((prev) => {
          const nextOverride = patchImageOverride(prev.overrides[selectedUid], {
            texts: { [id]: patch as Record<string, never> },
          })
          const overrides = { ...prev.overrides }
          if (nextOverride) overrides[selectedUid] = nextOverride
          else delete overrides[selectedUid]
          return { ...prev, overrides }
        })
      } else {
        mutateBaseRecipe((r) => ({
          ...r,
          texts: r.texts.map((t) => (t.id === id ? { ...t, ...patch } : t)),
        }))
      }
    },
    [perImageMode, selectedUid, commitEdit, mutateBaseRecipe],
  )

  const resetCurrentImageOverride = useCallback(() => {
    if (!selectedUid || !editState.overrides[selectedUid]) return
    commitEdit((prev) => {
      const overrides = { ...prev.overrides }
      delete overrides[selectedUid]
      return { ...prev, overrides }
    })
    setNotice('已重置当前图片的局部微调')
  }, [selectedUid, editState.overrides, commitEdit])

  // ---- Keyboard shortcuts: Undo/Redo & Prev/Next image ----
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const isEditable =
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z' && !isEditable) {
        event.preventDefault()
        if (event.shiftKey) setHistory((h) => redoHistory(h))
        else setHistory((h) => undoHistory(h))
        return
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'y' && !isEditable) {
        event.preventDefault()
        setHistory((h) => redoHistory(h))
        return
      }
      if (!isEditable && !saveAllOpen && !saveRecipeOpen && queue.length > 1) {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault()
          const idx = queue.findIndex((item) => item.uid === selectedUid)
          if (idx >= 0) {
            const nextIdx = event.key === 'ArrowRight' ? (idx + 1) % queue.length : (idx - 1 + queue.length) % queue.length
            setSelectedUid(queue[nextIdx].uid)
          }
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [queue, selectedUid, saveAllOpen, saveRecipeOpen])

  // ---- Import / Queue management ----
  const appendFiles = useCallback((files: File[]) => {
    const valid = files.filter(isSupportedStudioFile)
    if (!valid.length) {
      setError('未识别到受支持的图片文件（支持 JPG / PNG / WebP / HEIC / AVIF 等）')
      return
    }
    const additions: StudioQueueImage[] = valid.map((file) => ({
      uid: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      file,
      url: URL.createObjectURL(file),
      name: file.name,
    }))
    setQueue((prev) => {
      const next = [...prev, ...additions]
      return next
    })
    setSelectedUid((prev) => prev || additions[0].uid)
    setBatchViewOpen(false)
    setError('')
    setNotice(`已导入 ${additions.length} 张图片`)
  }, [])

  const handleFileInput = (event: ChangeEvent<HTMLInputElement>) => {
    const list = Array.from(event.target.files || [])
    if (list.length) appendFiles(list)
    event.target.value = ''
  }

  const handleDropFiles = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setStageDragging(false)
    const files = Array.from(event.dataTransfer.files || [])
    if (files.length) appendFiles(files)
  }

  const removeQueueItem = (uid: string) => {
    setQueue((prev) => {
      const target = prev.find((i) => i.uid === uid)
      if (target) URL.revokeObjectURL(target.url)
      const next = prev.filter((i) => i.uid !== uid)
      if (selectedUid === uid) {
        setSelectedUid(next[0]?.uid || null)
      }
      return next
    })
  }

  const clearQueue = () => {
    queue.forEach((item) => URL.revokeObjectURL(item.url))
    setQueue([])
    setSelectedUid(null)
    setLoadedImage(null)
    setBatchViewOpen(false)
    setBatchStatus(null)
    commitEdit((prev) => ({ ...prev, overrides: {} }))
  }

  // ---- Canvas Direct Manipulation (Drag Watermark / Text / Crop) ----
  const pointerToLogical = (event: ReactPointerEvent<HTMLCanvasElement>): { x: number; y: number } | null => {
    const canvas = canvasRef.current
    const placement = placementRef.current
    if (!canvas || !placement) return null
    const rect = canvas.getBoundingClientRect()
    if (!rect.width || !rect.height) return null
    return {
      x: ((event.clientX - rect.left) / rect.width) * placement.canvasW,
      y: ((event.clientY - rect.top) / rect.height) * placement.canvasH,
    }
  }

  const handleCanvasPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (showOriginal || serverPreview) return
    const pt = pointerToLogical(event)
    const placement = placementRef.current
    if (!pt || !placement) return

    const hit = hitTestCanvas(hitBoxesRef.current, pt.x, pt.y)
    if (hit) {
      event.currentTarget.setPointerCapture(event.pointerId)
      setSelectedCanvasLayer({ kind: hit.kind, id: hit.id })
      if (hit.kind === 'watermark') {
        setActiveWmId(hit.id)
        setOpenSections((s) => ({ ...s, watermarks: true }))
      } else {
        setActiveTxtId(hit.id)
        setOpenSections((s) => ({ ...s, texts: true }))
      }
      // Snapshot pre-drag state once for Undo.
      setHistory((h) => pushHistory(h, h.present))
      dragStateRef.current = {
        kind: hit.kind,
        id: hit.id,
        anchor: hit.anchor,
        elemW: hit.w,
        elemH: hit.h,
        startPointerX: pt.x,
        startPointerY: pt.y,
        startElemX: hit.x,
        startElemY: hit.y,
        startOffsetX: 0,
        startOffsetY: 0,
      }
      return
    }

    // Background drag -> crop offset adjustment when cover/contain has slack
    if (effectiveRecipe.resize_crop.enabled && (placement.slackX > 0 || placement.slackY > 0)) {
      event.currentTarget.setPointerCapture(event.pointerId)
      setSelectedCanvasLayer(null)
      setHistory((h) => pushHistory(h, h.present))
      dragStateRef.current = {
        kind: 'crop',
        elemW: placement.canvasW,
        elemH: placement.canvasH,
        startPointerX: pt.x,
        startPointerY: pt.y,
        startElemX: 0,
        startElemY: 0,
        startOffsetX: effectiveRecipe.resize_crop.offset_x_pct,
        startOffsetY: effectiveRecipe.resize_crop.offset_y_pct,
      }
    } else {
      setSelectedCanvasLayer(null)
    }
  }

  const handleCanvasPointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = dragStateRef.current
    const placement = placementRef.current
    if (!drag || !placement) return
    const pt = pointerToLogical(event)
    if (!pt) return
    const dx = pt.x - drag.startPointerX
    const dy = pt.y - drag.startPointerY

    if (drag.kind === 'crop') {
      const nextOffsets = applyCropDragDelta(placement, drag.startOffsetX, drag.startOffsetY, dx, dy)
      setHistory((h) => {
        const prev = h.present
        if (perImageMode && selectedUid) {
          const nextOverride = patchImageOverride(prev.overrides[selectedUid], { resize_crop: nextOffsets })
          const overrides = { ...prev.overrides }
          if (nextOverride) overrides[selectedUid] = nextOverride
          return replaceHistoryPresent(h, { ...prev, overrides })
        }
        return replaceHistoryPresent(h, {
          ...prev,
          recipe: { ...prev.recipe, resize_crop: { ...prev.recipe.resize_crop, ...nextOffsets } },
        })
      })
      return
    }

    if (drag.id && drag.anchor) {
      const targetX = drag.startElemX + dx
      const targetY = drag.startElemY + dy
      const nextOffsets = inverseAnchorOffset(
        placement.canvasW,
        placement.canvasH,
        drag.elemW,
        drag.elemH,
        drag.anchor,
        targetX,
        targetY,
      )
      setHistory((h) => {
        const prev = h.present
        if (perImageMode && selectedUid) {
          const key = drag.kind === 'watermark' ? 'watermarks' : 'texts'
          const nextOverride = patchImageOverride(prev.overrides[selectedUid], {
            [key]: { [drag.id!]: nextOffsets },
          })
          const overrides = { ...prev.overrides }
          if (nextOverride) overrides[selectedUid] = nextOverride
          return replaceHistoryPresent(h, { ...prev, overrides })
        }
        if (drag.kind === 'watermark') {
          return replaceHistoryPresent(h, {
            ...prev,
            recipe: {
              ...prev.recipe,
              watermarks: prev.recipe.watermarks.map((w) => (w.id === drag.id ? { ...w, ...nextOffsets } : w)),
            },
          })
        }
        return replaceHistoryPresent(h, {
          ...prev,
          recipe: {
            ...prev.recipe,
            texts: prev.recipe.texts.map((t) => (t.id === drag.id ? { ...t, ...nextOffsets } : t)),
          },
        })
      })
    }
  }

  const handleCanvasPointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (dragStateRef.current) {
      dragStateRef.current = null
      try {
        event.currentTarget.releasePointerCapture(event.pointerId)
      } catch {
        // ignore if already released
      }
    }
  }

  // ---- Logo & Temp Watermark Actions ----
  const handleUploadPublicLogo = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setError('')
    try {
      const created = await uploadStudioLogo(file, { name: file.name.replace(/\.[^.]+$/, '') })
      setLogos((prev) => [created, ...prev])
      // Auto-select on active watermark layer or add one if none exists
      if (activeWmId) {
        updateWatermarkLayer(activeWmId, { source_type: 'logo', logo_id: created.id, enabled: true })
      } else {
        const wm = createDefaultWatermark({ source_type: 'logo', logo_id: created.id })
        mutateBaseRecipe((r) => ({ ...r, watermarks: [...r.watermarks, wm] }))
        setActiveWmId(wm.id)
      }
      setNotice(`已上传公共 Logo「${created.name}」`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Logo 上传失败')
    }
  }

  const handleUploadTempWatermark = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    const assetKey = `tmp-${Date.now().toString(36)}`
    const url = URL.createObjectURL(file)
    tempWatermarksRef.current.set(assetKey, file)
    tempWatermarkUrlsRef.current.set(assetKey, url)
    try {
      const img = await loadHtmlImage(url)
      logoImagesRef.current.set(`temp:${assetKey}`, img)
      setLogoImagesTick((v) => v + 1)
      if (activeWmId) {
        updateWatermarkLayer(activeWmId, { source_type: 'temp', asset_key: assetKey, logo_id: '', enabled: true })
      } else {
        const wm = createDefaultWatermark({ source_type: 'temp', asset_key: assetKey })
        mutateBaseRecipe((r) => ({ ...r, watermarks: [...r.watermarks, wm] }))
        setActiveWmId(wm.id)
      }
      setNotice(`已添加临时水印「${file.name}」（仅当前会话有效）`)
    } catch {
      setError('临时水印读取失败，请选择有效的 PNG / WebP / JPG 图片')
    }
  }

  const handleDeletePublicLogo = async (logo: StudioLogoRecord) => {
    if (!window.confirm(`确定从公共 Logo 库删除「${logo.name}」吗？`)) return
    setError('')
    try {
      await deleteStudioLogo(logo.id)
      setLogos((prev) => prev.filter((l) => l.id !== logo.id))
      logoImagesRef.current.delete(`logo:${logo.id}`)
      setLogoImagesTick((v) => v + 1)
      setNotice(`已删除 Logo「${logo.name}」`)
    } catch (err) {
      if (err instanceof StudioApiError && err.status === 409) {
        const confirmForce = window.confirm(
          `${err.message}\n\n确定仍要强制删除公共 Logo「${logo.name}」吗？（引用该 Logo 的配方在编辑时将提示重新选择水印）`,
        )
        if (!confirmForce) return
        try {
          await deleteStudioLogo(logo.id, { force: true })
          setLogos((prev) => prev.filter((l) => l.id !== logo.id))
          logoImagesRef.current.delete(`logo:${logo.id}`)
          setLogoImagesTick((v) => v + 1)
          setNotice(`已强制删除 Logo「${logo.name}」`)
        } catch (forceErr) {
          setError(forceErr instanceof Error ? forceErr.message : '强制删除 Logo 失败')
        }
        return
      }
      setError(err instanceof Error ? err.message : '删除 Logo 失败')
    }
  }

  // ---- Recipe Library Actions ----
  const applyRecipeRecord = (rec: StudioRecipeRecord) => {
    const normalized = normalizeRecipe(rec.recipe)
    commitEdit((prev) => ({ ...prev, recipe: normalized }))
    setActiveRecipeId(rec.id)
    const missingLogoWm = normalized.watermarks.find(
      (w) => w.source_type === 'logo' && w.logo_id && !logos.some((l) => l.id === w.logo_id),
    )
    setActiveWmId(missingLogoWm?.id || normalized.watermarks[0]?.id || null)
    setActiveTxtId(normalized.texts[0]?.id || null)
    if (missingLogoWm) {
      setOpenSections((prev) => ({ ...prev, watermarks: true }))
      setError(`配方「${rec.name}」引用的公共 Logo 已被删除，请在左侧「加水印」面板重新选择 Logo 或隐藏该图层`)
      setNotice('')
    } else {
      setError('')
      setNotice(`已套用配方「${rec.name}」`)
    }
  }

  const openSaveRecipeModal = () => {
    const current = recipes.find((r) => r.id === activeRecipeId)
    if (current && current.created_by !== 'system') {
      setRecipeSaveMode('update')
      setRecipeNameInput(current.name)
      setRecipeDescInput(current.description)
      setRecipeTagInput(current.business_tag || 'general')
    } else {
      setRecipeSaveMode('create')
      setRecipeNameInput('')
      setRecipeDescInput('')
      setRecipeTagInput('general')
    }
    setSaveRecipeOpen(true)
  }

  const handleSaveRecipeSubmit = async () => {
    const cleanName = recipeNameInput.trim()
    if (!cleanName) {
      setError('请填写配方名称')
      return
    }
    setRecipeSaving(true)
    setError('')
    try {
      if (recipeSaveMode === 'update' && activeRecipeId) {
        const updated = await updateStudioRecipe(activeRecipeId, {
          name: cleanName,
          description: recipeDescInput.trim(),
          business_tag: recipeTagInput.trim() || 'general',
          recipe: baseRecipe,
        })
        setRecipes((prev) => prev.map((r) => (r.id === updated.id ? updated : r)))
        setNotice(`已更新团队配方「${updated.name}」`)
      } else {
        const created = await createStudioRecipe({
          name: cleanName,
          description: recipeDescInput.trim(),
          business_tag: recipeTagInput.trim() || 'general',
          recipe: baseRecipe,
        })
        setRecipes((prev) => [created, ...prev])
        setActiveRecipeId(created.id)
        setNotice(`已保存新配方「${created.name}」到团队配方库`)
      }
      setSaveRecipeOpen(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : '配方保存失败')
    } finally {
      setRecipeSaving(false)
    }
  }

  const handleRenameRecipe = async (rec: StudioRecipeRecord) => {
    const nextName = window.prompt('重命名团队配方', rec.name)
    if (!nextName || nextName.trim() === rec.name) return
    try {
      const updated = await updateStudioRecipe(rec.id, { name: nextName.trim() })
      setRecipes((prev) => prev.map((r) => (r.id === updated.id ? updated : r)))
      setNotice(`已重命名为「${updated.name}」`)
    } catch (err) {
      setError(err instanceof Error ? err.message : '重命名失败')
    }
  }

  const handleDeleteRecipe = async (rec: StudioRecipeRecord) => {
    if (!window.confirm(`确定删除团队配方「${rec.name}」吗？`)) return
    try {
      await deleteStudioRecipe(rec.id)
      setRecipes((prev) => prev.filter((r) => r.id !== rec.id))
      if (activeRecipeId === rec.id) setActiveRecipeId(null)
      setNotice(`已删除配方「${rec.name}」`)
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除配方失败')
    }
  }

  // ---- Server Precision Preview Verification ----
  const handleServerPrecisionPreview = async () => {
    if (!selectedItem || previewBusy) return
    setPreviewBusy(true)
    setError('')
    try {
      const result = await requestStudioPreview({
        file: selectedItem.file,
        recipe: baseRecipe,
        override: currentOverride,
        tempWatermarks: tempWatermarksRef.current,
      })
      setServerPreview((prev) => {
        if (prev) URL.revokeObjectURL(prev.url)
        return result
      })
      setShowOriginal(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : '服务端精准校验失败')
    } finally {
      setPreviewBusy(false)
    }
  }

  // ---- Streaming Batch Execution & 3 Export Modes ----
  const handleStartBatch = async () => {
    if (!queue.length || batchRunning) return
    if (dimensionWarning) {
      setError(dimensionWarning)
      return
    }
    setError('')

    // Acquire File System Access directory handle synchronously inside the user
    // click gesture BEFORE creating/running the async batch so Chrome/Edge never
    // rejects showDirectoryPicker() after user activation expires.
    let prePickedDir: FileSystemDirectoryHandle | undefined
    if (exportIntent === 'folder') {
      try {
        prePickedDir = await pickLocalExportDirectory()
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return
        setError(err instanceof Error ? err.message : '无法打开本地文件夹选择器')
        return
      }
    }

    setSaveAllOpen(false)
    setBatchViewOpen(true)
    setBatchRunning(true)
    setNotice('')
    setFolderExportResult(null)
    setSavedTemplatesInfo(null)
    setBatchUploadProgress({ done: 0, total: queue.length })

    const controller = new AbortController()
    batchAbortRef.current = controller
    batchIdRef.current = null
    const snapshotMap = new Map<number, { uid: string; override: ImageOverride | undefined }>()
    queue.forEach((q, idx) => {
      snapshotMap.set(idx + 1, { uid: q.uid, override: editState.overrides[q.uid] })
    })
    batchLaunchItemsRef.current = snapshotMap

    try {
      const finished = await runStreamingStudioBatch({
        items: queue.map((q) => ({ file: q.file, override: editState.overrides[q.uid] })),
        recipe: baseRecipe,
        tempWatermarks: tempWatermarksRef.current,
        namePrefix: namePrefix.trim(),
        namingMode,
        signal: controller.signal,
        onBatchCreated: (id) => {
          batchIdRef.current = id
        },
        onUploadProgress: (done, total) => setBatchUploadProgress({ done, total }),
        onStatusUpdate: (st) => setBatchStatus(st),
      })
      setBatchStatus(finished)
      setBatchRunning(false)

      if (finished.status === 'done' && finished.succeeded > 0) {
        if (exportIntent === 'zip') {
          triggerStudioZipDownload(finished.batch_id)
          setNotice(`已完成 ${finished.succeeded} 张处理，已触发 ZIP 下载`)
        } else if (exportIntent === 'folder') {
          await handleExportLocalFolder(finished, prePickedDir)
        } else if (exportIntent === 'templates_and_compose') {
          await handleSaveTemplates(finished.batch_id, true)
        } else {
          setNotice(`批处理完成：成功 ${finished.succeeded} 张${finished.failed ? `，失败 ${finished.failed} 张` : ''}`)
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : '批处理执行失败')
      }
    } finally {
      if (batchAbortRef.current === controller) {
        setBatchRunning(false)
        batchAbortRef.current = null
      }
    }
  }

  const handleCancelBatch = async () => {
    const id = batchIdRef.current || batchStatus?.batch_id
    batchAbortRef.current?.abort()
    if (!id) return
    const pollController = new AbortController()
    batchAbortRef.current = pollController
    setBatchRunning(true)
    try {
      const res = await cancelStudioBatch(id)
      if ('items' in res && Array.isArray(res.items)) {
        setBatchStatus(res)
      } else {
        setBatchStatus((prev) => (prev ? { ...prev, status: res.status as StudioBatchStatus['status'] } : prev))
      }
      if (!['cancelled', 'done', 'failed'].includes(res.status)) {
        setNotice('正在停止批处理任务，等待当前图片收尾…')
        const finalStatus = await pollStudioBatchUntilFinished(
          id,
          (st) => setBatchStatus(st),
          pollController.signal,
        )
        setBatchStatus(finalStatus)
      } else if (!('items' in res && Array.isArray(res.items))) {
        const refreshed = await fetchStudioBatchStatus(id, pollController.signal)
        setBatchStatus(refreshed)
      }
      setNotice('批处理任务已取消')
    } catch (err) {
      if (!pollController.signal.aborted) {
        setError(err instanceof Error ? err.message : '取消失败')
      }
    } finally {
      if (batchAbortRef.current === pollController) {
        setBatchRunning(false)
        batchAbortRef.current = null
      }
    }
  }

  const handleRetryFailedItem = async (index: number) => {
    if (!batchStatus) return
    setError('')
    const controller = new AbortController()
    batchAbortRef.current = controller
    try {
      const snapshot = batchLaunchItemsRef.current.get(index)
      let retryOverride: ImageOverride | null | undefined = undefined
      if (snapshot) {
        const stillInQueue = queue.some((q) => q.uid === snapshot.uid)
        // If still in queue, use its live override (sending `{}` when user cleared it);
        // otherwise use the immutable batch-launch snapshot so queue edits never mis-index.
        retryOverride = stillInQueue
          ? (editState.overrides[snapshot.uid] ?? null)
          : (snapshot.override ?? null)
      }
      await retryStudioBatchItem(batchStatus.batch_id, index, retryOverride)
      setBatchRunning(true)
      const updated = await pollStudioBatchUntilFinished(
        batchStatus.batch_id,
        (st) => setBatchStatus(st),
        controller.signal,
      )
      setBatchStatus(updated)
      setNotice(`第 ${index} 张已重新处理完成`)
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : `第 ${index} 张重试失败`)
      }
    } finally {
      if (batchAbortRef.current === controller) {
        setBatchRunning(false)
        batchAbortRef.current = null
      }
    }
  }

  const handleExportLocalFolder = async (
    targetBatch: StudioBatchStatus,
    prePickedDir?: FileSystemDirectoryHandle,
  ) => {
    setExportBusy('folder')
    setError('')
    try {
      const result = await exportStudioBatchToLocalFolder(targetBatch, {
        parentDir: prePickedDir,
        onProgress: (written, total) => setNotice(`正在写入本地新文件夹：${written} / ${total}`),
      })
      setFolderExportResult(result)
      setNotice(
        `已写入新子目录「${result.folderName}」：成功 ${result.succeeded} 张${result.failed.length ? `，失败 ${result.failed.length} 张` : ''}`,
      )
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return
      setError(err instanceof Error ? err.message : '写入本地文件夹失败')
    } finally {
      setExportBusy('')
    }
  }

  const handleSaveTemplates = async (batchId: string, jumpToCompose: boolean) => {
    setExportBusy('templates')
    setError('')
    try {
      const res = await saveStudioBatchToTemplates(batchId, {
        namePrefix: (templatePrefixInput || namePrefix).trim() || undefined,
      })
      setSavedTemplatesInfo(res)
      if (onSavedToTemplates) {
        const outcome = await onSavedToTemplates(res.templates, { jumpToCompose })
        if (outcome && outcome.ok === false) {
          setNotice('')
          setError(outcome.warning || '已存入共享模板库，但后续载入模板失败，请手动刷新模板库')
          return
        }
        if (outcome && outcome.warning) {
          setNotice(outcome.warning)
          return
        }
      }
      setNotice(`已存入共享模板库 ${res.saved_count} 张${jumpToCompose ? '，已带入海报批量合成' : ''}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : '存入共享模板库失败')
    } finally {
      setExportBusy('')
    }
  }

  // ---- Derived UI metrics ----
  const enabledFeatureCount = useMemo(() => countEnabledFeatures(baseRecipe), [baseRecipe])
  const recipeSummary = useMemo(() => summarizeRecipeFeatures(baseRecipe), [baseRecipe])
  const overrideCount = useMemo(
    () => queue.filter((q) => hasImageOverride(editState.overrides[q.uid])).length,
    [queue, editState.overrides],
  )
  const activeWm = useMemo(
    () => effectiveRecipe.watermarks.find((w) => w.id === activeWmId) || effectiveRecipe.watermarks[0] || null,
    [effectiveRecipe.watermarks, activeWmId],
  )
  const activeTxt = useMemo(
    () => effectiveRecipe.texts.find((t) => t.id === activeTxtId) || effectiveRecipe.texts[0] || null,
    [effectiveRecipe.texts, activeTxtId],
  )
  const activeRecipeName = recipes.find((r) => r.id === activeRecipeId)?.name || null
  const dimensionWarning = useMemo(() => {
    const rc = effectiveRecipe.resize_crop
    if (!rc.enabled || rc.mode === 'original') return null
    const srcW = loadedImage?.naturalWidth || 1280
    const srcH = loadedImage?.naturalHeight || 720
    const dims = resolveCanvasDimensions(srcW, srcH, rc)
    return validateCanvasDimensions(dims.canvasW, dims.canvasH)
  }, [effectiveRecipe.resize_crop, loadedImage])
  const activeWmMissingLogo = useMemo(() => {
    if (!activeWm || activeWm.source_type !== 'logo' || !activeWm.logo_id) return false
    return !logos.some((l) => l.id === activeWm.logo_id)
  }, [activeWm, logos])

  const toggleSection = (key: string) => setOpenSections((prev) => ({ ...prev, [key]: !prev[key] }))
  const showSection = (sec: 'recipes' | 'resize_crop' | 'watermarks' | 'texts' | 'compression' | 'phase2') => {
    if (category === 'all') return true
    if (category === 'recipes') return sec === 'recipes'
    if (category === 'adjust') return sec === 'resize_crop'
    if (category === 'add') return sec === 'watermarks' || sec === 'texts'
    return sec === 'compression' || sec === 'phase2'
  }

  const canvasStyle =
    zoomPct === 'fit'
      ? { maxWidth: '100%', maxHeight: 'calc(100dvh - 285px)', width: 'auto', height: 'auto' }
      : { width: `${zoomPct}%`, maxWidth: 'none', height: 'auto' }

  const activeWmEnabled = effectiveRecipe.watermarks.some((w) => w.enabled && (w.logo_id || w.asset_key))
  const activeTxtEnabled = effectiveRecipe.texts.some((t) => t.enabled && t.content.trim().length > 0)

  return (
    <div className="studio-shell" role="region" aria-label="模板工坊工作台">
      {/* Hidden file pickers */}
      <input ref={fileInputRef} type="file" accept="image/*,.heic,.heif,.avif,.tif,.tiff,.bmp,.webp" multiple onChange={handleFileInput} hidden />
      <input
        ref={folderInputRef}
        type="file"
        accept="image/*,.heic,.heif,.avif,.tif,.tiff,.bmp,.webp"
        multiple
        {...{ webkitdirectory: '', directory: '' }}
        onChange={handleFileInput}
        hidden
      />
      <input ref={logoUploadRef} type="file" accept="image/png,image/webp,image/jpeg" onChange={handleUploadPublicLogo} hidden />
      <input ref={tempWmUploadRef} type="file" accept="image/png,image/webp,image/jpeg" onChange={handleUploadTempWatermark} hidden />

      {/* ---------------- Topbar ---------------- */}
      <header className="studio-topbar">
        <div className="studio-topbar-left">
          <button type="button" className="studio-back-btn" onClick={onClose}>
            ← 返回海报合成
          </button>
          <h2 className="studio-title">
            模板工坊
            <span className="studio-feature-badge">已选功能 {enabledFeatureCount}</span>
          </h2>
          {activeRecipeName && (
            <span className="studio-active-recipe-chip" title={`当前配方：${activeRecipeName}`}>
              配方：{activeRecipeName}
            </span>
          )}
        </div>

        <div className="studio-topbar-right">
          <button
            type="button"
            className="studio-btn"
            disabled={!canUndo(history)}
            onClick={() => setHistory((h) => undoHistory(h))}
            title="撤销 (Ctrl+Z)"
          >
            ↶ 撤销
          </button>
          <button
            type="button"
            className="studio-btn"
            disabled={!canRedo(history)}
            onClick={() => setHistory((h) => redoHistory(h))}
            title="重做 (Ctrl+Shift+Z)"
          >
            ↷ 重做
          </button>
          <button type="button" className="studio-btn" onClick={openSaveRecipeModal}>
            存为配方
          </button>
          <button
            type="button"
            className="studio-btn studio-btn-primary"
            disabled={!queue.length || batchRunning}
            onClick={() => setSaveAllOpen(true)}
          >
            {batchRunning ? '批处理中…' : `保存全部${queue.length ? ` (${queue.length})` : ''} ▾`}
          </button>
        </div>
      </header>

      {/* ---------------- Main Body ---------------- */}
      <div className="studio-body">
        {/* Narrow Category Rail */}
        <nav className="studio-rail" aria-label="模板工坊功能分类">
          {(
            [
              ['all', '⊞', '全部'],
              ['recipes', '★', '配方'],
              ['adjust', '✂', '调整'],
              ['add', '✦', '添加'],
              ['file', '⤓', '文件'],
            ] as Array<[CategoryTab, string, string]>
          ).map(([tab, icon, label]) => (
            <button
              key={tab}
              type="button"
              className={`studio-rail-btn ${category === tab ? 'is-active' : ''}`}
              onClick={() => setCategory(tab)}
              aria-pressed={category === tab}
            >
              <span aria-hidden="true">{icon}</span>
              <span>{label}</span>
            </button>
          ))}
        </nav>

        {/* Left Accordion Drawer */}
        <aside className="studio-drawer" aria-label="批处理参数面板">
          {/* 1. 团队配方库 */}
          {showSection('recipes') && (
            <section className={`studio-section ${activeRecipeId ? 'is-enabled' : ''}`}>
              <div className="studio-section-head" onClick={() => toggleSection('recipes')}>
                <span className="studio-section-title">
                  <i className="studio-section-dot" /> 团队配方库 ({recipes.length})
                </span>
                <div className="studio-section-head-right">
                  <button
                    type="button"
                    className="studio-btn studio-btn-ghost"
                    onClick={(e) => {
                      e.stopPropagation()
                      openSaveRecipeModal()
                    }}
                  >
                    + 新建
                  </button>
                  <span>{openSections.recipes || category === 'recipes' ? '▾' : '▸'}</span>
                </div>
              </div>
              {(openSections.recipes || category === 'recipes') && (
                <div className="studio-section-body">
                  {recipes.length ? (
                    <div className="studio-recipe-list">
                      {recipes.map((rec) => (
                        <div key={rec.id} className={`studio-recipe-card ${activeRecipeId === rec.id ? 'is-active' : ''}`}>
                          <div className="studio-recipe-card-top">
                            <strong title={rec.name}>{rec.name}</strong>
                            <span className="studio-value-tag">{rec.business_tag}</span>
                          </div>
                          {rec.description && <small>{rec.description}</small>}
                          <div className="studio-recipe-actions">
                            <button type="button" className="studio-btn" onClick={() => applyRecipeRecord(rec)}>
                              一键套用
                            </button>
                            <button type="button" className="studio-btn studio-btn-ghost" onClick={() => void handleRenameRecipe(rec)}>
                              重命名
                            </button>
                            <button type="button" className="studio-btn studio-btn-ghost" onClick={() => void handleDeleteRecipe(rec)}>
                              删除
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <small style={{ color: '#848a80' }}>暂无团队配方，配置好参数后点击顶栏「存为配方」。</small>
                  )}
                </div>
              )}
            </section>
          )}

          {/* 2. 裁剪 / 旋转 / 改尺寸 */}
          {showSection('resize_crop') && (
            <section className={`studio-section ${isGeometryActive(effectiveRecipe.resize_crop) ? 'is-enabled' : ''}`}>
              <div className="studio-section-head" onClick={() => toggleSection('resize_crop')}>
                <span className="studio-section-title">
                  <i className="studio-section-dot" /> 裁剪 / 旋转 / 改尺寸
                </span>
                <div className="studio-section-head-right" onClick={(e) => e.stopPropagation()}>
                  <label className="studio-mini-switch" aria-label="开启尺寸调整">
                    <input
                      type="checkbox"
                      checked={effectiveRecipe.resize_crop.enabled}
                      onChange={(e) => {
                        updateResizeCrop({ enabled: e.target.checked })
                        if (e.target.checked) setOpenSections((s) => ({ ...s, resize_crop: true }))
                      }}
                    />
                    <span />
                  </label>
                </div>
              </div>
              {(openSections.resize_crop || category === 'adjust') && (
                <div className="studio-section-body">
                  {/* Quick rotate & flip always available */}
                  <div className="studio-field">
                    <div className="studio-field-row">
                      <label>方向旋转与翻转</label>
                      <span className="studio-value-tag">{effectiveRecipe.resize_crop.rotate}°</span>
                    </div>
                    <div className="studio-seg">
                      <button
                        type="button"
                        onClick={() =>
                          updateResizeCrop({ rotate: (((effectiveRecipe.resize_crop.rotate + 270) % 360) as RotateAngle) })
                        }
                      >
                        ↺ 左转90°
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          updateResizeCrop({ rotate: (((effectiveRecipe.resize_crop.rotate + 90) % 360) as RotateAngle) })
                        }
                      >
                        ↻ 右转90°
                      </button>
                      <button
                        type="button"
                        className={effectiveRecipe.resize_crop.flip_horizontal ? 'is-active' : ''}
                        onClick={() => updateResizeCrop({ flip_horizontal: !effectiveRecipe.resize_crop.flip_horizontal })}
                      >
                        ⇄ 水平
                      </button>
                      <button
                        type="button"
                        className={effectiveRecipe.resize_crop.flip_vertical ? 'is-active' : ''}
                        onClick={() => updateResizeCrop({ flip_vertical: !effectiveRecipe.resize_crop.flip_vertical })}
                      >
                        ⇅ 垂直
                      </button>
                    </div>
                  </div>

                  {effectiveRecipe.resize_crop.enabled && (
                    <>
                      <div className="studio-field">
                        <label>尺寸模式</label>
                        <div className="studio-seg">
                          {(
                            [
                              ['preset', '预设'],
                              ['custom', '自定义'],
                              ['percent', '百分比'],
                              ['original', '原比例'],
                            ] as const
                          ).map(([mode, label]) => (
                            <button
                              key={mode}
                              type="button"
                              className={effectiveRecipe.resize_crop.mode === mode ? 'is-active' : ''}
                              onClick={() => updateResizeCrop({ mode })}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>

                      {effectiveRecipe.resize_crop.mode === 'preset' && (
                        <div className="studio-preset-grid">
                          {PRESET_OPTIONS.map((p) => (
                            <button
                              key={p.value}
                              type="button"
                              className={`studio-preset-btn ${effectiveRecipe.resize_crop.preset === p.value ? 'is-active' : ''}`}
                              onClick={() => updateResizeCrop({ preset: p.value, width: p.width, height: p.height })}
                            >
                              <strong>{p.label}</strong>
                              <small>{p.tag}</small>
                            </button>
                          ))}
                        </div>
                      )}

                      {effectiveRecipe.resize_crop.mode === 'custom' && (
                        <div className="studio-two-col">
                          <div className="studio-field">
                            <label>宽度 (px)</label>
                            <input
                              type="number"
                              min={64}
                              max={4096}
                              className="studio-input"
                              value={effectiveRecipe.resize_crop.width}
                              onChange={(e) => updateResizeCrop({ width: Math.max(64, Math.min(4096, Number(e.target.value) || 64)) })}
                            />
                          </div>
                          <div className="studio-field">
                            <label>高度 (px)</label>
                            <input
                              type="number"
                              min={64}
                              max={4096}
                              className="studio-input"
                              value={effectiveRecipe.resize_crop.height}
                              onChange={(e) => updateResizeCrop({ height: Math.max(64, Math.min(4096, Number(e.target.value) || 64)) })}
                            />
                          </div>
                        </div>
                      )}

                      {effectiveRecipe.resize_crop.mode === 'percent' && (
                        <div className="studio-field">
                          <div className="studio-field-row">
                            <label>等比缩放</label>
                            <span className="studio-value-tag">{effectiveRecipe.resize_crop.percent}%</span>
                          </div>
                          <input
                            type="range"
                            min={10}
                            max={200}
                            step={5}
                            className="studio-range"
                            value={effectiveRecipe.resize_crop.percent}
                            onChange={(e) => updateResizeCrop({ percent: Number(e.target.value) })}
                          />
                        </div>
                      )}

                      {effectiveRecipe.resize_crop.mode !== 'original' && (
                        <>
                          <div className="studio-field">
                            <label>适配方式</label>
                            <div className="studio-seg">
                              <button
                                type="button"
                                className={effectiveRecipe.resize_crop.fit === 'cover' ? 'is-active' : ''}
                                onClick={() => updateResizeCrop({ fit: 'cover' })}
                              >
                                居中裁切 (填满)
                              </button>
                              <button
                                type="button"
                                className={effectiveRecipe.resize_crop.fit === 'contain' ? 'is-active' : ''}
                                onClick={() => updateResizeCrop({ fit: 'contain' })}
                              >
                                等比留白 (完整)
                              </button>
                            </div>
                          </div>

                          {effectiveRecipe.resize_crop.fit === 'contain' && (
                            <div className="studio-field">
                              <label>留白背景色</label>
                              <div className="studio-swatch-row">
                                <input
                                  type="color"
                                  className="studio-color-input"
                                  value={
                                    effectiveRecipe.resize_crop.background_color === 'transparent'
                                      ? '#FFFFFF'
                                      : effectiveRecipe.resize_crop.background_color
                                  }
                                  onChange={(e) => updateResizeCrop({ background_color: e.target.value.toUpperCase() })}
                                />
                                {QUICK_BG_COLORS.map((col) => (
                                  <button
                                    key={col}
                                    type="button"
                                    className={`studio-swatch ${effectiveRecipe.resize_crop.background_color === col ? 'is-active' : ''}`}
                                    style={
                                      col === 'transparent'
                                        ? { background: 'repeating-conic-gradient(#555 0% 25%, #222 0% 50%) 50%/8px 8px' }
                                        : { background: col }
                                    }
                                    title={col === 'transparent' ? '透明底（PNG 保留）' : col}
                                    onClick={() => updateResizeCrop({ background_color: col })}
                                  />
                                ))}
                              </div>
                            </div>
                          )}

                          <div className="studio-field">
                            <div className="studio-field-row">
                              <label>构图水平微调</label>
                              <span className="studio-value-tag">{effectiveRecipe.resize_crop.offset_x_pct}%</span>
                            </div>
                            <input
                              type="range"
                              min={-100}
                              max={100}
                              step={1}
                              className="studio-range"
                              value={effectiveRecipe.resize_crop.offset_x_pct}
                              onChange={(e) => updateResizeCrop({ offset_x_pct: Number(e.target.value) })}
                            />
                          </div>

                          <div className="studio-field">
                            <div className="studio-field-row">
                              <label>构图垂直微调</label>
                              <span className="studio-value-tag">{effectiveRecipe.resize_crop.offset_y_pct}%</span>
                            </div>
                            <input
                              type="range"
                              min={-100}
                              max={100}
                              step={1}
                              className="studio-range"
                              value={effectiveRecipe.resize_crop.offset_y_pct}
                              onChange={(e) => updateResizeCrop({ offset_y_pct: Number(e.target.value) })}
                            />
                          </div>
                        </>
                      )}
                      {dimensionWarning && <div className="studio-warning-box">{dimensionWarning}</div>}
                    </>
                  )}
                </div>
              )}
            </section>
          )}

          {/* 3. 加水印 */}
          {showSection('watermarks') && (
            <section className={`studio-section ${activeWmEnabled ? 'is-enabled' : ''}`}>
              <div className="studio-section-head" onClick={() => toggleSection('watermarks')}>
                <span className="studio-section-title">
                  <i className="studio-section-dot" /> 加水印 ({effectiveRecipe.watermarks.length})
                </span>
                <div className="studio-section-head-right" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    className="studio-btn studio-btn-ghost"
                    onClick={() => {
                      const wm = createDefaultWatermark({ logo_id: logos[0]?.id || '' })
                      mutateBaseRecipe((r) => ({ ...r, watermarks: [...r.watermarks, wm] }))
                      setActiveWmId(wm.id)
                      setOpenSections((s) => ({ ...s, watermarks: true }))
                    }}
                  >
                    + 添加水印
                  </button>
                </div>
              </div>
              {(openSections.watermarks || category === 'add') && (
                <div className="studio-section-body">
                  {/* Public logo library picker */}
                  <div className="studio-field">
                    <div className="studio-field-row">
                      <label>公共 Logo 库</label>
                      <div style={{ display: 'flex', gap: 5 }}>
                        <button type="button" className="studio-btn studio-btn-ghost" onClick={() => logoUploadRef.current?.click()}>
                          + 存公共 Logo
                        </button>
                        <button type="button" className="studio-btn studio-btn-ghost" onClick={() => tempWmUploadRef.current?.click()}>
                          + 临时水印
                        </button>
                      </div>
                    </div>
                    {logos.length > 0 ? (
                      <div className="studio-logo-grid">
                        {logos.map((logo) => (
                          <div
                            key={logo.id}
                            className={`studio-logo-tile ${activeWm?.source_type === 'logo' && activeWm.logo_id === logo.id ? 'is-active' : ''}`}
                            onClick={() => {
                              if (activeWm) {
                                updateWatermarkLayer(activeWm.id, { source_type: 'logo', logo_id: logo.id, enabled: true })
                              } else {
                                const wm = createDefaultWatermark({ source_type: 'logo', logo_id: logo.id })
                                mutateBaseRecipe((r) => ({ ...r, watermarks: [...r.watermarks, wm] }))
                                setActiveWmId(wm.id)
                              }
                            }}
                          >
                            <img src={logo.file_url} alt={logo.name} loading="lazy" />
                            <span title={logo.name}>{logo.name}</span>
                            <button
                              type="button"
                              className="studio-logo-del"
                              aria-label={`删除 Logo ${logo.name}`}
                              onClick={(e) => {
                                e.stopPropagation()
                                void handleDeletePublicLogo(logo)
                              }}
                            >
                              ×
                            </button>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <small style={{ color: '#7e847a' }}>公共 Logo 库为空，点击「+ 存公共 Logo」上传透明底 PNG 供团队复用。</small>
                    )}
                  </div>

                  {/* Layer pills */}
                  {effectiveRecipe.watermarks.length > 0 && (
                    <div className="studio-layer-list">
                      {effectiveRecipe.watermarks.map((w, idx) => (
                        <div
                          key={w.id}
                          className={`studio-layer-pill ${activeWm?.id === w.id ? 'is-active' : ''}`}
                          onClick={() => {
                            setActiveWmId(w.id)
                            setSelectedCanvasLayer({ kind: 'watermark', id: w.id })
                          }}
                        >
                          <span>
                            水印 {idx + 1} · {w.mode === 'tile' ? '平铺' : '单点'}
                            {!w.enabled ? '（已隐藏）' : ''}
                            {w.source_type === 'logo' && w.logo_id && !logos.some((l) => l.id === w.logo_id)
                              ? ' · ⚠ Logo 已删除'
                              : ''}
                          </span>
                          <div style={{ display: 'flex', gap: 4 }}>
                            <button
                              type="button"
                              className="studio-btn studio-btn-ghost"
                              onClick={(e) => {
                                e.stopPropagation()
                                updateWatermarkLayer(w.id, { enabled: !w.enabled })
                              }}
                            >
                              {w.enabled ? '隐' : '显'}
                            </button>
                            <button
                              type="button"
                              className="studio-btn studio-btn-ghost"
                              onClick={(e) => {
                                e.stopPropagation()
                                mutateBaseRecipe((r) => ({
                                  ...r,
                                  watermarks: r.watermarks.filter((item) => item.id !== w.id),
                                }))
                              }}
                            >
                              ×
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Active watermark controls */}
                  {activeWm && (
                    <>
                      {activeWmMissingLogo && (
                        <div className="studio-warning-box">
                          该水印引用的公共 Logo 已不存在或已被删除，请在上方重新选择 Logo，或点击右侧「隐」关闭该图层。
                        </div>
                      )}
                      <div className="studio-field">
                        <label>水印排布</label>
                        <div className="studio-seg">
                          <button
                            type="button"
                            className={activeWm.mode === 'single' ? 'is-active' : ''}
                            onClick={() => updateWatermarkLayer(activeWm.id, { mode: 'single' })}
                          >
                            单点定位
                          </button>
                          <button
                            type="button"
                            className={activeWm.mode === 'tile' ? 'is-active' : ''}
                            onClick={() => updateWatermarkLayer(activeWm.id, { mode: 'tile' })}
                          >
                            全屏平铺
                          </button>
                        </div>
                      </div>

                      <div className="studio-field">
                        <div className="studio-field-row">
                          <label>大小比例</label>
                          <span className="studio-value-tag">{activeWm.scale_pct}%</span>
                        </div>
                        <input
                          type="range"
                          min={4}
                          max={70}
                          step={0.5}
                          className="studio-range"
                          value={activeWm.scale_pct}
                          onChange={(e) => updateWatermarkLayer(activeWm.id, { scale_pct: Number(e.target.value) })}
                        />
                      </div>

                      <div className="studio-field">
                        <div className="studio-field-row">
                          <label>不透明度</label>
                          <span className="studio-value-tag">{Math.round(activeWm.opacity * 100)}%</span>
                        </div>
                        <input
                          type="range"
                          min={0.05}
                          max={1}
                          step={0.05}
                          className="studio-range"
                          value={activeWm.opacity}
                          onChange={(e) => updateWatermarkLayer(activeWm.id, { opacity: Number(e.target.value) })}
                        />
                      </div>

                      {activeWm.mode === 'single' ? (
                        <>
                          <div className="studio-field">
                            <label>九宫格锚点（可直接在画布拖拽）</label>
                            <div className="studio-anchor-grid">
                              {ANCHOR_GRID.map((a) => (
                                <button
                                  key={a.value}
                                  type="button"
                                  className={`studio-anchor-btn ${activeWm.anchor === a.value ? 'is-active' : ''}`}
                                  onClick={() =>
                                    updateWatermarkLayer(activeWm.id, {
                                      anchor: a.value,
                                      offset_x_pct: a.value.includes('left') ? 3 : a.value.includes('right') ? -3 : 0,
                                      offset_y_pct: a.value.includes('top') ? 3 : a.value.includes('bottom') ? -3 : 0,
                                    })
                                  }
                                >
                                  {a.label}
                                </button>
                              ))}
                            </div>
                          </div>

                          <div className="studio-field">
                            <div className="studio-field-row">
                              <label>旋转角度</label>
                              <span className="studio-value-tag">{activeWm.rotation}°</span>
                            </div>
                            <input
                              type="range"
                              min={-180}
                              max={180}
                              step={1}
                              className="studio-range"
                              value={activeWm.rotation}
                              onChange={(e) => updateWatermarkLayer(activeWm.id, { rotation: Number(e.target.value) })}
                            />
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="studio-field">
                            <div className="studio-field-row">
                              <label>平铺角度</label>
                              <span className="studio-value-tag">{activeWm.tile_angle}°</span>
                            </div>
                            <input
                              type="range"
                              min={-90}
                              max={90}
                              step={1}
                              className="studio-range"
                              value={activeWm.tile_angle}
                              onChange={(e) => updateWatermarkLayer(activeWm.id, { tile_angle: Number(e.target.value) })}
                            />
                          </div>
                          <div className="studio-field">
                            <div className="studio-field-row">
                              <label>平铺间距</label>
                              <span className="studio-value-tag">{activeWm.tile_spacing_pct}%</span>
                            </div>
                            <input
                              type="range"
                              min={5}
                              max={60}
                              step={1}
                              className="studio-range"
                              value={activeWm.tile_spacing_pct}
                              onChange={(e) => updateWatermarkLayer(activeWm.id, { tile_spacing_pct: Number(e.target.value) })}
                            />
                          </div>
                        </>
                      )}
                    </>
                  )}
                </div>
              )}
            </section>
          )}

          {/* 4. 加文字 */}
          {showSection('texts') && (
            <section className={`studio-section ${activeTxtEnabled ? 'is-enabled' : ''}`}>
              <div className="studio-section-head" onClick={() => toggleSection('texts')}>
                <span className="studio-section-title">
                  <i className="studio-section-dot" /> 加文字 ({effectiveRecipe.texts.length})
                </span>
                <div className="studio-section-head-right" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    className="studio-btn studio-btn-ghost"
                    onClick={() => {
                      const txt = createDefaultText({ font_id: defaultFontId })
                      mutateBaseRecipe((r) => ({ ...r, texts: [...r.texts, txt] }))
                      setActiveTxtId(txt.id)
                      setOpenSections((s) => ({ ...s, texts: true }))
                    }}
                  >
                    + 添加文字
                  </button>
                </div>
              </div>
              {(openSections.texts || category === 'add') && (
                <div className="studio-section-body">
                  {effectiveRecipe.texts.length > 0 ? (
                    <div className="studio-layer-list">
                      {effectiveRecipe.texts.map((t, idx) => (
                        <div
                          key={t.id}
                          className={`studio-layer-pill ${activeTxt?.id === t.id ? 'is-active' : ''}`}
                          onClick={() => {
                            setActiveTxtId(t.id)
                            setSelectedCanvasLayer({ kind: 'text', id: t.id })
                          }}
                        >
                          <span>
                            文字 {idx + 1}：{t.content.slice(0, 12) || '(空)'}
                          </span>
                          <div style={{ display: 'flex', gap: 4 }}>
                            <button
                              type="button"
                              className="studio-btn studio-btn-ghost"
                              onClick={(e) => {
                                e.stopPropagation()
                                updateTextLayer(t.id, { enabled: !t.enabled })
                              }}
                            >
                              {t.enabled ? '隐' : '显'}
                            </button>
                            <button
                              type="button"
                              className="studio-btn studio-btn-ghost"
                              onClick={(e) => {
                                e.stopPropagation()
                                mutateBaseRecipe((r) => ({
                                  ...r,
                                  texts: r.texts.filter((item) => item.id !== t.id),
                                }))
                              }}
                            >
                              ×
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <small style={{ color: '#7e847a' }}>点击「+ 添加文字」可叠加多段中文标语、活动标签与圆角半透明底框。</small>
                  )}

                  {activeTxt && (
                    <>
                      <div className="studio-field">
                        <label>文字内容</label>
                        <textarea
                          className="studio-textarea"
                          value={activeTxt.content}
                          placeholder="输入活动标语或菜品文案，支持换行"
                          onChange={(e) => updateTextLayer(activeTxt.id, { content: e.target.value })}
                        />
                      </div>

                      <div className="studio-field">
                        <label>字体（前后端同源加载）</label>
                        <select
                          className="studio-select"
                          value={activeTxt.font_id || defaultFontId}
                          onChange={(e) => updateTextLayer(activeTxt.id, { font_id: e.target.value })}
                        >
                          {fonts.map((f) => (
                            <option key={f.id} value={f.id}>
                              {f.display_name} ({f.weight})
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="studio-field">
                        <div className="studio-field-row">
                          <label>字号比例</label>
                          <span className="studio-value-tag">{activeTxt.font_size_pct}%</span>
                        </div>
                        <input
                          type="range"
                          min={1.5}
                          max={16}
                          step={0.2}
                          className="studio-range"
                          value={activeTxt.font_size_pct}
                          onChange={(e) => updateTextLayer(activeTxt.id, { font_size_pct: Number(e.target.value) })}
                        />
                      </div>

                      <div className="studio-field">
                        <label>文字颜色</label>
                        <div className="studio-swatch-row">
                          <input
                            type="color"
                            className="studio-color-input"
                            value={activeTxt.color}
                            onChange={(e) => updateTextLayer(activeTxt.id, { color: e.target.value.toUpperCase() })}
                          />
                          {QUICK_TEXT_COLORS.map((col) => (
                            <button
                              key={col}
                              type="button"
                              className={`studio-swatch ${activeTxt.color === col ? 'is-active' : ''}`}
                              style={{ background: col }}
                              onClick={() => updateTextLayer(activeTxt.id, { color: col })}
                            />
                          ))}
                        </div>
                      </div>

                      <div className="studio-two-col">
                        <div className="studio-field">
                          <label>对齐方式</label>
                          <div className="studio-seg">
                            {(['left', 'center', 'right'] as const).map((al) => (
                              <button
                                key={al}
                                type="button"
                                className={activeTxt.align === al ? 'is-active' : ''}
                                onClick={() => updateTextLayer(activeTxt.id, { align: al })}
                              >
                                {al === 'left' ? '左' : al === 'center' ? '中' : '右'}
                              </button>
                            ))}
                          </div>
                        </div>
                        <div className="studio-field">
                          <label>超宽防截断</label>
                          <div className="studio-seg">
                            <button
                              type="button"
                              className={activeTxt.overflow_mode === 'wrap' ? 'is-active' : ''}
                              onClick={() => updateTextLayer(activeTxt.id, { overflow_mode: 'wrap' })}
                            >
                              折行
                            </button>
                            <button
                              type="button"
                              className={activeTxt.overflow_mode === 'shrink' ? 'is-active' : ''}
                              onClick={() => updateTextLayer(activeTxt.id, { overflow_mode: 'shrink' })}
                            >
                              微缩
                            </button>
                          </div>
                        </div>
                      </div>

                      <div className="studio-field">
                        <label>九宫格锚点（可直接在画布拖拽）</label>
                        <div className="studio-anchor-grid">
                          {ANCHOR_GRID.map((a) => (
                            <button
                              key={a.value}
                              type="button"
                              className={`studio-anchor-btn ${activeTxt.anchor === a.value ? 'is-active' : ''}`}
                              onClick={() =>
                                updateTextLayer(activeTxt.id, {
                                  anchor: a.value,
                                  offset_x_pct: a.value.includes('left') ? 4 : a.value.includes('right') ? -4 : 0,
                                  offset_y_pct: a.value.includes('top') ? 5 : a.value.includes('bottom') ? -5 : 0,
                                })
                              }
                            >
                              {a.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="studio-field">
                        <div className="studio-field-row">
                          <label>最大宽度</label>
                          <span className="studio-value-tag">{activeTxt.max_width_pct}%</span>
                        </div>
                        <input
                          type="range"
                          min={20}
                          max={98}
                          step={2}
                          className="studio-range"
                          value={activeTxt.max_width_pct}
                          onChange={(e) => updateTextLayer(activeTxt.id, { max_width_pct: Number(e.target.value) })}
                        />
                      </div>

                      {/* Stroke / Shadow / Background Pill */}
                      <div className="studio-field-row">
                        <label>文字描边</label>
                        <label className="studio-mini-switch">
                          <input
                            type="checkbox"
                            checked={activeTxt.stroke_enabled}
                            onChange={(e) => updateTextLayer(activeTxt.id, { stroke_enabled: e.target.checked })}
                          />
                          <span />
                        </label>
                      </div>
                      {activeTxt.stroke_enabled && (
                        <div className="studio-two-col">
                          <div className="studio-field">
                            <label>描边色</label>
                            <input
                              type="color"
                              className="studio-color-input"
                              value={activeTxt.stroke_color}
                              onChange={(e) => updateTextLayer(activeTxt.id, { stroke_color: e.target.value.toUpperCase() })}
                            />
                          </div>
                          <div className="studio-field">
                            <label>粗细 ({activeTxt.stroke_width_pct}%)</label>
                            <input
                              type="range"
                              min={0.1}
                              max={1.2}
                              step={0.05}
                              className="studio-range"
                              value={activeTxt.stroke_width_pct}
                              onChange={(e) => updateTextLayer(activeTxt.id, { stroke_width_pct: Number(e.target.value) })}
                            />
                          </div>
                        </div>
                      )}

                      <div className="studio-field-row">
                        <label>文字阴影</label>
                        <label className="studio-mini-switch">
                          <input
                            type="checkbox"
                            checked={activeTxt.shadow_enabled}
                            onChange={(e) => updateTextLayer(activeTxt.id, { shadow_enabled: e.target.checked })}
                          />
                          <span />
                        </label>
                      </div>

                      <div className="studio-field-row">
                        <label>圆角半透明底框</label>
                        <label className="studio-mini-switch">
                          <input
                            type="checkbox"
                            checked={activeTxt.bg_enabled}
                            onChange={(e) => updateTextLayer(activeTxt.id, { bg_enabled: e.target.checked })}
                          />
                          <span />
                        </label>
                      </div>
                      {activeTxt.bg_enabled && (
                        <div className="studio-two-col">
                          <div className="studio-field">
                            <label>底框色</label>
                            <input
                              type="color"
                              className="studio-color-input"
                              value={activeTxt.bg_color}
                              onChange={(e) => updateTextLayer(activeTxt.id, { bg_color: e.target.value.toUpperCase() })}
                            />
                          </div>
                          <div className="studio-field">
                            <label>底框不透明 ({Math.round(activeTxt.bg_opacity * 100)}%)</label>
                            <input
                              type="range"
                              min={0.1}
                              max={1}
                              step={0.05}
                              className="studio-range"
                              value={activeTxt.bg_opacity}
                              onChange={(e) => updateTextLayer(activeTxt.id, { bg_opacity: Number(e.target.value) })}
                            />
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </section>
          )}

          {/* 5. 图片压缩与输出格式 */}
          {showSection('compression') && (
            <section className={`studio-section ${baseRecipe.compression.enabled ? 'is-enabled' : ''}`}>
              <div className="studio-section-head" onClick={() => toggleSection('compression')}>
                <span className="studio-section-title">
                  <i className="studio-section-dot" /> 图片压缩与格式
                </span>
                <div className="studio-section-head-right" onClick={(e) => e.stopPropagation()}>
                  <label className="studio-mini-switch" aria-label="开启保真压缩">
                    <input
                      type="checkbox"
                      checked={baseRecipe.compression.enabled}
                      onChange={(e) =>
                        mutateBaseRecipe((r) => ({ ...r, compression: { ...r.compression, enabled: e.target.checked } }))
                      }
                    />
                    <span />
                  </label>
                </div>
              </div>
              {(openSections.compression || category === 'file') && (
                <div className="studio-section-body">
                  <div className="studio-field">
                    <label>输出格式</label>
                    <div className="studio-seg">
                      {(
                        [
                          ['jpeg', 'JPG'],
                          ['png', 'PNG 无损'],
                          ['original', '原格式'],
                        ] as const
                      ).map(([fmt, label]) => (
                        <button
                          key={fmt}
                          type="button"
                          className={baseRecipe.compression.output_format === fmt ? 'is-active' : ''}
                          onClick={() =>
                            mutateBaseRecipe((r) => ({ ...r, compression: { ...r.compression, output_format: fmt } }))
                          }
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {baseRecipe.compression.enabled ? (
                    <>
                      <div className="studio-field">
                        <label>压缩策略</label>
                        <div className="studio-seg">
                          <button
                            type="button"
                            className={baseRecipe.compression.mode === 'target_kb' ? 'is-active' : ''}
                            onClick={() =>
                              mutateBaseRecipe((r) => ({ ...r, compression: { ...r.compression, mode: 'target_kb' } }))
                            }
                          >
                            目标体积上限
                          </button>
                          <button
                            type="button"
                            className={baseRecipe.compression.mode === 'quality' ? 'is-active' : ''}
                            onClick={() =>
                              mutateBaseRecipe((r) => ({ ...r, compression: { ...r.compression, mode: 'quality' } }))
                            }
                          >
                            质量档位
                          </button>
                        </div>
                      </div>

                      {baseRecipe.compression.mode === 'target_kb' ? (
                        <div className="studio-field">
                          <div className="studio-field-row">
                            <label>上限体积 (KB，亮度优先保真)</label>
                            <span className="studio-value-tag">≤ {baseRecipe.compression.target_kb} KB</span>
                          </div>
                          <div className="studio-seg">
                            {QUICK_TARGET_KBS.map((kb) => (
                              <button
                                key={kb}
                                type="button"
                                className={baseRecipe.compression.target_kb === kb ? 'is-active' : ''}
                                onClick={() =>
                                  mutateBaseRecipe((r) => ({ ...r, compression: { ...r.compression, target_kb: kb } }))
                                }
                              >
                                ≤{kb}K
                              </button>
                            ))}
                          </div>
                          <input
                            type="number"
                            min={50}
                            max={5000}
                            className="studio-input"
                            value={baseRecipe.compression.target_kb}
                            onChange={(e) =>
                              mutateBaseRecipe((r) => ({
                                ...r,
                                compression: {
                                  ...r.compression,
                                  target_kb: Math.max(50, Math.min(5000, Number(e.target.value) || 300)),
                                },
                              }))
                            }
                          />
                        </div>
                      ) : (
                        <div className="studio-field">
                          <div className="studio-field-row">
                            <label>JPEG 质量档位</label>
                            <span className="studio-value-tag">{baseRecipe.compression.quality}%</span>
                          </div>
                          <input
                            type="range"
                            min={50}
                            max={100}
                            step={1}
                            className="studio-range"
                            value={baseRecipe.compression.quality}
                            onChange={(e) =>
                              mutateBaseRecipe((r) => ({
                                ...r,
                                compression: { ...r.compression, quality: Number(e.target.value) },
                              }))
                            }
                          />
                        </div>
                      )}
                      {recipeSummary.pngTargetKbWarning && (
                        <div className="studio-warning-box">{recipeSummary.pngTargetKbWarning}</div>
                      )}
                      {recipeSummary.originalPngHint && (
                        <div className="studio-warning-box">{recipeSummary.originalPngHint}</div>
                      )}
                    </>
                  ) : (
                    <small style={{ color: '#848a80' }}>未开启定向压缩：JPG 默认 Q94 / 4:4:4 最高细节输出，PNG 保留无损透明通道。</small>
                  )}
                </div>
              )}
            </section>
          )}

          {/* Phase 2 preview card */}
          {showSection('phase2') && (
            <div className="studio-phase2-card">
              <strong>格式转换 / 多业务重命名（二期并入）</strong>
              当前可先在主工作台顶栏使用独立的「照片格式转换」与「命名器」工具，二期将支持统一流水线编排。
            </div>
          )}
        </aside>

        {/* ---------------- Center Live Stage ---------------- */}
        <section className="studio-stage-wrap" aria-label="实时预览画布">
          <div className="studio-stage-bar">
            <div className="studio-stage-bar-group">
              <button
                type="button"
                className={`studio-toggle-chip ${perImageMode ? 'is-active' : ''}`}
                disabled={!selectedItem}
                onClick={() => setPerImageMode((v) => !v)}
              >
                <span className="studio-override-dot" style={{ opacity: perImageMode ? 1 : 0.35 }} />
                仅微调当前这张
              </button>
              {hasImageOverride(currentOverride) && (
                <button type="button" className="studio-btn studio-btn-ghost" onClick={resetCurrentImageOverride}>
                  重置本张微调
                </button>
              )}
              <button
                type="button"
                className={`studio-toggle-chip is-orange ${showGuides ? 'is-active' : ''}`}
                onClick={() => setShowGuides((v) => !v)}
              >
                安全区参考线
              </button>
              <button
                type="button"
                className={`studio-toggle-chip is-orange ${showOriginal ? 'is-active' : ''}`}
                disabled={!selectedItem}
                onClick={() => {
                  setServerPreview(null)
                  setShowOriginal((v) => !v)
                }}
              >
                {showOriginal ? '正在看原图' : '对比原图'}
              </button>
            </div>

            <div className="studio-stage-bar-group">
              <div className="studio-seg" style={{ width: 170 }}>
                {(['fit', 50, 100, 150] as const).map((z) => (
                  <button key={String(z)} type="button" className={zoomPct === z ? 'is-active' : ''} onClick={() => setZoomPct(z)}>
                    {z === 'fit' ? '适应' : `${z}%`}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="studio-btn"
                disabled={!selectedItem || previewBusy}
                onClick={() => void handleServerPrecisionPreview()}
              >
                {previewBusy ? '服务端渲染中…' : '服务端精准校验'}
              </button>
              {batchStatus && (
                <button type="button" className="studio-btn" onClick={() => setBatchViewOpen((v) => !v)}>
                  {batchViewOpen ? '返回画布' : '查看批处理结果'}
                </button>
              )}
            </div>
          </div>

          {/* Canvas / Batch Progress Area */}
          <div
            className={`studio-canvas-area ${stageDragging ? 'is-dragging' : ''}`}
            onDragOver={(e) => {
              e.preventDefault()
              setStageDragging(true)
            }}
            onDragLeave={() => setStageDragging(false)}
            onDrop={handleDropFiles}
          >
            {batchViewOpen && batchStatus ? (
              <div className="studio-batch-panel">
                <div className="studio-batch-head">
                  <div>
                    <strong>
                      {batchStatus.status === 'uploading'
                        ? `正在流式上传并处理 (${batchUploadProgress?.done ?? batchStatus.uploaded}/${batchStatus.total})`
                        : batchStatus.status === 'processing'
                          ? `正在批量渲染 (${batchStatus.done}/${batchStatus.total})`
                          : batchStatus.status === 'cancelling'
                            ? '正在取消批处理任务…'
                            : batchStatus.status === 'cancelled'
                              ? '批处理已取消'
                              : batchStatus.status === 'failed'
                                ? '批处理未能完成'
                                : `批处理完成：成功 ${batchStatus.succeeded} 张${batchStatus.failed ? ` · 失败 ${batchStatus.failed} 张` : ''}`}
                    </strong>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {batchRunning && (
                      <button type="button" className="studio-btn studio-btn-danger" onClick={() => void handleCancelBatch()}>
                        取消任务
                      </button>
                    )}
                    <button type="button" className="studio-btn" onClick={() => setBatchViewOpen(false)}>
                      返回编辑
                    </button>
                  </div>
                </div>

                <div className="studio-progress-track">
                  <div
                    className="studio-progress-fill"
                    style={{
                      width: `${batchStatus.total > 0 ? Math.min(100, Math.round((batchStatus.done / batchStatus.total) * 100)) : 0}%`,
                    }}
                  />
                </div>

                <div className="studio-batch-items">
                  {batchStatus.items.map((item) => (
                    <div key={item.index} className="studio-batch-row">
                      <span className="studio-value-tag">#{String(item.index).padStart(2, '0')}</span>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: '#e6e4dc' }}>
                          {item.output_name || item.original_name}
                        </div>
                        <small style={{ color: '#848a80' }}>
                          {formatBytes(item.original_bytes)}
                          {item.output_bytes != null ? ` → ${formatBytes(item.output_bytes)}` : ''}
                          {item.width && item.height ? ` · ${item.width}×${item.height}` : ''}
                          {item.quality ? ` · Q${item.quality}` : ''}
                          {item.luma_priority ? ' · 亮度优先' : ''}
                          {item.error ? ` · ${item.error}` : ''}
                        </small>
                        {item.warnings && item.warnings.length > 0 && (
                          <div className="studio-warning-inline">⚠ {item.warnings.join('；')}</div>
                        )}
                      </div>
                      <span
                        className={`studio-status-pill ${
                          item.status === 'done' ? 'is-done' : item.status === 'failed' ? 'is-failed' : 'is-working'
                        }`}
                      >
                        {item.status === 'done'
                          ? '完成'
                          : item.status === 'failed'
                            ? '失败'
                            : item.status === 'cancelled'
                              ? '已取消'
                              : item.status === 'processing'
                                ? '渲染中'
                                : '排队中'}
                      </span>
                      <div>
                        {(item.status === 'failed' || item.status === 'cancelled') && batchStatus.status !== 'cancelling' ? (
                          <button type="button" className="studio-btn" onClick={() => void handleRetryFailedItem(item.index)}>
                            重试
                          </button>
                        ) : item.status === 'done' && item.output_url ? (
                          <a
                            className="studio-btn"
                            href={`${item.output_url}?download=true`}
                            download={item.output_name || undefined}
                            style={{ textDecoration: 'none' }}
                          >
                            下载
                          </a>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>

                {/* 3 Export landing controls once any image succeeded */}
                {!batchRunning && batchStatus.succeeded > 0 && (
                  <>
                    <div className="studio-batch-exports">
                      <button
                        type="button"
                        className="studio-btn studio-btn-primary"
                        onClick={() => triggerStudioZipDownload(batchStatus.batch_id)}
                      >
                        下载 ZIP ({batchStatus.succeeded} 张)
                      </button>
                      <button
                        type="button"
                        className="studio-btn"
                        disabled={!!exportBusy}
                        onClick={() => void handleExportLocalFolder(batchStatus)}
                        title={canExportToLocalFolder() ? '将在所选目录下自动创建新子目录写入，不覆盖原图' : '需 Chrome / Edge 桌面端'}
                      >
                        {exportBusy === 'folder' ? '正在写入文件夹…' : '写入本地新文件夹'}
                      </button>
                      <input
                        type="text"
                        className="studio-input"
                        style={{ width: 150 }}
                        placeholder="模板前缀（可选）"
                        value={templatePrefixInput}
                        onChange={(e) => setTemplatePrefixInput(e.target.value)}
                      />
                      <button
                        type="button"
                        className="studio-btn"
                        disabled={!!exportBusy}
                        onClick={() => void handleSaveTemplates(batchStatus.batch_id, false)}
                      >
                        存入共享模板库
                      </button>
                      <button
                        type="button"
                        className="studio-btn studio-btn-primary"
                        disabled={!!exportBusy}
                        onClick={() => void handleSaveTemplates(batchStatus.batch_id, true)}
                      >
                        {exportBusy === 'templates' ? '入库中…' : '存入模板库并立即去海报合成 →'}
                      </button>
                    </div>
                    {folderExportResult && (
                      <small style={{ color: '#b7db9f' }}>
                        已写入新目录「{folderExportResult.folderName}」：成功 {folderExportResult.succeeded} 张
                        {folderExportResult.failed.length > 0 ? `，失败 ${folderExportResult.failed.length} 张` : ''}（未覆盖任何原图）
                      </small>
                    )}
                    {savedTemplatesInfo && (
                      <small style={{ color: '#b7db9f' }}>
                        已入库共享模板库：{savedTemplatesInfo.saved_count} 个模板（ID：{savedTemplatesInfo.template_ids.slice(0, 3).join(', ')}
                        {savedTemplatesInfo.template_ids.length > 3 ? '…' : ''}）
                      </small>
                    )}
                  </>
                )}
              </div>
            ) : selectedItem ? (
              <div className="studio-canvas-frame">
                {serverPreview ? (
                  <img
                    className="studio-server-preview-img"
                    src={serverPreview.url}
                    alt="服务端精准渲染结果"
                    style={canvasStyle}
                  />
                ) : (
                  <canvas
                    ref={canvasRef}
                    style={{ ...canvasStyle, cursor: showOriginal ? 'default' : 'grab' }}
                    onPointerDown={handleCanvasPointerDown}
                    onPointerMove={handleCanvasPointerMove}
                    onPointerUp={handleCanvasPointerUp}
                  />
                )}
              </div>
            ) : (
              <div className="studio-stage-empty">
                <strong>拖入一批美食图或模板图，开始批量美化</strong>
                <p>
                  支持统一尺寸裁切、旋转翻转、团队公共 Logo 水印、内置中文字体标语与 &lt;300KB 亮度优先保真压缩；
                  处理完可下载 ZIP、直写本地新子目录或一键存入共享模板库。
                </p>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button type="button" className="studio-btn studio-btn-primary" onClick={() => fileInputRef.current?.click()}>
                    打开图片
                  </button>
                  <button type="button" className="studio-btn" onClick={() => folderInputRef.current?.click()}>
                    打开文件夹
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Server precision verification banner */}
          {serverPreview && !batchViewOpen && (
            <div className="studio-server-banner">
              <div>
                <span>
                  服务端真实输出：{serverPreview.width} × {serverPreview.height} px · {serverPreview.format.toUpperCase()} ·{' '}
                  {formatBytes(serverPreview.originalBytes)} → <strong>{formatBytes(serverPreview.bytes)}</strong>
                  {serverPreview.quality != null ? ` · Q${serverPreview.quality}` : ''}
                  {serverPreview.lumaPriority ? ' · 亮度优先保真' : ''}
                </span>
                {serverPreview.warnings.length > 0 && (
                  <div className="studio-warning-inline">⚠ {serverPreview.warnings.join('；')}</div>
                )}
              </div>
              <button
                type="button"
                className="studio-btn studio-btn-ghost"
                onClick={() => {
                  URL.revokeObjectURL(serverPreview.url)
                  setServerPreview(null)
                }}
              >
                返回实时编辑
              </button>
            </div>
          )}

          {notice && !error && (
            <div className="studio-server-banner">
              <span>{notice}</span>
              <button type="button" className="studio-btn studio-btn-ghost" onClick={() => setNotice('')}>
                ×
              </button>
            </div>
          )}

          {error && (
            <div className="studio-error-banner" role="alert">
              <span>{error}</span>
              <button type="button" className="studio-btn studio-btn-ghost" onClick={() => setError('')}>
                ×
              </button>
            </div>
          )}
        </section>
      </div>

      {/* ---------------- Bottom Thumbnail Queue ---------------- */}
      <footer className="studio-bottom" aria-label="多图缩略图队列">
        <div className="studio-import-controls">
          <div className="studio-import-row">
            <button type="button" className="studio-btn" onClick={() => fileInputRef.current?.click()}>
              + 打开图片
            </button>
            <button type="button" className="studio-btn" onClick={() => folderInputRef.current?.click()}>
              打开文件夹
            </button>
            {queue.length > 0 && (
              <button type="button" className="studio-btn studio-btn-ghost" onClick={clearQueue}>
                清空 {queue.length} 张
              </button>
            )}
          </div>
          <span className="studio-bottom-hint">切换图片预览效果，保存将批量应用</span>
        </div>

        <div className="studio-thumb-strip">
          {queue.map((item) => {
            const active = item.uid === selectedUid
            const hasOv = hasImageOverride(editState.overrides[item.uid])
            return (
              <div
                key={item.uid}
                className={`studio-thumb ${active ? 'is-active' : ''}`}
                onClick={() => {
                  setSelectedUid(item.uid)
                  setBatchViewOpen(false)
                }}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setSelectedUid(item.uid)
                    setBatchViewOpen(false)
                  }
                }}
                title={`${item.name}${hasOv ? '（已单独微调）' : ''}`}
              >
                <img src={item.url} alt={item.name} loading="lazy" />
                <span className="studio-thumb-name">{item.name}</span>
                {hasOv && <i className="studio-thumb-override" title="该图包含单图局部微调" />}
                <button
                  type="button"
                  className="studio-thumb-remove"
                  aria-label={`移除 ${item.name}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    removeQueueItem(item.uid)
                  }}
                >
                  ×
                </button>
              </div>
            )
          })}
        </div>
      </footer>

      {/* ---------------- Save Recipe Modal ---------------- */}
      {saveRecipeOpen && (
        <div className="studio-modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setSaveRecipeOpen(false)}>
          <div className="studio-modal" role="dialog" aria-modal="true" aria-label="保存团队配方">
            <h3>存为团队配方</h3>
            {activeRecipeId && recipes.find((r) => r.id === activeRecipeId)?.created_by !== 'system' && (
              <div className="studio-seg">
                <button
                  type="button"
                  className={recipeSaveMode === 'update' ? 'is-active' : ''}
                  onClick={() => setRecipeSaveMode('update')}
                >
                  覆盖当前配方
                </button>
                <button
                  type="button"
                  className={recipeSaveMode === 'create' ? 'is-active' : ''}
                  onClick={() => setRecipeSaveMode('create')}
                >
                  另存为新配方
                </button>
              </div>
            )}
            <div className="studio-field">
              <label>配方名称</label>
              <input
                type="text"
                className="studio-input"
                placeholder="例如：美团横版主图 + 门店角标"
                value={recipeNameInput}
                onChange={(e) => setRecipeNameInput(e.target.value)}
              />
            </div>
            <div className="studio-field">
              <label>业务标签</label>
              <input
                type="text"
                className="studio-input"
                placeholder="例如：meituan / poster / douyin"
                value={recipeTagInput}
                onChange={(e) => setRecipeTagInput(e.target.value)}
              />
            </div>
            <div className="studio-field">
              <label>用途说明（可选）</label>
              <input
                type="text"
                className="studio-input"
                placeholder="简要说明适用场景"
                value={recipeDescInput}
                onChange={(e) => setRecipeDescInput(e.target.value)}
              />
            </div>
            <div className="studio-modal-actions">
              <button type="button" className="studio-btn" onClick={() => setSaveRecipeOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="studio-btn studio-btn-primary"
                disabled={recipeSaving}
                onClick={() => void handleSaveRecipeSubmit()}
              >
                {recipeSaving ? '保存中…' : '确认保存'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ---------------- Save All 3-Line Confirmation Modal ---------------- */}
      {saveAllOpen && (
        <div className="studio-modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setSaveAllOpen(false)}>
          <div className="studio-modal" role="dialog" aria-modal="true" aria-label="批量保存确认">
            <h3>批量保存确认</h3>
            <div className="studio-summary-box">
              <div>
                <span>处理张数</span>
                <strong>
                  共 {queue.length} 张{overrideCount > 0 ? `（含 ${overrideCount} 张单图微调）` : ''}
                </strong>
              </div>
              <div>
                <span>已开启功能</span>
                <strong>{recipeSummary.featureLabels.join(' · ')}</strong>
              </div>
              <div>
                <span>尺寸与压缩</span>
                <strong>
                  {recipeSummary.sizeLabel} · {recipeSummary.compressionLabel}
                </strong>
              </div>
            </div>
            {recipeSummary.pngTargetKbWarning && (
              <div className="studio-warning-box">{recipeSummary.pngTargetKbWarning}</div>
            )}
            {recipeSummary.originalPngHint && (
              <div className="studio-warning-box">{recipeSummary.originalPngHint}</div>
            )}
            {dimensionWarning && <div className="studio-warning-box">{dimensionWarning}</div>}

            <div className="studio-two-col">
              <div className="studio-field">
                <label>文件/模板名称前缀（可选）</label>
                <input
                  type="text"
                  className="studio-input"
                  placeholder="例如：双12主图"
                  value={namePrefix}
                  onChange={(e) => setNamePrefix(e.target.value)}
                />
              </div>
              <div className="studio-field">
                <label>输出命名方式</label>
                <select
                  className="studio-select"
                  value={namingMode}
                  onChange={(e) => setNamingMode(e.target.value as 'original' | 'sequence')}
                >
                  <option value="original">前缀 + 序号 + 原文件名</option>
                  <option value="sequence">前缀 + 纯序号</option>
                </select>
              </div>
            </div>

            <div className="studio-field">
              <label>完成后导出方式</label>
              <div className="studio-export-choices">
                {(
                  [
                    ['zip', '下载 ZIP 压缩包', '自动打包全部成品下载，兼容所有浏览器'],
                    [
                      'folder',
                      '直接写入本地新文件夹（不覆盖原图）',
                      canExportToLocalFolder()
                        ? '在所选目录下自动创建带时间戳子目录逐张写入'
                        : '当前浏览器不支持，推荐桌面端 Chrome / Edge',
                    ],
                    ['templates_and_compose', '存入共享模板库并立即去海报合成', '入库后自动勾选这批模板并跳转主工作台'],
                    ['batch_only', '先批量渲染（完成后再自由选择导出）', '在结果列表逐张预览、重试失败项后再导出'],
                  ] as Array<[ExportIntent, string, string]>
                ).map(([intent, title, desc]) => (
                  <button
                    key={intent}
                    type="button"
                    className={`studio-export-choice ${exportIntent === intent ? 'is-active' : ''}`}
                    onClick={() => setExportIntent(intent)}
                  >
                    <div>
                      <strong>{title}</strong>
                      <small>{desc}</small>
                    </div>
                    <span>{exportIntent === intent ? '●' : '○'}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="studio-modal-actions">
              <button type="button" className="studio-btn" onClick={() => setSaveAllOpen(false)}>
                取消
              </button>
              <button type="button" className="studio-btn studio-btn-primary" onClick={() => void handleStartBatch()}>
                确认并开始批处理
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
