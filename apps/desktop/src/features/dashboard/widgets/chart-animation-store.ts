import { scheduleTimeout } from '~/lib/browser'
import { createStore, type ReadableStore } from '~/lib/store'

export interface ResizingStore {
  subscribe: (onChange: () => void) => () => void
  resizing: () => boolean
  set: (resizing: boolean) => void
}

export function resizingStore(): ResizingStore {
  const store = createStore(false, (_read, publish) => ({
    set: (next: boolean) => publish(next),
  }))
  return {
    subscribe: store.subscribe,
    resizing: store.getSnapshot,
    set: store.set,
  }
}

export function watchResizingWidth(
  resizing: ResizingStore,
  widthStore: ReadableStore<number | undefined>,
  restMs: number,
  schedule: (callback: () => void, delayMs: number) => () => void = scheduleTimeout,
): () => void {
  let lastWidth = widthStore.getSnapshot()
  let cancelRest: (() => void) | undefined
  const unsubscribe = widthStore.subscribe(() => {
    const next = widthStore.getSnapshot()
    const previous = lastWidth
    lastWidth = next
    if (previous === undefined || previous === next) return
    resizing.set(true)
    cancelRest?.()
    cancelRest = schedule(() => {
      cancelRest = undefined
      resizing.set(false)
    }, restMs)
  })
  return () => {
    unsubscribe()
    cancelRest?.()
  }
}

export interface DrawnInRows {
  has: (rows: object) => boolean
  remember: (rows: object) => void
}

// Recharts: a chart draws in again whenever it redraws, and a bar chart's value labels wait for the draw-in to end, so rows that have drawn in redraw without one.
export function drawnInRows(): DrawnInRows {
  const store = createStore(new WeakSet<object>(), (read) => ({
    has: (rows: object) => read().has(rows),
    remember: (rows: object) => {
      read().add(rows)
    },
  }))
  return {
    has: store.has,
    remember: store.remember,
  }
}

export const appDrawnInRows = drawnInRows()
