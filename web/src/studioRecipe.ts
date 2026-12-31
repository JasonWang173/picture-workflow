/**
 * Template Studio Recipe JSON v1 contract, Per-Image Override helpers,
 * and immutable Undo/Redo history stack.
 *
 * Strictly mirrors `food_compositor/studio_engine.py` field-for-field.
 */

import { createDefaultShape, type ShapeLayer } from './studioShapes'
export type { ShapeLayer } from './studioShapes'

export const RECIPE_VERSION = 1 as const

export type ResizeCropMode = 'preset' | 'custom' | 'ratio' | 'percent' | 'original'
export const CROP_RATIOS = ['1:1', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16', '4:5', '5:4'] as const
export type FitMode = 'cover' | 'contain' | 'stretch'
export type RotateAngle = 0 | 90 | 180 | 270
export type AnchorPoint =
  | 'top_left'
  | 'top_center'
  | 'top_right'
  | 'middle_left'
  | 'center'
  | 'middle_right'
  | 'bottom_left'
  | 'bottom_center'
  | 'bottom_right'
export type ScaleBase = 'short_edge' | 'width'
export type TextAlign = 'left' | 'center' | 'right'
export type OverflowMode = 'wrap' | 'shrink'
export type CompressionMode = 'target_kb' | 'quality'
export type OutputFormat = 'jpeg' | 'png' | 'webp' | 'original'
export type CompressionStrategy = 'clarity' | 'compact'
export type SizeUnit = 'KB' | 'MB'

export function parseCompressionTarget(value: string, unit: SizeUnit): number | null {
  const raw = value.trim()
  if (!(unit === 'MB' ? /^(?:\d+|\d*\.\d{1,3})$/ : /^\d+$/).test(raw)) return null
  const kb = Math.round(Number(raw) * (unit === 'MB' ? 1000 : 1))
  return kb >= 10 && kb <= 20_000 ? kb : null
}

export const PRESET_OPTIONS: ReadonlyArray<{ value: string; label: string; width: number; height: number; tag: string }> = [
  { value: '1280x720', label: '1280 × 720', width: 1280, height: 720, tag: '美团横版 16:9' },
  { value: '1080x1920', label: '1080 × 1920', width: 1080, height: 1920, tag: '竖版海报 9:16' },
  { value: '1080x1080', label: '1080 × 1080', width: 1080, height: 1080, tag: '商品方图 1:1' },
  { value: '800x800', label: '800 × 800', width: 800, height: 800, tag: '电商主图 1:1' },
  { value: '1200x900', label: '1200 × 900', width: 1200, height: 900, tag: '横版菜品 4:3' },
  { value: '750x1000', label: '750 × 1000', width: 750, height: 1000, tag: '小红书 3:4' },
  { value: '900x383', label: '900 × 383', width: 900, height: 383, tag: '公众号首图' },
  { value: '1920x1080', label: '1920 × 1080', width: 1920, height: 1080, tag: '高清横幅 16:9' },
]

export const ANCHOR_COORDS: Readonly<Record<AnchorPoint, readonly [number, number]>> = {
  top_left: [0.0, 0.0],
  top_center: [0.5, 0.0],
  top_right: [1.0, 0.0],
  middle_left: [0.0, 0.5],
  center: [0.5, 0.5],
  middle_right: [1.0, 0.5],
  bottom_left: [0.0, 1.0],
  bottom_center: [0.5, 1.0],
  bottom_right: [1.0, 1.0],
}

export const ANCHOR_GRID: ReadonlyArray<{ value: AnchorPoint; label: string }> = [
  { value: 'top_left', label: '左上' },
  { value: 'top_center', label: '上中' },
  { value: 'top_right', label: '右上' },
  { value: 'middle_left', label: '左中' },
  { value: 'center', label: '居中' },
  { value: 'middle_right', label: '右中' },
  { value: 'bottom_left', label: '左下' },
  { value: 'bottom_center', label: '下中' },
  { value: 'bottom_right', label: '右下' },
]

export interface ResizeCropConfig {
  enabled: boolean
  mode: ResizeCropMode
  preset: string
  width: number
  height: number
  percent: number
  ratio: typeof CROP_RATIOS[number]
  zoom_pct: number
  image_pct: number
  fit: FitMode
  offset_x_pct: number
  offset_y_pct: number
  background_color: string
  composite_background?: boolean
  rotate: RotateAngle
  flip_horizontal: boolean
  flip_vertical: boolean
}

export interface WatermarkLayer {
  locked?: boolean
  z_index?: number
  id: string
  enabled: boolean
  source_type: 'logo' | 'temp'
  logo_id: string
  asset_key: string
  mode: 'single' | 'tile'
  anchor: AnchorPoint
  offset_x_pct: number
  offset_y_pct: number
  scale_pct: number
  scale_y_pct?: number | null
  scale_base: ScaleBase
  opacity: number
  rotation: number
  tile_angle: number
  tile_spacing_pct: number
  tile_stagger_pct: number
}

export interface TextLayer {
  locked?: boolean
  z_index?: number
  id: string
  enabled: boolean
  content: string
  font_id: string
  font_size_pct: number
  font_size_base: ScaleBase
  color: string
  opacity: number
  rotation: number
  stroke_enabled: boolean
  /** Outer radius in steps of 0.4% em. Absent on short-edge based recipes. */
  stroke_size?: number
  stroke_color: string
  stroke_width_pct: number
  shadow_enabled: boolean
  shadow_color: string
  shadow_opacity: number
  shadow_offset_x_pct: number
  shadow_offset_y_pct: number
  shadow_blur_pct: number
  bg_enabled: boolean
  bg_color: string
  bg_opacity: number
  bg_padding_x_pct: number
  bg_padding_y_pct: number
  bg_radius_pct: number
  align: TextAlign
  anchor: AnchorPoint
  offset_x_pct: number
  offset_y_pct: number
  max_width_pct: number
  stretch_x?: number
  stretch_y?: number
  overflow_mode: OverflowMode
  line_height: number
  tile_enabled: boolean
  tile_spacing_pct: number
  tile_stagger_pct: number
}

export interface CompressionConfig {
  enabled: boolean
  mode: CompressionMode
  strategy: CompressionStrategy
  preserve_format?: boolean
  target_kb: number
  quality: number
  output_format: OutputFormat
}

export interface CompressionDraft {
  unit: SizeUnit
  value: string
  strategy: CompressionStrategy
}

export function compressionDraft(config: CompressionConfig, unit: SizeUnit = config.target_kb >= 1000 ? 'MB' : 'KB'): CompressionDraft {
  return { unit, value: String(config.target_kb / (unit === 'MB' ? 1000 : 1)), strategy: config.strategy }
}

/** Invalid input stays in the editor. Never discard a v1 quality ceiling. */
export function resolveCompression(config: CompressionConfig, draft: CompressionDraft): CompressionConfig | null {
  if (!config.enabled) return config
  const kb = parseCompressionTarget(draft.value, draft.unit)
  if (kb === null) return null
  if (kb === config.target_kb && draft.strategy === config.strategy) return config
  return { ...config, target_kb: kb, strategy: draft.strategy }
}

export interface StudioRecipe {
  version: 1
  resize_crop: ResizeCropConfig
  watermarks: WatermarkLayer[]
  shapes: ShapeLayer[]
  texts: TextLayer[]
  compression: CompressionConfig
}

export type ResizeCropOverride = Partial<ResizeCropConfig>
export type WatermarkOverride = Partial<Omit<WatermarkLayer, 'id'>> & { added?: true }
export type ShapeOverride = Partial<Omit<ShapeLayer, 'id'>> & { added?: true; _deleted?: true }
export type TextOverride = Partial<Omit<TextLayer, 'id'>> & { added?: true }

export interface ImageOverride {
  resize_crop?: ResizeCropOverride
  compression?: Partial<CompressionConfig>
  watermarks?: Record<string, WatermarkOverride>
  texts?: Record<string, TextOverride>
  shapes?: Record<string, ShapeOverride>
}

export const layerStacks = ['watermarks', 'shapes', 'texts'] as const
export type LayerStack = typeof layerStacks[number]
const stackZ = { watermarks: 0, shapes: 500, texts: 1000 }
export const stackFor = { text: 'texts', watermark: 'watermarks', shape: 'shapes' } as const

export function hasCutout(recipe: Pick<StudioRecipe, 'shapes'>) {
  return !!recipe.shapes?.some(s => s.enabled && s.opacity > 0 && s.category === 'shape' && s.fill_mode === 'cutout')
}

export function renderedFormat(recipe: StudioRecipe, override?: ImageOverride) {
  const format = override?.compression?.output_format ?? recipe.compression.output_format
  const effective = override?.shapes ? mergeRecipeOverride(recipe, override) : recipe
  return format === 'original' && hasCutout(effective) ? 'png' : format
}

export function fontLayers(recipe: Pick<StudioRecipe, 'texts' | 'shapes'>) {
  return [
    ...recipe.texts.filter(t => t.enabled && t.content.trim() && t.opacity > 0),
    ...(recipe.shapes ?? []).filter(s => s.enabled && s.category === 'callout' && s.opacity > 0)
      .map(s => ({ font_id: s.callout_font_id ?? '', content: s.callout_text ?? '' })),
  ]
}

export function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value))
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100
}

export function createDefaultRecipe(): StudioRecipe {
  return {
    version: RECIPE_VERSION,
    resize_crop: {
      enabled: false,
      mode: 'preset',
      preset: '1280x720',
      width: 1280,
      height: 720,
      percent: 100,
      ratio: '1:1',
      zoom_pct: 100,
      image_pct: 100,
      fit: 'cover',
      offset_x_pct: 0,
      offset_y_pct: 0,
      background_color: '#FFFFFF',
      rotate: 0,
      flip_horizontal: false,
      flip_vertical: false,
    },
    watermarks: [],
    shapes: [],
    texts: [],
    compression: {
      enabled: true,
      mode: 'target_kb',
      strategy: 'clarity',
      target_kb: 300,
      quality: 92,
      output_format: 'original',
    },
  }
}

export function createDefaultWatermark(partial?: Partial<WatermarkLayer>): WatermarkLayer {
  const id = partial?.id || `wm-${Math.random().toString(36).slice(2, 8)}`
  return {
    id,
    enabled: true,
    source_type: 'logo',
    logo_id: '',
    asset_key: '',
    mode: 'single',
    anchor: 'bottom_right',
    offset_x_pct: -3,
    offset_y_pct: -3,
    scale_pct: 18,
    scale_base: 'short_edge',
    opacity: 0.85,
    rotation: 0,
    tile_angle: -30,
    tile_spacing_pct: 22,
    tile_stagger_pct: 50,
    ...partial,
  }
}

export function createDefaultText(partial?: Partial<TextLayer>): TextLayer {
  const id = partial?.id || `txt-${Math.random().toString(36).slice(2, 8)}`
  return {
    id,
    enabled: true,
    content: '双击编辑文字',
    font_id: 'noto-sans-sc-regular',
    font_size_pct: 11,
    font_size_base: 'short_edge',
    color: '#FFFFFF',
    opacity: 1,
    rotation: 0,
    stroke_enabled: true,
    stroke_size: 5,
    stroke_color: '#000000',
    stroke_width_pct: 0.25,
    shadow_enabled: false,
    shadow_color: '#000000',
    shadow_opacity: 0.45,
    shadow_offset_x_pct: 0.2,
    shadow_offset_y_pct: 0.25,
    shadow_blur_pct: 0.3,
    bg_enabled: false,
    bg_color: '#000000',
    bg_opacity: 0.55,
    bg_padding_x_pct: 1.8,
    bg_padding_y_pct: 0.9,
    bg_radius_pct: 1.0,
    align: 'center',
    anchor: 'center',
    offset_x_pct: 0,
    offset_y_pct: 0,
    max_width_pct: 84,
    overflow_mode: 'wrap',
    line_height: 1.3,
    tile_enabled: false,
    tile_spacing_pct: 12,
    tile_stagger_pct: 50,
    ...partial,
  }
}

export function normalizeRecipe(raw?: Partial<StudioRecipe> | null): StudioRecipe {
  const base = createDefaultRecipe()
  if (!raw || typeof raw !== 'object') return base
  const rc = raw.resize_crop && typeof raw.resize_crop === 'object' ? raw.resize_crop : {}
  const comp: Partial<CompressionConfig> & { target_mb?: number } =
    raw.compression && typeof raw.compression === 'object' ? raw.compression : {}
  const mode = String(comp.mode ?? 'target_kb').trim().toLowerCase() as CompressionMode
  const format = String(comp.output_format ?? (comp.enabled === false ? 'jpeg' : 'original')).trim().toLowerCase()
  const mb = comp.target_mb
  const kb = mb == null ? base.compression.target_kb : parseCompressionTarget(String(mb), 'MB') ?? mb * 1000
  const watermarks = Array.isArray(raw.watermarks)
    ? raw.watermarks.map((w, i) => createDefaultWatermark({ ...w, id: w?.id || `wm-${i + 1}` }))
    : []
  const texts = Array.isArray(raw.texts)
    ? raw.texts.map((t: Partial<TextLayer>, i) => createDefaultText({
        // Preserve the v1 server defaults for partial recipes saved before font-relative strokes.
        content: '', font_id: '', font_size_pct: 4.2, anchor: 'bottom_center', offset_y_pct: -5,
        stroke_enabled: false, stroke_size: undefined, ...t, id: t?.id || `txt-${i + 1}`,
      }))
    : []
  return {
    version: RECIPE_VERSION,
    resize_crop: { ...base.resize_crop, ...rc },
    watermarks,
    shapes: Array.isArray(raw.shapes) ? raw.shapes.map((s, i) =>
      createDefaultShape(s.variant, { ...s, id: s.id || 'shape-' + (i + 1) })) : [],
    texts,
    compression: {
      enabled: comp.enabled ?? base.compression.enabled,
      mode,
      quality: comp.quality ?? base.compression.quality,
      strategy: comp.strategy ?? (mode === 'quality' && (comp.quality ?? 92) <= 80 ? 'compact' : 'clarity'),
      target_kb: comp.target_kb ?? kb,
      output_format: format === 'jpg' ? 'jpeg' : format as OutputFormat,
      ...(comp.preserve_format != null && { preserve_format: comp.preserve_format }),
    },
  }
}

export function cloneRecipe(recipe: StudioRecipe): StudioRecipe {
  return {
    version: RECIPE_VERSION,
    resize_crop: { ...recipe.resize_crop },
    watermarks: recipe.watermarks.map((w) => ({ ...w })),
    texts: recipe.texts.map((t) => ({ ...t })),
    shapes: recipe.shapes?.length ? structuredClone(recipe.shapes) : [],
    compression: { ...recipe.compression },
  }
}

export function pruneEmptyOverride(override?: ImageOverride | null): ImageOverride | undefined {
  if (!override) return undefined
  const out: ImageOverride = {}
  if (override.compression && Object.keys(override.compression).length) {
    out.compression = { ...override.compression }
  }
  if (override.resize_crop && Object.keys(override.resize_crop).length > 0) {
    out.resize_crop = { ...override.resize_crop }
  }
  if (override.watermarks) {
    const cleanWm: Record<string, WatermarkOverride> = {}
    for (const [id, patch] of Object.entries(override.watermarks)) {
      if (!patch || !Object.keys(patch).length) continue
      // JSON drops undefined. An explicit reset must survive the trip to the server.
      cleanWm[id] = 'scale_y_pct' in patch && patch.scale_y_pct == null
        ? { ...patch, scale_y_pct: null } : { ...patch }
    }
    if (Object.keys(cleanWm).length > 0) out.watermarks = cleanWm
  }
  if (override.texts) {
    const cleanTxt: Record<string, TextOverride> = {}
    for (const [id, patch] of Object.entries(override.texts)) {
      if (patch && Object.keys(patch).length > 0) cleanTxt[id] = { ...patch }
    }
    if (Object.keys(cleanTxt).length > 0) out.texts = cleanTxt
  }
  if (override.shapes) {
    const shapes = Object.fromEntries(Object.entries(override.shapes).filter(([, p]) => p && Object.keys(p).length))
    if (Object.keys(shapes).length) out.shapes = shapes
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function hasImageOverride(override?: ImageOverride | null): boolean {
  return pruneEmptyOverride(override) !== undefined
}

export function mergeRecipeOverride(recipe: StudioRecipe, override?: ImageOverride | null): StudioRecipe {
  const merged = cloneRecipe(recipe)
  const clean = pruneEmptyOverride(override)
  if (!clean) return merged
  if (clean.compression) merged.compression = { ...merged.compression, ...clean.compression }
  if (clean.resize_crop) {
    merged.resize_crop = { ...merged.resize_crop, ...clean.resize_crop }
  }
  function applyLayers<T extends { id: string }>(
    layers: T[], patches: Record<string, Partial<Omit<T, 'id'>> & { added?: true }> | undefined,
    create: (partial: Partial<T>) => T,
  ): T[] {
    if (!patches) return layers
    const result = layers.map((layer) => {
      const patch = patches[layer.id]
      return patch && !patch.added ? { ...layer, ...patch } : layer
    })
    for (const [id, { added, ...patch }] of Object.entries(patches)) {
      if (added) result.push(create({ ...patch, id } as Partial<T>))
    }
    return result
  }
  merged.watermarks = applyLayers(merged.watermarks, clean.watermarks, createDefaultWatermark)
  merged.texts = applyLayers(merged.texts, clean.texts, createDefaultText)
  merged.shapes = applyLayers(merged.shapes, clean.shapes, s => createDefaultShape(s.variant ?? 'rect', s))
    .filter(s => !clean.shapes?.[s.id]?._deleted)
  return merged
}

export interface StudioEditState {
  recipeId?: string
  recipeVersion?: string
  recipe: StudioRecipe
  overrides: Record<string, ImageOverride>
}

/** A submission snapshot. Sparse overrides win over the recipe, so patch both. */
export function patchRecipeForRetry(
  recipe: StudioRecipe, overrides: Record<string, ImageOverride>, patch: Partial<CompressionConfig>,
): StudioEditState {
  return {
    recipe: { ...recipe, compression: { ...recipe.compression, ...patch } },
    overrides: Object.fromEntries(Object.entries(overrides).map(([uid, override]) => [
      uid, override.compression ? { ...override, compression: { ...override.compression, ...patch } } : override,
    ])),
  }
}

export function withoutCompressionLimit(recipe: StudioRecipe, overrides: Record<string, ImageOverride>) {
  return patchRecipeForRetry(recipe, overrides, { enabled: false })
}

function setOverride(state: StudioEditState, uid: string, value?: ImageOverride): StudioEditState {
  const overrides = { ...state.overrides }
  const clean = pruneEmptyOverride(value)
  if (clean) overrides[uid] = clean
  else delete overrides[uid]
  return { ...state, overrides }
}

// Store only differences from the shared recipe. The keys in an explicit batch
// edit take precedence even when the value was already the shared value.
function differences<T extends object>(base: T, values?: Partial<T>, touched?: object): Partial<T> {
  const result: Partial<T> = {}
  if (values) for (const key of Object.keys(values) as (keyof T)[]) {
    if (key === 'scale_y_pct' && values[key] == null && base[key] == null) continue
    if ((key === 'stretch_x' || key === 'stretch_y') && (values[key] ?? 1) === (base[key] ?? 1)) continue
    if (touched && key in touched || values[key] === base[key]) continue
    // Per-image overrides should not pin an unchanged gradient, corners or pen
    // path just because the recipe came back from the server as fresh objects.
    if (typeof base[key] === 'object' && JSON.stringify(values[key]) === JSON.stringify(base[key])) continue
    result[key] = values[key]
  }
  return result
}

function relativeOverride(recipe: StudioRecipe, value?: ImageOverride, touched?: ImageOverride) {
  if (!value) return
  const next: ImageOverride = {
    resize_crop: differences(recipe.resize_crop, value.resize_crop, touched?.resize_crop),
    compression: differences(recipe.compression, value.compression, touched?.compression),
  }
  for (const kind of layerStacks) {
    if (!value[kind]) continue
    const layers: Record<string, TextOverride | WatermarkOverride | ShapeOverride> = {}
    for (const [id, patch] of Object.entries(value[kind])) {
      const shared = recipe[kind]?.find(layer => layer.id === id)
      if (!shared) {
        if (patch.added) layers[id] = patch
        continue
      }
      // A previously local layer can become shared. Its copies are now
      // sparse overrides of that identity, never a second layer with the same ID.
      const { added, ...fields } = patch
      layers[id] = differences({ locked: false, z_index: stackZ[kind], ...shared },
        fields, touched?.[kind]?.[id])
    }
    next[kind] = layers
  }
  return pruneEmptyOverride(next)
}

export function editStudio(
  state: StudioEditState, uid: string | null, local: boolean, patch: ImageOverride,
): StudioEditState {
  const current = uid ? state.overrides[uid] : undefined
  if (local && uid) {
    return setOverride(state, uid, relativeOverride(state.recipe, patchImageOverride(current, patch)))
  }
  const shared = { ...patch }
  for (const kind of layerStacks) {
    for (const [id, changes] of Object.entries(patch[kind] || {})) {
      const source = current?.[kind]?.[id]
      if (source?.added) shared[kind] = { ...shared[kind], [id]: { ...source, ...changes } }
    }
  }
  const recipe = mergeRecipeOverride(state.recipe, shared)
  const overrides: StudioEditState['overrides'] = {}
  for (const [key, value] of Object.entries(state.overrides)) {
    const remaining = relativeOverride(recipe, value, patch)
    if (remaining) overrides[key] = remaining
  }
  return { ...state, recipe, overrides }
}

// A team recipe replaces the entire chosen scope, in one undoable step.
export function applyStudioRecipe(state: StudioEditState, uid: string | null, recipe: StudioRecipe,
  recipeId: string, recipeVersion: string): StudioEditState {
  if (!uid) return { recipe, recipeId, recipeVersion, overrides: {} }
  const override: ImageOverride = { resize_crop: recipe.resize_crop, compression: recipe.compression }
  for (const kind of layerStacks) {
    const layers: Record<string, TextOverride | WatermarkOverride | ShapeOverride> = {}
    for (const layer of state.recipe[kind] ?? []) layers[layer.id] = { enabled: false }
    for (const { id, ...fields } of recipe[kind] ?? []) {
      const exists = state.recipe[kind]?.some(layer => layer.id === id)
      const defaults = kind === 'texts' ? { stretch_x: 1, stretch_y: 1 }
        : kind === 'shapes' ? { corner_radii_pct: null, flip_x: false, flip_y: false, lock_aspect: false } : { scale_y_pct: null }
      layers[id] = { locked: false, z_index: stackZ[kind],
        ...(exists && defaults), ...fields, ...(!exists && { added: true }) }
    }
    override[kind] = layers
  }
  // Shared arrays keep their original insertion order. Break ties explicitly
  // only if that order differs from the chosen recipe's stacking order.
  const desired = orderedLayers(recipe)
  const merged = orderedLayers(mergeRecipeOverride(state.recipe, override))
    .filter(({ kind, layer }) => recipe[kind]?.some(item => item.id === layer.id))
  if (desired.some(({ kind, layer }, i) => merged[i]?.kind !== kind || merged[i].layer.id !== layer.id)) {
    desired.forEach(({ kind, layer }, i) => { override[kind]![layer.id].z_index = (i + 1) * 10 })
  }
  return setOverride(state, uid, relativeOverride(state.recipe, override))
}

export function nextLayerZ(recipe: Pick<StudioRecipe, LayerStack>) {
  return Math.max(0, ...layerStacks.flatMap(kind => (recipe[kind] ?? []).map(layer => layer.z_index ?? stackZ[kind]))) + 10
}

export function orderedLayers(recipe: StudioRecipe) {
  const layers = [
    ...recipe.watermarks.map(layer => ({ kind: 'watermarks' as const, layer })),
    ...(recipe.shapes ?? []).map(layer => ({ kind: 'shapes' as const, layer })),
    ...recipe.texts.map(layer => ({ kind: 'texts' as const, layer })),
  ]
  const z = ({ layer, kind }: typeof layers[number]) => layer.z_index ?? stackZ[kind]
  return layers.sort((a, b) => z(a) - z(b))
}

export function moveStudioLayer(state: StudioEditState, uid: string | null, local: boolean,
  kind: LayerStack, id: string, step: 1 | -1) {
  const current = uid ? state.overrides[uid] : undefined
  const layers = orderedLayers(mergeRecipeOverride(state.recipe, current))
  const at = layers.findIndex(entry => entry.kind === kind && entry.layer.id === id)
  if (at < 0 || layers[at].layer.locked || !layers[at + step]) return state
  const [moving] = layers.splice(at, 1)
  layers.splice(at + step, 0, moving)
  const patch: ImageOverride = { texts: {}, watermarks: {}, shapes: {} }
  const extras: ImageOverride = { texts: {}, watermarks: {}, shapes: {} }
  layers.forEach((entry, i) => {
    // Sorting a shared layer must not promote unrelated local-only layers.
    const extra = !local && entry !== moving && current?.[entry.kind]?.[entry.layer.id]?.added
    const changes = extra ? extras : patch
    changes[entry.kind]![entry.layer.id] = { z_index: (i + 1) * 10 }
  })
  const next = editStudio(state, uid, local, patch)
  return hasImageOverride(extras) ? editStudio(next, uid, true, extras) : next
}

// A missing group means "use the shared recipe". Other target groups are untouched.
export function copyImageSettings(state: StudioEditState, source: string, targets: string[], groups: (keyof ImageOverride)[]) {
  if (!groups.length || !targets.length) return state
  const overrides = { ...state.overrides }
  for (const uid of targets) {
    if (uid === source) continue
    const next = { ...overrides[uid] }
    for (const group of groups) {
      delete next[group]
      const value = overrides[source]?.[group]
      if (value) Object.assign(next, { [group]: structuredClone(value) })
    }
    const clean = pruneEmptyOverride(next)
    if (clean) overrides[uid] = clean
    else delete overrides[uid]
  }
  return { ...state, overrides }
}

export function removeStudioLayer(
  state: StudioEditState, uid: string | null, local: boolean, kind: LayerStack, id: string,
): StudioEditState {
  const current = uid ? state.overrides[uid] : undefined
  const single = local && current?.[kind]?.[id]?.added
  if (uid && local && !single) {
    // A shared layer can be hidden on this image and restored from the layer list.
    return editStudio(state, uid, true, { [kind]: { [id]: { enabled: false } } })
  }
  let next = state
  if (!single) {
    const recipe = { ...state.recipe, [kind]: state.recipe[kind].filter(layer => layer.id !== id) }
    next = { ...state, recipe }
  }
  for (const [key, override] of Object.entries(state.overrides)) {
    if (!override[kind]?.[id] || (single && key !== uid)) continue
    const layers = { ...override[kind] }
    delete layers[id]
    next = setOverride(next, key, { ...override, [kind]: layers })
  }
  return next
}

export function patchImageOverride(
  current: ImageOverride | undefined,
  patch: ImageOverride,
): ImageOverride | undefined {
  const next: ImageOverride = {
    compression: current?.compression,
    resize_crop: current?.resize_crop ? { ...current.resize_crop } : undefined,
    watermarks: current?.watermarks ? { ...current.watermarks } : undefined,
    texts: current?.texts ? { ...current.texts } : undefined,
    shapes: current?.shapes ? { ...current.shapes } : undefined,
  }
  if (patch.compression) next.compression = { ...current?.compression, ...patch.compression }
  if (patch.resize_crop) {
    next.resize_crop = { ...(next.resize_crop || {}), ...patch.resize_crop }
  }
  if (patch.watermarks) {
    next.watermarks = { ...(next.watermarks || {}) }
    for (const [id, wmPatch] of Object.entries(patch.watermarks)) {
      next.watermarks[id] = { ...(next.watermarks[id] || {}), ...wmPatch }
    }
  }
  if (patch.texts) {
    next.texts = { ...(next.texts || {}) }
    for (const [id, txtPatch] of Object.entries(patch.texts)) {
      next.texts[id] = { ...(next.texts[id] || {}), ...txtPatch }
    }
  }
  if (patch.shapes) {
    next.shapes ??= {}
    for (const [id, changes] of Object.entries(patch.shapes)) {
      next.shapes[id] = { ...next.shapes[id], ...changes }
    }
  }
  return pruneEmptyOverride(next)
}

export function isGeometryActive(rc: ResizeCropConfig): boolean {
  return (
    (rc.enabled && rc.mode !== 'original') ||
    rc.rotate !== 0 ||
    rc.flip_horizontal ||
    rc.flip_vertical
  )
}

export function countEnabledFeatures(recipe: StudioRecipe): number {
  let count = 0
  if (isGeometryActive(recipe.resize_crop)) count += 1
  if (recipe.watermarks.some((w) => w.enabled && (w.logo_id || w.asset_key))) count += 1
  if (recipe.texts.some((t) => t.enabled && t.content.trim().length > 0)) count += 1
  if (recipe.shapes?.some(s => s.enabled)) count += 1
  if (recipe.compression.enabled) count += 1
  return count
}

export function describeOutputSize(rc: ResizeCropConfig): string {
  if (!rc.enabled || rc.mode === 'original') return '保持原图尺寸'
  const fit = { cover: '裁切', contain: '等比留白', stretch: '拉伸' }[rc.fit]
  if (rc.mode === 'ratio') return `比例 ${rc.ratio}（${fit}）`
  if (rc.mode === 'preset') return `${rc.preset.replace('x', ' × ')} px（${fit}）`
  if (rc.mode === 'custom') return `${rc.width} × ${rc.height} px（${fit}）`
  return `按原图 ${rc.percent}% 缩放`
}

export function summarizeRecipeFeatures(recipe: StudioRecipe): {
  featureLabels: string[]
  sizeLabel: string
  compressionLabel: string
  pngTargetKbWarning: string | null
  originalPngHint: string | null
} {
  const featureLabels: string[] = []
  if (isGeometryActive(recipe.resize_crop)) featureLabels.push('裁剪/尺寸/旋转')
  const activeWm = recipe.watermarks.filter((w) => w.enabled && (w.logo_id || w.asset_key)).length
  if (activeWm > 0) featureLabels.push(`水印 ×${activeWm}`)
  const activeShapes = recipe.shapes?.filter(s => s.enabled).length
  if (activeShapes) featureLabels.push('图形 ×' + activeShapes)
  const activeTxt = recipe.texts.filter((t) => t.enabled && t.content.trim().length > 0).length
  if (activeTxt > 0) featureLabels.push(`文字 ×${activeTxt}`)
  const comp = recipe.compression
  if (comp.enabled) featureLabels.push('图片压缩')
  const format = { jpeg: 'JPG', png: 'PNG', webp: 'WebP', original: '原图格式' }[comp.output_format]
  const strategy = comp.strategy === 'compact' ? '缩小优先' : '清晰度优先'
  const target = comp.target_kb >= 1000 ? `${comp.target_kb / 1000} MB` : `${comp.target_kb} KB`
  return {
    featureLabels: featureLabels.length ? featureLabels : ['原图直出（未勾选编辑项）'],
    sizeLabel: describeOutputSize(recipe.resize_crop),
    compressionLabel: comp.enabled
      ? `${format} · ${strategy} · 每张小于 ${target}`
      : `${format} · 不限制体积`,
    pngTargetKbWarning: comp.enabled && comp.output_format === 'png'
      ? 'PNG 先无损优化，必要时减少颜色。无法达到上限的图片将标为失败。' : null,
    originalPngHint: comp.enabled && comp.output_format === 'original'
      ? comp.preserve_format ? 'JPG、PNG 和 WebP 保持原编码。无法达到上限的图片将标为失败。'
        : '保留透明背景，不透明 PNG 可能转为 JPG。无法达到上限的图片将标为失败。' : null,
  }
}

// ---------------------------------------------------------------------------
// Immutable Undo / Redo History Stack
// ---------------------------------------------------------------------------

export interface StudioHistory<T> {
  past: T[]
  present: T
  future: T[]
  limit: number
}

export function createHistory<T>(initial: T, limit = 60): StudioHistory<T> {
  return { past: [], present: initial, future: [], limit }
}

export function pushHistory<T>(history: StudioHistory<T>, next: T): StudioHistory<T> {
  if (Object.is(history.present, next)) return history
  const nextPast = [...history.past, history.present]
  if (nextPast.length > history.limit) {
    nextPast.splice(0, nextPast.length - history.limit)
  }
  return {
    past: nextPast,
    present: next,
    future: [],
    limit: history.limit,
  }
}

/** Update the current snapshot without adding a new undo step (ideal during continuous drag). */
export function replaceHistoryPresent<T>(history: StudioHistory<T>, next: T): StudioHistory<T> {
  return {
    ...history,
    present: next,
  }
}

export function canUndo<T>(history: StudioHistory<T>): boolean {
  return history.past.length > 0
}

export function canRedo<T>(history: StudioHistory<T>): boolean {
  return history.future.length > 0
}

export function undoHistory<T>(history: StudioHistory<T>): StudioHistory<T> {
  if (!history.past.length) return history
  const previous = history.past[history.past.length - 1]
  return {
    past: history.past.slice(0, -1),
    present: previous,
    future: [history.present, ...history.future],
    limit: history.limit,
  }
}

export function redoHistory<T>(history: StudioHistory<T>): StudioHistory<T> {
  if (!history.future.length) return history
  const next = history.future[0]
  return {
    past: [...history.past, history.present],
    present: next,
    future: history.future.slice(1),
    limit: history.limit,
  }
}
