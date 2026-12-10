import { createStore } from '~/lib/store'

export type CheckFilter = 'all' | 'failed' | 'warning' | 'passed'

export interface ModelChecksPanelState {
  filter: CheckFilter
  selectedId: string | null
}

export function createModelChecksPanelStore() {
  return createStore<
    ModelChecksPanelState,
    {
      setFilter: (filter: CheckFilter) => void
      select: (id: string) => void
    }
  >({ filter: 'all', selectedId: null }, (read, publish) => ({
    setFilter: (filter) => publish({ ...read(), filter }),
    select: (selectedId) => publish({ ...read(), selectedId }),
  }))
}
