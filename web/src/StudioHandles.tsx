import { RotateCw } from 'lucide-react'
import type { PointerEvent } from 'react'
import type { CanvasHitBox } from './studioCanvas'
import { handles, type LayerHandle } from './studioTransform'

const cursors = ['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize']
const direction = { e: 0, w: 0, nw: 1, se: 1, n: 2, s: 2, sw: 3, ne: 3 }

export function StudioHandles({ box, scale, label, start }: {
  box: CanvasHitBox; scale: number; label: string
  start: (event: PointerEvent<HTMLButtonElement>, handle: LayerHandle) => void
}) {
  const turns = Math.round((box.rotation ?? 0) / 45)
  return handles.map(handle => {
    const horizontal = handle === 'e' || handle === 'w'
    const vertical = handle === 'n' || handle === 's'
    if ((horizontal && box.h * scale < 32) || (vertical && box.w * scale < 32)) return null
    const rotate = handle === 'rotate'
    const title = horizontal && box.kind === 'text' ? '调整文字换行宽度，按住 Shift 拉伸字形'
      : vertical && box.kind === 'text' ? '纵向拉伸字形' : undefined
    return <button type="button" key={handle} className={'studio-handle ' + handle} title={title}
      style={rotate ? undefined : { cursor: cursors[(direction[handle] + turns + 12) % 4] }}
      aria-label={(rotate ? '旋转' : '缩放') + label + (rotate ? '' : ' ' + handle)}
      onPointerDown={event => start(event, handle)}>{rotate && <RotateCw size={14} />}</button>
  })
}
