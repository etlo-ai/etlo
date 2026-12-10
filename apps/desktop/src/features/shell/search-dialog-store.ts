import { createStore } from '~/lib/store'

export interface SearchDialogState {
  query: string
  activeIndex: number
}

const INITIAL: SearchDialogState = { query: '', activeIndex: 0 }

export function clampedActiveIndex(activeIndex: number, count: number): number {
  return Math.min(activeIndex, count - 1)
}

export function createSearchDialogStore() {
  let wasOpen = false
  return createStore<
    SearchDialogState,
    {
      setQuery: (query: string) => void
      highlight: (index: number) => void
      move: (step: 1 | -1, count: number) => number
      reset: () => void
      attachOpen: (open: boolean) => (node: HTMLElement | null) => void
    }
  >(
    INITIAL,
    (read, publish) => ({
      setQuery: (query) => publish({ query, activeIndex: 0 }),
      highlight: (activeIndex) => publish({ ...read(), activeIndex }),
      move: (step, count) => {
        if (count <= 0) return -1
        const current = read()
        const active = clampedActiveIndex(current.activeIndex, count)
        const next = (active + step + count) % count
        publish({ ...current, activeIndex: next })
        return next
      },
      reset: () => publish(INITIAL),
      attachOpen: (open) => (node) => {
        if (!node) {
          wasOpen = false
          return
        }
        if (open && !wasOpen) publish(INITIAL)
        wasOpen = open
      },
    }),
    (before, after) => before.query === after.query && before.activeIndex === after.activeIndex,
  )
}
