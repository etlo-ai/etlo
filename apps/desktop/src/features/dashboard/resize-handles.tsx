import { useRef, type PointerEvent, type RefObject } from 'react'
import { HEIGHT_LABEL, WIDTH_LABEL, type GridMetrics } from '~/features/dashboard/blocks'
import {
  resizeHandlesReducer,
  startResizeHandles,
  type ResizeAxis,
} from '~/features/dashboard/resize-handles-reducer'
import { useEffectStore, useStore } from '~/lib/effect-store'
import type { BlockLayout } from '~/lib/engine'
import { cn } from '~/lib/cn'

export interface ResizeEvents {
  onResize: (size: Partial<Omit<BlockLayout, 'id'>>) => void
  onResizeStart: () => void
  onResizeEnd: () => void
}

interface ResizeHandlesProps extends ResizeEvents {
  item: BlockLayout
  widget: boolean
  wrapperRef: RefObject<HTMLDivElement | null>
  dragging: boolean
}

const CURSOR: Record<ResizeAxis, string> = { width: 'ew-resize', height: 'ns-resize' }

function holdResizeCursor(axis: ResizeAxis) {
  const { style } = document.body
  style.cursor = CURSOR[axis]
  style.userSelect = 'none'
  return () => {
    style.cursor = ''
    style.userSelect = ''
  }
}

const GRIP =
  'bg-ring ring-background pointer-events-none absolute top-1/2 left-1/2 -translate-1/2 rounded-full opacity-0 ring-2 transition-opacity duration-100 group-hover:opacity-50 group-hover/edge:opacity-100'
const GRIP_ACTIVE = 'opacity-100 group-hover:opacity-100'

function measureGrid(wrapper: HTMLElement): GridMetrics {
  const grid = wrapper.parentElement
  if (!grid) return { columnPx: wrapper.clientWidth / 12, gapPx: 0 }
  const gapPx = Number.parseFloat(getComputedStyle(grid).columnGap) || 0
  return { columnPx: (grid.clientWidth - 11 * gapPx) / 12, gapPx }
}

export function ResizeHandles({
  item,
  widget,
  wrapperRef,
  dragging,
  onResize,
  onResizeStart,
  onResizeEnd,
}: ResizeHandlesProps) {
  const releaseCursor = useRef<(() => void) | undefined>(undefined)
  const store = useEffectStore(resizeHandlesReducer, startResizeHandles, {
    'watch-lifecycle': () => () => {
      releaseCursor.current?.()
      releaseCursor.current = undefined
    },
    'hold-cursor': (_state, { axis }) => {
      releaseCursor.current?.()
      releaseCursor.current = holdResizeCursor(axis)
      return undefined
    },
    'release-cursor': () => {
      releaseCursor.current?.()
      releaseCursor.current = undefined
      return undefined
    },
    'notify-start': () => {
      onResizeStart()
      return undefined
    },
    'notify-resize': (_state, { size }) => {
      onResize(size)
      return undefined
    },
    'notify-end': () => {
      onResizeEnd()
      return undefined
    },
  })
  const drag = useStore(store)

  function start(axis: ResizeAxis, event: PointerEvent<HTMLDivElement>) {
    const wrapper = wrapperRef.current
    if (!wrapper || event.button !== 0) return
    event.preventDefault()
    const rect = wrapper.getBoundingClientRect()
    // React: pointerdown is a discrete event, so this commits before the first pointermove reaches `move`.
    store.dispatch({
      type: 'drag-started',
      axis,
      origin: axis === 'width' ? rect.left : rect.top,
      grid: measureGrid(wrapper),
    })
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    store.dispatch({ type: 'drag-moved', clientX: event.clientX, clientY: event.clientY, current: item })
  }

  function end() {
    store.dispatch({ type: 'drag-ended' })
  }

  if (dragging) return null

  const height = item.height ?? 'medium'
  const label = drag?.axis === 'width' ? WIDTH_LABEL[item.width] : HEIGHT_LABEL[height]
  return (
    <>
      {/* Chromium: pointer capture is lost after pointerup and pointercancel alike, so one handler ends every drag. */}
      <div
        aria-hidden
        onPointerDown={(event) => start('width', event)}
        onPointerMove={move}
        onLostPointerCapture={end}
        className="group/edge absolute inset-y-3 -right-1 z-2 w-2 cursor-ew-resize touch-none"
      >
        <span className={cn(GRIP, 'h-7 w-1', drag?.axis === 'width' && GRIP_ACTIVE)} />
      </div>
      {widget && (
        <div
          aria-hidden
          onPointerDown={(event) => start('height', event)}
          onPointerMove={move}
          onLostPointerCapture={end}
          className="group/edge absolute inset-x-3 -bottom-1 z-2 h-2 cursor-ns-resize touch-none"
        >
          <span className={cn(GRIP, 'h-1 w-7', drag?.axis === 'height' && GRIP_ACTIVE)} />
        </div>
      )}
      {drag && (
        <>
          <div
            aria-hidden
            className="ring-ring/50 pointer-events-none absolute inset-0 z-2 rounded-lg ring-2"
          />
          <span
            aria-hidden
            className={cn(
              'bg-invert text-invert-foreground pointer-events-none absolute z-3 rounded-sm px-1.5 py-0.5 text-2xs font-medium tabular-nums',
              drag.axis === 'width'
                ? 'top-1/2 right-2 -translate-y-1/2'
                : 'bottom-2 left-1/2 -translate-x-1/2',
            )}
          >
            {label}
          </span>
        </>
      )}
    </>
  )
}
