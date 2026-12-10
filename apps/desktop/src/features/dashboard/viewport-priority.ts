import type { CSSProperties } from 'react'
import { HEIGHT_PX, SPAN } from '~/features/dashboard/blocks'
import { createIntersectionHub, type IntersectionHub } from '~/lib/browser'
import type { BlockHeight, BlockWidth } from '~/lib/engine'
import { createStore, type ReadableStore } from '~/lib/store'

const VIEWPORT_ROOT_MARGIN = '600px 0px'

const SCROLL_PANE_SELECTOR = '[data-scroll-pane]'

const HEADER_ESTIMATE_PX = 180
const TEXT_BLOCK_ESTIMATE_PX = 48
const GRID_GAP_PX = 16
const GRID_COLUMNS = 12

export interface InitialBlockGeometry {
  id: string
  widget: boolean
  width: BlockWidth
  height: BlockHeight
}

export function initialEagerBlockIds(
  blocks: readonly InitialBlockGeometry[],
  viewportHeightPx: number,
): ReadonlySet<string> {
  if (viewportHeightPx <= 0) return new Set(blocks.map((block) => block.id))
  const eager = new Set<string>()
  let rowColumns = 0
  let rowHeight = 0
  let y = HEADER_ESTIMATE_PX
  for (const block of blocks) {
    const span = SPAN[block.width]
    const height = block.widget ? HEIGHT_PX[block.height] : TEXT_BLOCK_ESTIMATE_PX
    if (rowColumns + span > GRID_COLUMNS) {
      y += rowHeight + GRID_GAP_PX
      rowColumns = 0
      rowHeight = 0
    }
    if (!block.widget || y < viewportHeightPx) eager.add(block.id)
    rowColumns += span
    if (height > rowHeight) rowHeight = height
  }
  return eager
}

export interface ViewportObserver {
  observe: (element: Element, onChange: (visible: boolean) => void) => () => void
}

type IntersectionHubFactory = (options?: IntersectionObserverInit) => IntersectionHub

interface RootHub {
  hub: IntersectionHub
  activeCount: number
}

export function createViewportObserver(
  createHub: IntersectionHubFactory = createIntersectionHub,
): ViewportObserver {
  const hubsByRoot = new Map<Element | null, RootHub>()

  return {
    observe(element, onChange) {
      // Chromium: with the viewport as root, a scroll pane still clips what it holds, so rootMargin needs the pane.
      const root = element.closest(SCROLL_PANE_SELECTOR)
      let entry = hubsByRoot.get(root)
      if (!entry) {
        entry = {
          hub: createHub({ root, rootMargin: VIEWPORT_ROOT_MARGIN }),
          activeCount: 0,
        }
        hubsByRoot.set(root, entry)
      }
      entry.activeCount += 1
      const currentEntry = entry
      const stop = currentEntry.hub.observe(element, (intersection) => onChange(intersection.isIntersecting))
      let stopped = false
      return () => {
        if (stopped) return
        stopped = true
        stop()
        currentEntry.activeCount -= 1
        if (currentEntry.activeCount === 0 && hubsByRoot.get(root) === currentEntry) {
          currentEntry.hub.disconnect()
          hubsByRoot.delete(root)
        }
      }
    },
  }
}

export interface BlockVisibility {
  visible: boolean
  everVisible: boolean
}

export interface BlockVisibilityStore extends ReadableStore<BlockVisibility> {
  observe: (element: Element | null) => (() => void) | undefined
}

export function createBlockVisibilityStore(
  observer: ViewportObserver,
  initiallyVisible = true,
): BlockVisibilityStore {
  return createStore({ visible: initiallyVisible, everVisible: initiallyVisible }, (read, publish) => {
    const setVisible = (visible: boolean) => {
      const current = read()
      const everVisible = current.everVisible || visible
      if (current.visible !== visible || current.everVisible !== everVisible) {
        publish({ visible, everVisible })
      }
    }
    const resetVisible = () => {
      const current = read()
      if (current.visible !== initiallyVisible) {
        publish({ visible: initiallyVisible, everVisible: current.everVisible })
      }
    }
    return {
      observe(element: Element | null) {
        if (!element) {
          resetVisible()
          return
        }
        const stop = observer.observe(element, setVisible)
        return () => {
          stop()
          resetVisible()
        }
      },
    }
  })
}

interface BlockContainerStyleOptions {
  widget: boolean
  width: BlockWidth
  height: BlockHeight
  editing: boolean
  dragging: boolean
}

interface BlockContainerLayout {
  style: CSSProperties
  isolateOffScreen: boolean
}

export function blockContainerStyle({
  widget,
  width,
  height,
  editing,
  dragging,
}: BlockContainerStyleOptions): BlockContainerLayout {
  const heightPx = HEIGHT_PX[height]
  const isolateOffScreen = widget && !editing && !dragging
  if (!isolateOffScreen) {
    return {
      isolateOffScreen: false,
      style: {
        gridColumn: `span ${SPAN[width]}`,
        height: widget ? heightPx : undefined,
      },
    }
  }
  return {
    isolateOffScreen: true,
    style: {
      gridColumn: `span ${SPAN[width]}`,
      height: heightPx,
      contentVisibility: 'auto',
      containIntrinsicBlockSize: `${heightPx}px`,
    },
  }
}
