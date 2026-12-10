import { createStore, type ReadableStore } from '~/lib/store'

export type ExploreHoverSource = 'chart' | 'table'

export interface ExploreHoverState {
  rowIndex: number
  source: ExploreHoverSource
}

export function mappedHighlightStore(
  hoverStore: ReadableStore<ExploreHoverState | null> | undefined,
  rowIndices: readonly number[],
): ReadableStore<number | null> | undefined {
  if (!hoverStore) return undefined
  const indexByRow = new Map<number, number>()
  for (let i = 0; i < rowIndices.length; i++) {
    const sourceIndex = rowIndices[i]
    if (sourceIndex !== undefined && !indexByRow.has(sourceIndex)) indexByRow.set(sourceIndex, i)
  }
  return {
    subscribe: hoverStore.subscribe,
    getSnapshot: () => {
      const hover = hoverStore.getSnapshot()
      if (hover === null) return null
      return indexByRow.get(hover.rowIndex) ?? null
    },
  }
}

function sameHover(before: ExploreHoverState | null, after: ExploreHoverState | null): boolean {
  return before?.rowIndex === after?.rowIndex && before?.source === after?.source
}

export function createExploreHoverStore() {
  return createStore<
    ExploreHoverState | null,
    {
      hoverChart: (rowIndex: number | null) => void
      hoverTable: (rowIndex: number | null) => void
    }
  >(
    null,
    (read, publish) => {
      function hoverFrom(source: ExploreHoverSource, rowIndex: number | null) {
        if (rowIndex === null) {
          if (read()?.source === source) publish(null)
          return
        }
        publish({ rowIndex, source })
      }
      return {
        hoverChart: (rowIndex) => hoverFrom('chart', rowIndex),
        hoverTable: (rowIndex) => hoverFrom('table', rowIndex),
      }
    },
    sameHover,
  )
}
