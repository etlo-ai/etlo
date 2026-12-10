import type { Exec } from '~/lib/effect-store'

export const DEFAULT_SIDEBAR_WIDTH = 256
export const MIN_SIDEBAR_WIDTH = 256
export const MAX_SIDEBAR_WIDTH = 460

function sidebarWidthIn(preferred: number) {
  return Math.round(Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, preferred)))
}

type Drag = { startX: number; startWidth: number; moved: boolean }

export type SidebarWidthState = {
  width: number
  drag?: Drag
}

export type SidebarWidthEvent =
  | { type: 'drag-started'; x: number }
  | { type: 'drag-moved'; x: number }
  | { type: 'drag-ended' }
  | { type: 'drag-cancelled' }
  | { type: 'handle-double-clicked' }

export type SidebarWidthEffect =
  | { type: 'save-width'; width: number }
  | { type: 'hold-resize-cursor' }
  | { type: 'release-resize-cursor' }

export const initialSidebarWidth = (saved: number): SidebarWidthState => ({ width: sidebarWidthIn(saved) })

export const sidebarDragging = (state: SidebarWidthState) => state.drag?.moved === true

function endDrag(state: SidebarWidthState, exec: Exec<SidebarWidthEffect>): SidebarWidthState {
  if (!state.drag) return state
  exec({ type: 'release-resize-cursor' })
  if (state.drag.moved) exec({ type: 'save-width', width: state.width })
  return { width: state.width }
}

export function sidebarWidthReducer(
  state: SidebarWidthState,
  event: SidebarWidthEvent,
  exec: Exec<SidebarWidthEffect>,
): SidebarWidthState {
  switch (event.type) {
    case 'drag-started':
      exec({ type: 'hold-resize-cursor' })
      return { ...state, drag: { startX: event.x, startWidth: state.width, moved: false } }
    case 'drag-moved': {
      const { drag } = state
      if (!drag || (!drag.moved && event.x === drag.startX)) return state
      return {
        width: sidebarWidthIn(drag.startWidth + event.x - drag.startX),
        drag: { ...drag, moved: true },
      }
    }
    case 'drag-ended':
    case 'drag-cancelled':
      return endDrag(state, exec)
    case 'handle-double-clicked':
      exec({ type: 'save-width', width: DEFAULT_SIDEBAR_WIDTH })
      return { width: DEFAULT_SIDEBAR_WIDTH }
  }
}
