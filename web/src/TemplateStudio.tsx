import './templateStudio.css'
import './studioDraw.css'
import { apiFetch, type Account } from './authEvents'
import { isDesktopApp } from './desktopBridge'
import {
  ArrowLeft, BookmarkPlus, Crop, Download, FileOutput, FolderOpen,
  Grid2X2, History, ImagePlus, Images, Layers3, Minimize2, PanelRight, Redo2,
  ScanLine, Shapes, SplitSquareHorizontal, Stamp, Trash2, Type, Undo2, ZoomIn, ZoomOut,
} from 'lucide-react'
import {
  droppedStudioInputs, fileError, originalFormat, overwriteIssue, overwriteStudioOriginals,
  outputFileFormat, pickStudioInputs, selectionIssue, targetName, type OriginalJob, type StudioInput, type NamingRule,
  type RootBindings, type WriteStage,
} from './studioFiles'
import { CopySettings, StudioLayers } from './StudioLayers'
import { StudioResults } from './StudioResults'
import { StudioRecent } from './StudioRecent'
import PosterDesigner from './PosterDesigner.tsx'
import { StudioHandles } from './StudioHandles'
import { StudioTextLibrary } from './StudioTextLibrary'
import { StudioShapePanel } from './StudioShapePanel'
import { useStudioDrawing } from './StudioDrawingCanvas'
import { MAX_SHAPES } from './studioShapes'
import { isTextEntryElement, transformLayer, watermarkHeight, type LayerHandle, type Layer } from './studioTransform'
import { StudioWatermarkPanel } from './StudioWatermarkPanel'
import { CropFrame, CropPanel } from './StudioCrop'
import { useStudioPreview } from './useStudioPreview'
import { StudioCompression, StudioFormat } from './StudioCompression'
import { NumberBox, StudioTextPanel } from './StudioTextPanel'
import { StudioFolderPicker } from './StudioFolderPicker'
import { StudioExport, workbenchTarget, type ExportIntent } from './StudioExport'
import { fontName, type FontState } from './studioFonts'
import { importIssue, preflightBatch, usedAssetKeys, workbenchSubmission, type StudioLimits, type PreflightResult } from './studioPreflight'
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
  compressionDraft,
  patchRecipeForRetry,
  withoutCompressionLimit,
  resolveCompression,
  type CompressionConfig,
  type CompressionDraft,
  type SizeUnit,
  createDefaultRecipe,
  createDefaultText,
  createDefaultWatermark,
  createHistory,
  hasImageOverride,
  mergeRecipeOverride,
  normalizeRecipe,
  editStudio,
  applyStudioRecipe,
  copyImageSettings,
  moveStudioLayer, stackFor, layerStacks, nextLayerZ, fontLayers, renderedFormat, type LayerStack,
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
  createStudioRecipe,
  deleteStudioLogo,
  deleteStudioRecipe,
  exportStudioBatchToLocalFolder,
  fetchStudioBatchStatus,
  fetchStudioResultsAsFiles,
  type StudioHandoffSkipped,
  type StudioWorkbenchImportResult,
  type WorkbenchTarget,
  type WorkbenchMergeStrategy,
  fetchStudioFonts,
  fetchStudioLogos,
  fetchStudioRecipes,
  formatBytes,
  pickLocalExportDirectory,
  pollStudioBatchUntilFinished,
  qualityLabel,
  rememberBatch,
  retryStudioItems,
  uploadStudioBatchAsset,
  startStudioBatch,
  runStreamingStudioBatch,
  StudioApiError,
  downloadStudioZip,
  qualityRisks,
  overTarget,
  filterResults,
  unwrittenResults,
  type ResultFilter,
  updateStudioRecipe,
  uploadStudioLogo,
  type LocalExportDirectory,
  type LocalFolderExportResult,
  type StudioBatchStatus,
  type StudioLogoRecord,
  type StudioRecipeRecord,
} from './studioRequest'

const tools = [
  ['recipes', '配方', Layers3], ['resize_crop', '裁剪', Crop], ['texts', '文字', Type],
  ['shapes', '画图', Shapes], ['watermarks', '水印', Stamp], ['layers', '图层', Grid2X2], ['compression', '文件', FileOutput],
] as const
type CategoryTab = typeof tools[number][0]
type WriteReceipt = { stage: WriteStage; original: string; target: string; warning?: string }
type RenderedState = { editor: StudioEditState; recipe: StudioRecipe; override?: ImageOverride }

interface StudioQueueImage extends StudioInput {
  uid: string
  url: string
  name: string
}

export interface TemplateStudioProps {
  account: Account
  open: boolean
  onClose: () => void
  workbenchBusy?: boolean
  workbenchProductCount?: number
  workbenchTemplateCount?: number
  onImportFromStudio?: (target: WorkbenchTarget, files: File[], strategy: WorkbenchMergeStrategy) => Promise<StudioWorkbenchImportResult>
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

// In the editor “保持原格式” is strict for both batch and individual exports.
function editorRecipe(recipe: StudioRecipe) {
  const { compression } = recipe
  return { ...recipe, compression: { ...compression, preserve_format: compression.output_format === 'original' } }
}

export default function TemplateStudio({
  account, open: studioOpen = true, onClose, workbenchBusy = false, workbenchProductCount = 0, workbenchTemplateCount = 0, onImportFromStudio,
}: TemplateStudioProps) {
  const [studioMode, setStudioMode] = useState<'batch' | 'poster'>('batch')
  const [posterMounted, setPosterMounted] = useState(false)
  const open = studioOpen && studioMode === 'batch'
  // ---- Catalogs from backend ----
  const [fonts, setFonts] = useState<StudioFontInfo[]>([])
  const [defaultFontId, setDefaultFontId] = useState('')
  const [fontStates, setFontStates] = useState<Record<string, FontState>>({})
  const [logos, setLogos] = useState<StudioLogoRecord[]>([])
  const watermarkLogos = useMemo(() => logos.filter(l => l.category !== 'poster_asset'), [logos])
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
    createHistory<StudioEditState>({ recipe: editorRecipe(createDefaultRecipe()), overrides: {} }),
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
  const [category, setCategory] = useState<CategoryTab>('compression')
  const [compressionOpen, setCompressionOpen] = useState(true)
  const drawer = useRef<HTMLElement>(null)
  const drawerFocus = useRef<HTMLElement | null>(null)
  const drawerScroll = useRef(0)
  const restoreDrawer = useRef(false)
  const [drawerOpen, setDrawerOpen] = useState(true)
  const [handlesHidden, setHandlesHidden] = useState(false)
  const [layerBox, setLayerBox] = useState<CanvasHitBox | null>(null)
  const [inlineEdit, setInlineEdit] = useState<{ id: string; value: string; start: typeof history } | null>(null)
  const [activeWmId, setActiveWmId] = useState<string | null>(null)
  const [activeTxtId, setActiveTxtId] = useState<string | null>(null)
  const [selectedCanvasLayer, setSelectedCanvasLayer] = useState<{ kind: CanvasHitBox['kind']; id: string } | null>(null)
  const [copyOpen, setCopyOpen] = useState(false)
  const [snapping, setSnapping] = useState(true)
  const [guides, setGuides] = useState<{ x?: number; y?: number }>({})
  const [perImageMode, setPerImageMode] = useState(false)
  const compression = effectiveRecipe.compression
  const [unit, setUnit] = useState<SizeUnit>()
  // Preserve partial decimals while typing, never reuse them on another image or history step.
  const [draft, setDraft] = useState<{ value: string; target: number } | null>(null)
  const input = compressionDraft(compression, unit)
  if (draft?.target === compression.target_kb) input.value = draft.value
  const compressionInvalid = !resolveCompression(compression, input)
  useLayoutEffect(() => setDraft(null), [selectedUid, perImageMode, compression.enabled])
  useLayoutEffect(() => {
    if (draft && draft.target !== compression.target_kb) setDraft(null)
  }, [draft, compression.target_kb])
  const [showGuides, setShowGuides] = useState(false)
  const [showOriginal, setShowOriginal] = useState(false)
  const [zoomPct, setZoomPct] = useState<'fit' | 50 | 100 | 150>('fit')
  const [stageDragging, setStageDragging] = useState(false)
  const [generalError, setError] = useState('')
  const [notice, setNotice] = useState('')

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
  const [resultExportOpen, setResultExportOpen] = useState(false)
  const [resumeAccess, setResumeAccess] = useState(false)
  const [customNames, setCustomNames] = useState(false)
  const [folderInputs, setFolderInputs] = useState<StudioInput[]>()
  const writeRoots = useRef<RootBindings>(new Map())
  // The editor identity guards overwrites. Output-only retries can differ from it.
  const renderedStates = useRef(new Map<number, RenderedState>())
  const [limits, setLimits] = useState<StudioLimits>()
  const [preflight, setPreflight] = useState<PreflightResult & { submission?: StudioEditState }>()
  const [checked, setChecked] = useState(0)
  const [skipIssues, setSkipIssues] = useState(false)
  const [checkAttempt, setCheckAttempt] = useState(0)
  const [namePrefix, setNamePrefix] = useState('')
  const [sequenceStart, setSequenceStart] = useState(1)
  const [namingMode, setNamingMode] = useState<'original' | 'sequence'>('original')
  const [exportIntent, setExportIntent] = useState<ExportIntent>('zip')
  const [handoffStrategy, setHandoffStrategy] = useState<WorkbenchMergeStrategy>('append')
  const [handoffCounts, setHandoffCounts] = useState<{ completed: number; total: number } | null>(null)
  const handoffProgress = handoffCounts && `正在导入到主页面 ${handoffCounts.completed} / ${handoffCounts.total} 张…`
  const [handoffNotice, setHandoffNotice] = useState<{
    target: WorkbenchTarget; summary: string; skipped: StudioHandoffSkipped[]; failed: number
  } | null>(null)
  const [pausedHandoff, setPausedHandoff] = useState<{
    target: WorkbenchTarget; strategy: WorkbenchMergeStrategy
  } | null>(null)
  const handoffAbortRef = useRef<AbortController | null>(null)
  const bridge = useRef({ open, workbenchBusy, onImportFromStudio })
  useLayoutEffect(() => {
    bridge.current = { open, workbenchBusy, onImportFromStudio }
  }, [open, workbenchBusy, onImportFromStudio])
  const handoffTarget = workbenchTarget(exportIntent)
  const directHandoff = saveAllOpen && !!handoffTarget
  const invalidExportLimit = compressionInvalid && !directHandoff
  const effectiveStrategy = (handoffTarget === 'products' ? workbenchProductCount : workbenchTemplateCount)
    ? handoffStrategy : 'append'
  const [reviewFirst, setReviewFirst] = useState(false)
  const [resultFilter, setResultFilter] = useState<ResultFilter>('all')
  const [selection, setSelection] = useState<Set<number> | null>(null)
  const [recentOpen, setRecentOpen] = useState(false)
  const batchAssets = useRef(new Set<string>())
  const [batchRunning, setBatchRunning] = useState(false)
  const [batchModeLabel, setBatchModeLabel] = useState('')
  const [batchUploadProgress, setBatchUploadProgress] = useState<{ done: number; total: number } | null>(null)
  const [batchStatus, setBatchStatus] = useState<StudioBatchStatus | null>(null)
  const [batchViewOpen, setBatchViewOpen] = useState(false)
  const [exportBusy, setExportBusy] = useState('')
  const [folderExportResult, setFolderExportResult] = useState<LocalFolderExportResult | null>(null)
  const [overwriteOpen, setOverwriteOpen] = useState(false)
  const [riskAccepted, setRiskAccepted] = useState(false)
  const [canvasWarning, setCanvasWarning] = useState('')
  const [decodeFailed, setDecodeFailed] = useState(false)
  const [receipts, setReceipts] = useState<Map<number, WriteReceipt>>(new Map())
  const [attempted, setAttempted] = useState(new Set<number>())
  const overwritten = useMemo(() => new Set(receipts.keys()), [receipts])
  const [writeProgress, setWriteProgress] = useState('')
  const writeAbort = useRef<AbortController | null>(null)
  const confirmRef = useRef<HTMLDialogElement>(null)
  const [importBusy, setImportBusy] = useState(false)
  const overwriteMode = (saveAllOpen || resultExportOpen || overwriteOpen) && exportIntent === 'overwrite'
  const batchAbortRef = useRef<AbortController | null>(null)
  const batchIdRef = useRef<string | null>(null)
  const batchLaunchItemsRef = useRef(new Map<number, string>())

  // ---- Canvas & Drag Refs ----
  const canvasArea = useRef<HTMLDivElement | null>(null)
  const [areaSize, setAreaSize] = useState({ width: 1, height: 1 })
  useLayoutEffect(() => {
    if (!open || !canvasArea.current) return
    const observer = new ResizeObserver(([entry]) => {
      setAreaSize({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(canvasArea.current)
    return () => observer.disconnect()
  }, [open])
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const hitBoxesRef = useRef<CanvasHitBox[]>([])
  const placementRef = useRef<ImagePlacement | null>(null)
  const dragStateRef = useRef<{
    kind: CanvasHitBox['kind'] | 'crop'
    id?: string
    anchor?: AnchorPoint
    handle?: LayerHandle
    original?: { box: CanvasHitBox; layer: Layer }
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

  const shellRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (open) {
      shellRef.current?.focus({ preventScroll: true })
      return
    }
    handoffAbortRef.current?.abort()
    setSaveAllOpen(false)
    setResultExportOpen(false)
    setRecentOpen(false)
    setSaveRecipeOpen(false)
    setCopyOpen(false)
    setFolderInputs(undefined)
    setOverwriteOpen(false)
    setStageDragging(false)
    dragStateRef.current = null
    sliderDrag.current = null
    setGuides({})
  }, [open])

  useLayoutEffect(() => {
    if (saveAllOpen || resultExportOpen) setHandoffStrategy('append')
  }, [saveAllOpen, resultExportOpen])

  useEffect(() => {
    if (open) activeThumb.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [open, selectedUid])

  useEffect(() => {
    queueRef.current = queue
  }, [queue])

  // Clean up object URLs & active abort controller on unmount
  useEffect(() => {
    return () => {
      batchAbortRef.current?.abort()
      handoffAbortRef.current?.abort()
      writeAbort.current?.abort()
      queueRef.current.forEach((item) => URL.revokeObjectURL(item.url))
      for (const url of tempWatermarkUrlsRef.current.values()) URL.revokeObjectURL(url)
    }
  }, [])

  useEffect(() => {
    if (!open || !overwriteOpen) { setRiskAccepted(false); return }
    const dialog = confirmRef.current!
    dialog.showModal()
    return () => dialog.close()
  }, [open, overwriteOpen])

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
    apiFetch('/api/studio/limits', { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error()
      setLimits(await response.json())
    }).catch(() => {
      if (!controller.signal.aborted) setError('无法获取服务器限制，请检查网络后重试')
    })
    return () => controller.abort()
  }, [checkAttempt])

  useLayoutEffect(() => {
    if (!saveAllOpen) return
    const controller = new AbortController()
    setSkipIssues(false)
    setChecked(0)
    setPreflight(undefined)
    if (!limits) {
      setPreflight({ issues: [], usable: 0, error: '无法读取服务器限制，请重新检查' })
      return
    }
    // Submit exactly the snapshot that passed preflight, even after changing export choices.
    const { signal } = controller
    const check = async () => {
      const submission = directHandoff ? await workbenchSubmission(queue, editState, signal) : editState
      signal.throwIfAborted()
      const result = await preflightBatch(queue, submission, limits, tempWatermarksRef.current,
        new Set(logos.map(l => l.id)), signal, n => { if (!signal.aborted) setChecked(n) },
        defaultFontId, overwriteMode ? overwriteIssue : undefined, 'limited')
      if (!signal.aborted) setPreflight({ ...result, submission })
    }
    void check().catch(err => {
      if (!signal.aborted) setPreflight({ issues: [], usable: 0, error: err.message || '预检失败' })
    })
    return () => controller.abort()
  }, [saveAllOpen, queue, editState, directHandoff, limits, logos, checkAttempt, defaultFontId, overwriteMode])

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
        setLogos(prev => [...prev, ...logoList.filter(l => !prev.some(item => item.id === l.id))])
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
    if (!open) return
    for (const layer of fontLayers(effectiveRecipe)) {
      const info = fonts.find(font => font.id === layer.font_id) || fonts.find(font => font.id === defaultFontId)
      if (!info || requestedFonts.current.has(info.id)) continue
      loadFont(info)
    }
  }, [open, effectiveRecipe, fonts, defaultFontId, loadFont])
  const failedFont = fonts.find(font => fontStates[font.id] === 'failed'
    && fontLayers(effectiveRecipe).some(layer => (layer.font_id || defaultFontId) === font.id))

  // Ensure any referenced public logo image is loaded for canvas compositing
  useEffect(() => {
    if (!open) return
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
  }, [open, effectiveRecipe.watermarks, logos])

  // Load selected queue image into HTMLImageElement
  const selectedItem = useMemo(
    () => queue.find((item) => item.uid === selectedUid) || null,
    [queue, selectedUid],
  )

  const preview = useStudioPreview(
    !open || compressionInvalid ? null : selectedItem, queue, baseRecipe, currentOverride, effectiveRecipe,
    logos, tempWatermarksRef.current, open && !batchViewOpen && !batchRunning && !saveAllOpen && !saveRecipeOpen,
  )
  const { measured, busy: previewBusy, preview: serverPreview } = preview
  const error = generalError || preview.error
  const previewStatus = compressionInvalid ? '上限无效' : previewBusy ? '试算中…'
    : preview.failure ? '试算失败' : '待试算'

  useLayoutEffect(() => {
    setLoadedImage(null)
    placementRef.current = null
    hitBoxesRef.current = []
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

  useLayoutEffect(() => {
    setShowOriginal(false)
  }, [effectiveRecipe, selectedItem])

  useLayoutEffect(() => {
    dragStateRef.current = null
    setGuides({})
  }, [selectedItem, perImageMode])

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
    if (!open || !canvasRef.current || !loadedImage || loadedImage.src !== selectedItem?.url || serverPreview || batchViewOpen || showCropFrame) return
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
      ? (clipped.kind === 'text' ? '文字' : clipped.kind === 'shape' ? '图形' : '水印') + '可能超出画布，请调整大小或位置，使用成品预览检查边缘。'
      : zoomPct !== 'fit' && result.renderScale < Math.min(1, zoomPct / 100) ? '大图编辑预览已缩小，可用成品预览核对原像素。' : '')
    setLayerBox(result.hitBoxes.find((box) => box.kind === selectedCanvasLayer?.kind && box.id === selectedCanvasLayer.id) ?? null)
    hitBoxesRef.current = result.hitBoxes
    placementRef.current = result.placement
  }, [
    open,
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
  const commitEdit = useCallback((updater: (prev: StudioEditState) => StudioEditState, typing = false) => {
    // One undo step per continuous gesture, including intermediate valid numbers.
    const combine = typing || sliderDrag.current === 'moving'
    if (sliderDrag.current) sliderDrag.current = 'moving'
    setHistory(h => combine ? replaceHistoryPresent(h, updater(h.present)) : pushHistory(h, updater(h.present)))
  }, [])

  const edit = (prev: StudioEditState, patch: ImageOverride) => editStudio(prev, selectedUid, perImageMode, patch)
  const changeCompression = (patch: Partial<CompressionConfig>, combine = false) =>
    commitEdit(prev => edit(prev, { compression: patch }), combine)
  const editCompressionDraft = (next: CompressionDraft | null, combine = false) => {
    if (!next) return setDraft(null)
    const result = resolveCompression(compression, next)
    setUnit(next.unit)
    setDraft({ value: next.value, target: result?.target_kb ?? compression.target_kb })
    if (result && (next.unit === input.unit || compressionInvalid)) {
      changeCompression({ enabled: true, target_kb: result.target_kb }, combine)
    }
  }
  const updateResizeCrop = (resize_crop: Partial<StudioRecipe['resize_crop']>) =>
    commitEdit(prev => edit(prev, { resize_crop }))
  const updateWatermarkLayer = (id: string, patch: Partial<WatermarkLayer>) =>
    effectiveRecipe.watermarks.find(w => w.id === id)?.locked
      ? setError('水印已锁定，请先在图层中解锁。')
      : commitEdit(prev => edit(prev, { watermarks: { [id]: patch } }))
  const updateTextLayer = (id: string, patch: TextOverride, combine = false) => {
    if (effectiveRecipe.texts.find(t => t.id === id)?.locked) return
    setHandlesHidden(false)
    commitEdit(prev => edit(prev, { texts: { [id]: patch } }), combine)
  }

  const canAdd = (kind: LayerStack) => {
    const limit = kind === 'shapes' ? MAX_SHAPES : kind === 'texts' ? 24 : 16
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
    // Place new content above a cutout without changing legacy photo-only stacks.
    if (effectiveRecipe.shapes.length) values.z_index = nextLayerZ(effectiveRecipe)
    commitEdit(prev => edit(prev, { watermarks: { [id]: { ...values, added: true } } }))
    setActiveWmId(id)
    setHandlesHidden(false)
    setSelectedCanvasLayer({ kind: 'watermark', id })
    setDrawerOpen(true)
    setShowOriginal(false)
  }

  const selectWatermark = (id: string) => {
    setDrawerOpen(true)
    setHandlesHidden(false)
    setActiveWmId(id)
    setSelectedCanvasLayer({ kind: 'watermark', id })
    setShowOriginal(false)
    setBatchViewOpen(false)
  }

  const selectShape = (id: string | null) => {
    setSelectedCanvasLayer(id ? { kind: 'shape', id } : null)
    setDrawerOpen(true)
    setHandlesHidden(false)
    setShowOriginal(false)
    setBatchViewOpen(false)
    preview.close()
  }

  const selectText = (id: string) => {
    setActiveTxtId(id)
    setHandlesHidden(false)
    setSelectedCanvasLayer({ kind: 'text', id })
    setShowOriginal(false)
    setBatchViewOpen(false)
    setDrawerOpen(true)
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
      ...(effectiveRecipe.shapes.length && { z_index: nextLayerZ(effectiveRecipe) }),
    })
    const { id, ...values } = layer
    commitEdit(prev => edit(prev, { texts: { [id]: { ...values, added: true } } }))
    selectText(layer.id)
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

  const removeSelected = useCallback(() => {
    if (!selectedCanvasLayer) return
    const { kind, id } = selectedCanvasLayer
    const group = stackFor[kind]
    const layer = effectiveRecipe[group].find(item => item.id === id)
    if (!layer || layer.locked) return
    commitEdit(prev => removeStudioLayer(prev, selectedUid, perImageMode, group, id))
    setInlineEdit(null)
    setSelectedCanvasLayer(null)
    setLayerBox(null)
  }, [selectedCanvasLayer, effectiveRecipe, selectedUid, perImageMode, commitEdit])

  // ---- Keyboard shortcuts: Undo/Redo & Prev/Next image ----
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null
      const isEditable = isTextEntryElement(target)
      if (event.isComposing || overwriteOpen || resultExportOpen || folderInputs || target?.closest('dialog')) return
      if (saveAllOpen || saveRecipeOpen || recentOpen) {
        if (event.key === 'Escape' && !event.isComposing) setRecentOpen(false)
        if (event.key === 'Escape' && !event.isComposing) {
          setSaveAllOpen(false)
          setSaveRecipeOpen(false)
        }
        return
      }
      if (batchViewOpen || copyOpen || event.defaultPrevented) return
      if (!isEditable && selectedCanvasLayer && !batchRunning && !exportBusy &&
          (event.key === 'Delete' || event.key === 'Backspace')) {
        event.preventDefault()
        removeSelected()
        return
      }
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
  }, [open, queue, selectedUid, saveAllOpen, saveRecipeOpen, recentOpen, overwriteOpen, folderInputs, resultExportOpen, batchViewOpen,
    copyOpen, selectedCanvasLayer, batchRunning, exportBusy, removeSelected])

  // ---- Import / Queue management ----
  const appendFiles = (files: StudioInput[]) => {
    const valid = files.filter(({ file }) => !importIssue(file, limits))
    const skipped = files.length - valid.length
    if (!valid.length) {
      setError(files.length ? files[0].file.name + ' · ' + importIssue(files[0].file, limits) : '未找到图片文件')
      return
    }
    const issue = selectionIssue(valid.length, (limits?.max_files ?? 1000) - queueRef.current.length)
    if (issue) {
      setError(issue)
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

  const receiveInputs = (items: StudioInput[], folder = false) => {
    if (folder || items.some(item => item.root || item.path?.includes('/'))) {
      const supported = items.filter(item => !importIssue(item.file, limits))
      if (supported.length) { setFolderInputs(supported); return }
    }
    appendFiles(items)
  }
  const handleFileInput = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files || [])
    if (files.length) receiveInputs(files.map(file => ({ file, path: file.webkitRelativePath || file.name })),
      event.target === folderInputRef.current)
    event.target.value = ''
  }

  const importLocked = importBusy || batchRunning || !!exportBusy || !!folderInputs
  const remaining = Math.max(0, (limits?.max_files ?? 1000) - queue.length)
  const importImages = async (folder: boolean, drop?: DataTransfer) => {
    if (importLocked || saveAllOpen || resultExportOpen || overwriteOpen) return
    setImportBusy(true)
    try {
      const items = drop ? await droppedStudioInputs(drop, remaining, limits)
        : await pickStudioInputs(folder, remaining, limits)
      if (items) receiveInputs(items, folder)
      else (folder ? folderInputRef : fileInputRef).current?.click()
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return
      if (!isDesktopApp() && !drop && err instanceof Error && err.name === 'SecurityError') {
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
    setHandoffNotice(null)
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
      if (selectedCanvasLayer?.kind !== 'text') setSelectedCanvasLayer(null)
    }
  }

  const startLayerTransform = (event: ReactPointerEvent<HTMLButtonElement>, handle: LayerHandle) => {
    const layer = layerBox?.kind === 'text' ? activeTxt : layerBox?.kind === 'shape' ? activeShape : activeWm
    if (!layerBox || !layer || layer.locked || !canvasRef.current || !event.isPrimary || event.button !== 0) return
    event.preventDefault()
    const pt = pointerToLogical(event)
    if (!pt) return
    canvasRef.current.focus({ preventScroll: true })
    canvasRef.current.setPointerCapture(event.pointerId)
    dragStateRef.current = {
      moved: false, handle, id: layer.id, kind: layerBox.kind, anchor: layer.anchor,
      original: { box: layerBox, layer }, rotation: layer.rotation,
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

    if (drag.handle && drag.id && drag.original) {
      const ctx = event.currentTarget.getContext('2d')
      if (!ctx) return
      const patch = transformLayer({ ...drag.original, handle: drag.handle, width: placement.canvasW,
        height: placement.canvasH, ctx, startX: drag.startPointerX, startY: drag.startPointerY, dx, dy,
        shift: event.shiftKey, fonts, defaultFontId })
      const changes: ImageOverride = drag.kind === 'watermark'
        ? { watermarks: { [drag.id]: { mode: 'single', ...patch } } }
        : { [stackFor[drag.original.box.kind]]: { [drag.id]: patch } }
      setHistory(h => replaceHistoryPresent(h, edit(h.present, changes)))
      return
    }

    if (drag.kind === 'crop') {
      const nextOffsets = applyCropDragDelta(placement, drag.startOffsetX, drag.startOffsetY, dx, dy)
      const resize_crop = { enabled: true, mode: crop.mode, fit: crop.fit, ...nextOffsets }
      setHistory(h => replaceHistoryPresent(h, edit(h.present, { resize_crop })))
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
        drag.kind,
      )
      const key = stackFor[drag.kind]
      const patch = { [key]: { [drag.id]: {
        ...(key === 'watermarks' && { mode: 'single' }), anchor: drag.anchor, ...nextOffsets,
      } } }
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
        if (drag.kind === 'watermark') selectWatermark(drag.id)
        if (drag.kind === 'shape') selectShape(drag.id)
      }
      try {
        event.currentTarget.releasePointerCapture(event.pointerId)
      } catch {
        // ignore if already released
      }
    }
  }

  // ---- Logo & Temp Watermark Actions ----
  const savePublicLogo = async (file: File, category = 'general') => {
    const created = await uploadStudioLogo(file, { category, name: file.name.replace(/\.[^.]+$/, '') })
    setLogos(prev => [created, ...prev])
    return created
  }
  const handleUploadPublicLogo = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setError('')
    try {
      const created = await savePublicLogo(file)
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

  const removePublicLogo = async (logo: StudioLogoRecord) => {
    if (!window.confirm(`确定从${logo.category === 'poster_asset' ? '图片库' : '公共 Logo 库'}删除「${logo.name}」吗？`)) return
    let forced = false
    try {
      await deleteStudioLogo(logo.id)
    } catch (err) {
      if (!(err instanceof StudioApiError && err.status === 409)) throw err
      if (!window.confirm(`${err.message}\n\n仍要强制删除「${logo.name}」吗？相关预设和配方将缺少此图片，需要重新选择。`)) return
      await deleteStudioLogo(logo.id, { force: true })
      forced = true
    }
    setLogos(prev => prev.filter(l => l.id !== logo.id))
    logoImagesRef.current.delete(`logo:${logo.id}`)
    setLogoImagesTick(v => v + 1)
    return forced ? '已强制删除' : '已删除'
  }
  const handleDeletePublicLogo = async (logo: StudioLogoRecord) => {
    setError('')
    try {
      const result = await removePublicLogo(logo)
      if (result) setNotice(`${result} Logo「${logo.name}」`)
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除 Logo 失败')
    }
  }

  // ---- Recipe Library Actions ----
  const applyRecipeRecord = (rec: StudioRecipeRecord) => {
    const normalized = editorRecipe(normalizeRecipe(rec.recipe))
    const target = perImageMode ? selectedUid : null
    if (!target && overrideCount && !window.confirm('套用配方会重置这批图片的单图微调，可以撤销。继续套用吗？')) return
    if (target) {
      for (const kind of layerStacks) {
        const ids = new Set([...baseRecipe[kind], ...normalized[kind]].map(layer => layer.id))
        if (ids.size > (kind === 'watermarks' ? 16 : 24)) {
          setError('本图与配方的图层总数超过限制，请先精简图层。')
          return
        }
      }
    }
    setDraft(null)
    setUnit(undefined)
    commitEdit(prev => applyStudioRecipe(prev, target, normalized, rec.id, rec.updated_at))
    const missingLogoWm = normalized.watermarks.find(
      (w) => w.source_type === 'logo' && w.logo_id && !logos.some((l) => l.id === w.logo_id),
    )
    setActiveWmId(missingLogoWm?.id || normalized.watermarks[0]?.id || null)
    setActiveTxtId(normalized.texts[0]?.id || null)
    setSelectedCanvasLayer(null)
    if (missingLogoWm) {
      setCategory('watermarks')
      setDrawerOpen(true)
      setError(`配方「${rec.name}」引用的公共 Logo 已被删除，请重新选择 Logo 或在图层中隐藏`)
      setNotice('')
    } else {
      setError('')
      setNotice('')
    }
  }

  const requireValidCompression = () => {
    if (!compressionInvalid) return true
    chooseTool('compression')
    setCompressionOpen(true)
    setNotice('请修正图片压缩上限，或按 Esc 恢复已应用的值。')
    return false
  }

  const openSaveRecipeModal = (create = false) => {
    if (!requireValidCompression()) return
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

  const handleServerPrecisionPreview = () => {
    if (!selectedItem || !requireValidCompression()) return
    setShowOriginal(false)
    setError('')
    preview.open()
  }

  // ---- Streaming Batch Execution & Export ----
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

  // Only commit a complete, non-cancelled fetch to the current workbench.
  const exportToWorkbench = async (
    batch: StudioBatchStatus, target: WorkbenchTarget, strategy: WorkbenchMergeStrategy, indices?: number[],
  ) => {
    if (handoffAbortRef.current || writeAbort.current) return
    if (!bridge.current.open) {
      setNotice('处理已完成，请检查成品后重新选择导入。')
      return
    }
    const controller = new AbortController()
    handoffAbortRef.current = controller
    const { signal } = controller
    const order = indices ?? batch.items.map(item => item.index)
    setExportBusy('workbench')
    setHandoffNotice(null)
    setPausedHandoff(null)
    setError('')
    setNotice('')
    setHandoffCounts({ completed: 0, total: order.length })
    try {
      if (bridge.current.workbenchBusy) throw new Error('主页面正在执行合成任务，暂不可导入')
      const { files, skipped } = await fetchStudioResultsAsFiles(batch, order, {
        signal,
        plannedName: item => batchStatus?.batch_id === batch.batch_id ? batchNames.get(item.index) : undefined,
        onProgress: (completed, total) => setHandoffCounts({ completed, total }),
      })
      signal.throwIfAborted()
      if (!files.length) {
        const reasons = [...new Set(skipped.map(item => item.reason))]
        throw new Error('没有可导入的成品。' + reasons.join('、'))
      }
      const current = bridge.current
      if (!current.open) return
      if (current.workbenchBusy) throw new Error('主页面正在执行合成任务，暂不可导入')
      if (!current.onImportFromStudio) throw new Error('主页面暂不可用，请重新打开模板工坊')
      setHandoffCounts(null)
      const result = await current.onImportFromStudio(target, files, strategy)
      const destination = result.target === 'products' ? '商品图' : '模板图'
      const summary = [
        `${destination}已${strategy === 'replace' ? '替换' : '追加'}，新增 ${result.added} 张`,
        `去重 ${result.duplicates} 张`, `跳过 ${skipped.length + result.failed} 张`, `主页面共 ${result.total} 张`,
      ].join(' · ') + (result.modeSwitched ? '。已自动将主页面合成方式切回智能判断' : '')
      setHandoffNotice({ target, summary, skipped, failed: result.failed })
    } catch (err) {
      if (!signal.aborted && !(err instanceof Error && err.name === 'AbortError')) {
        setError(err instanceof Error ? err.message : '导入主页面失败，请重试')
      }
    } finally {
      handoffAbortRef.current = null
      setHandoffCounts(null)
      setExportBusy('')
    }
  }

  const handleStartBatch = async (bindings?: RootBindings) => {
    if (!queue.length || importLocked || invalidExportLimit) return
    if (!preflight?.submission || preflight.error || !preflight.usable || (preflight.issues.length && !skipIssues)) return
    const { submission } = preflight
    const excluded = new Set(preflight.issues.map(item => item.uid))
    const selectedQueue = queue.filter(item => !excluded.has(item.uid))
    const intent = exportIntent
    const target = workbenchTarget(intent)
    const strategy = effectiveStrategy
    const defaultNames = !!target || (overwriteMode && !customNames)
    const limited = selectedQueue.some(q =>
      submission.overrides[q.uid]?.compression?.enabled ?? submission.recipe.compression.enabled)
    setBatchModeLabel(limited ? '按压缩设置' : '高清直出')
    setError('')

    // Acquire File System Access directory handle synchronously inside the user
    // click gesture BEFORE creating/running the async batch so Chrome/Edge never
    // rejects showDirectoryPicker() after user activation expires.
    let prePickedDir: LocalExportDirectory | undefined
    if (!reviewFirst && intent === 'folder') {
      try {
        prePickedDir = await pickLocalExportDirectory()
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return
        setError(err instanceof Error ? err.message : '无法打开本地文件夹选择器')
        return
      }
    }

    setSaveAllOpen(false)
    setHandoffNotice(null)
    setPausedHandoff(null)
    setBatchViewOpen(true)
    setBatchRunning(true)
    setNotice('')
    setFolderExportResult(null)
    setReceipts(new Map())
    setAttempted(new Set())
    setResumeAccess(false)
    writeRoots.current = bindings ?? new Map()
    renderedStates.current.clear()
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
      renderedStates.current.set(idx + 1, { editor: editState, recipe: submission.recipe, override: submission.overrides[q.uid] })
    })
    batchLaunchItemsRef.current = snapshotMap
    batchAssets.current = new Set(selectedQueue.flatMap(q => usedAssetKeys(
      mergeRecipeOverride(submission.recipe, submission.overrides[q.uid]),
    )))

    try {
      const finished = await runStreamingStudioBatch({
        items: selectedQueue.map(q => ({
          file: q.file, override: submission.overrides[q.uid], trackOriginal: !!q.handle && !!originalFormat(q.name),
        })),
        recipe: submission.recipe,
        tempWatermarks: new Map(tempWatermarksRef.current),
        namePrefix: defaultNames ? '' : namePrefix.trim(),
        namingMode: defaultNames ? 'original' : namingMode,
        sequenceStart: defaultNames ? 1 : sequenceStart,
        signal: controller.signal,
        onBatchCreated: (id) => {
          batchIdRef.current = id
          rememberBatch(id, account.username)
        },
        onUploadProgress: (done, total) => setBatchUploadProgress({ done, total }),
        onStatusUpdate: (st) => setBatchStatus(st),
      })
      setBatchStatus(finished)
      setBatchRunning(false)

      if (finished.failed || finished.cancelled || finished.status !== 'done' || finished.uploaded < finished.expected_count) {
        setError(`成功 ${finished.succeeded} / ${finished.total} 张，已暂停自动导出。可重试失败项或只导出成功项。`)
      } else if (finished.status === 'done' && finished.succeeded > 0) {
        if ((!target && reviewFirst) || !bridge.current.open) {
          setNotice('处理完成。点击缩略图查看成品，勾选图片可限定导出范围。')
        } else if (intent !== 'overwrite' && finished.items.some(item => qualityRisks(item).length)) {
          if (target) setPausedHandoff({ target, strategy })
          setError('部分成品有画质或透明背景提示，已暂停自动导出。请查看「有提示」的图片，检查后可直接继续导入或修改勾选范围。')
        } else if (target) {
          await exportToWorkbench(finished, target, strategy)
        } else if (intent === 'zip') {
          await exportZip(finished)
        } else if (intent === 'folder') {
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
    setBatchModeLabel('')
    setRecentOpen(false)
    setHandoffNotice(null)
    setPausedHandoff(null)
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
        setReceipts(new Map())
        setAttempted(new Set())
        setResumeAccess(false)
        writeRoots.current = new Map()
        renderedStates.current.clear()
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

  const visibleResults = useMemo(() => filterResults(batchStatus?.items ?? [], resultFilter), [batchStatus, resultFilter])
  const exportTargets = useMemo(() => unwrittenResults(visibleResults, selection, overwritten), [visibleResults, selection, overwritten])
  const exportIndices = exportTargets.map(i => i.index)
  const remainingWrites = unwrittenResults(batchStatus?.items ?? [], attempted, overwritten)
  const retryable = batchStatus?.items.filter(i => i.status === 'failed' || i.status === 'cancelled').map(i => i.index) ?? []
  const oversizedFailedItems = batchStatus?.items.filter(i => i.status === 'failed' && overTarget(i)) ?? []
  const oversizedIndices = oversizedFailedItems.map(i => i.index)
  const oversizedPngCount = oversizedFailedItems.filter(item => {
    // Failed rows may have no output metadata. Prefer the failed encoder to
    // the original extension so a failed JPEG retry won't suggest JPEG again.
    const format = item.format || /体积超限，(PNG|JPEG|WEBP)/i.exec(item.error ?? '')?.[1]
    return format ? format.toLowerCase() === 'png' : /\.png$/i.test(item.original_name)
  }).length
  const queueByUid = useMemo(() => new Map(queue.map(q => [q.uid, q])), [queue])
  const linkedSource = (index: number) => queueByUid.get(batchLaunchItemsRef.current.get(index) ?? '')
  const handleRetryFailedItems = async (indices: number[], mode: 'original' | 'current' | 'unlimited' | 'jpeg') => {
    const current = mode === 'current'
    if (!batchStatus || batchRunning || exportBusy || !indices.length || (current && !requireValidCompression())) return
    const id = batchStatus.batch_id
    const rescue = mode === 'unlimited' || mode === 'jpeg'
    if (rescue && (batchStatus.status === 'uploading' || indices.some(i => !oversizedIndices.includes(i)))) return
    setBatchModeLabel(mode === 'unlimited' ? '高清直出' : mode === 'jpeg' ? '改用 JPG' : current ? '按当前设置' : '按原设置')
    setError('')
    setNotice('')
    setBatchRunning(true)
    const controller = new AbortController()
    batchAbortRef.current = controller
    try {
      const overrides: Record<number, ImageOverride> = {}
      let settings: Parameters<typeof retryStudioItems>[3]
      const pending = new Map<number, RenderedState>()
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
        for (const index of indices) pending.set(index, { editor: editState, recipe: baseRecipe, override: overrides[index] })
        settings = { recipe: baseRecipe, overrides }
      } else if (rescue) {
        // Do not replace a previous batch's text, crop or logos with today's edits.
        const snapshot = renderedStates.current.get(indices[0])
        if (snapshot && indices.every(i => renderedStates.current.get(i)?.recipe === snapshot.recipe)) {
          for (const index of indices) overrides[index] = renderedStates.current.get(index)!.override ?? {}
          const submitted = mode === 'unlimited'
            ? withoutCompressionLimit(snapshot.recipe, overrides)
            : patchRecipeForRetry(snapshot.recipe, overrides, { output_format: 'jpeg', preserve_format: false })
          for (const index of indices) {
            pending.set(index, { editor: renderedStates.current.get(index)!.editor,
              recipe: submitted.recipe, override: submitted.overrides[index] })
          }
          settings = submitted
        } else {
          // After reload or mixed retries, only the server knows each item's last recipe.
          settings = { retry_output: mode }
        }
      }
      // If the response is lost, the server may already have replaced these outputs.
      if (settings) for (const index of indices) renderedStates.current.delete(index)
      await retryStudioItems(id, indices, controller.signal, settings)
      for (const [index, snapshot] of pending) renderedStates.current.set(index, snapshot)
      const updated = await pollStudioBatchUntilFinished(id, setBatchStatus, controller.signal)
      const selected = new Set(indices)
      const results = updated.items.filter(item => selected.has(item.index))
      const count = results.filter(item => item.status === 'done').length
      const problem = results.find(item => item.status !== 'done')
      if (count !== indices.length) {
        setError(`重试成功 ${count} / ${indices.length} 张，${problem?.error || '请查看未完成项'}`)
      } else {
        const action = mode === 'unlimited' ? '按不限体积重做' : mode === 'jpeg' ? '改用 JPG 重做' : '重新处理'
        setNotice(`已${action} ${count} 张，其余成品已保留`)
      }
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
    prePickedDir?: LocalExportDirectory,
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

  const namingQueue = useMemo(() => {
    if (!saveAllOpen || !skipIssues || !preflight?.issues.length) return queue
    const excluded = new Set(preflight.issues.map(i => i.uid))
    return queue.filter(item => !excluded.has(item.uid))
  }, [queue, saveAllOpen, skipIssues, preflight])
  const namingRule = useMemo<NamingRule>(() => ({
    format: baseRecipe.compression.output_format,
    custom: customNames ? { prefix: namePrefix, mode: namingMode, start: sequenceStart,
      total: saveAllOpen ? namingQueue.length : batchStatus?.expected_count ?? 0 } : undefined,
  }), [baseRecipe.compression.output_format, customNames, namePrefix, namingMode, sequenceStart,
    saveAllOpen, namingQueue.length, batchStatus?.expected_count])
  const targetFor = useCallback((source: StudioQueueImage, index: number) =>
    targetName(source.file.name, index, {
      ...namingRule, format: renderedFormat(baseRecipe, editState.overrides[source.uid]),
    }), [namingRule, baseRecipe, editState.overrides])
  const batchNames = useMemo(() => {
    const names = new Map<number, string>()
    for (const item of batchStatus?.items ?? []) {
      const source = queueByUid.get(batchLaunchItemsRef.current.get(item.index) ?? '')
      const rendered = renderedStates.current.get(item.index)
      if (source) names.set(item.index, rendered ? targetName(source.file.name, item.index, {
        ...namingRule, format: renderedFormat(rendered.recipe, rendered.override),
      }) : targetFor(source, item.index))
    }
    return names
  }, [batchStatus, queueByUid, targetFor, namingRule])
  const overwriteJobs = useMemo(() => exportTargets.flatMap<OriginalJob>(item => {
    const source = queueByUid.get(batchLaunchItemsRef.current.get(item.index) ?? '')
    return source ? [{ source, item, targetName: batchNames.get(item.index)! }] : []
  }), [exportTargets, queueByUid, batchNames])
  const accessTargets = useMemo(() => saveAllOpen
    ? namingQueue.map((source, i) => ({ source, targetName: targetFor(source, i + 1) }))
    : overwriteJobs.map(job => ({ source: job.source, targetName: job.targetName! })),
  [saveAllOpen, namingQueue, targetFor, overwriteJobs])
  const overwriteProblem = exportTargets.length !== overwriteJobs.length
    ? `未关联原文件 ${exportTargets.length - overwriteJobs.length} 张，请重新导入或下载 ZIP。`
    : overwriteIssue(overwriteJobs.map(job => job.source)) ||
      (compressionInvalid || overwriteJobs.some(job => renderedStates.current.get(job.item.index)?.editor !== editState)
        ? '编辑设置已改变，请返回画布重新处理，避免覆盖旧成品。'
        : overwriteJobs.some(job => outputFileFormat(job.targetName!) !== job.item.format)
          ? '成品编码与目标不一致，请返回画布重新处理。' : '')
  const renamedCount = overwriteJobs.filter(job => job.targetName !== job.source.file.name).length
  const nativeOverwrite = isDesktopApp() && overwriteJobs.every(job => job.source.nativePath)
  const riskyCount = overwriteJobs.filter(({ item }) => qualityRisks(item, true).length).length
  const receiptsByStage = (stage: WriteStage) => [...receipts.values()].filter(r => r.stage === stage)
  const exportResults = async (bindings?: RootBindings) => {
    if (!batchStatus || exportBusy || !exportIndices.length) return
    setResultExportOpen(false)
    setResumeAccess(false)
    if (handoffTarget) return exportToWorkbench(batchStatus, handoffTarget, effectiveStrategy, exportIndices)
    if (exportIntent === 'zip') return exportZip(batchStatus, exportIndices)
    if (exportIntent === 'folder') return handleExportLocalFolder(batchStatus, undefined, exportIndices)
    if (!bindings || overwriteProblem) return
    writeRoots.current = bindings
    setOverwriteOpen(true)
  }
  const missing = useMemo(() => {
    if (batchRunning || !batchStatus || !['done', 'cancelled', 'failed'].includes(batchStatus.status) ||
        batchStatus.expected_count <= batchStatus.uploaded) return []
    const uploaded = new Set(batchStatus.items.map(item => item.index))
    return Array.from({ length: batchStatus.expected_count }, (_, i) => i + 1).filter(i => !uploaded.has(i))
  }, [batchStatus, batchRunning])
  const confirmOverwrite = async () => {
    if ((riskyCount || renamedCount) && !riskAccepted) return
    if (!batchStatus || writeAbort.current || overwriteProblem || !overwriteJobs.length) return
    const controller = new AbortController()
    writeAbort.current = controller
    setExportBusy('overwrite')
    setWriteProgress(nativeOverwrite ? '正在核对本机原图…' : '正在申请写入权限…')
    setError('')
    setNotice('')
    const completed: OriginalJob[] = []
    const nextReceipts = new Map(receipts)
    setAttempted(new Set([...attempted, ...exportIndices]))
    try {
      await overwriteStudioOriginals(batchStatus, overwriteJobs, controller.signal, setWriteProgress,
        job => completed.push(job),
        (job, stage, warning) => nextReceipts.set(job.item.index, {
          stage: warning ? 'cleanup' : stage, warning,
          original: job.source.nativePath || job.source.path || job.source.file.name, target: job.targetName!,
        }), writeRoots.current)
      const warnings = completed.filter(job => nextReceipts.get(job.item.index)?.warning)
      setNotice(`已写入并验证 ${completed.length} 张图片` + (warnings.length ? `，${warnings.length} 张需核对旧图，请查看写入结果。` : ''))
    } catch (err) {
      if (err instanceof Error && err.name === 'SecurityError') {
        setResumeAccess(true)
        setResultExportOpen(true)
      } else {
        setError(`${fileError(err)}。已提交 ${completed.length} / ${overwriteJobs.length} 张，请核对下方写入结果。`)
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
        setReceipts(nextReceipts)
        setSelection(prev => prev && new Set([...prev].filter(index => !nextReceipts.has(index))))
      }
      writeAbort.current = null
      setExportBusy('')
      setWriteProgress('')
      setOverwriteOpen(false)
    }
  }

  // ---- Derived UI metrics ----
  const enabledFeatureCount = useMemo(() => countEnabledFeatures(effectiveRecipe), [effectiveRecipe])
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
  const matchingRecipes = recipes.filter(r => [r.name, r.business_tag, r.description]
    .some(field => field?.toLowerCase().includes(recipeQuery.trim().toLowerCase())))
  const activeRecipeName = recipes.find((r) => r.id === activeRecipeId)?.name || null
  const canSubmit = !invalidExportLimit && !!preflight?.submission && !preflight.error && preflight.usable > 0 && (!preflight.issues.length || skipIssues)
  const activeWmMissingLogo = useMemo(() => {
    if (!activeWm || activeWm.source_type !== 'logo' || !activeWm.logo_id) return false
    return !logos.some((l) => l.id === activeWm.logo_id)
  }, [activeWm, logos])

  const chooseTool = (tab: CategoryTab) => {
    setDrawerOpen(true)
    setCategory(tab)
    if (tab === 'shapes') { setShowOriginal(false); preview.close() }
    setBatchViewOpen(false)
    setSelectedCanvasLayer(null)
    if (tab === 'resize_crop') {
      if (!crop.enabled || crop.mode === 'original') {
        updateResizeCrop({ enabled: true, mode: crop.mode === 'original' ? 'preset' : crop.mode })
      }
      setCropEditing(true)
      setShowOriginal(false)
      preview.close()
    }
  }
  const closeInspector = () => {
    restoreDrawer.current = true
    setSelectedCanvasLayer(null)
  }
  useLayoutEffect(() => {
    if (!open || selectedCanvasLayer || !restoreDrawer.current || !drawer.current) return
    restoreDrawer.current = false
    drawer.current.scrollTop = drawerScroll.current
    const previous = drawerFocus.current
    const target = previous && drawer.current.contains(previous) ? previous : drawer.current
    target.focus({ preventScroll: true })
  }, [open, selectedCanvasLayer])
  const { canvasW, canvasH } = resolveCanvasDimensions(
    loadedImage?.naturalWidth || 1280, loadedImage?.naturalHeight || 720, effectiveRecipe.resize_crop,
  )
  const imageW = serverPreview?.width ?? (showOriginal && loadedImage ? loadedImage.naturalWidth : canvasW)
  const imageH = serverPreview?.height ?? (showOriginal && loadedImage ? loadedImage.naturalHeight : canvasH)
  const zoom = zoomPct === 'fit' ? Math.min(areaSize.width / imageW, areaSize.height / imageH, 1) : zoomPct / 100
  const canvasStyle = { width: Math.max(1, Math.floor(imageW * zoom)), height: Math.max(1, Math.floor(imageH * zoom)) }
  const inspecting = activeTxt && selectedCanvasLayer?.kind === 'text' && activeTxt.id === selectedCanvasLayer.id && !batchViewOpen
  const inspectingWm = activeWm && selectedCanvasLayer?.kind === 'watermark' && activeWm.id === selectedCanvasLayer.id && !batchViewOpen
  const activeShape = selectedCanvasLayer?.kind === 'shape'
    ? effectiveRecipe.shapes.find(s => s.id === selectedCanvasLayer.id) : undefined
  const inspectingShape = batchViewOpen ? undefined : activeShape
  const inspectingLayer = inspecting || inspectingWm || !!inspectingShape
  const canDraw = canAdd('shapes')
  const drawing = useStudioDrawing({
    active: open && category === 'shapes' && !batchViewOpen && !serverPreview && !showOriginal,
    target: loadedImage ? selectedItem?.uid : undefined, recipe: effectiveRecipe, width: canvasW, height: canvasH,
    canAdd: canDraw, select: selectShape,
    insert: ({ id, ...shape }) => commitEdit(prev => edit(prev, { shapes: { [id]: { ...shape, added: true } } })),
  })
  const openImageWatermark = (id: string | null = null) => {
    replaceWatermarkId.current = id
    tempWmUploadRef.current?.click()
  }
  const duplicateText = () => {
    if (!activeTxt) return
    const { id, ...style } = activeTxt
    addText({ ...style, enabled: true, offset_y_pct: style.offset_y_pct > 30 ? style.offset_y_pct - 10 : style.offset_y_pct + 10 })
  }

  const namingIndex = Math.max(0, namingQueue.findIndex(item => item.uid === selectedUid))
  const sample = namingQueue[namingIndex]
  const sampleRecipe = sample && sample !== selectedItem
    ? mergeRecipeOverride(baseRecipe, editState.overrides[sample.uid]) : effectiveRecipe
  const { resize_crop: sampleCrop } = sampleRecipe
  const requestedFormat = renderedFormat(sampleRecipe)
  const padded = sampleCrop.enabled && sampleCrop.mode !== 'original' && sampleCrop.fit === 'contain'
    && sampleCrop.background_color === 'transparent'
  const sampleFormat = (sample === selectedItem && measured ? measured.format
    : requestedFormat === 'original' && sample ? outputFileFormat(sample.name) ?? 'original'
      : requestedFormat) as StudioRecipe['compression']['output_format']
  const filenamePreview = overwriteMode ? accessTargets[0]?.targetName : previewStudioFilename(
    sample?.name || '示例.jpg', namingIndex + 1, namingQueue.length, namePrefix, namingMode, sequenceStart,
    sampleFormat, padded,
  )
  const namingControls = <div className="studio-field studio-naming">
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
  </div>
  const importControls = <div className="studio-import-row">
    <button type="button" className="studio-btn" disabled={importLocked} onClick={() => void importImages(false)}>
      <ImagePlus size={16} />添加图片
    </button>
    <button type="button" className="studio-btn" disabled={importLocked} onClick={() => void importImages(true)}>
      <FolderOpen size={16} />添加文件夹
    </button>
  </div>
  const varies = (key: keyof CompressionConfig) => queue.some(item =>
    (editState.overrides[item.uid]?.compression?.[key] ?? baseRecipe.compression[key]) !== compression[key])
  const mixedEnabled = varies('enabled')
  const mixedTarget = varies('target_kb') || mixedEnabled
  const mixedStrategy = varies('strategy')
  const applied = '已应用到全部 ' + queue.length + ' 张'
  const scope = !queue.length ? '导入图片后自动应用'
    : mixedEnabled ? '部分图片关闭了压缩'
    : !compression.enabled ? '关闭压缩' + applied
    : mixedTarget && mixedStrategy ? '上限和策略有单图微调'
    : mixedTarget ? '策略' + applied + '，上限有单图微调'
    : mixedStrategy ? '上限' + applied + '，策略有单图微调' : applied
  const changeFormat = (output_format: CompressionConfig['output_format']) =>
    changeCompression({ output_format, preserve_format: output_format === 'original' })
  const formatControls = <StudioFormat config={compression}
    mixed={!perImageMode && varies('output_format')} change={changeFormat} />
  const modes = (busy: boolean) => (
    <div className="studio-mode-switch" role="group" aria-label="工坊模式">
      <button type="button" aria-pressed={studioMode === 'batch'} disabled={busy}
        onClick={() => setStudioMode('batch')}>图片批处理</button>
      <button type="button" aria-pressed={studioMode === 'poster'} disabled={busy}
        onClick={() => { setPosterMounted(true); setStudioMode('poster') }}>海报设计</button>
    </div>
  )
  return (
    <div ref={shellRef} className="studio-shell studio-overlay" hidden={!studioOpen} aria-hidden={!studioOpen} tabIndex={-1} role="region" aria-label="模板工坊工作台">
    <div className="studio-batch-workspace" hidden={!open}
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
          {open && modes(batchRunning || !!exportBusy || importBusy)}
          {activeRecipeName && (
            <span className="studio-active-recipe-chip" title={`当前配方：${activeRecipeName}`}>
              配方：{activeRecipeName}
            </span>
          )}
        </div>
        <div className="studio-topbar-center">
          {batchViewOpen && batchStatus ? <strong>成品检查</strong> : <>
            <span className="studio-feature-badge" title={summarizeRecipeFeatures(effectiveRecipe).featureLabels.join(' · ')}>
              已选功能 {enabledFeatureCount}{compressionInvalid && ' · 上限无效'}
            </span>
            <div className="studio-stage-bar-group studio-edit-scope" aria-label="编辑范围">
              <button type="button" className={`studio-toggle-chip ${!perImageMode ? 'is-active' : ''}`}
                aria-pressed={!perImageMode} onClick={() => setPerImageMode(false)}>批量编辑</button>
              <button type="button" className={`studio-toggle-chip ${perImageMode ? 'is-active' : ''}`}
                aria-pressed={perImageMode} disabled={!selectedItem} onClick={() => setPerImageMode(true)}>仅当前图</button>
              {queue.length > 1 && <button className="studio-btn" type="button" disabled={!selectedItem || importLocked}
                onClick={() => setCopyOpen(true)} title="复制当前图设置到指定图片">复制设置</button>}
              {hasImageOverride(currentOverride) && (
                <button type="button" className="studio-btn studio-btn-ghost" onClick={resetCurrentImageOverride}>重置本张</button>
              )}
            </div>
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
          </>}
        </div>
        <div className="studio-topbar-right">
          <button type="button" className="studio-btn" onClick={() => setRecentOpen(true)}
            disabled={batchRunning || !!exportBusy} aria-label="最近任务" title="最近任务">
            <History size={16} />最近任务
          </button>
          {!(batchViewOpen && batchStatus) && <>
            {batchStatus && <button type="button" className="studio-btn" onClick={() => setBatchViewOpen(true)}>
              <Images size={16} />批处理结果
            </button>}
            <button
              type="button"
              className="studio-btn studio-btn-primary"
              disabled={!queue.length || importLocked}
              onClick={() => {
                if (!onImportFromStudio && !requireValidCompression()) return
                setError(''); setPreflight(undefined); setExportIntent('zip'); setCustomNames(false); setSaveAllOpen(true)
              }}
            >
              <Download size={16} />{batchRunning ? '批处理中…' : `保存全部${queue.length ? ` (${queue.length})` : ''}`}
            </button>
          </>}
        </div>
      </header>

      {exportBusy === 'workbench' && <div className="studio-handoff-bar" role="status">
        <div>
          {handoffProgress || '正在检查图片并更新主页面队列…'}
          {handoffCounts && <progress aria-label="成品导入进度" value={handoffCounts.completed} max={handoffCounts.total} />}
        </div>
        {handoffProgress && <button type="button" className="studio-btn" onClick={() => handoffAbortRef.current?.abort()}>
          取消导入
        </button>}
      </div>}
      {handoffNotice && <div className="studio-handoff-bar">
        <div role="status">
          <strong>{handoffNotice.summary}</strong>
          {(handoffNotice.skipped.length > 0 || handoffNotice.failed > 0) && <details>
            <summary>查看跳过原因</summary>
            <div className="studio-check-list">
              {handoffNotice.skipped.map(row => <div key={row.index}>{row.name} · {row.reason}</div>)}
              {handoffNotice.failed > 0 && <div>{handoffNotice.failed} 张商品图读取失败或超过像素限制</div>}
            </div>
          </details>}
        </div>
        <button className="studio-btn studio-btn-primary" type="button" disabled={!!exportBusy} onClick={onClose}>
          返回主页面合成
        </button>
        <button type="button" className="studio-icon" aria-label="收起导入提示" onClick={() => setHandoffNotice(null)}>×</button>
      </div>}

      {/* ---------------- Main Body ---------------- */}
      <div className={`studio-body ${batchViewOpen && batchStatus ? 'is-review' : ''} ${drawerOpen ? '' : 'is-collapsed'} ${category === 'shapes' ? 'is-drawing' : ''} ${inspectingLayer ? 'has-inspector' : ''}`}>
        <nav className="studio-rail" aria-label="模板工坊功能分类">
          {tools.map(([tab, label, Icon]) => (
            <button key={tab} type="button"
              className={`studio-rail-btn ${category === tab && drawerOpen ? 'is-active' : ''}`}
              onClick={() => chooseTool(tab)} aria-pressed={category === tab && drawerOpen}>
              <Icon size={20} strokeWidth={1.8} /><span>{label}</span>
            </button>
          ))}
          <button type="button" className="studio-rail-btn studio-collapse" aria-label={drawerOpen ? '收起工具栏' : '展开工具栏'}
            onClick={() => setDrawerOpen(value => !value)}><PanelRight size={18} /></button>
        </nav>
        <aside key={category} ref={drawer} className="studio-drawer" tabIndex={-1} aria-label="工具参数"
          onScroll={e => { if (!selectedCanvasLayer) drawerScroll.current = e.currentTarget.scrollTop }}
          onFocusCapture={e => { drawerFocus.current = e.target }}>
          {perImageMode && category === 'recipes' &&
            <div className="studio-warning-box">套用仅影响当前图，存为配方仍保存批量设置。</div>}
          {category === 'shapes' && drawing.panel}
          {category === 'layers' && <StudioLayers recipe={effectiveRecipe} override={currentOverride} local={perImageMode}
            snap={snapping} toggle={() => setSnapping(v => !v)}
            select={(kind, id) => kind === 'texts' ? selectText(id) : kind === 'shapes' ? selectShape(id) : selectWatermark(id)}
            lock={(kind, id, locked) => commitEdit(prev => edit(prev, { [kind]: { [id]: { locked } } }))}
            toggleVisible={(kind, id, enabled) => commitEdit(prev => edit(prev, { [kind]: { [id]: { enabled } } }))}
            remove={(kind, id) => commitEdit(prev => removeStudioLayer(prev, selectedUid, perImageMode, kind, id))}
            move={(kind, id, step) => commitEdit(prev => moveStudioLayer(prev, selectedUid, perImageMode, kind, id, step))}/>}
          {category === 'recipes' && (
            <section className="studio-section">
              <div className="studio-section-head">
                <strong>团队配方 ({recipes.length})</strong>
                <button type="button" className="studio-btn" onClick={() => openSaveRecipeModal()}>
                  <BookmarkPlus size={15} />存为配方
                </button>
              </div>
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
                    <small className="studio-muted">暂无团队配方，配置好参数后点击「存为配方」。</small>
                  )}
              </div>
            </section>
          )}
          {category === 'resize_crop' && <section className="studio-section">
            <h3>裁剪与尺寸</h3>
            <CropPanel rc={crop} srcW={loadedImage?.naturalWidth ?? 0} srcH={loadedImage?.naturalHeight ?? 0}
              update={patch => {
                if (patch.mode && (patch.fit || patch.ratio || patch.preset)) setCropEditing(true)
                updateResizeCrop(patch)
              }}
              editing={showCropFrame} toggle={() => {
                setCropEditing(!showCropFrame)
                setShowOriginal(false)
                preview.close()
              }} />
          </section>}
          {category === 'watermarks' && (
            <section className="studio-section">
              <h3>添加水印</h3>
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
                    {watermarkLogos.length > 0 ? (
                      <div className="studio-logo-grid">
                        {watermarkLogos.map((logo) => (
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
                {activeWm && <button type="button" className="studio-btn" onClick={() => selectWatermark(activeWm.id)}>编辑当前水印</button>}
                <button type="button" className="studio-btn studio-btn-ghost" onClick={() => chooseTool('layers')}>管理图层</button>
              </div>
            </section>
          )}
          {category === 'texts' && <section className="studio-section">
            <h3>文字</h3>
            <div className="studio-section-body">
              <button type="button" className="studio-btn" disabled={!canAdd('texts')} onClick={() => addText()}>
                <Type size={16}/>添加文字
              </button>
              {activeTxt && <button type="button" className="studio-btn" onClick={() => selectText(activeTxt.id)}>编辑当前文字</button>}
              <button type="button" className="studio-btn studio-btn-ghost" onClick={() => chooseTool('layers')}>管理图层</button>
              <small>双击画布上的文字可直接编辑。</small>
            </div>
            <StudioTextLibrary selected={activeTxt} fonts={fonts} disabled={!canAdd('texts')}
              add={item => addText({ ...item, z_index: nextLayerZ(effectiveRecipe) })}
              fill={content => { if (activeTxt) updateTextLayer(activeTxt.id, { content }) }} />
          </section>}
          {category === 'compression' && (
            <div className="studio-file-tools">
              <h3>文件处理</h3>
              <StudioCompression config={compression} open={compressionOpen} toggle={() => setCompressionOpen(v => !v)}
                draft={input} edit={editCompressionDraft} scope={scope} local={perImageMode} mixedTarget={mixedTarget}
                flexible={!crop.enabled || crop.mode === 'original'} change={changeCompression} />
              {!saveAllOpen && formatControls}
              <small>切图后自动试算本图体积，点「成品预览」查看本图画质。</small>
            </div>
          )}
        </aside>

        {/* ---------------- Center Live Stage ---------------- */}
        <section className="studio-stage-wrap" aria-label="实时预览画布">
          {drawing.hint}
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
                        ? batchRunning ? `正在上传图片 ${batchUploadProgress?.done ?? batchStatus.uploaded} / ${batchUploadProgress?.total ?? batchStatus.total} 张…`
                          : `已上传 ${batchStatus.uploaded} / ${batchStatus.total} 张`
                        : batchStatus.status === 'processing'
                          ? `正在处理 ${batchStatus.done} / ${batchStatus.total} 张（已完成 ${batchStatus.succeeded} 张${batchStatus.failed ? ` · 失败 ${batchStatus.failed} 张` : ''}）${batchModeLabel ? ` · ${batchModeLabel}` : ''}`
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

                {error && (
                  <div className="studio-error-banner" role="alert">
                    <span>{error}</span>
                    <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                      {pausedHandoff && !batchRunning && !exportBusy && exportIndices.length > 0 && (
                        <button
                          type="button"
                          className="studio-btn studio-btn-primary"
                          onClick={() => {
                            const pending = pausedHandoff
                            setPausedHandoff(null)
                            setError('')
                            void exportToWorkbench(batchStatus, pending.target, pending.strategy, exportIndices)
                          }}
                        >
                          忽略提示，直接导入{pausedHandoff.target === 'products' ? '商品图' : '模板图'}
                        </button>
                      )}
                      <button type="button" className="studio-btn studio-btn-ghost" onClick={() => { setError(''); setPausedHandoff(null) }}>
                        ×
                      </button>
                    </div>
                  </div>
                )}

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
                {!batchRunning && batchStatus.status !== 'uploading' && oversizedIndices.length > 0 && (
                  <div className="studio-overlimit-bar">
                    <span>有 {oversizedIndices.length} 张图片因体积超限处理失败，可直接放开体积限制重做（已成功的图片不受影响）。
                      {!!oversizedPngCount && <small>其中 {oversizedPngCount} 张涉及 PNG。改用 JPG 会填实透明区域。</small>}
                    </span>
                    <div className="studio-batch-retries">
                      <button type="button" className="studio-btn studio-btn-primary" disabled={!!exportBusy}
                        onClick={() => void handleRetryFailedItems(oversizedIndices, 'unlimited')}>不限体积重做超限项 ({oversizedIndices.length})</button>
                      {!!oversizedPngCount && <button type="button" className="studio-btn" disabled={!!exportBusy}
                        onClick={() => void handleRetryFailedItems(oversizedIndices, 'jpeg')}>改用 JPG 重做超限项 ({oversizedIndices.length})</button>}
                    </div>
                  </div>
                )}
                {!batchRunning && retryable.length > 1 && batchStatus.status !== 'uploading' && (
                  <div className="studio-batch-retries">
                    <button type="button" className="studio-btn" disabled={!!exportBusy}
                      onClick={() => void handleRetryFailedItems(retryable, 'original')}>仅重试未完成项 ({retryable.length})</button>
                    {retryable.every(linkedSource) && <button type="button" className="studio-btn" disabled={!!exportBusy}
                      onClick={() => void handleRetryFailedItems(retryable, 'current')}>按当前设置重做未完成项</button>}
                  </div>
                )}
                {open && <StudioResults key={batchStatus.batch_id} items={batchStatus.items} visible={visibleResults}
                  filter={resultFilter} setFilter={setResultFilter} selection={selection} setSelection={setSelection}
                  busy={batchRunning || !!exportBusy || batchStatus.status === 'uploading'} overwritten={overwritten}
                  receipts={receipts} attempted={attempted}
                  plannedName={index => exportIntent === 'overwrite' && renderedStates.current.get(index)?.editor === editState
                    ? batchNames.get(index) : undefined}
                  source={index => linkedSource(index)?.url}
                  retryUncompressed={index => void handleRetryFailedItems([index], 'unlimited')}
                  retry={(index, current) => void handleRetryFailedItems([index], current ? 'current' : 'original')}/>}

                {!batchRunning && batchStatus.succeeded > 0 && batchStatus.status !== 'uploading' && (
                  <>
                    <div className="studio-batch-exports">
                      <strong>{selection === null ? '当前范围内' : '已勾选'}可导出 {exportTargets.length} 张</strong>
                      {!!remainingWrites.length && <button type="button" className="studio-btn"
                        disabled={!!exportBusy} onClick={() => void exportZip(batchStatus, remainingWrites.map(item => item.index))}>
                        单独下载未写项 ZIP ({remainingWrites.length})
                      </button>}
                      <button type="button" className="studio-btn" disabled={!!exportBusy || !exportIndices.length}
                        onClick={() => { setError(''); setResumeAccess(false); setResultExportOpen(true) }}>
                        <Download size={15}/>导出成品
                      </button>
                    </div>
                    {!!attempted.size && <div className="studio-field">
                      <strong>已验证 {receiptsByStage('verified').length} 张 · 已提交待核 {receiptsByStage('committed').length} 张 · 新图已验证待清理 {receiptsByStage('cleanup').length} 张 · 未写入 {remainingWrites.length} 张</strong>
                      {receiptsByStage('committed').map((r, i) => <small key={'check' + i} className="studio-warning-inline">
                        {r.original} → {r.target} 已提交但回读未确认，请人工核查，勿重复写入</small>)}
                      {receiptsByStage('cleanup').map((r, i) => <small key={'old' + i} className="studio-warning-inline">
                        {r.original} → {r.target} {r.warning || '新图已验证，旧图清理未完成，请人工核查'}</small>)}
                    </div>}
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
                    key={selectedItem.uid} ref={canvasRef} tabIndex={-1}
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
                        setInlineEdit({ id: target.id, value: target.content, start: history })
                      }
                    }}
                  />
                )}
                {drawing.overlay}
                {inspectingLayer && !handlesHidden && !showOriginal && !serverPreview && layerBox && !layerBox.locked && layerBox.id === selectedCanvasLayer?.id && (
                  <div className="studio-text-selection" style={{
                    left: `${100 * layerBox.x / canvasW}%`, top: `${100 * layerBox.y / canvasH}%`,
                    width: `${100 * layerBox.w / canvasW}%`, height: `${100 * layerBox.h / canvasH}%`,
                    transform: `rotate(${layerBox.rotation ?? 0}deg)`,
                  }}>
                    <StudioHandles box={layerBox} scale={zoom} label={inspectingWm ? '水印' : inspectingShape ? '图形' : '文字'}
                      start={startLayerTransform} />
                  </div>
                )}
                {inlineEdit && activeTxt?.id === inlineEdit.id && !serverPreview && !showOriginal && (
                  <textarea key={inlineEdit.id} autoFocus aria-label="画布文字编辑" className="studio-inline-editor"
                    maxLength={500} defaultValue={inlineEdit.value}
                    style={{ top: layerBox && layerBox.y > canvasH * 0.5 ? '8%' : '68%' }}
                    onFocus={(event) => event.target.select()}
                    onChange={(event) => updateTextLayer(inlineEdit.id, { content: event.target.value }, history !== inlineEdit.start)}
                    onBlur={() => setInlineEdit(null)}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing) return
                      if (event.key === 'Escape') setHistory(inlineEdit.start)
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
                {importControls}
              </div>
            )}
          </div>
          {selectedItem && !batchViewOpen && (
            <div className="studio-view-controls" role="group" aria-label="画布控制">
              <span title={selectedItem.name}>{selectedItem.name}</span>
              <span>{serverPreview || loadedImage ? `${imageW} × ${imageH} px` : decodeFailed ? '待成品预览' : '读取中…'}</span>
              <span className="studio-output-size" role="status" aria-label="原图与成品体积"
                title={`${selectedItem.file.size} 字节 → ${measured ? measured.bytes + ' 字节' : previewStatus}`}>
                {formatBytes(selectedItem.file.size)} <span aria-hidden="true">→</span>{' '}
                <strong>{measured ? formatBytes(measured.bytes) : previewStatus}</strong>
              </span>
              <div className="studio-stage-bar-group">
                <button type="button" className={`studio-toggle-chip ${showGuides ? 'is-active' : ''}`}
                  disabled={showCropFrame || !!serverPreview || showOriginal || batchViewOpen}
                  title="安全区参考线" aria-label="安全区参考线" aria-pressed={showGuides} onClick={() => setShowGuides((v) => !v)}>
                  <Grid2X2 size={15} /><span>参考线</span>
                </button>
                <button type="button" className={`studio-toggle-chip ${showOriginal ? 'is-active' : ''}`}
                  aria-label="对比原图" aria-pressed={showOriginal} disabled={!loadedImage || batchViewOpen}
                  onClick={() => {
                    preview.close()
                    setShowOriginal((v) => !v)
                  }}>
                  <SplitSquareHorizontal size={15} /><span>{showOriginal ? '返回编辑' : '对比原图'}</span>
                </button>
                <button type="button" className="studio-toggle-chip" aria-label="成品预览" title="服务端精准渲染"
                  disabled={!selectedItem || batchViewOpen} onClick={() => void handleServerPrecisionPreview()}>
                  <ScanLine size={16} /><span>成品预览</span>
                </button>
              </div>
              {showCropFrame ? <strong>拖动取景框，拉动边角缩放</strong> : <div className="studio-stage-bar-group">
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
                  {qualityLabel(serverPreview.format, serverPreview.quality, serverPreview.hasAlpha, serverPreview.subsampling)}
                  {serverPreview.lumaPriority ? ' · 亮度优先保真' : ''}
                </span>
                {serverPreview.warnings.length > 0 && (
                  <div className="studio-warning-inline">⚠ {serverPreview.warnings.join(' ')}</div>
                )}
              </div>
              <button
                type="button"
                className="studio-btn studio-btn-ghost"
                onClick={() => {
                  preview.close()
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

          {error && !(batchViewOpen && batchStatus) && (
            <div className="studio-error-banner" role="alert">
              <span>{error}</span>
              <button type="button" className="studio-btn studio-btn-ghost" onClick={() => { setError(''); setPausedHandoff(null); preview.close() }}>
                ×
              </button>
            </div>
          )}
        </section>
        {((inspecting && activeTxt.locked) || (inspectingWm && activeWm.locked) || inspectingShape?.locked) &&
          <aside className="studio-inspector studio-locked">
            <strong>图层已锁定</strong>
            <button type="button" className="studio-btn" onClick={() => {
              if (inspecting) commitEdit(prev => edit(prev, { texts: { [activeTxt.id]: { locked: false } } }))
              if (inspectingShape) commitEdit(prev => edit(prev, { shapes: { [inspectingShape.id]: { locked: false } } }))
              if (inspectingWm) commitEdit(prev => edit(prev, { watermarks: { [activeWm.id]: { locked: false } } }))
            }}>解锁图层</button>
            <button type="button" className="studio-btn" onClick={closeInspector}>返回</button>
          </aside>}
        {inspectingShape && !inspectingShape.locked &&
          <StudioShapePanel key={inspectingShape.id} layer={inspectingShape} width={canvasW} height={canvasH}
            fonts={fonts} close={closeInspector} remove={removeSelected}
            update={(patch, merge) => {
              setHandlesHidden(false)
              commitEdit(prev => edit(prev, { shapes: { [inspectingShape.id]: patch } }), merge)
            }}
            move={step => commitEdit(prev => moveStudioLayer(prev, selectedUid, perImageMode, 'shapes', inspectingShape.id, step))}
            duplicate={canDraw ? () => drawing.duplicate(inspectingShape) : undefined} />}
        {inspectingWm && !activeWm.locked && (
          <StudioWatermarkPanel layer={activeWm} missing={activeWmMissingLogo} remove={removeSelected}
            heightPct={watermarkHeight(activeWm, logoImagesRef.current, canvasW, canvasH)}
            update={patch => updateWatermarkLayer(activeWm.id, patch)}
            replace={() => openImageWatermark(activeWm.id)}
            duplicate={canAdd('watermarks') ? () => {
              const { id, ...copy } = activeWm
              addWatermark(createDefaultWatermark({ ...copy, offset_y_pct: clamp(copy.offset_y_pct + (copy.offset_y_pct > 0 ? 6 : -6), -100, 100) }))
            } : undefined}
            close={closeInspector} />
        )}
        {inspecting && !activeTxt.locked && (
          <StudioTextPanel key={activeTxt.id} layer={activeTxt} remove={removeSelected} fonts={fonts} defaultFontId={defaultFontId}
            fontState={fontStates[activeTxt.font_id || defaultFontId]} retryFont={loadFont}
            width={canvasW} height={canvasH} update={(patch) => updateTextLayer(activeTxt.id, patch)}
            duplicate={canAdd('texts') ? duplicateText : undefined}
            close={closeInspector} />
        )}
      </div>

      {/* ---------------- Bottom Thumbnail Queue ---------------- */}
      {folderInputs && <StudioFolderPicker inputs={folderInputs} remaining={remaining}
        close={() => setFolderInputs(undefined)} add={selected => { setFolderInputs(undefined); appendFiles(selected) }}/>}
      {queue.length > 0 && <footer className="studio-bottom" aria-label="多图缩略图队列">
        <div className="studio-import-controls">
          {importControls}
          <span className="studio-bottom-hint">
            ← → 切换图片 · {perImageMode ? '微调仅对当前图片生效' : '批量编辑应用到全部图片'}
            {overrideCount > 0 && ` · 已微调 ${overrideCount} 张`}
          </span>
          <button type="button" className="studio-btn studio-btn-ghost" disabled={importLocked} onClick={clearQueue}>
            <Trash2 size={14} />清空 {queue.length} 张
          </button>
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
                className="studio-btn"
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
      {open && overwriteOpen && <dialog ref={confirmRef} className="studio-overwrite-dialog" aria-labelledby="studio-overwrite-heading"
        onCancel={event => {
          event.preventDefault()
          if (!exportBusy) setOverwriteOpen(false)
        }}>
        <h3 id="studio-overwrite-heading">确认覆盖 {overwriteJobs.length} 张原图？</h3>
        {nativeOverwrite
          ? <p>桌面端将直接原位覆盖 {overwriteJobs.length} 张原图，无需再次选择文件夹。验证新图后，被替换的旧原图将移入 Windows 回收站。</p>
          : <p>同名图片将原位覆盖。{renamedCount > 0 && `有 ${renamedCount} 张将改名或转换格式，验证新图后删除对应旧图。`}此操作无法撤销，重要原图请先备份。</p>}
        <div className="studio-original-list">
          {overwriteJobs.map(({ item, source, targetName }) => <div key={item.index}>
            <span>{source.nativePath || source.path || source.file.name} → {targetName}{!source.nativePath && targetName !== source.file.name && ' · 验证后删除旧图'}</span>
            <small>{formatBytes(item.original_bytes)} → {formatBytes(item.output_bytes ?? 0)}</small>
            <small className="studio-original-info">
              {item.original_width && item.original_height ? `${item.original_width} × ${item.original_height} → ` : ''}
              {item.width} × {item.height} px · {qualityLabel(item.format, item.quality, item.has_alpha, item.subsampling)}
            </small>
            {qualityRisks(item, true).map(reason => <small className="studio-original-info studio-warning-inline" key={reason}>{reason}</small>)}
          </div>)}
        </div>
        {!!(riskyCount || renamedCount) && !overwriteProblem && !exportBusy && <label className="studio-review-first studio-warning-box">
          <input type="checkbox" checked={riskAccepted} onChange={event => setRiskAccepted(event.target.checked)} />
          {[
            riskyCount > 0 && `已核对 ${riskyCount} 张画质或尺寸提示`,
            renamedCount > 0 && (nativeOverwrite ? `已核对 ${renamedCount} 张改名或转格式的图片` : `同意清理 ${renamedCount} 张变名后的旧图`),
          ].filter(Boolean).join('，')}
        </label>}
        {overwriteProblem ? <div className="studio-warning-box">{overwriteProblem}</div> :
          exportBusy ? <strong role="status">{writeProgress}</strong> :
            <small>停止只影响后续写入，已提交的图片不会自动恢复。</small>}
        <div className="studio-modal-actions">
          {exportBusy ? <button type="button" className="studio-btn" onClick={() => writeAbort.current?.abort()}>停止后续写入</button> : <>
            <button type="button" className="studio-btn" autoFocus onClick={() => setOverwriteOpen(false)}>取消</button>
            <button type="button" className="studio-btn studio-confirm-overwrite"
              disabled={!!overwriteProblem || !overwriteJobs.length || (!!(riskyCount || renamedCount) && !riskAccepted)} onClick={() => void confirmOverwrite()}>确认覆盖原图</button>
          </>}
        </div>
      </dialog>}

      {/* Save All */}
      {recentOpen && <StudioRecent username={account.username} close={() => setRecentOpen(false)} restore={id => void restoreBatch(id)}
        hours={limits?.retention_hours ?? 24} />}
      {open && (saveAllOpen || resultExportOpen) && (
        <StudioExport intent={exportIntent} select={intent => { setError(''); setExportIntent(intent) }}
          workbench={onImportFromStudio ? {
            busy: workbenchBusy, productCount: workbenchProductCount, templateCount: workbenchTemplateCount,
            strategy: effectiveStrategy, setStrategy: setHandoffStrategy,
          } : undefined}
          count={resultExportOpen ? exportIndices.length : preflight?.usable ?? namingQueue.length}
          targets={accessTargets} previous={resultExportOpen ? writeRoots.current : undefined}
          results={resultExportOpen} resume={resultExportOpen && resumeAccess}
          problem={resultExportOpen ? overwriteProblem : ''} disabled={importLocked || (saveAllOpen ? !canSubmit : !exportIndices.length)}
          start={resultExportOpen ? exportResults : handleStartBatch}
          close={() => { setSaveAllOpen(false); setResultExportOpen(false) }}
          action={resultExportOpen ? (overwriteMode ? '核对覆盖清单' : exportIntent === 'folder' ? '选择文件夹' : '下载 ZIP')
            : reviewFirst ? '开始处理并检查' : overwriteMode ? '开始处理，稍后确认覆盖' :
              exportIntent === 'folder' ? '选择文件夹并开始处理' : '处理并下载 ZIP'}>
          {saveAllOpen ? <>
            {!directHandoff && <>
              <div className="studio-summary-box">
                <div><strong>{queue.length} 张{overrideCount > 0 && ` · ${overrideCount} 张微调`}</strong>
                  {overrideCount > 0 && '批量默认 · '}{recipeSummary.sizeLabel} · {invalidExportLimit ? '体积上限无效' : recipeSummary.compressionLabel}</div>
                {queue.some(item => editState.overrides[item.uid]?.compression) && <details>
                  <summary>含单图输出设置，查看逐图上限与格式</summary>
                  <div className="studio-check-list">{namingQueue.map(item => <div key={item.uid}>
                    {item.name} · {summarizeRecipeFeatures(mergeRecipeOverride(baseRecipe, editState.overrides[item.uid])).compressionLabel}
                  </div>)}</div>
                </details>}
              </div>
              <small>{perImageMode ? '修改格式仅影响当前图 · ' + selectedItem?.name : '修改格式应用到全部图片'}</small>
              {formatControls}
              {invalidExportLimit && <div role="alert" className="studio-warning-box">
                请返回编辑修改体积上限，或选择导入商品图、导入模板图直接导出。
              </div>}
              {recipeSummary.pngTargetKbWarning && <div className="studio-warning-box">{recipeSummary.pngTargetKbWarning}</div>}
              {recipeSummary.originalPngHint && <div className="studio-warning-box">{recipeSummary.originalPngHint}</div>}
            </>}
            <div className="studio-check" aria-live="polite">
              {!preflight ? <span>{directHandoff ? '正在检查…' : '正在检查压缩设置、图片尺寸、水印和字体…'} {checked} / {queue.length}</span> :
                preflight.error ? <div className="studio-warning-box">{preflight.error}
                  <button type="button" className="studio-btn" onClick={() => setCheckAttempt(n => n + 1)}>重新检查</button>
                </div> : <>
                  {directHandoff && !preflight.issues.length
                    ? <strong>已就绪 · 共 {preflight.usable} 张 · 高清直出</strong>
                    : <strong>可处理 {preflight.usable} 张{preflight.issues.length ? ` · 需调整 ${preflight.issues.length} 张` : ' · 预检通过，体积以实际成品为准'}</strong>}
                  {!directHandoff && preflight.hasCutout && !preflight.flattenCount &&
                    <small>已启用透明挖空，选择「原图格式」时会自动保留为 PNG。</small>}
                  {!directHandoff && !preflight.hasCutout && !!preflight.opaquePngCount && <div className="studio-png-suggestion">
                    <span>检测到 {preflight.opaquePngCount} 张不含透明通道的 PNG，改用高质量 JPG 渲染和传输更快，可避免 PNG 降色。
                      {preflight.opaquePngCount < preflight.usable && <small>整批切换也会填实其他图片的透明区域。</small>}
                    </span>
                    <button type="button" className="studio-btn" onClick={() => commitEdit(prev =>
                      editStudio(prev, null, false, { compression: { output_format: 'jpeg', preserve_format: false } }))}>
                      整批切换为 JPG</button>
                  </div>}
                  {!!preflight.flattenCount && <div className="studio-warning-box">
                    {preflight.hasCutout && '包含透明挖空图形。'}{preflight.flattenCount} 张图片可能包含透明区域。当前 JPG 会填实底，用于叠加的海报模板建议选 PNG。
                    <button type="button" className="studio-btn" onClick={() => changeFormat('png')}>
                      {perImageMode ? '本图' : '整批'}切换为 PNG</button>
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
          </> : handoffTarget ? <strong>已选 {exportIndices.length} 张 · 使用本批实际成品</strong>
            : <small>已选 {exportIndices.length} 张 · 使用本批实际成品。修改格式或编辑参数请返回画布重新处理。{!overwriteMode && '副本沿用处理时生成的成品名。'}</small>}
          {overwriteMode ? <>
            <label className="studio-review-first"><input type="checkbox" checked={customNames}
              onChange={e => setCustomNames(e.target.checked)}/>自定义命名（默认保持原图命名）</label>
            {customNames && namingControls}
            <small>按所选格式更新扩展名。变名时会在原目录生成新图，验证后清理旧图。已存在的目标不会被替换。</small>
          </> : saveAllOpen && !directHandoff && namingControls}
          {saveAllOpen && !directHandoff && <label className="studio-review-first"><input type="checkbox" checked={reviewFirst}
            onChange={e => setReviewFirst(e.target.checked)}/>导出前先检查成品，可勾选部分图片</label>}
          {error && <div className="studio-warning-box" role="alert">{error}</div>}
        </StudioExport>
      )}
    </div>
    {posterMounted && <PosterDesigner account={account} open={studioOpen && studioMode === 'poster'} modes={modes} onClose={onClose}
      fonts={fonts} defaultFontId={defaultFontId} fontStates={fontStates} loadFont={loadFont}
      logos={logos} saveLogo={savePublicLogo} removeLogo={removePublicLogo} limits={limits}
      workbenchBusy={workbenchBusy} workbenchProductCount={workbenchProductCount}
      workbenchTemplateCount={workbenchTemplateCount} onImportFromStudio={onImportFromStudio} />}
    </div>
  )
}
