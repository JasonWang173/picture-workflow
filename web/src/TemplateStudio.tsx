import {
  ArrowLeft, BookmarkPlus, ChevronDown, Crop, Download, Eye, EyeOff, FileArchive, FileOutput, FolderOpen, Replace,
  Grid2X2, History, ImagePlus, Images, Layers3, LayoutGrid, Minimize2, PanelLeft, Redo2, RotateCw,
  ScanLine, SplitSquareHorizontal, Stamp, Trash2, Type, Undo2, ZoomIn, ZoomOut,
} from 'lucide-react'
import {
  droppedStudioInputs, fileError, needsSourceFolder, originalFormat, overwriteIssue, overwriteStudioOriginals,
  pickStudioInputs, type OriginalJob, type StudioInput,
} from './studioFiles'
import { CopySettings, StudioLayers } from './StudioLayers'
import { StudioResults } from './StudioResults'
import { StudioRecent } from './StudioRecent'
import { StudioWatermarkPanel } from './StudioWatermarkPanel'
import { CropFrame, CropPanel } from './StudioCrop'
import { NumberBox, Slider, StudioTextPanel, TextTools } from './StudioTextPanel'
import { fontName, type FontState } from './studioFonts'
import { importIssue, preflightBatch, usedAssetKeys, webpHasAlpha, type StudioLimits, type PreflightResult } from './studioPreflight'
import {
  useCallback,
  useEffect,
  useMemo,
  useLayoutEffect,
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
  snapLayer,
  inverseAnchorOffset,
  renderStudioPreviewCanvas,
  resolveCanvasDimensions,
  type CanvasHitBox,
  type ImagePlacement,
  type StudioFontInfo,
} from './studioCanvas'
import {
  clamp,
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
  editStudio,
  copyImageSettings,
  moveStudioLayer,
  removeStudioLayer,
  type StudioEditState,
  pushHistory,
  redoHistory,
  replaceHistoryPresent,
  summarizeRecipeFeatures,
  undoHistory,
  type AnchorPoint,
  type ImageOverride,
  type StudioHistory,
  type StudioRecipe,
  type TextOverride,
  type WatermarkLayer,
} from './studioRecipe'
import {
  cancelStudioBatch,
  previewStudioFilename,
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
  qualityLabel,
  requestStudioPreview,
  rememberBatch,
  retryStudioItems,
  uploadStudioBatchAsset,
  startStudioBatch,
  runStreamingStudioBatch,
  StudioApiError,
  downloadStudioZip,
  qualityRisks,
  filterResults,
  exportableResults,
  type ResultFilter,
  updateStudioRecipe,
  uploadStudioLogo,
  type LocalFolderExportResult,
  type StudioBatchStatus,
  type StudioLogoRecord,
  type StudioPreviewResult,
  type StudioRecipeRecord,
} from './studioRequest'

const tools = [
  ['all', '全部', LayoutGrid], ['recipes', '配方', Layers3], ['resize_crop', '裁剪', Crop],
  ['texts', '文字', Type], ['watermarks', '水印', Stamp], ['layers', '图层', Grid2X2], ['compression', '输出', FileOutput],
] as const
type CategoryTab = typeof tools[number][0]
type TextHandle = 'nw' | 'ne' | 'sw' | 'se' | 'rotate'
type ExportIntent = 'zip' | 'overwrite' | 'folder'

interface StudioQueueImage extends StudioInput {
  uid: string
  url: string
  name: string
}

export interface TemplateStudioProps {
  onClose: () => void
}

const QUICK_TARGET_KBS = [150, 200, 300, 500]

function loadHtmlImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('图片加载失败'))
    img.src = src
  })
}

export default function TemplateStudio({ onClose }: TemplateStudioProps) {
  // ---- Catalogs from backend ----
  const [fonts, setFonts] = useState<StudioFontInfo[]>([])
  const [defaultFontId, setDefaultFontId] = useState('')
  const [fontStates, setFontStates] = useState<Record<string, FontState>>({})
  const [logos, setLogos] = useState<StudioLogoRecord[]>([])
  const [recipeQuery, setRecipeQuery] = useState('')
  const [recipes, setRecipes] = useState<StudioRecipeRecord[]>([])
  const [logoImagesTick, setLogoImagesTick] = useState(0)
  const logoImagesRef = useRef<Map<string, HTMLImageElement>>(new Map())
  const tempWatermarksRef = useRef<Map<string, File>>(new Map())
  const tempWatermarkUrlsRef = useRef<Map<string, string>>(new Map())

  // ---- Image queue ----
  const [queue, setQueue] = useState<StudioQueueImage[]>([])
  const queueRef = useRef<StudioQueueImage[]>([])
  const activeThumb = useRef<HTMLDivElement | null>(null)
  const [selectedUid, setSelectedUid] = useState<string | null>(null)
  const [loadedImage, setLoadedImage] = useState<HTMLImageElement | null>(null)

  // ---- Editable recipe + per-image overrides inside Undo/Redo history ----
  const [history, setHistory] = useState<StudioHistory<StudioEditState>>(() =>
    createHistory<StudioEditState>({ recipe: createDefaultRecipe(), overrides: {} }),
  )
  const editState = history.present
  const activeRecord = recipes.find(r => r.id === editState.recipeId)
  const activeRecipeId = activeRecord?.id
  const baseRecipe = editState.recipe
  const currentOverride = selectedUid ? editState.overrides[selectedUid] : undefined
  const effectiveRecipe = useMemo(
    () => mergeRecipeOverride(baseRecipe, currentOverride),
    [baseRecipe, currentOverride],
  )

  // ---- UI state ----
  const sliderDrag = useRef<'start' | 'moving' | null>(null)
  const [cropEditing, setCropEditing] = useState(true)
  const [category, setCategory] = useState<CategoryTab>('all')
  const [openSections, setOpenSections] = useState<Record<string, boolean>>({
    recipes: false,
    resize_crop: false,
    watermarks: false,
    texts: true,
    compression: false,
  })
  const [drawerOpen, setDrawerOpen] = useState(true)
  const [handlesHidden, setHandlesHidden] = useState(false)
  const [layerBox, setLayerBox] = useState<CanvasHitBox | null>(null)
  const [inlineEdit, setInlineEdit] = useState<{ id: string; value: string } | null>(null)
  const [activeWmId, setActiveWmId] = useState<string | null>(null)
  const [activeTxtId, setActiveTxtId] = useState<string | null>(null)
  const [selectedCanvasLayer, setSelectedCanvasLayer] = useState<{ kind: 'watermark' | 'text'; id: string } | null>(null)
  const [copyOpen, setCopyOpen] = useState(false)
  const [snapping, setSnapping] = useState(true)
  const [guides, setGuides] = useState<{ x?: number; y?: number }>({})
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
  const previewRequest = useRef<AbortController | null>(null)
  const serverPreviewRef = useRef<StudioPreviewResult | null>(null)

  // ---- Save Recipe modal ----
  const [saveRecipeOpen, setSaveRecipeOpen] = useState(false)
  const [recipeNameInput, setRecipeNameInput] = useState('')
  const [recipeDescInput, setRecipeDescInput] = useState('')
  const [recipeTagInput, setRecipeTagInput] = useState('general')
  const [newRecipeOnly, setNewRecipeOnly] = useState(false)
  const [recipeSaveMode, setRecipeSaveMode] = useState<'create' | 'update'>('create')
  const [recipeSaving, setRecipeSaving] = useState(false)

  // ---- Save All confirmation modal & Batch execution ----
  const [saveAllOpen, setSaveAllOpen] = useState(false)
  const [limits, setLimits] = useState<StudioLimits>()
  const [preflight, setPreflight] = useState<PreflightResult>()
  const [checked, setChecked] = useState(0)
  const [skipIssues, setSkipIssues] = useState(false)
  const [checkAttempt, setCheckAttempt] = useState(0)
  const [namePrefix, setNamePrefix] = useState('')
  const [sequenceStart, setSequenceStart] = useState(1)
  const [namingMode, setNamingMode] = useState<'original' | 'sequence'>('original')
  const [exportIntent, setExportIntent] = useState<ExportIntent>('zip')
  const [reviewFirst, setReviewFirst] = useState(false)
  const [resultFilter, setResultFilter] = useState<ResultFilter>('all')
  const [selection, setSelection] = useState<Set<number> | null>(null)
  const [recentOpen, setRecentOpen] = useState(false)
  const batchAssets = useRef(new Set<string>())
  const [batchRunning, setBatchRunning] = useState(false)
  const [batchUploadProgress, setBatchUploadProgress] = useState<{ done: number; total: number } | null>(null)
  const [batchStatus, setBatchStatus] = useState<StudioBatchStatus | null>(null)
  const [batchViewOpen, setBatchViewOpen] = useState(false)
  const [exportBusy, setExportBusy] = useState('')
  const [folderExportResult, setFolderExportResult] = useState<LocalFolderExportResult | null>(null)
  const [overwriteOpen, setOverwriteOpen] = useState(false)
  const [riskAccepted, setRiskAccepted] = useState(false)
  const [canvasWarning, setCanvasWarning] = useState('')
  const [decodeFailed, setDecodeFailed] = useState(false)
  const [overwritten, setOverwritten] = useState(new Set<number>())
  const [writeProgress, setWriteProgress] = useState('')
  const writeAbort = useRef<AbortController | null>(null)
  const confirmRef = useRef<HTMLDialogElement>(null)
  const [importBusy, setImportBusy] = useState(false)
  const overwriteMode = saveAllOpen && exportIntent === 'overwrite'
  const saveState = useMemo<StudioEditState>(() => overwriteMode ? {
    ...editState, recipe: {
      ...baseRecipe, compression: { ...baseRecipe.compression, output_format: 'original' },
    },
  } : editState, [overwriteMode, editState, baseRecipe])
  const batchAbortRef = useRef<AbortController | null>(null)
  const batchIdRef = useRef<string | null>(null)
  const batchLaunchItemsRef = useRef(new Map<number, string>())

  // ---- Canvas & Drag Refs ----
  const canvasArea = useRef<HTMLDivElement | null>(null)
  const [areaSize, setAreaSize] = useState({ width: 1, height: 1 })
  useLayoutEffect(() => {
    if (!canvasArea.current) return
    const observer = new ResizeObserver(([entry]) => {
      setAreaSize({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(canvasArea.current)
    return () => observer.disconnect()
  }, [])
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const hitBoxesRef = useRef<CanvasHitBox[]>([])
  const placementRef = useRef<ImagePlacement | null>(null)
  const dragStateRef = useRef<{
    kind: 'watermark' | 'text' | 'crop'
    id?: string
    anchor?: AnchorPoint
    handle?: TextHandle
    startScalePct?: number
    rotation?: number
    moved: boolean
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
  const replaceWatermarkId = useRef<string | null>(null)
  const tempWmUploadRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    activeThumb.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [selectedUid])

  useEffect(() => {
    queueRef.current = queue
  }, [queue])

  // Clean up object URLs & active abort controller on unmount
  useEffect(() => {
    return () => {
      previewRequest.current?.abort()
      batchAbortRef.current?.abort()
      writeAbort.current?.abort()
      queueRef.current.forEach((item) => URL.revokeObjectURL(item.url))
      for (const url of tempWatermarkUrlsRef.current.values()) URL.revokeObjectURL(url)
      if (serverPreviewRef.current) URL.revokeObjectURL(serverPreviewRef.current.url)
    }
  }, [])

  useEffect(() => {
    if (!overwriteOpen) { setRiskAccepted(false); return }
    const dialog = confirmRef.current!
    dialog.showModal()
    return () => dialog.close()
  }, [overwriteOpen])

  useEffect(() => {
    if (!exportBusy) return
    const guard = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true }
    window.addEventListener('beforeunload', guard)
    return () => window.removeEventListener('beforeunload', guard)
  }, [exportBusy])

  // Keep temporary images alive for undo/redo, but not indefinitely after history eviction.
  useEffect(() => {
    if (!tempWatermarksRef.current.size) return
    const keep = new Set<string>()
    for (const step of [...history.past, history.present, ...history.future]) {
      for (const w of step.recipe.watermarks) if (w.asset_key) keep.add(w.asset_key)
      for (const override of Object.values(step.overrides)) {
        for (const w of Object.values(override.watermarks || {})) if (w.asset_key) keep.add(w.asset_key)
      }
    }
    for (const [key, url] of tempWatermarkUrlsRef.current) {
      if (keep.has(key)) continue
      URL.revokeObjectURL(url)
      tempWatermarksRef.current.delete(key)
      tempWatermarkUrlsRef.current.delete(key)
      logoImagesRef.current.delete('temp:' + key)
    }
  }, [history])

  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/studio/limits', { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error()
      setLimits(await response.json())
    }).catch(() => {
      if (!controller.signal.aborted) setError('无法获取服务器限制，请检查网络后重试')
    })
    return () => controller.abort()
  }, [checkAttempt])

  useEffect(() => {
    if (!saveAllOpen) return
    const controller = new AbortController()
    setSkipIssues(false)
    setChecked(0)
    setPreflight(undefined)
    if (!limits) {
      setPreflight({ issues: [], usable: 0, error: '无法读取服务器限制，请重新检查' })
      return
    }
    void preflightBatch(queue, saveState, limits, tempWatermarksRef.current, new Set(logos.map(l => l.id)),
      controller.signal, n => { if (!controller.signal.aborted) setChecked(n) }, defaultFontId, overwriteMode ? overwriteIssue : undefined)
      .then(result => { if (!controller.signal.aborted) setPreflight(result) })
      .catch(err => {
        if (!controller.signal.aborted) setPreflight({ issues: [], usable: 0, error: err.message || '预检失败' })
      })
    return () => controller.abort()
  }, [saveAllOpen, queue, saveState, limits, logos, checkAttempt, defaultFontId, overwriteMode])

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
      } catch (err) {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : '模板工坊数据加载失败')
        }
      }
    })()
    return () => controller.abort()
  }, [])

  // A drag changes the layer list every frame. Only repaint for fonts we
  // have not already loaded, even when several layers share one typeface.
  const requestedFonts = useRef(new Set<string>())
  const loadFont = useCallback((info: StudioFontInfo) => {
    requestedFonts.current.add(info.id)
    setFontStates(states => ({ ...states, [info.id]: 'loading' }))
    void ensureStudioFontLoaded(info).then(ok => {
      setFontStates(states => ({ ...states, [info.id]: ok ? 'ready' : 'failed' }))
    })
  }, [])
  useEffect(() => {
    for (const layer of effectiveRecipe.texts) {
      if (!layer.enabled) continue
      const info = fonts.find(font => font.id === layer.font_id) || fonts.find(font => font.id === defaultFontId)
      if (!info || requestedFonts.current.has(info.id)) continue
      loadFont(info)
    }
  }, [effectiveRecipe.texts, fonts, defaultFontId, loadFont])
  const failedFont = fonts.find(font => fontStates[font.id] === 'failed'
    && effectiveRecipe.texts.some(layer => layer.enabled && (layer.font_id || defaultFontId) === font.id))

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
    setLoadedImage(null)
    setDecodeFailed(false)
    setLayerBox(null)
    setCanvasWarning('')
    if (!selectedItem) return
    let cancelled = false
    void loadHtmlImage(selectedItem.url)
      .then((img) => {
        if (!cancelled) setLoadedImage(img)
      })
      .catch(() => {
        if (!cancelled) {
          setLoadedImage(null)
          setDecodeFailed(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [selectedItem])

  // An older precision render must never cover a newer edit.
  useEffect(() => {
    previewRequest.current?.abort()
    setPreviewBusy(false)
    setShowOriginal(false)
    if (serverPreviewRef.current) URL.revokeObjectURL(serverPreviewRef.current.url)
    serverPreviewRef.current = null
    setServerPreview(null)
  }, [effectiveRecipe, selectedUid, logos])

  useEffect(() => {
    if (!notice) return
    const timeout = window.setTimeout(() => setNotice(''), 3500)
    return () => window.clearTimeout(timeout)
  }, [notice])

  // Keep selection geometry and the canvas in the same paint.
  const crop = effectiveRecipe.resize_crop
  const showCropFrame = cropEditing && category === 'resize_crop' && crop.enabled && crop.fit === 'cover'
    && !showOriginal && !serverPreview && !batchViewOpen && !!loadedImage && !['original', 'percent'].includes(crop.mode)
  useLayoutEffect(() => {
    if (!canvasRef.current || !loadedImage || serverPreview || batchViewOpen || showCropFrame) return
    const result = renderStudioPreviewCanvas({
      canvas: canvasRef.current,
      source: loadedImage,
      sourceType: selectedItem?.file.type,
      recipe: effectiveRecipe,
      logoImages: logoImagesRef.current,
      fonts,
      defaultFontId,
      showGuides,
      showOriginal,
      maxRenderEdge: zoomPct === 100 || zoomPct === 150 ? 8192 : 1600,
    })
    const clipped = result.hitBoxes.find(box => box.overflow)
    setCanvasWarning(clipped
      ? (clipped.kind === 'text' ? '文字' : '水印') + '可能超出画布，请调整大小或位置，使用成品预览检查边缘。'
      : zoomPct !== 'fit' && result.renderScale < Math.min(1, zoomPct / 100) ? '大图编辑预览已缩小，可用成品预览核对原像素。' : '')
    setLayerBox(result.hitBoxes.find((box) => box.kind === selectedCanvasLayer?.kind && box.id === selectedCanvasLayer.id) ?? null)
    hitBoxesRef.current = result.hitBoxes
    placementRef.current = result.placement
  }, [
    loadedImage,
    selectedItem,
    showCropFrame,
    effectiveRecipe,
    fonts,
    defaultFontId,
    fontStates,
    logoImagesTick,
    showGuides,
    showOriginal,
    zoomPct,
    selectedCanvasLayer,
    serverPreview,
    batchViewOpen,
  ])

  // ---- State Mutation Helpers (Respecting Per-Image Mode & Undo/Redo) ----
  const commitEdit = useCallback((updater: (prev: StudioEditState) => StudioEditState) => {
    // One undo step for a whole slider drag, even if it fires many input events.
    const combine = sliderDrag.current === 'moving'
    if (sliderDrag.current) sliderDrag.current = 'moving'
    setHistory(h => combine ? replaceHistoryPresent(h, updater(h.present)) : pushHistory(h, updater(h.present)))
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

  const edit = (prev: StudioEditState, patch: ImageOverride) => editStudio(prev, selectedUid, perImageMode, patch)
  const updateResizeCrop = (resize_crop: Partial<StudioRecipe['resize_crop']>) =>
    commitEdit(prev => edit(prev, { resize_crop }))
  const updateWatermarkLayer = (id: string, patch: Partial<WatermarkLayer>) =>
    effectiveRecipe.watermarks.find(w => w.id === id)?.locked
      ? setError('水印已锁定，请先在图层中解锁。')
      : commitEdit(prev => edit(prev, { watermarks: { [id]: patch } }))
  const updateTextLayer = (id: string, patch: TextOverride) => {
    if (effectiveRecipe.texts.find(t => t.id === id)?.locked) return
    setHandlesHidden(false)
    commitEdit(prev => edit(prev, { texts: { [id]: patch } }))
  }

  const canAdd = (kind: 'texts' | 'watermarks') => {
    const limit = kind === 'texts' ? 24 : 16
    const shared = baseRecipe[kind].length
    if (perImageMode) return effectiveRecipe[kind].length < limit
    return shared < limit && queue.every(item =>
      shared + Object.values(editState.overrides[item.uid]?.[kind] ?? {}).filter(layer => layer.added).length < limit)
  }
  const addWatermark = (wm: WatermarkLayer) => {
    if (!canAdd('watermarks')) {
      setError('每张图片最多可添加 16 个水印')
      return
    }
    const { id, ...values } = wm
    commitEdit(prev => edit(prev, { watermarks: { [id]: { ...values, added: true } } }))
    setActiveWmId(id)
    setHandlesHidden(false)
    setSelectedCanvasLayer({ kind: 'watermark', id })
    setOpenSections(prev => ({ ...prev, watermarks: true }))
    setShowOriginal(false)
  }

  const selectWatermark = (id: string) => {
    setHandlesHidden(false)
    setActiveWmId(id)
    setSelectedCanvasLayer({ kind: 'watermark', id })
    setShowOriginal(false)
    setBatchViewOpen(false)
  }

  const selectText = (id: string) => {
    setActiveTxtId(id)
    setHandlesHidden(false)
    setSelectedCanvasLayer({ kind: 'text', id })
    setShowOriginal(false)
    setBatchViewOpen(false)
    setOpenSections((prev) => ({ ...prev, texts: true }))
    if (category !== 'all') setCategory('texts')
  }

  const addText = (style: TextOverride = {}) => {
    if (!canAdd('texts')) {
      setError('每张图片最多可添加 24 个文字图层')
      return
    }
    const regular = fonts.find((f) => f.id === 'noto-sans-sc-regular')
    const layer = createDefaultText({
      font_id: regular?.id || defaultFontId || 'noto-sans-sc-regular',
      offset_y_pct: (effectiveRecipe.texts.length % 4) * 12,
      ...style,
    })
    const { id, ...values } = layer
    commitEdit(prev => edit(prev, { texts: { [id]: { ...values, added: true } } }))
    selectText(layer.id)
  }

  const removeText = (id: string) => {
    commitEdit(prev => removeStudioLayer(prev, selectedUid, perImageMode, 'texts', id))
    if (selectedCanvasLayer?.id === id) setSelectedCanvasLayer(null)
  }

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

      if (overwriteOpen || target?.closest('dialog')) return
      if (saveAllOpen || saveRecipeOpen || recentOpen) {
        if (event.key === 'Escape' && !event.isComposing) setRecentOpen(false)
        if (event.key === 'Escape' && !event.isComposing) {
          setSaveAllOpen(false)
          setSaveRecipeOpen(false)
        }
        return
      }
      if (batchViewOpen) return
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
      if (!isEditable && queue.length > 1) {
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
  }, [queue, selectedUid, saveAllOpen, saveRecipeOpen, recentOpen, overwriteOpen, batchViewOpen])

  // ---- Import / Queue management ----
  const appendFiles = (files: StudioInput[]) => {
    const valid = files.filter(({ file }) => !importIssue(file, limits))
    const skipped = files.length - valid.length
    if (!valid.length) {
      setError(files.length ? files[0].file.name + ' · ' + importIssue(files[0].file, limits) : '未找到图片文件')
      return
    }
    if (limits && valid.length + queueRef.current.length > limits.max_files) {
      setError(`每批最多 ${limits.max_files} 张，已有 ${queueRef.current.length} 张，请分批导入`)
      return
    }
    const additions: StudioQueueImage[] = valid.map(input => ({
      ...input,
      uid: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      url: URL.createObjectURL(input.file),
      name: input.file.name,
    }))
    setQueue(prev => [...prev, ...additions])
    setSelectedUid(prev => prev || additions[0].uid)
    setBatchViewOpen(false)
    setError('')
    setNotice(skipped ? `已导入 ${valid.length} 张，跳过 ${skipped} 个不支持或过大的文件` : '')
  }

  const handleFileInput = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files || [])
    if (files.length) appendFiles(files.map(file => ({ file })))
    event.target.value = ''
  }

  const importLocked = importBusy || batchRunning || !!exportBusy
  const importImages = async (folder: boolean, drop?: DataTransfer) => {
    if (importLocked) return
    const remaining = (limits?.max_files ?? 1000) - queue.length
    setImportBusy(true)
    try {
      const items = drop ? await droppedStudioInputs(drop, remaining, limits)
        : await pickStudioInputs(folder, remaining, limits)
      if (items) appendFiles(items)
      else (folder ? folderInputRef : fileInputRef).current?.click()
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return
      if (!drop && err instanceof Error && err.name === 'SecurityError') {
        (folder ? folderInputRef : fileInputRef).current?.click()
      } else setError(fileError(err))
    } finally {
      setImportBusy(false)
    }
  }

  const handleDropFiles = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setStageDragging(false)
    void importImages(false, event.dataTransfer)
  }

  const removeQueueItem = (uid: string) => {
    const index = queue.findIndex(item => item.uid === uid)
    if (index < 0) return
    URL.revokeObjectURL(queue[index].url)
    const next = queue.filter(item => item.uid !== uid)
    setQueue(next)
    if (selectedUid === uid) setSelectedUid(next[Math.min(index, next.length - 1)]?.uid ?? null)
    if (!next.length) {
      setPerImageMode(false)
      setBatchViewOpen(false)
    }
  }

  const clearQueue = () => {
    queue.forEach((item) => URL.revokeObjectURL(item.url))
    setQueue([])
    setPerImageMode(false)
    setSelectedUid(null)
    setLoadedImage(null)
    setBatchViewOpen(false)
    setBatchStatus(null)
    commitEdit((prev) => ({ ...prev, overrides: {} }))
  }

  // ---- Canvas Direct Manipulation (Drag Watermark / Text / Crop) ----
  const pointerToLogical = (event: { clientX: number; clientY: number }): { x: number; y: number } | null => {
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
    if (showOriginal || serverPreview || !event.isPrimary || event.button !== 0) return
    const pt = pointerToLogical(event)
    const placement = placementRef.current
    if (!pt || !placement) return

    const hit = hitTestCanvas(hitBoxesRef.current, pt.x, pt.y)
    if (hit) {
      event.currentTarget.setPointerCapture(event.pointerId)
      // Keep the canvas at its current size until the pointer is released.
      if (hit.kind === 'text' && inspecting) selectText(hit.id)
      dragStateRef.current = {
        moved: false,
        kind: hit.kind,
        id: hit.id,
        anchor: hit.anchor,
        rotation: hit.rotation,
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

    if (hitTestCanvas(hitBoxesRef.current, pt.x, pt.y, true)?.locked) return
    // Background drag -> crop offset adjustment when cover/contain has slack
    if (effectiveRecipe.resize_crop.enabled && (placement.slackX > 0 || placement.slackY > 0)) {
      event.currentTarget.setPointerCapture(event.pointerId)
      setHandlesHidden(true)
      dragStateRef.current = {
        moved: false,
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
      setHandlesHidden(true)
      if (selectedCanvasLayer?.kind === 'watermark') setSelectedCanvasLayer(null)
    }
  }

  const startLayerTransform = (event: ReactPointerEvent<HTMLButtonElement>, handle: TextHandle) => {
    const layer = layerBox?.kind === 'text' ? activeTxt : activeWm
    if (!layerBox || !layer || layer.locked || !canvasRef.current || !event.isPrimary || event.button !== 0) return
    event.preventDefault()
    const pt = pointerToLogical(event)
    if (!pt) return
    canvasRef.current.setPointerCapture(event.pointerId)
    dragStateRef.current = {
      moved: false, handle, id: layer.id, kind: layerBox.kind, anchor: layer.anchor,
      startScalePct: 'font_size_pct' in layer ? layer.font_size_pct : layer.scale_pct, rotation: layer.rotation,
      elemW: layerBox.w, elemH: layerBox.h, startElemX: layerBox.x, startElemY: layerBox.y,
      startPointerX: pt.x, startPointerY: pt.y, startOffsetX: 0, startOffsetY: 0,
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

    if (!drag.moved) {
      if (Math.hypot(dx, dy) < 1) return
      drag.moved = true
      setHistory((h) => pushHistory(h, { ...h.present }))
    }

    if (drag.handle && drag.id && drag.anchor && drag.startScalePct) {
      const cx = drag.startElemX + drag.elemW / 2
      const cy = drag.startElemY + drag.elemH / 2
      const angle = drag.rotation ?? 0
      let patch: TextOverride
      if (drag.handle === 'rotate') {
        const delta = Math.atan2(pt.y - cy, pt.x - cx) - Math.atan2(drag.startPointerY - cy, drag.startPointerX - cx)
        const rotation = Math.round(angle + delta * 180 / Math.PI)
        patch = { rotation: (rotation + 540) % 360 - 180 }
      } else {
        // Project the pointer onto the original diagonal. Keep the opposite corner fixed.
        const rad = angle * Math.PI / 180
        const w = drag.handle.endsWith('e') ? drag.elemW : -drag.elemW
        const h = drag.handle.startsWith('s') ? drag.elemH : -drag.elemH
        const vx = Math.cos(rad) * w - Math.sin(rad) * h
        const vy = Math.sin(rad) * w + Math.cos(rad) * h
        const factor = 1 + (dx * vx + dy * vy) / (w * w + h * h)
        const fontPct = drag.kind === 'watermark'
          ? clamp(drag.startScalePct * factor, 1, 100)
          : clamp(drag.startScalePct * factor, 0.8, 30)
        const scale = fontPct / drag.startScalePct
        const newW = drag.elemW * scale
        const newH = drag.elemH * scale
        patch = {
          font_size_pct: fontPct,
          ...inverseAnchorOffset(placement.canvasW, placement.canvasH, newW, newH, drag.anchor,
            cx + vx * (scale - 1) / 2 - newW / 2, cy + vy * (scale - 1) / 2 - newH / 2, angle),
        }
      }
      const id = drag.id
      const { font_size_pct, ...common } = patch
      const changes = drag.kind === 'watermark'
        ? { watermarks: { [id]: font_size_pct ? { ...common, scale_pct: font_size_pct } : common } }
        : { texts: { [id]: patch } }
      setHistory(h => replaceHistoryPresent(h, edit(h.present, changes)))
      return
    }

    if (drag.kind === 'crop') {
      const nextOffsets = applyCropDragDelta(placement, drag.startOffsetX, drag.startOffsetY, dx, dy)
      setHistory(h => replaceHistoryPresent(h, edit(h.present, { resize_crop: nextOffsets })))
      return
    }

    if (drag.id && drag.anchor) {
      const moving = {
        id: drag.id, kind: drag.kind, x: drag.startElemX + dx, y: drag.startElemY + dy,
        w: drag.elemW, h: drag.elemH, rotation: drag.rotation,
      }
      const scale = placement.canvasW / Math.max(1, event.currentTarget.getBoundingClientRect().width)
      const aligned = snapping && !event.altKey
        ? snapLayer(moving, hitBoxesRef.current, placement.canvasW, placement.canvasH, 5 * scale)
        : { ...moving, guides: {} }
      setGuides(aligned.guides)
      const nextOffsets = inverseAnchorOffset(
        placement.canvasW,
        placement.canvasH,
        drag.elemW,
        drag.elemH,
        drag.anchor,
        aligned.x,
        aligned.y,
        drag.rotation,
      )
      const key = drag.kind === 'watermark' ? 'watermarks' : 'texts'
      const patch = { [key]: { [drag.id]: nextOffsets } }
      setHistory(h => replaceHistoryPresent(h, edit(h.present, patch)))
    }
  }

  const handleCanvasPointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = dragStateRef.current
    if (drag) {
      setGuides({})
      dragStateRef.current = null
      if (!drag.handle && drag.id && event.type !== 'pointercancel') {
        if (drag.kind === 'text') selectText(drag.id)
        if (drag.kind === 'watermark') {
          selectWatermark(drag.id)
          setCategory('watermarks')
          setDrawerOpen(true)
          setOpenSections(s => ({ ...s, watermarks: true }))
        }
      }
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
      if (activeWm) {
        selectWatermark(activeWm.id)
        updateWatermarkLayer(activeWm.id, { source_type: 'logo', asset_key: '', logo_id: created.id, enabled: true })
      } else {
        const wm = createDefaultWatermark({ opacity: 1, source_type: 'logo', logo_id: created.id })
        addWatermark(wm)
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
    const replaceId = replaceWatermarkId.current
    replaceWatermarkId.current = null
    if (!/\.(?:webp|png|jpe?g)$/i.test(file.name) || importIssue(file, limits)) {
      setError('临时水印请选择有效的 PNG / WebP / JPG 图片')
      return
    }
    if (limits && file.size > limits.max_logo_bytes) {
      setError('水印文件超过大小限制')
      return
    }
    const assetKey = `tmp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    const url = URL.createObjectURL(file)
    try {
      const img = await loadHtmlImage(url)
      if (limits && img.naturalWidth * img.naturalHeight > limits.max_pixels) throw new Error('水印尺寸过大')
      tempWatermarksRef.current.set(assetKey, file)
      tempWatermarkUrlsRef.current.set(assetKey, url)
      logoImagesRef.current.set(`temp:${assetKey}`, img)
      setLogoImagesTick((v) => v + 1)
      if (replaceId) {
        selectWatermark(replaceId)
        updateWatermarkLayer(replaceId, { source_type: 'temp', asset_key: assetKey, logo_id: '', enabled: true })
      } else {
        const wm = createDefaultWatermark({ opacity: 1, source_type: 'temp', asset_key: assetKey })
        addWatermark(wm)
      }
      setNotice(`本次编辑使用「${file.name}」，存为团队配方请先存入公共 Logo 库`)
    } catch {
      URL.revokeObjectURL(url)
      tempWatermarkUrlsRef.current.delete(assetKey)
      tempWatermarksRef.current.delete(assetKey)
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
    if (overrideCount && !window.confirm('套用配方会重置这批图片的单图微调，可以撤销。继续套用吗？')) return
    commitEdit(() => ({ recipe: normalized, overrides: {}, recipeId: rec.id, recipeVersion: rec.updated_at }))
    setPerImageMode(false)
    const missingLogoWm = normalized.watermarks.find(
      (w) => w.source_type === 'logo' && w.logo_id && !logos.some((l) => l.id === w.logo_id),
    )
    setActiveWmId(missingLogoWm?.id || normalized.watermarks[0]?.id || null)
    setActiveTxtId(normalized.texts[0]?.id || null)
    setSelectedCanvasLayer(null)
    if (missingLogoWm) {
      setCategory('watermarks')
      setOpenSections((prev) => ({ ...prev, watermarks: true }))
      setError(`配方「${rec.name}」引用的公共 Logo 已被删除，请在左侧「加水印」面板重新选择 Logo 或隐藏该图层`)
      setNotice('')
    } else {
      setError('')
      setNotice('')
    }
  }

  const openSaveRecipeModal = (create = false) => {
    setError('')
    setNewRecipeOnly(create)
    const current = create ? undefined : activeRecord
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
      if (!newRecipeOnly && recipeSaveMode === 'update' && activeRecipeId) {
        const updated = await updateStudioRecipe(activeRecipeId, {
          expected_updated_at: editState.recipeVersion,
          name: cleanName,
          description: recipeDescInput.trim(),
          business_tag: recipeTagInput.trim() || 'general',
          recipe: baseRecipe,
        })
        setRecipes((prev) => prev.map((r) => (r.id === updated.id ? updated : r)))
        setHistory(h => replaceHistoryPresent(h, { ...h.present, recipeVersion: updated.updated_at }))
        setNotice(`已更新团队配方「${updated.name}」`)
      } else {
        const created = await createStudioRecipe({
          name: cleanName,
          description: recipeDescInput.trim(),
          business_tag: recipeTagInput.trim() || 'general',
          recipe: baseRecipe,
        })
        setRecipes((prev) => [created, ...prev])
        setHistory(h => replaceHistoryPresent(h, { ...h.present, recipeId: created.id, recipeVersion: created.updated_at }))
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
      const updated = await updateStudioRecipe(rec.id, { name: nextName.trim(), expected_updated_at: rec.updated_at })
      if (activeRecipeId === rec.id) setHistory(h => replaceHistoryPresent(h, { ...h.present, recipeVersion: updated.updated_at }))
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
      setNotice(`已删除配方「${rec.name}」`)
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除配方失败')
    }
  }

  // ---- Server Precision Preview Verification ----
  const handleServerPrecisionPreview = async () => {
    if (!selectedItem || previewBusy) return
    if (serverPreviewRef.current) {
      setShowOriginal(false)
      setError('')
      setServerPreview(serverPreviewRef.current)
      return
    }
    const controller = new AbortController()
    previewRequest.current = controller
    setPreviewBusy(true)
    setError('')
    try {
      const result = await requestStudioPreview({
        signal: controller.signal,
        file: selectedItem.file,
        recipe: baseRecipe,
        override: currentOverride,
        tempWatermarks: tempWatermarksRef.current,
      })
      if (controller.signal.aborted) {
        URL.revokeObjectURL(result.url)
        return
      }
      serverPreviewRef.current = result
      setServerPreview(result)
      setShowOriginal(false)
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '服务端精准校验失败')
    } finally {
      if (previewRequest.current === controller) setPreviewBusy(false)
    }
  }

  // ---- Streaming Batch Execution & 3 Export Modes ----
  const exportZip = async (batch: StudioBatchStatus, indices?: number[]) => {
    if (writeAbort.current) return
    const controller = new AbortController()
    writeAbort.current = controller
    setError('')
    setExportBusy('zip')
    try {
      await downloadStudioZip(batch, indices, controller.signal)
      setNotice('已请求浏览器下载 ZIP，可在下载列表查看进度。')
    } catch (err) {
      if (!controller.signal.aborted) setError((err instanceof Error ? err.message : '下载失败') + '。成品仍在，可直接重试下载。')
    } finally {
      writeAbort.current = null
      setExportBusy('')
    }
  }

  const handleStartBatch = async () => {
    if (!queue.length || importLocked) return
    if (!preflight || preflight.error || !preflight.usable || (preflight.issues.length && !skipIssues)) return
    const excluded = new Set(preflight.issues.map(item => item.uid))
    const selectedQueue = queue.filter(item => !excluded.has(item.uid))
    setError('')

    // Acquire File System Access directory handle synchronously inside the user
    // click gesture BEFORE creating/running the async batch so Chrome/Edge never
    // rejects showDirectoryPicker() after user activation expires.
    let prePickedDir: FileSystemDirectoryHandle | undefined
    if (!reviewFirst && exportIntent === 'folder') {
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
    setOverwritten(new Set())
    setBatchStatus(null)
    setSelection(null)
    setResultFilter('all')
    setBatchUploadProgress({ done: 0, total: selectedQueue.length })

    const controller = new AbortController()
    batchAbortRef.current = controller
    batchIdRef.current = null
    const snapshotMap = new Map<number, string>()
    selectedQueue.forEach((q, idx) => {
      snapshotMap.set(idx + 1, q.uid)
    })
    batchLaunchItemsRef.current = snapshotMap
    batchAssets.current = new Set(selectedQueue.flatMap(q => usedAssetKeys(
      mergeRecipeOverride(baseRecipe, editState.overrides[q.uid]),
    )))

    try {
      const finished = await runStreamingStudioBatch({
        items: selectedQueue.map(q => ({
          file: q.file, override: editState.overrides[q.uid], trackOriginal: !!q.handle && !!originalFormat(q.name),
        })),
        recipe: saveState.recipe,
        tempWatermarks: new Map(tempWatermarksRef.current),
        namePrefix: namePrefix.trim(),
        namingMode,
        sequenceStart,
        signal: controller.signal,
        onBatchCreated: (id) => {
          batchIdRef.current = id
          rememberBatch(id)
        },
        onUploadProgress: (done, total) => setBatchUploadProgress({ done, total }),
        onStatusUpdate: (st) => setBatchStatus(st),
      })
      setBatchStatus(finished)
      setBatchRunning(false)

      if (finished.failed || finished.cancelled || finished.status !== 'done' || finished.uploaded < finished.expected_count) {
        setError(`成功 ${finished.succeeded} / ${finished.total} 张，已暂停自动导出。可重试失败项或只导出成功项。`)
      } else if (finished.status === 'done' && finished.succeeded > 0) {
        if (reviewFirst) {
          setNotice('处理完成。点击缩略图查看成品，勾选图片可限定导出范围。')
        } else if (exportIntent !== 'overwrite' && finished.items.some(item => qualityRisks(item).length)) {
          setError('部分成品有画质或透明背景提示，已暂停自动导出。请查看「有提示」的图片，检查后选择导出范围。')
        } else if (exportIntent === 'zip') {
          await exportZip(finished)
        } else if (exportIntent === 'folder') {
          await handleExportLocalFolder(finished, prePickedDir)
        } else {
          setOverwriteOpen(true)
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
      setNotice(res.status === 'done' ? '任务已完成，请查看处理结果' : res.status === 'failed' ? '任务已结束，请查看失败项' : '批处理任务已取消')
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

  const restoreBatch = async (id: string, finishUpload = false) => {
    if (batchRunning || exportBusy) return
    setRecentOpen(false)
    setError('')
    setNotice('')
    setBatchRunning(true)
    const controller = new AbortController()
    batchAbortRef.current = controller
    try {
      const status = finishUpload
        ? await startStudioBatch(id, controller.signal)
        : await fetchStudioBatchStatus(id, controller.signal, undefined, 'restore')
      if (controller.signal.aborted) return
      if (batchIdRef.current !== id) {
        batchLaunchItemsRef.current.clear()
        batchAssets.current.clear()
        setOverwritten(new Set())
        setFolderExportResult(null)
      }
      batchIdRef.current = id
      setSelection(null)
      setResultFilter('all')
      setBatchUploadProgress(null)
      setBatchViewOpen(true)
      setBatchStatus(status)
      if (status.status === 'processing' || status.status === 'cancelling') {
        await pollStudioBatchUntilFinished(id, setBatchStatus, controller.signal)
      }
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '无法恢复任务')
    } finally {
      if (batchAbortRef.current === controller) {
        setBatchRunning(false)
        batchAbortRef.current = null
      }
    }
  }

  const visibleResults = filterResults(batchStatus?.items ?? [], resultFilter)
  const exportTargets = exportableResults(visibleResults, selection)
  const exportIndices = exportTargets.map(i => i.index)
  const retryable = batchStatus?.items.filter(i => i.status === 'failed' || i.status === 'cancelled').map(i => i.index) ?? []
  const queueByUid = useMemo(() => new Map(queue.map(q => [q.uid, q])), [queue])
  const linkedSource = (index: number) => queueByUid.get(batchLaunchItemsRef.current.get(index) ?? '')
  const handleRetryFailedItems = async (indices: number[], current: boolean) => {
    if (!batchStatus || batchRunning || exportBusy || !indices.length) return
    const id = batchStatus.batch_id
    setError('')
    setNotice('')
    setBatchRunning(true)
    const controller = new AbortController()
    batchAbortRef.current = controller
    try {
      const overrides: Record<number, ImageOverride> = {}
      if (current) {
        if (!limits) throw new Error('请稍后再试，正在获取服务器限制')
        const sources = indices.map(index => {
          const source = linkedSource(index)
          if (!source) throw new Error('原图已移出编辑队列，请使用原设置重试')
          overrides[index] = editState.overrides[source.uid] ?? {}
          return source
        })
        const check = await preflightBatch(sources, editState, limits, tempWatermarksRef.current,
          new Set(logos.map(l => l.id)), controller.signal, () => {}, defaultFontId)
        if (check.error) throw new Error(check.error)
        if (check.issues.length) throw new Error(check.issues[0].name + ' · ' + check.issues[0].reason)
        for (const override of Object.values(overrides)) {
          for (const key of usedAssetKeys(mergeRecipeOverride(baseRecipe, override))) {
            if (batchAssets.current.has(key)) continue
            const file = tempWatermarksRef.current.get(key)
            if (!file) throw new Error('请重新选择临时水印')
            await uploadStudioBatchAsset(id, key, file, controller.signal, true)
            batchAssets.current.add(key)
          }
        }
      }
      await retryStudioItems(id, indices, controller.signal, current ? { recipe: baseRecipe, overrides } : undefined)
      const updated = await pollStudioBatchUntilFinished(id, setBatchStatus, controller.signal)
      const selected = new Set(indices)
      const results = updated.items.filter(item => selected.has(item.index))
      const count = results.filter(item => item.status === 'done').length
      const problem = results.find(item => item.status !== 'done')
      if (count !== indices.length) {
        setError(`重试成功 ${count} / ${indices.length} 张，${problem?.error || '请查看未完成项'}`)
      } else setNotice(`已重新处理 ${count} 张，其余成品已保留`)
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '重试失败')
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
    indices?: number[],
  ) => {
    if (writeAbort.current) return
    const controller = new AbortController()
    writeAbort.current = controller
    setExportBusy('folder')
    setError('')
    try {
      const result = await exportStudioBatchToLocalFolder(targetBatch, {
        parentDir: prePickedDir, signal: controller.signal,
        indices,
        onProgress: (written, total) => setNotice(`正在导出到所选文件夹：${written} / ${total}`),
      })
      setFolderExportResult(result)
      setNotice(
        `已写入文件夹「${result.folderName}」：成功 ${result.succeeded} 张${result.failed.length ? `，失败 ${result.failed.length} 张` : ''}`,
      )
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return
      setError(fileError(err))
    } finally {
      writeAbort.current = null
      setExportBusy('')
    }
  }

  const pendingOriginals = exportTargets.filter(item => !overwritten.has(item.index))
  const overwriteJobs: OriginalJob[] = pendingOriginals.flatMap(item => {
    const source = linkedSource(item.index)
    return source ? [{ source, item }] : []
  })
  const overwriteProblem = !pendingOriginals.length ? '' : pendingOriginals.length !== overwriteJobs.length
    ? '无法重新关联这批原图，请下载 ZIP 或导出到文件夹。'
    : overwriteIssue(overwriteJobs.map(job => job.source)) ||
      (overwriteJobs.some(({ item, source }) => originalFormat(source.file.name) !== item.format)
        ? '成品格式与原图不一致。请在“保存全部”中选择“覆盖原图”重新处理。' : '')

  const riskyCount = overwriteJobs.filter(({ item }) => qualityRisks(item, true).length).length
  const missing = useMemo(() => {
    if (batchRunning || !batchStatus || !['done', 'cancelled', 'failed'].includes(batchStatus.status) ||
        batchStatus.expected_count <= batchStatus.uploaded) return []
    const uploaded = new Set(batchStatus.items.map(item => item.index))
    return Array.from({ length: batchStatus.expected_count }, (_, i) => i + 1).filter(i => !uploaded.has(i))
  }, [batchStatus, batchRunning])
  const confirmOverwrite = async () => {
    if (riskyCount && !riskAccepted) return
    if (!batchStatus || writeAbort.current || overwriteProblem || !overwriteJobs.length) return
    const controller = new AbortController()
    writeAbort.current = controller
    setExportBusy('overwrite')
    setWriteProgress('正在申请写入权限…')
    setError('')
    setNotice('')
    const completed: OriginalJob[] = []
    try {
      await overwriteStudioOriginals(batchStatus, overwriteJobs, controller.signal, setWriteProgress,
        job => completed.push(job))
      setNotice(`已覆盖 ${completed.length} 张原图，保留原位置和文件名`)
    } catch (err) {
      if (!(err instanceof Error && err.name === 'AbortError' && !completed.length)) {
        setError(`${fileError(err)}。本次已写入 ${completed.length} / ${overwriteJobs.length} 张，其余文件未覆盖。`)
      }
    } finally {
      // Browser File snapshots become unreadable after replacement. Keep only untouched sources editable.
      if (completed.length) {
        const done = new Set(completed.map(job => job.source.uid))
        const next = queue.filter(q => !done.has(q.uid))
        queue.filter(q => done.has(q.uid)).forEach(q => URL.revokeObjectURL(q.url))
        setQueue(next)
        if (selectedUid && done.has(selectedUid)) setSelectedUid(next[0]?.uid ?? null)
        if (!next.length) setPerImageMode(false)
        setOverwritten(new Set([...overwritten, ...completed.map(job => job.item.index)]))
      }
      writeAbort.current = null
      setExportBusy('')
      setWriteProgress('')
      setOverwriteOpen(false)
    }
  }

  // ---- Derived UI metrics ----
  const enabledFeatureCount = useMemo(() => countEnabledFeatures(effectiveRecipe), [effectiveRecipe])
  const recipeSummary = useMemo(() => summarizeRecipeFeatures(saveState.recipe), [saveState.recipe])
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
  const matchingRecipes = recipes.filter(r => [r.name, r.business_tag, r.description]
    .some(field => field?.toLowerCase().includes(recipeQuery.trim().toLowerCase())))
  const activeRecipeName = recipes.find((r) => r.id === activeRecipeId)?.name || null
  const canSubmit = !!preflight && !preflight.error && preflight.usable > 0 && (!preflight.issues.length || skipIssues)
  const activeWmMissingLogo = useMemo(() => {
    if (!activeWm || activeWm.source_type !== 'logo' || !activeWm.logo_id) return false
    return !logos.some((l) => l.id === activeWm.logo_id)
  }, [activeWm, logos])

  const showSection = (section: CategoryTab) => category === 'all' || category === section
  const chooseTool = (tab: CategoryTab) => {
    setDrawerOpen(true)
    setCategory(tab)
    if (tab === 'resize_crop') {
      setCropEditing(true)
      setShowOriginal(false)
    }
    setBatchViewOpen(false)
    if (tab === 'texts' && activeTxt && !(window.matchMedia('(max-width: 1000px)').matches && selectedCanvasLayer?.kind === 'text')) {
      setHandlesHidden(false)
      setActiveTxtId(activeTxt.id)
      setSelectedCanvasLayer({ kind: 'text', id: activeTxt.id })
    } else if (tab === 'watermarks' && activeWm && !(window.matchMedia('(max-width: 1000px)').matches && selectedCanvasLayer?.kind === 'watermark')) {
      selectWatermark(activeWm.id)
    } else setSelectedCanvasLayer(null)
    setOpenSections((prev) => ({ ...prev, [tab]: true }))
  }
  const toggleSection = (key: CategoryTab) => {
    if (category !== 'all') setCategory('all')
    setOpenSections((prev) => ({ ...prev, [key]: !prev[key] }))
  }
  const { canvasW, canvasH } = resolveCanvasDimensions(
    loadedImage?.naturalWidth || 1280, loadedImage?.naturalHeight || 720, effectiveRecipe.resize_crop,
  )
  const imageW = serverPreview?.width ?? (showOriginal && loadedImage ? loadedImage.naturalWidth : canvasW)
  const imageH = serverPreview?.height ?? (showOriginal && loadedImage ? loadedImage.naturalHeight : canvasH)
  const zoom = zoomPct === 'fit' ? Math.min(areaSize.width / imageW, areaSize.height / imageH, 1) : zoomPct / 100
  const canvasStyle = { width: Math.max(1, Math.floor(imageW * zoom)), height: Math.max(1, Math.floor(imageH * zoom)) }
  const inspecting = activeTxt && selectedCanvasLayer?.kind === 'text' && activeTxt.id === selectedCanvasLayer.id && !batchViewOpen
  const inspectingWm = activeWm && selectedCanvasLayer?.kind === 'watermark' && activeWm.id === selectedCanvasLayer.id && !batchViewOpen
  const openImageWatermark = (id: string | null = null) => {
    replaceWatermarkId.current = id
    tempWmUploadRef.current?.click()
  }
  const duplicateText = () => {
    if (!activeTxt) return
    const { id, ...style } = activeTxt
    addText({ ...style, enabled: true, offset_y_pct: style.offset_y_pct > 30 ? style.offset_y_pct - 10 : style.offset_y_pct + 10 })
  }

  const namingQueue = useMemo(() => {
    if (!saveAllOpen || !skipIssues || !preflight?.issues.length) return queue
    const excluded = new Set(preflight.issues.map(i => i.uid))
    return queue.filter(item => !excluded.has(item.uid))
  }, [queue, saveAllOpen, skipIssues, preflight])
  const namingIndex = Math.max(0, namingQueue.findIndex(item => item.uid === selectedUid))
  const sample = namingQueue[namingIndex]
  const sampleCrop = sample && sample !== selectedItem
    ? mergeRecipeOverride(baseRecipe, editState.overrides[sample.uid]).resize_crop : crop
  const [alphaSource, setAlphaSource] = useState<string>()
  useEffect(() => {
    if (!sample || baseRecipe.compression.output_format !== 'original') return
    let disposed = false
    void webpHasAlpha(sample.file).then(hasAlpha => {
      if (hasAlpha && !disposed) setAlphaSource(sample.uid)
    }).catch(() => {})
    return () => { disposed = true }
  }, [sample, baseRecipe.compression.output_format])
  const padded = sampleCrop.enabled && sampleCrop.mode !== 'original' && sampleCrop.fit === 'contain'
    && sampleCrop.background_color === 'transparent'
  const filenamePreview = previewStudioFilename(
    sample?.name || '示例.jpg', namingIndex + 1, namingQueue.length, namePrefix, namingMode, sequenceStart,
    baseRecipe.compression.output_format, padded || (!!sample && alphaSource === sample.uid),
  )
  const namingControls = <div className="studio-field studio-naming">
    {padded && baseRecipe.compression.output_format !== 'png' && <small className="studio-warning-box">
      {baseRecipe.compression.output_format === 'jpeg' ? 'JPG 会把透明区域填为白色。保留透明背景请选择 PNG。' : '采用透明补边时，原格式会自动输出无损 PNG。'}
    </small>}
    <div className="studio-field-row">
      <strong>输出命名</strong>
      <small className="studio-muted">按导入顺序编号</small>
    </div>
    <div className="studio-seg">
      {([['original', '序号 + 原文件名'], ['sequence', '纯序号']] as const).map(([mode, label]) =>
        <button key={mode} type="button" className={namingMode === mode ? 'is-active' : ''}
          onClick={() => setNamingMode(mode)}>{label}</button>)}
    </div>
    <div className="studio-two-col">
      <div className="studio-field">
        <label>名称前缀</label>
        <input className="studio-input" aria-label="名称前缀" placeholder="可选，如新品" maxLength={40}
          value={namePrefix} onChange={e => setNamePrefix(e.target.value)} />
      </div>
      <div className="studio-field">
        <label>起始序号</label>
        <NumberBox label="起始序号" value={sequenceStart} min={1} max={999999} change={setSequenceStart} />
      </div>
    </div>
    <div className="studio-size-note">示例 <strong>{filenamePreview}</strong></div>
    {baseRecipe.compression.output_format === 'original' &&
      <small className="studio-muted">PNG、带透明通道的原图和透明补边导出为 PNG，其余为 JPG。</small>}
  </div>
  const imageWmEnabled = effectiveRecipe.watermarks.some((w) => w.enabled && (w.logo_id || w.asset_key))
  const activeTxtEnabled = effectiveRecipe.texts.some((t) => t.enabled && t.content.trim().length > 0)

  const tileTexts = effectiveRecipe.texts.filter(t => t.tile_enabled)
  const activeWmEnabled = imageWmEnabled || tileTexts.some(t => t.enabled && t.content.trim())
  const activeTools = tools.filter(([tab]) =>
    (tab === 'resize_crop' && isGeometryActive(crop)) || (tab === 'watermarks' && imageWmEnabled)
      || (tab === 'texts' && activeTxtEnabled) || (tab === 'compression' && baseRecipe.compression.enabled))
  return (
    <div className="studio-shell" role="region" aria-label="模板工坊工作台"
      onPointerDownCapture={e => {
        sliderDrag.current = e.target instanceof HTMLInputElement && e.target.type === 'range' ? 'start' : null
      }}
      onPointerUpCapture={() => { sliderDrag.current = null }}
      onPointerCancelCapture={() => { sliderDrag.current = null }}
      onLostPointerCapture={() => { sliderDrag.current = null }}>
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
          <button type="button" className="studio-back-btn" disabled={!!exportBusy} onClick={onClose}>
            <ArrowLeft size={16} />海报合成
          </button>
          <h2 className="studio-title">
            模板工坊
          </h2>
          <details className="studio-active-tools"
            onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false }}
            onKeyDown={e => { if (e.key === 'Escape') e.currentTarget.open = false }}>
            <summary className="studio-feature-badge">已选功能 {enabledFeatureCount}<ChevronDown size={13} /></summary>
            <div>
              {activeTools.length === 0 && <small>当前没有启用的编辑项</small>}
              {activeTools.map(([tab, label, Icon]) => <button key={tab} type="button" onClick={e => {
                const details = e.currentTarget.closest('details')
                if (details) details.open = false
                chooseTool(tab)
              }}>
                <Icon size={15} />{label}
                <small>{tab === 'resize_crop' ? canvasW + ' × ' + canvasH :
                  tab === 'compression' ? baseRecipe.compression.output_format.toUpperCase() :
                    tab === 'texts' ? effectiveRecipe.texts.filter(t => t.enabled && t.content.trim()).length + ' 层' :
                      effectiveRecipe.watermarks.filter(w => w.enabled && (w.asset_key || w.logo_id)).length + ' 层'}</small>
              </button>)}
            </div>
          </details>
          {activeRecipeName && (
            <span className="studio-active-recipe-chip" title={`当前配方：${activeRecipeName}`}>
              配方：{activeRecipeName}
            </span>
          )}
        </div>

        <div className="studio-topbar-right">
          <button type="button" className="studio-btn" onClick={() => setRecentOpen(true)}
            disabled={batchRunning || !!exportBusy} aria-label="最近任务" title="最近任务">
            <History size={16} />最近任务
          </button>
          {batchViewOpen && batchStatus ? <strong>成品检查</strong> : <>
          <button
            type="button"
            className="studio-btn"
            disabled={!canUndo(history)}
            onClick={() => setHistory((h) => undoHistory(h))}
            title="撤销 (Ctrl+Z)"
          >
            <Undo2 size={16} />撤销
          </button>
          <button
            type="button"
            className="studio-btn"
            disabled={!canRedo(history)}
            onClick={() => setHistory((h) => redoHistory(h))}
            title="重做 (Ctrl+Shift+Z)"
          >
            <Redo2 size={16} />重做
          </button>
          <button type="button" className="studio-btn" onClick={() => openSaveRecipeModal()}>
            <BookmarkPlus size={16} />存为配方
          </button>
          <button
            type="button"
            className="studio-btn studio-btn-primary"
            disabled={!queue.length || importLocked}
            onClick={() => { setError(''); setPreflight(undefined); setExportIntent('zip'); setSaveAllOpen(true) }}
          >
            <Download size={16} />{batchRunning ? '批处理中…' : `保存全部${queue.length ? ` (${queue.length})` : ''}`}
          </button>
          </>}
        </div>
      </header>

      {/* ---------------- Main Body ---------------- */}
      <div className={`studio-body ${batchViewOpen && batchStatus ? 'is-review' : ''} ${drawerOpen ? '' : 'is-collapsed'} ${inspecting || inspectingWm ? 'has-inspector' : ''}`}>
        <nav className="studio-rail" aria-label="模板工坊功能分类">
          {tools.map(([tab, label, Icon]) => (
            <button key={tab} type="button"
              className={`studio-rail-btn ${category === tab && drawerOpen ? 'is-active' : ''}`}
              onClick={() => chooseTool(tab)} aria-pressed={category === tab && drawerOpen}>
              <Icon size={20} strokeWidth={1.8} />{label}
            </button>
          ))}
          <button type="button" className="studio-rail-btn studio-collapse" aria-label={drawerOpen ? '收起工具栏' : '展开工具栏'}
            onClick={() => setDrawerOpen((value) => !value)}><PanelLeft size={18} /></button>
        </nav>
        <aside key={category} className="studio-drawer" aria-label="批处理参数面板">
          {perImageMode && (showSection('recipes') || showSection('compression')) && (
            <div className="studio-warning-box">套用配方和输出设置会应用到整批图片。</div>
          )}
          {category === 'layers' && <StudioLayers recipe={effectiveRecipe} override={currentOverride} local={perImageMode}
            snap={snapping} toggle={() => setSnapping(v => !v)}
            select={(kind, id) => {
              if (kind === 'texts') selectText(id)
              else selectWatermark(id)
              setCategory('layers')
            }}
            lock={(kind, id, locked) => commitEdit(prev => edit(prev, { [kind]: { [id]: { locked } } }))}
            move={(kind, id, step) => commitEdit(prev => moveStudioLayer(prev, selectedUid, perImageMode, kind, id, step))}/>}
          {/* 1. 团队配方库 */}
          {showSection('recipes') && (
            <section className={`studio-section ${activeRecipeId ? 'is-enabled' : ''}`}>
              <div className="studio-section-head">
                <button type="button" className="studio-section-title" aria-expanded={openSections.recipes} onClick={() => toggleSection('recipes')}>
                  <Layers3 size={17} /> 团队配方 ({recipes.length})
                  <ChevronDown size={15} />
                </button>
                <div className="studio-section-head-right">
                  <button
                    type="button"
                    className="studio-btn studio-btn-ghost"
                    onClick={(e) => {
                      e.stopPropagation()
                      openSaveRecipeModal(true)
                    }}
                  >
                    + 新建
                  </button>

                </div>
              </div>
              {(openSections.recipes) && (
                <div className="studio-section-body">
                  {recipes.length ? (
                    <div className="studio-recipe-list">
                      <input type="search" className="studio-input" aria-label="搜索配方" placeholder="搜索名称、标签或说明"
                        value={recipeQuery} onChange={e => setRecipeQuery(e.target.value)} />
                      {!matchingRecipes.length && <small>没有找到匹配的配方</small>}
                      {matchingRecipes.map((rec) => (
                        <div key={rec.id} className={`studio-recipe-card ${activeRecipeId === rec.id ? 'is-active' : ''}`}>
                          <div className="studio-recipe-card-top">
                            <strong title={rec.name}>{rec.name}</strong>
                            <span className="studio-value-tag">{rec.business_tag}</span>
                          </div>
                          {rec.description && <small>{rec.description}</small>}
                          <small className="studio-recipe-tags">{summarizeRecipeFeatures(normalizeRecipe(rec.recipe)).featureLabels.join(' · ')}</small>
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
                    <small className="studio-muted">暂无团队配方，配置好参数后点击顶栏「存为配方」。</small>
                  )}
                </div>
              )}
            </section>
          )}

          {/* 2. 裁剪与尺寸 */}
          {showSection('resize_crop') && (
            <section className={`studio-section ${isGeometryActive(effectiveRecipe.resize_crop) ? 'is-enabled' : ''}`}>
              <div className="studio-section-head">
                <button type="button" className="studio-section-title" aria-expanded={openSections.resize_crop} onClick={() => toggleSection('resize_crop')}>
                  <Crop size={17} /> 裁剪 / 旋转 / 改尺寸
                  <ChevronDown size={15} />
                </button>
                <div className="studio-section-head-right" onClick={(e) => e.stopPropagation()}>
                  <label className="studio-mini-switch" aria-label="开启尺寸调整">
                    <input
                      type="checkbox"
                      checked={effectiveRecipe.resize_crop.enabled}
                      onChange={(e) => {
                        updateResizeCrop({ enabled: e.target.checked, mode: crop.mode === 'original' ? 'preset' : crop.mode })
                        if (e.target.checked) setOpenSections((s) => ({ ...s, resize_crop: true }))
                      }}
                    />
                    <span />
                  </label>
                </div>
              </div>
              {openSections.resize_crop && (
                <CropPanel rc={crop} srcW={loadedImage?.naturalWidth ?? 0} srcH={loadedImage?.naturalHeight ?? 0}
                  update={patch => {
                    if (patch.mode && patch.mode !== 'original' && (patch.fit ?? crop.fit) === 'cover' && category !== 'resize_crop') {
                      chooseTool('resize_crop')
                    }
                    if (patch.mode && (patch.fit || patch.ratio || patch.preset)) setCropEditing(true)
                    updateResizeCrop(patch)
                  }}
                  editing={showCropFrame} toggle={() => {
                    chooseTool('resize_crop')
                    setCropEditing(!showCropFrame)
                    if (serverPreview) setServerPreview(null)
                  }} />
              )}
            </section>
          )}

          {/* 3. 加水印 */}
          {showSection('watermarks') && (
            <section className={`studio-section ${activeWmEnabled ? 'is-enabled' : ''}`}>
              <div className="studio-section-head">
                <button type="button" className="studio-section-title" aria-expanded={openSections.watermarks} onClick={() => toggleSection('watermarks')}>
                  <Stamp size={17} /> 水印 ({effectiveRecipe.watermarks.length + tileTexts.length})
                  <ChevronDown size={15} />
                </button>
                {!openSections.watermarks && <button type="button" className="studio-btn studio-btn-ghost"
                  onClick={() => openImageWatermark()}>+ 添加水印</button>}
              </div>
              {openSections.watermarks && (
                <div className="studio-section-body">
                  <div className="studio-two-col">
                    <button type="button" className="studio-btn" onClick={() => openImageWatermark()}>
                      <ImagePlus size={15} />图片水印
                    </button>
                    <button type="button" className="studio-btn" onClick={() => addText({
                      content: '品牌水印', tile_enabled: true, font_size_pct: 4, opacity: .45,
                      stroke_enabled: false, rotation: -25, offset_y_pct: 0,
                    })}><Type size={15} />文字水印</button>
                  </div>
                  {/* Public logo library picker */}
                  <div className="studio-field">
                    <div className="studio-field-row">
                      <label>公共 Logo 库</label>
                      <div style={{ display: 'flex', gap: 5 }}>
                        <button type="button" className="studio-btn studio-btn-ghost" onClick={() => logoUploadRef.current?.click()}>
                          + 存公共 Logo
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
                                selectWatermark(activeWm.id)
                                updateWatermarkLayer(activeWm.id, { source_type: 'logo', asset_key: '', logo_id: logo.id, enabled: true })
                              } else {
                                const wm = createDefaultWatermark({ opacity: 1, source_type: 'logo', logo_id: logo.id })
                                addWatermark(wm)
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
                      <small className="studio-muted">公共 Logo 库为空，点击「+ 存公共 Logo」上传透明底 PNG 供团队复用。</small>
                    )}
                  </div>

                  {/* Layer pills */}
                  {effectiveRecipe.watermarks.length > 0 && (
                    <div className="studio-layer-list">
                      {effectiveRecipe.watermarks.map((w, idx) => (
                        <div
                          key={w.id}
                          className={`studio-layer-pill ${activeWm?.id === w.id ? 'is-active' : ''}`}
                          onClick={() => selectWatermark(w.id)}
                        >
                          <span>
                            水印 {idx + 1} · {w.mode === 'tile' ? '平铺' : '单点'}
                            {currentOverride?.watermarks?.[w.id] && (currentOverride.watermarks[w.id].added ? ' · 仅本张' : ' · 本张微调')}
                            {w.locked && ' · 已锁'}
                            {!w.enabled ? '（已隐藏）' : ''}
                            {w.source_type === 'logo' && w.logo_id && !logos.some((l) => l.id === w.logo_id)
                              ? ' · ⚠ Logo 已删除'
                              : ''}
                          </span>
                          <div style={{ display: 'flex', gap: 4 }}>
                            <button
                              type="button"
                              className="studio-icon"
                              disabled={w.locked} aria-label={`${w.enabled ? '隐藏' : '显示'}水印 ${idx + 1}`}
                              onClick={(e) => {
                                e.stopPropagation()
                                updateWatermarkLayer(w.id, { enabled: !w.enabled })
                              }}
                            >
                              {w.enabled ? <Eye size={15} /> : <EyeOff size={15} />}
                            </button>
                            <button
                              type="button"
                              className="studio-icon"
                              disabled={w.locked} aria-label={`删除水印 ${idx + 1}`}
                              onClick={(e) => {
                                e.stopPropagation()
                                commitEdit(prev => removeStudioLayer(prev, selectedUid, perImageMode, 'watermarks', w.id))
                              }}
                            >
                              <Trash2 size={15} />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {tileTexts.map(t =>
                    <button key={t.id} type="button" className="studio-btn" onClick={() => selectText(t.id)}>
                      <Type size={14} />{t.content.slice(0, 14) || '文字水印'}
                    </button>)}
                </div>
              )}
            </section>
          )}

          {/* 4. 加文字 */}
          {showSection('texts') && (
            <section className={`studio-section ${activeTxtEnabled ? 'is-enabled' : ''}`}>
              <button type="button" className="studio-section-head" onClick={() => toggleSection('texts')}
                aria-expanded={openSections.texts}>
                <span className="studio-section-title"><Type size={17} />文字图层 ({effectiveRecipe.texts.length})</span>
                <ChevronDown size={16} />
              </button>
              {openSections.texts && (
                <TextTools changes={currentOverride?.texts} layers={effectiveRecipe.texts} active={activeTxt} add={addText} select={selectText}
                  update={updateTextLayer} remove={removeText} />
              )}
            </section>
          )}

          {/* 5. 图片压缩与输出格式 */}
          {showSection('compression') && (
            <section className={`studio-section ${baseRecipe.compression.enabled ? 'is-enabled' : ''}`}>
              <div className="studio-section-head">
                <button type="button" className="studio-section-title" aria-expanded={openSections.compression} onClick={() => toggleSection('compression')}>
                  <FileOutput size={17} /> 格式与压缩
                  <ChevronDown size={15} />
                </button>
                <div className="studio-section-head-right" onClick={(e) => e.stopPropagation()}>
                  <label className="studio-mini-switch" aria-label="开启保真压缩">
                    <input
                      type="checkbox"
                      checked={baseRecipe.compression.enabled}
                      onChange={(e) => {
                        const enabled = e.target.checked
                        mutateBaseRecipe((r) => ({ ...r, compression: { ...r.compression, enabled } }))
                        setOpenSections((prev) => ({ ...prev, compression: true }))
                      }}
                    />
                    <span />
                  </label>
                </div>
              </div>
              {(openSections.compression) && (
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

                  {baseRecipe.compression.output_format === 'png' ? (
                    <small>PNG 无损保留已有的透明区域。透明 Logo 叠在实底照片上，周围仍是照片。制作透明模板请使用透明底原图。</small>
                  ) : baseRecipe.compression.enabled ? (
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
                            按体积
                          </button>
                          <button
                            type="button"
                            className={baseRecipe.compression.mode === 'quality' ? 'is-active' : ''}
                            onClick={() =>
                              mutateBaseRecipe((r) => ({ ...r, compression: { ...r.compression, mode: 'quality' } }))
                            }
                          >
                            按质量
                          </button>
                        </div>
                      </div>

                      {baseRecipe.compression.mode === 'target_kb' ? (
                        <div className="studio-field">
                          <div className="studio-field-row">
                            <label>文件上限 (KB)</label>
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
                          <NumberBox label="文件上限" unit="KB" min={50} max={5000}
                            value={baseRecipe.compression.target_kb}
                            change={(target_kb) => mutateBaseRecipe((r) => ({ ...r, compression: { ...r.compression, target_kb } }))} />
                        </div>
                      ) : (
                        <div className="studio-field">
                          <Slider label="质量" min={50} unit="%" value={baseRecipe.compression.quality}
                            change={quality => mutateBaseRecipe(r => ({ ...r, compression: { ...r.compression, quality } }))} />
                          <div className="studio-seg">
                            {([[80, '小体积'], [90, '均衡'], [96, '高清']] as const).map(([quality, label]) =>
                              <button type="button" key={quality} className={baseRecipe.compression.quality === quality ? 'is-active' : ''}
                                onClick={() => mutateBaseRecipe(r => ({ ...r, compression: { ...r.compression, quality } }))}>
                                {label}
                              </button>)}
                          </div>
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
                    <small className="studio-muted">未开启定向压缩：JPG 默认 Q94 / 4:4:4 最高细节输出，PNG 保留无损透明通道。</small>
                  )}
                  {!saveAllOpen && namingControls}
                </div>
              )}
            </section>
          )}

        </aside>

        {/* ---------------- Center Live Stage ---------------- */}
        <section className="studio-stage-wrap" aria-label="实时预览画布">
          <div className="studio-stage-bar">
            <div className="studio-stage-bar-group">
              <button type="button" className={`studio-toggle-chip ${!perImageMode ? 'is-active' : ''}`}
                onClick={() => setPerImageMode(false)}>批量编辑</button>
              <button type="button" className={`studio-toggle-chip ${perImageMode ? 'is-active' : ''}`}
                disabled={!selectedItem} onClick={() => setPerImageMode(true)}>仅当前图</button>
              {queue.length > 1 && <button className="studio-btn" type="button" disabled={!selectedItem || importLocked}
                onClick={() => setCopyOpen(true)} title="复制当前图设置到指定图片">复制设置</button>}
              {hasImageOverride(currentOverride) && (
                <button type="button" className="studio-btn studio-btn-ghost" onClick={resetCurrentImageOverride}>重置本张</button>
              )}
            </div>
            <div className="studio-stage-bar-group">
              <button type="button" className={`studio-toggle-chip ${showGuides ? 'is-active' : ''}`}
                disabled={showCropFrame || !!serverPreview || showOriginal || batchViewOpen}
                title="安全区参考线" aria-label="安全区参考线" aria-pressed={showGuides} onClick={() => setShowGuides((v) => !v)}>
                <Grid2X2 size={15} /><span>参考线</span>
              </button>
              <button type="button" className={`studio-toggle-chip ${showOriginal ? 'is-active' : ''}`}
                aria-label="对比原图" aria-pressed={showOriginal} disabled={!loadedImage || batchViewOpen}
                onClick={() => {
                  setServerPreview(null)
                  setShowOriginal((v) => !v)
                }}>
                <SplitSquareHorizontal size={15} /><span>{showOriginal ? '返回编辑' : '对比原图'}</span>
              </button>
              <button type="button" className="studio-toggle-chip" aria-label="成品预览" title="服务端精准渲染"
                disabled={!selectedItem || previewBusy || batchViewOpen} onClick={() => void handleServerPrecisionPreview()}>
                <ScanLine size={16} /><span>{previewBusy ? '渲染中…' : '成品预览'}</span>
              </button>
              {batchStatus && (
                <button type="button" className="studio-btn" onClick={() => setBatchViewOpen((v) => !v)}>
                  {batchViewOpen ? '返回画布' : '批处理结果'}
                </button>
              )}
            </div>
          </div>

          {/* Canvas / Batch Progress Area */}
          <div
            ref={canvasArea}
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

                {missing.length > 0 && <div className="studio-warning-box" role="alert">
                  共 {batchStatus.expected_count} 张，已上传 {batchStatus.uploaded} 张，缺少 {missing.length} 张。
                  第 {missing.slice(0, 6).join('、')}{missing.length > 6 ? ' 等' : ''} 张未上传，不在本次导出中，请返回编辑后重新提交。
                </div>}
                {!batchRunning && batchStatus.status === 'uploading' && (
                  <div className="studio-warning-box">
                    上传未结束。其他页面若仍在上传，请等待上传完成。提前结束后，缺少的图片需要另行导入。
                    <div className="studio-batch-retries">
                      <button type="button" className="studio-btn" disabled={!batchStatus.uploaded}
                        onClick={() => void restoreBatch(batchStatus.batch_id, true)}>仅处理已上传的 {batchStatus.uploaded} 张</button>
                      <button type="button" className="studio-btn" onClick={() => void handleCancelBatch()}>取消任务</button>
                    </div>
                  </div>
                )}
                {!batchRunning && retryable.length > 1 && batchStatus.status !== 'uploading' && (
                  <div className="studio-batch-retries">
                    <button type="button" className="studio-btn" disabled={!!exportBusy}
                      onClick={() => void handleRetryFailedItems(retryable, false)}>仅重试未完成项 ({retryable.length})</button>
                    {retryable.every(linkedSource) && <button type="button" className="studio-btn" disabled={!!exportBusy}
                      onClick={() => void handleRetryFailedItems(retryable, true)}>按当前设置重做未完成项</button>}
                  </div>
                )}
                <StudioResults key={batchStatus.batch_id} items={batchStatus.items} visible={visibleResults}
                  filter={resultFilter} setFilter={setResultFilter} selection={selection} setSelection={setSelection}
                  busy={batchRunning || !!exportBusy || batchStatus.status === 'uploading'} overwritten={overwritten}
                  source={index => linkedSource(index)?.url} retry={(index, current) => void handleRetryFailedItems([index], current)}/>

                {!batchRunning && batchStatus.succeeded > 0 && batchStatus.status !== 'uploading' && (
                  <>
                    <div className="studio-batch-exports">
                      <strong>{selection === null ? '将导出当前范围内' : '已勾选'} {exportTargets.length} 张</strong>
                      <button type="button" className="studio-btn studio-btn-primary" disabled={!!exportBusy || !exportIndices.length}
                        onClick={() => void exportZip(batchStatus, exportIndices)}>
                        <FileArchive size={15}/>{exportBusy === 'zip' ? '正在打包…' : `下载 ZIP 压缩包 (${exportTargets.length} 张)`}
                      </button>
                      <button type="button" className="studio-btn" disabled={!!exportBusy || !!overwriteProblem || !pendingOriginals.length}
                        title={overwriteProblem || '保留原文件名，写入前再次确认'}
                        onClick={() => setOverwriteOpen(true)}>
                        <Replace size={15}/>{!pendingOriginals.length && exportTargets.length ? '已覆盖原图' : overwritten.size && pendingOriginals.length ? `覆盖剩余 ${pendingOriginals.length} 张` : '覆盖原图'}
                      </button>
                      <button type="button" className="studio-btn" disabled={!!exportBusy || !exportIndices.length || !canExportToLocalFolder()}
                        onClick={() => void handleExportLocalFolder(batchStatus, undefined, exportIndices)}
                        title={canExportToLocalFolder() ? '直接保存到所选文件夹，同名自动编号' : '需桌面版 Chrome 或 Edge'}>
                        <FolderOpen size={15}/>{exportBusy === 'folder' ? '正在写入文件夹…' : '导出到文件夹'}
                      </button>
                    </div>
                    {!!overwriteProblem && <small>{overwriteProblem}</small>}
                    {!!overwritten.size && <small className="studio-success">已在原位置覆盖 {overwritten.size} 张，文件名不变。</small>}
                    {folderExportResult && (
                      <small className={folderExportResult.failed.length ? 'studio-warning-box' : 'studio-success'}>
                        已写入文件夹「{folderExportResult.folderName}」：成功 {folderExportResult.succeeded} 张
                        {folderExportResult.failed.length > 0 ? `，失败 ${folderExportResult.failed.length} 张` : ''}（未覆盖任何原图）
                      </small>
                    )}
                    {!!folderExportResult?.failed.length && (
                      <div className="studio-check-list">
                        <button type="button" className="studio-btn" disabled={!!exportBusy}
                          onClick={() => void handleExportLocalFolder(batchStatus, undefined, folderExportResult.failed.map(i => i.index))}>
                          选择文件夹，仅补写失败的 {folderExportResult.failed.length} 张
                        </button>
                        {folderExportResult.failed.map(i => <div key={i.index}>{i.name} · {i.reason}</div>)}
                      </div>
                    )}
                  </>
                )}
              </div>
            ) : selectedItem && showCropFrame && loadedImage ? (
              <CropFrame key={selectedItem.uid} srcW={loadedImage.naturalWidth} srcH={loadedImage.naturalHeight}
                rc={crop} url={selectedItem.url} area={areaSize} move={(resize_crop, first) => {
                  setHistory(h => {
                    const next = edit(h.present, { resize_crop })
                    return first ? pushHistory(h, next) : replaceHistoryPresent(h, next)
                  })
                }} />
            ) : selectedItem ? (
              <div className="studio-canvas-frame" style={canvasStyle}>
                {guides.x !== undefined && <i aria-hidden="true" className="studio-snap-x" style={{ left: (guides.x / canvasW * 100) + '%' }}/>}
                {guides.y !== undefined && <i aria-hidden="true" className="studio-snap-y" style={{ top: (guides.y / canvasH * 100) + '%' }}/>}
                {serverPreview ? (
                  <img className="studio-server-preview-img" src={serverPreview.url} alt="成品预览" />
                ) : (
                  <canvas
                    ref={canvasRef}
                    style={{ cursor: showOriginal ? 'default' : 'grab' }}
                    onPointerDown={handleCanvasPointerDown}
                    onPointerMove={handleCanvasPointerMove}
                    onPointerUp={handleCanvasPointerUp}
                    onPointerCancel={handleCanvasPointerUp}
                    onDoubleClick={(event) => {
                      const point = pointerToLogical(event)
                      const hit = point && hitTestCanvas(hitBoxesRef.current, point.x, point.y)
                      const target = effectiveRecipe.texts.find(layer => hit?.kind === 'text' && layer.id === hit.id)
                      if (target) {
                        selectText(target.id)
                        setInlineEdit({ id: target.id, value: target.content })
                      }
                    }}
                  />
                )}
                {(inspecting || inspectingWm) && !handlesHidden && !showOriginal && !serverPreview && layerBox && !layerBox.locked && layerBox.id === selectedCanvasLayer?.id && (
                  <div className="studio-text-selection" style={{
                    left: `${100 * layerBox.x / canvasW}%`, top: `${100 * layerBox.y / canvasH}%`,
                    width: `${100 * layerBox.w / canvasW}%`, height: `${100 * layerBox.h / canvasH}%`,
                    transform: `rotate(${layerBox.rotation ?? 0}deg)`,
                  }}>
                    {(['nw', 'ne', 'sw', 'se', 'rotate'] as const).map((handle) => (
                      <button type="button" key={handle} className={`studio-handle ${handle}`}
                        aria-label={(handle === 'rotate' ? '旋转' : '缩放') + (inspectingWm ? '水印' : '文字') + (handle === 'rotate' ? '' : ' ' + handle)}
                        onPointerDown={(event) => startLayerTransform(event, handle)}>
                        {handle === 'rotate' && <RotateCw size={14} />}
                      </button>
                    ))}
                  </div>
                )}
                {inlineEdit && activeTxt?.id === inlineEdit.id && !serverPreview && !showOriginal && (
                  <textarea key={inlineEdit.id} autoFocus aria-label="画布文字编辑" className="studio-inline-editor"
                    maxLength={500} defaultValue={inlineEdit.value}
                    style={{ top: layerBox && layerBox.y > canvasH * 0.5 ? '8%' : '68%' }}
                    onFocus={(event) => event.target.select()}
                    onChange={(event) => updateTextLayer(inlineEdit.id, { content: event.target.value })}
                    onBlur={() => setInlineEdit(null)}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing) return
                      if (event.key === 'Escape') updateTextLayer(inlineEdit.id, { content: inlineEdit.value })
                      if (event.key === 'Escape' || (event.key === 'Enter' && !event.shiftKey)) {
                        event.preventDefault()
                        event.currentTarget.blur()
                      }
                    }} />
                )}
              </div>
            ) : (
              <div className="studio-stage-empty">
                <Images size={40} strokeWidth={1.5} />
                <strong>拖入图片，开始批量编辑</strong>
                <div className="studio-import-row">
                  <button type="button" className="studio-btn studio-btn-primary" disabled={importLocked} onClick={() => void importImages(false)}>
                    <ImagePlus size={17} />打开图片
                  </button>
                  <button type="button" className="studio-btn" disabled={importLocked} onClick={() => void importImages(true)}>
                    <FolderOpen size={17} />打开文件夹
                  </button>
                </div>
              </div>
            )}
          </div>
          {selectedItem && !batchViewOpen && (
            <div className="studio-view-controls">
              <span title={selectedItem.name}>{selectedItem.name}</span>
              <span>{serverPreview || loadedImage ? `${imageW} × ${imageH} px` : decodeFailed ? '待成品预览' : '读取中…'}</span>
              {showCropFrame ? <strong>拖动取景框调整位置，拖拽边角缩放</strong> : <div className="studio-stage-bar-group">
                <button type="button" className="studio-icon" title="缩小" disabled={zoomPct === 50}
                  onClick={() => setZoomPct(zoomPct === 150 ? 100 : 50)}><ZoomOut size={16} /></button>
                <select aria-label="画布缩放" value={zoomPct} onChange={(event) =>
                  setZoomPct(event.target.value === 'fit' ? 'fit' : Number(event.target.value) as 50 | 100 | 150)}>
                  <option value="fit">适应 {Math.round(zoom * 100)}%</option>
                  <option value={50}>50%</option><option value={100}>100%</option><option value={150}>150%</option>
                </select>
                <button type="button" className="studio-icon" title="放大" disabled={zoomPct === 150}
                  onClick={() => setZoomPct(zoomPct === 50 || (zoomPct === 'fit' && zoom < 1) ? 100 : 150)}><ZoomIn size={16} /></button>
                <button type="button" className="studio-icon" title="适应窗口" onClick={() => setZoomPct('fit')}><Minimize2 size={15} /></button>
              </div>}
            </div>
          )}

          {/* Server precision verification banner */}
          {serverPreview && !batchViewOpen && (
            <div className="studio-server-banner">
              <div>
                <span>
                  成品 {serverPreview.width} × {serverPreview.height} px · {qualityLabel(serverPreview.format, serverPreview.quality, serverPreview.hasAlpha, serverPreview.subsampling)} ·{' '}
                  {formatBytes(serverPreview.originalBytes)} → <strong>{formatBytes(serverPreview.bytes)}</strong>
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
                  setServerPreview(null)
                }}
              >
                返回实时编辑
              </button>
            </div>
          )}

          {!error && !batchViewOpen && !serverPreview && !showOriginal && !showCropFrame && selectedItem &&
            (canvasWarning || decodeFailed) && <div className="studio-server-banner" role="status">
              <span>{decodeFailed ? '浏览器无法直接显示这张图，请点「成品预览」查看实际效果。' : canvasWarning}</span>
            </div>}
          {failedFont && !error && !serverPreview && (
            <div className="studio-error-banner" role="alert">
              <span>「{fontName(failedFont)}」预览字体加载失败</span>
              <button type="button" className="studio-btn studio-btn-ghost" onClick={() => loadFont(failedFont)}>
                重试字体
              </button>
            </div>
          )}
          {notice && !error && !failedFont && (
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
        {((inspecting && activeTxt.locked) || (inspectingWm && activeWm.locked)) &&
          <aside className="studio-inspector studio-locked">
            <strong>图层已锁定</strong>
            <button type="button" className="studio-btn" onClick={() => {
              if (inspecting) commitEdit(prev => edit(prev, { texts: { [activeTxt.id]: { locked: false } } }))
              if (inspectingWm) commitEdit(prev => edit(prev, { watermarks: { [activeWm.id]: { locked: false } } }))
            }}>解锁图层</button>
            <button type="button" className="studio-btn" onClick={() => setSelectedCanvasLayer(null)}>关闭</button>
          </aside>}
        {inspectingWm && !activeWm.locked && (
          <StudioWatermarkPanel layer={activeWm} missing={activeWmMissingLogo}
            update={patch => updateWatermarkLayer(activeWm.id, patch)}
            replace={() => openImageWatermark(activeWm.id)}
            duplicate={canAdd('watermarks') ? () => {
              const { id, ...copy } = activeWm
              addWatermark(createDefaultWatermark({ ...copy, offset_y_pct: clamp(copy.offset_y_pct + (copy.offset_y_pct > 0 ? 6 : -6), -100, 100) }))
            } : undefined}
            close={() => setSelectedCanvasLayer(null)} />
        )}
        {inspecting && !activeTxt.locked && (
          <StudioTextPanel key={activeTxt.id} layer={activeTxt} fonts={fonts} defaultFontId={defaultFontId}
            fontState={fontStates[activeTxt.font_id || defaultFontId]} retryFont={loadFont}
            width={canvasW} height={canvasH} update={(patch) => updateTextLayer(activeTxt.id, patch)}
            duplicate={canAdd('texts') ? duplicateText : undefined}
            close={() => setSelectedCanvasLayer(null)} />
        )}
      </div>

      {/* ---------------- Bottom Thumbnail Queue ---------------- */}
      {queue.length > 0 && <footer className="studio-bottom" aria-label="多图缩略图队列">
        <div className="studio-import-controls">
          <div className="studio-import-row">
            <button type="button" className="studio-btn" disabled={importLocked} onClick={() => void importImages(false)}>
              <ImagePlus size={15} />添加图片
            </button>
            <button type="button" className="studio-btn" disabled={importLocked} onClick={() => void importImages(true)}>
              <FolderOpen size={15} />添加文件夹
            </button>
            {queue.length > 0 && (
              <button type="button" className="studio-btn studio-btn-ghost" disabled={importLocked} onClick={clearQueue}>
                清空 {queue.length} 张
              </button>
            )}
          </div>
          <span className="studio-bottom-hint">{queue.length ? `已导入 ${queue.length} 张 · 微调 ${overrideCount} 张` : '支持多选图片或导入文件夹'}</span>
        </div>

        <div className="studio-thumb-strip">
          {queue.map((item) => {
            const active = item.uid === selectedUid
            const hasOv = hasImageOverride(editState.overrides[item.uid])
            return (
              <div
                key={item.uid}
                ref={active ? activeThumb : undefined}
                aria-pressed={active}
                className={`studio-thumb ${active ? 'is-active' : ''}`}
                onClick={() => {
                  setSelectedUid(item.uid)
                  setBatchViewOpen(false)
                }}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.currentTarget === e.target && (e.key === 'Enter' || e.key === ' ')) {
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
                  className="studio-thumb-remove" disabled={importLocked}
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
      </footer>}

      {/* ---------------- Save Recipe Modal ---------------- */}
      {saveRecipeOpen && (
        <div className="studio-modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setSaveRecipeOpen(false)}>
          <div className="studio-modal" role="dialog" aria-modal="true" aria-label="保存团队配方">
            <h3>{recipeSaveMode === 'update' ? '更新团队配方' : '新建团队配方'}</h3>
            {recipeSaveMode === 'update' && <div className="studio-warning-box">将更新团队配方「{activeRecord?.name}」</div>}
            {error && <div className="studio-warning-box" role="alert">{error}</div>}
            {!newRecipeOnly && activeRecord && activeRecord.created_by !== 'system' && (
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
            {overrideCount > 0 && <small>配方仅保存批量设置，不包含单张图片的微调。</small>}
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
                {recipeSaving ? '保存中…' : recipeSaveMode === 'update' ? '确认覆盖' : '确认保存'}
              </button>
            </div>
          </div>
        </div>
      )}

      {copyOpen && selectedItem && <CopySettings source={selectedItem} queue={queue} overrides={editState.overrides}
        close={() => setCopyOpen(false)} apply={(targets, groups) => {
          commitEdit(prev => copyImageSettings(prev, selectedItem.uid, targets, groups))
          setCopyOpen(false)
          setNotice('已复制设置到 ' + targets.length + ' 张图片，可撤销。')
        }}/>}
      {overwriteOpen && <dialog ref={confirmRef} className="studio-overwrite-dialog" aria-labelledby="studio-overwrite-heading"
        onCancel={event => {
          event.preventDefault()
          if (!exportBusy) setOverwriteOpen(false)
        }}>
        <h3 id="studio-overwrite-heading">确认覆盖 {overwriteJobs.length} 张原图？</h3>
        <p>将在原位置替换以下文件，保留原文件名。此操作无法撤销，重要原图请先备份。</p>
        <div className="studio-original-list">
          {overwriteJobs.map(({ item, source }) => <div key={item.index}>
            <span>{source.path || source.file.name}</span>
            <small>{formatBytes(item.original_bytes)} → {formatBytes(item.output_bytes ?? 0)}</small>
            <small className="studio-original-info">
              {item.original_width && item.original_height ? `${item.original_width} × ${item.original_height} → ` : ''}
              {item.width} × {item.height} px · {qualityLabel(item.format, item.quality, item.has_alpha, item.subsampling)}
            </small>
            {qualityRisks(item, true).map(reason => <small className="studio-original-info studio-warning-inline" key={reason}>{reason}</small>)}
          </div>)}
        </div>
        {!!riskyCount && !overwriteProblem && !exportBusy && <label className="studio-review-first studio-warning-box">
          <input type="checkbox" checked={riskAccepted} onChange={event => setRiskAccepted(event.target.checked)} />
          已检查 {riskyCount} 张有画质或尺寸风险的成品，仍要覆盖原图
        </label>}
        {overwriteProblem ? <div className="studio-warning-box">{overwriteProblem}</div> :
          exportBusy ? <strong role="status">{writeProgress}</strong> :
            <small>{needsSourceFolder(overwriteJobs.map(job => job.source)) &&
              '确认后请选择包含这批原图的文件夹进行授权。'}已覆盖的图片会移出待处理队列，成品仍可下载。</small>}
        <div className="studio-modal-actions">
          {exportBusy ? <button type="button" className="studio-btn" onClick={() => writeAbort.current?.abort()}>停止后续写入</button> : <>
            <button type="button" className="studio-btn" autoFocus onClick={() => setOverwriteOpen(false)}>取消</button>
            <button type="button" className="studio-btn studio-confirm-overwrite"
              disabled={!!overwriteProblem || !overwriteJobs.length || (!!riskyCount && !riskAccepted)} onClick={() => void confirmOverwrite()}>确认覆盖原图</button>
          </>}
        </div>
      </dialog>}

      {/* Save All */}
      {recentOpen && <StudioRecent close={() => setRecentOpen(false)} restore={id => void restoreBatch(id)}
        hours={limits?.retention_hours ?? 24} />}
      {saveAllOpen && (
        <div className="studio-modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setSaveAllOpen(false)}>
          <div className="studio-modal studio-export-modal" role="dialog" aria-modal="true" aria-label="批量保存确认">
            <h3>批量保存确认</h3>
            <div className="studio-summary-box">
              <div>
                <span>处理张数</span>
                <strong>
                  共 {queue.length} 张{overrideCount > 0 ? `（含 ${overrideCount} 张单图微调）` : ''}
                </strong>
              </div>
              <div>
                <span>批量设置</span>
                <strong>{recipeSummary.featureLabels.join(' · ') || '保留原图'}</strong>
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
            <div className="studio-check" aria-live="polite">
              {!preflight ? <span>正在检查图片尺寸、水印和字体… {checked} / {queue.length}</span> :
                preflight.error ? <div className="studio-warning-box">{preflight.error}
                  <button type="button" className="studio-btn" onClick={() => setCheckAttempt(n => n + 1)}>重新检查</button>
                </div> : <>
                  <strong>可处理 {preflight.usable} 张{preflight.issues.length ? ` · 需调整 ${preflight.issues.length} 张` : ' · 整批检查通过'}</strong>
                  {!!preflight.flattenCount && <div className="studio-warning-box">
                    {preflight.flattenCount} 张图片可能包含透明区域。当前 JPG 会填实底，用于叠加的海报模板建议选 PNG。
                    <button type="button" className="studio-btn" onClick={() => mutateBaseRecipe(r => ({
                      ...r, compression: { ...r.compression, output_format: 'png' },
                    }))}>整批切换为无损 PNG</button>
                  </div>}
                  {!!preflight.solidCount && <div className="studio-warning-box">
                    {preflight.solidCount} 张图片可能有透明区域，当前“加背景”会填上实色。要保留透明，请在裁剪中选择“透明背景”并导出 PNG。
                  </div>}
                  {!!preflight.issues.length && <>
                    <div className="studio-check-list">{preflight.issues.map(issue =>
                      <button type="button" key={issue.uid} onClick={() => {
                        setSelectedUid(issue.uid)
                        setSaveAllOpen(false)
                        setBatchViewOpen(false)
                        setPerImageMode(true)
                      }}><b>{issue.name}</b> · {issue.reason}　去调整 ›</button>)}
                    </div>
                    {!!preflight.usable && <label><input type="checkbox" checked={skipIssues}
                      onChange={e => setSkipIssues(e.target.checked)} /> 跳过上述图片，只处理合格的 {preflight.usable} 张</label>}
                  </>}
                </>}
            </div>
            {error && <div className="studio-warning-box" role="alert">{error}</div>}

            <div className="studio-field">
              <label>导出方式</label>
              <div className="studio-export-choices">
                {([
                  ['zip', FileArchive, '下载 ZIP 压缩包', '打包全部成品，保留原图。', false],
                  ['overwrite', Replace, '覆盖原图',
                    queue.some(q => q.handle) ? '保留 JPG / PNG 原位置、原文件名和格式，写入前再次确认。'
                      : '请用桌面版 Chrome 或 Edge 重新打开原图。', !queue.some(q => q.handle)],
                  ['folder', FolderOpen, '导出到文件夹', canExportToLocalFolder()
                    ? '直接写入所选文件夹，同名文件自动编号。'
                    : '当前浏览器不支持，请使用桌面版 Chrome 或 Edge。', !canExportToLocalFolder()],
                ] as const).map(([intent, Icon, title, desc, disabled]) => (
                  <button key={intent} type="button" aria-pressed={exportIntent === intent}
                    className={`studio-export-choice ${exportIntent === intent ? 'is-active' : ''}`}
                    disabled={disabled} onClick={() => { setError(''); setExportIntent(intent) }}>
                    <Icon size={19}/>
                    <span><strong>{title}</strong><small>{desc}</small></span>
                    <i aria-hidden="true" />
                  </button>
                ))}
              </div>
            </div>
            {overwriteMode ? <div className="studio-warning-box">
              这次按原格式处理，忽略输出命名。完成后可核对清单再确认覆盖，重要原图请先备份。
            </div> : namingControls}
            <label className="studio-review-first"><input type="checkbox" checked={reviewFirst}
              onChange={e => setReviewFirst(e.target.checked)}/>导出前先检查成品，可勾选部分图片</label>

            <div className="studio-modal-actions">
              <button type="button" className="studio-btn" onClick={() => setSaveAllOpen(false)}>
                取消
              </button>
              <button type="button" className="studio-btn studio-btn-primary" disabled={!canSubmit || importLocked || (exportIntent === 'folder' && !canExportToLocalFolder())} onClick={() => void handleStartBatch()}>
                {reviewFirst ? '开始处理并检查' : overwriteMode ? '开始处理，稍后确认覆盖' : exportIntent === 'folder' ? '选择文件夹并开始处理' : '处理并下载 ZIP'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
