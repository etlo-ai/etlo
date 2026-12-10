import { nextPivotSort, type PivotSort, type PivotSortTarget } from '~/features/dashboard/widgets/pivot'
import { createStore } from '~/lib/store'

interface PivotWidgetState {
  sort: PivotSort | null
}

export function createPivotWidgetStore() {
  return createStore({ sort: null } as PivotWidgetState, (read, publish) => ({
    sortBy: (target: PivotSortTarget) => {
      publish({ sort: nextPivotSort(read().sort, target) })
    },
    clearSort: () => {
      if (read().sort === null) return
      publish({ sort: null })
    },
  }))
}
