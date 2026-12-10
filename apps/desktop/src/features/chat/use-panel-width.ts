import { flushSync } from 'react-dom'
import {
  DEFAULT_PANEL_WIDTH,
  panelDragging,
  panelRoomToEdit,
  panelWidthShown,
} from '~/features/chat/panel-width-reducer'
import { createPanelWidthStore, readSavedPanelWidth } from '~/features/chat/panel-width-store'
import { createResizeHub, holdBodyCursor, pointerDragHandleProps } from '~/lib/browser'
import { useSelector } from '~/lib/effect-store'
import { readStored, writeStored } from '~/lib/storage'

const STORAGE_KEY = 'etlo:chat-width'

// Chromium: resize observers hear of a resize in the order they were made, and this one is made as the app loads, so the panel has its width before an observer inside the row measures the room the panel leaves.
const firstObserverToHear = createResizeHub()

function observeRowWidth(row: Element, report: (width: number) => void) {
  return firstObserverToHear.observe(row, (entry) => {
    // React: an update from a ResizeObserver renders after the frame is painted, and flushSync renders it before.
    flushSync(() => report(entry.contentRect.width))
  })
}

const panelWidthStore = createPanelWidthStore({
  readWidth: () => readSavedPanelWidth(readStored(STORAGE_KEY)),
  writeWidth: (width) => writeStored(STORAGE_KEY, String(width)),
  initialRowWidth: () => (typeof window === 'undefined' ? DEFAULT_PANEL_WIDTH : window.innerWidth),
  holdCursor: () => holdBodyCursor('col-resize'),
})

const report = panelWidthStore.dispatch

function rowRef(row: HTMLElement | null) {
  if (!row) return
  if (row.clientWidth > 0) report({ type: 'row-resized', width: row.clientWidth })
  const writeWidth = (width: number) =>
    document.documentElement.style.setProperty('--panel-width', `${width}px`)
  writeWidth(readPanelWidth())
  const stopObserving = observeRowWidth(row, (width) => report({ type: 'row-resized', width }))
  const stopWidth = subscribePanelWidth(writeWidth)
  return () => {
    stopWidth()
    stopObserving()
    report({ type: 'drag-cancelled' })
  }
}

const handleProps = pointerDragHandleProps({
  onStart: (event) => report({ type: 'drag-started', x: event.clientX }),
  onMove: (event) => report({ type: 'drag-moved', x: event.clientX }),
  onEnd: () => report({ type: 'drag-ended' }),
  onCancel: () => report({ type: 'drag-cancelled' }),
  onDoubleClick: () => report({ type: 'handle-double-clicked' }),
})

export type PanelWidth = ReturnType<typeof usePanelWidth>

export { rowRef as panelRowRef }

function readPanelWidth() {
  return panelWidthShown(panelWidthStore.getSnapshot())
}

function subscribePanelWidth(listener: (width: number) => void) {
  let last = readPanelWidth()
  return panelWidthStore.subscribe(() => {
    const next = readPanelWidth()
    if (next === last) return
    last = next
    listener(next)
  })
}

export function usePanelRoomToEdit() {
  return useSelector(panelWidthStore, panelRoomToEdit)
}

export function usePanelWidth(active = true) {
  const dragging = useSelector(panelWidthStore, (state) => (active ? panelDragging(state) : false))
  const width = useSelector(panelWidthStore, (state) => (active ? panelWidthShown(state) : 0))

  return {
    width,
    dragging,
    handleProps,
  }
}
