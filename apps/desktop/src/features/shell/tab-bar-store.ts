import { observeResize } from '~/lib/browser'
import { createStore } from '~/lib/store'

interface TabDragState {
  dragOrder: string[] | null
  dragSourceId: string | null
}

const INITIAL_DRAG: TabDragState = {
  dragOrder: null,
  dragSourceId: null,
}

export function createTabDragStore() {
  return createStore(INITIAL_DRAG, (read, publish) => ({
    startDrag: (sourceId: string, order: string[]) => publish({ dragSourceId: sourceId, dragOrder: order }),
    reorderDrag: (update: (current: string[]) => string[]) => {
      const state = read()
      if (!state.dragOrder) return
      const next = update(state.dragOrder)
      if (next === state.dragOrder) return
      publish({ ...state, dragOrder: next })
    },
    endDrag: (canceled: boolean) => {
      const { dragOrder, dragSourceId } = read()
      publish(INITIAL_DRAG)
      if (canceled || !dragOrder || !dragSourceId) return undefined
      return { sourceId: dragSourceId, order: dragOrder }
    },
  }))
}

interface TabSearchState {
  open: boolean
  query: string
  highlightedIndex: number
}

const INITIAL_SEARCH: TabSearchState = {
  open: false,
  query: '',
  highlightedIndex: -1,
}

export function createTabSearchStore() {
  return createStore(INITIAL_SEARCH, (read, publish) => ({
    setOpen: (open: boolean) => publish({ open, query: open ? read().query : '', highlightedIndex: -1 }),
    setQuery: (query: string) => publish({ ...read(), query, highlightedIndex: 0 }),
    setHighlightedIndex: (highlightedIndex: number) => {
      const current = read()
      if (current.highlightedIndex === highlightedIndex) return
      publish({ ...current, highlightedIndex })
    },
    stepHighlight: (delta: 1 | -1, count: number) => {
      if (count <= 0) return
      const { highlightedIndex } = read()
      const initial = delta > 0 ? -1 : 0
      const start = highlightedIndex < 0 ? initial : highlightedIndex
      const next = (start + delta + count) % count
      publish({ ...read(), highlightedIndex: next })
    },
  }))
}

const MAX_FADE_PX = 20

function fadePx(distance: number) {
  return `${Math.min(MAX_FADE_PX, Math.max(0, Math.round(distance)))}px`
}

export function attachTabStripFade(element: HTMLDivElement | null) {
  if (!element) return
  let lastLeft = ''
  let lastRight = ''
  let containerWidth: number | undefined
  let listWidth: number | undefined
  const write = (left: string, right: string) => {
    if (left !== lastLeft) {
      lastLeft = left
      element.style.setProperty('--tab-fade-left', left)
    }
    if (right !== lastRight) {
      lastRight = right
      element.style.setProperty('--tab-fade-right', right)
    }
  }
  const updateFromDom = () => {
    const max = element.scrollWidth - element.clientWidth
    write(max > 1 ? fadePx(element.scrollLeft) : '0px', max > 1 ? fadePx(max - element.scrollLeft) : '0px')
  }
  updateFromDom()
  const list = element.querySelector('[data-slot="tabs-list"]') ?? element.firstElementChild
  const onResize = (entries: ResizeObserverEntry[]) => {
    for (const entry of entries) {
      if (entry.target === element) containerWidth = entry.contentRect.width
      else if (entry.target === list) listWidth = entry.contentRect.width
    }
    if (containerWidth !== undefined && listWidth !== undefined && listWidth - containerWidth <= 1) {
      write('0px', '0px')
      return
    }
    updateFromDom()
  }
  const stopObserving = observeResize(list ? [element, list] : element, onResize)
  element.addEventListener('scroll', updateFromDom, { passive: true })
  return () => {
    stopObserving()
    element.removeEventListener('scroll', updateFromDom)
  }
}
