import { createStore } from '~/lib/store'
import type { WidgetData, WidgetDef } from '~/lib/engine'

export type WidgetFilterHighlight = 'none' | 'highlighted' | 'dimmed'

export function createFilterHoverStore() {
  return createStore(null as string | null, (read, publish) => ({
    enter: (filterId: string) => {
      if (read() !== filterId) publish(filterId)
    },
    leave: (filterId: string) => {
      if (read() === filterId) publish(null)
    },
    clear: () => {
      if (read() !== null) publish(null)
    },
  }))
}

export type FilterHoverStore = ReturnType<typeof createFilterHoverStore>

export function widgetFilterHighlight(
  hoveredId: string | null,
  widget: Pick<WidgetDef, 'ignoresFilters'>,
  data: Pick<WidgetData, 'filters'> | undefined,
): WidgetFilterHighlight {
  if (hoveredId === null) return 'none'
  if (widget.ignoresFilters === true) return 'dimmed'
  if (Array.isArray(widget.ignoresFilters) && widget.ignoresFilters.includes(hoveredId)) return 'dimmed'
  if (data?.filters.includes(hoveredId) ?? false) return 'highlighted'
  return 'dimmed'
}
