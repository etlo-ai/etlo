import {
  DEFAULT_SIDEBAR_WIDTH,
  initialSidebarWidth,
  sidebarDragging,
  sidebarWidthReducer,
} from '~/features/shell/sidebar-width-reducer'
import { holdBodyCursor, pointerDragHandleProps } from '~/lib/browser'
import { createEffectStore, useSelector } from '~/lib/effect-store'
import { readStored, writeStored } from '~/lib/storage'

const STORAGE_KEY = 'etlo:sidebar-width'

function readSavedWidth() {
  const saved = Number(readStored(STORAGE_KEY))
  return Number.isFinite(saved) && saved > 0 ? saved : DEFAULT_SIDEBAR_WIDTH
}

let releaseCursor: (() => void) | undefined
const sidebarWidthStore = createEffectStore(
  sidebarWidthReducer,
  () => initialSidebarWidth(readSavedWidth()),
  {
    'save-width': (_state, { width }) => {
      writeStored(STORAGE_KEY, String(width))
      return undefined
    },
    'hold-resize-cursor': () => {
      releaseCursor ??= holdBodyCursor('col-resize')
      return undefined
    },
    'release-resize-cursor': () => {
      releaseCursor?.()
      releaseCursor = undefined
      return undefined
    },
  },
)

const report = sidebarWidthStore.dispatch

const handleProps = pointerDragHandleProps({
  onStart: (event) => report({ type: 'drag-started', x: event.clientX }),
  onMove: (event) => report({ type: 'drag-moved', x: event.clientX }),
  onEnd: () => report({ type: 'drag-ended' }),
  onCancel: () => report({ type: 'drag-cancelled' }),
  onDoubleClick: () => report({ type: 'handle-double-clicked' }),
})

export function readSidebarWidthState() {
  const state = sidebarWidthStore.getSnapshot()
  return { width: state.width, dragging: sidebarDragging(state) }
}

export function attachSidebarWidth(node: HTMLDivElement | null) {
  if (!node) return undefined
  const sync = () => {
    const { width, dragging } = readSidebarWidthState()
    node.style.setProperty('--sidebar-width', `${width}px`)
    if (dragging) node.setAttribute('data-sidebar-resizing', 'true')
    else node.removeAttribute('data-sidebar-resizing')
  }
  sync()
  return sidebarWidthStore.subscribe(sync)
}

export function useSidebarWidth() {
  const width = useSelector(sidebarWidthStore, (state) => state.width)
  const dragging = useSelector(sidebarWidthStore, sidebarDragging)
  return { width, dragging, handleProps }
}
