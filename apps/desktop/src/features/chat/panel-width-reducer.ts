import { NARROW_WIDTH } from '~/features/dashboard/blocks'
import type { Exec } from '~/lib/effect-store'

export const DEFAULT_PANEL_WIDTH = 540
const MIN_WIDTH = 460
const MAX_SHARE = 0.6
const PAGE_GUTTERS = 2 * 32

const SCROLLBAR_WIDTH = 16

const VIEW_ROOM = NARROW_WIDTH + PAGE_GUTTERS + SCROLLBAR_WIDTH

export function panelWidthIn(preferred: number, rowWidth: number) {
  const leavingRoom = Math.min(preferred, rowWidth - VIEW_ROOM)
  return Math.round(Math.min(rowWidth * MAX_SHARE, Math.max(MIN_WIDTH, leavingRoom)))
}

export function leavesRoomToEdit(rowWidth: number, width: number) {
  return rowWidth - width >= VIEW_ROOM
}

type Drag = { startX: number; startWidth: number; moved: boolean }

export type PanelWidthState = {
  preferred: number
  rowWidth: number
  drag?: Drag
}

export type PanelWidthEvent =
  | { type: 'row-resized'; width: number }
  | { type: 'drag-started'; x: number }
  | { type: 'drag-moved'; x: number }
  | { type: 'drag-ended' }
  | { type: 'drag-cancelled' }
  | { type: 'handle-double-clicked' }

export type PanelWidthEffect =
  | { type: 'save-width'; width: number }
  | { type: 'hold-resize-cursor' }
  | { type: 'release-resize-cursor' }

export const initialPanelWidth = (preferred: number, rowWidth: number): PanelWidthState => ({
  preferred,
  rowWidth,
})

function moveDrag(state: PanelWidthState, x: number): PanelWidthState {
  const { drag } = state
  if (!drag || (!drag.moved && x === drag.startX)) return state
  const fixedRightEdge = drag.startWidth + drag.startX
  const preferred = panelWidthIn(fixedRightEdge - x, state.rowWidth)
  return { ...state, preferred, drag: { ...drag, moved: true } }
}

function endDrag(state: PanelWidthState, exec: Exec<PanelWidthEffect>): PanelWidthState {
  if (!state.drag) return state
  exec({ type: 'release-resize-cursor' })
  if (state.drag.moved) exec({ type: 'save-width', width: state.preferred })
  return { ...state, drag: undefined }
}

export function panelWidthReducer(
  state: PanelWidthState,
  event: PanelWidthEvent,
  exec: Exec<PanelWidthEffect>,
): PanelWidthState {
  switch (event.type) {
    case 'row-resized':
      return event.width === state.rowWidth ? state : { ...state, rowWidth: event.width }
    case 'drag-started':
      if (!state.drag) exec({ type: 'hold-resize-cursor' })
      return {
        ...state,
        drag: { startX: event.x, startWidth: panelWidthShown(state), moved: state.drag?.moved ?? false },
      }
    case 'drag-moved':
      return moveDrag(state, event.x)
    case 'drag-ended':
    case 'drag-cancelled':
      return endDrag(state, exec)
    case 'handle-double-clicked':
      exec({ type: 'save-width', width: DEFAULT_PANEL_WIDTH })
      return { ...state, preferred: DEFAULT_PANEL_WIDTH }
  }
}

export const panelWidthShown = (state: PanelWidthState) => panelWidthIn(state.preferred, state.rowWidth)

export const panelRoomToEdit = (state: PanelWidthState) =>
  leavesRoomToEdit(state.rowWidth, panelWidthShown(state))

export const panelDragging = (state: PanelWidthState) => state.drag !== undefined
