import { nearestHeight, nearestWidth, type GridMetrics } from '~/features/dashboard/blocks'
import type { Exec } from '~/lib/effect-store'
import type { BlockLayout } from '~/lib/engine'

export type ResizeAxis = 'width' | 'height'

interface ResizeDrag {
  axis: ResizeAxis
  origin: number
  grid: GridMetrics
}

export type ResizeHandlesState = ResizeDrag | null

export type ResizeHandlesEvent =
  | { type: 'drag-started'; axis: ResizeAxis; origin: number; grid: GridMetrics }
  | { type: 'drag-moved'; clientX: number; clientY: number; current: BlockLayout }
  | { type: 'drag-ended' }

export type ResizeHandlesEffect =
  | { type: 'watch-lifecycle' }
  | { type: 'hold-cursor'; axis: ResizeAxis }
  | { type: 'release-cursor' }
  | { type: 'notify-start' }
  | { type: 'notify-resize'; size: Partial<Omit<BlockLayout, 'id'>> }
  | { type: 'notify-end' }

export function startResizeHandles(exec: Exec<ResizeHandlesEffect>): ResizeHandlesState {
  exec({ type: 'watch-lifecycle' })
  return null
}

export function resizeHandlesReducer(
  state: ResizeHandlesState,
  event: ResizeHandlesEvent,
  exec: Exec<ResizeHandlesEffect>,
): ResizeHandlesState {
  switch (event.type) {
    case 'drag-started':
      exec({ type: 'hold-cursor', axis: event.axis })
      exec({ type: 'notify-start' })
      return { axis: event.axis, origin: event.origin, grid: event.grid }
    case 'drag-moved': {
      if (!state) return state
      if (state.axis === 'width') {
        const width = nearestWidth(event.clientX - state.origin, state.grid)
        if (width !== event.current.width) exec({ type: 'notify-resize', size: { width } })
      } else {
        const height = nearestHeight(event.clientY - state.origin)
        if (height !== event.current.height) exec({ type: 'notify-resize', size: { height } })
      }
      return state
    }
    case 'drag-ended':
      if (!state) return state
      exec({ type: 'release-cursor' })
      exec({ type: 'notify-end' })
      return null
  }
}
