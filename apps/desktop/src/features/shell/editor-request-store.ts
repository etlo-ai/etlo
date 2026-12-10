import type { FilterValues } from '~/lib/engine'
import { createStore } from '~/lib/store'

export interface EditorAgentRequest {
  selected?: string
  filterValues: FilterValues
}

export type EditorTarget = 'none' | 'block' | 'dashboard'

export function editorTargetOf(request: EditorAgentRequest | null): EditorTarget {
  if (!request) return 'none'
  return request.selected ? 'block' : 'dashboard'
}

function createEditorRequestStore() {
  return createStore(null as EditorAgentRequest | null, (read, publish) => ({
    open: (request: EditorAgentRequest) => publish(request),
    setSelected: (selected: string | undefined) => {
      const current = read()
      if (!current || current.selected === selected) return
      publish({ ...current, selected })
    },
    setFilterValues: (filterValues: FilterValues) => {
      const current = read()
      if (!current || JSON.stringify(current.filterValues) === JSON.stringify(filterValues)) return
      publish({ ...current, filterValues })
    },
    close: () => publish(null),
  }))
}

export const editorRequestStore = createEditorRequestStore()
