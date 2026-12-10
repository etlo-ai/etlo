import type { CSSProperties, ReactNode } from 'react'
import {
  FilterBar,
  withFilterValue,
  type FilterBarEdit,
  type FilterHoverHandlers,
  type FilterState,
} from '~/features/dashboard/filters/dashboard-filters'
import {
  createFilterHoverStore,
  widgetFilterHighlight,
  type FilterHoverStore,
} from '~/features/dashboard/filters/filter-hover-store'
import type { FilterProblems } from '~/features/dashboard/filters/filter-reading'
import { dashboardShortcutCommand } from '~/features/dashboard/filters/dashboard-shortcuts-reducer'
import { useProjectToday } from '~/features/dashboard/filters/project-today'
import { createStickyFilterBarStore } from '~/features/dashboard/filters/sticky-filter-bar-store'
import { useLocalStore, useSelector, useStore } from '~/lib/effect-store'
import type { DashboardFilter, FilterCapabilities, Grain, WidgetData, WidgetDef } from '~/lib/engine'
import { useKeymap } from '~/lib/keymap'
import { useProjectWeekStart } from '~/lib/project'
import { cn } from '~/lib/cn'

export function useFilterHover() {
  const store = useLocalStore(createFilterHoverStore)
  const handlers: FilterHoverHandlers = {
    onEnter: store.enter,
    onLeave: store.leave,
    onClear: store.clear,
  }
  return { store, handlers }
}

interface FilterHighlightWrapProps {
  store: FilterHoverStore
  enabled: boolean
  widget: Pick<WidgetDef, 'ignoresFilters'>
  data: Pick<WidgetData, 'filters'> | undefined
  children: ReactNode
}

export function FilterHighlightWrap({ store, enabled, widget, data, children }: FilterHighlightWrapProps) {
  const highlight = useSelector(store, (hoveredId) =>
    widgetFilterHighlight(enabled ? hoveredId : null, widget, data),
  )
  return (
    <div
      data-filter-highlight={highlight !== 'none' ? highlight : undefined}
      className={cn(
        'h-full transition-opacity duration-150 ease-out',
        highlight === 'highlighted' && '[&_[data-slot=widget]]:ring-input-hover',
        highlight === 'dimmed' && 'opacity-50',
      )}
    >
      {children}
    </div>
  )
}

interface DashboardShortcutsProps {
  active: boolean
  filters: readonly DashboardFilter[]
  filterState: FilterState
  onChange: (state: FilterState) => void
}

export function DashboardShortcuts({ active, filters, filterState, onChange }: DashboardShortcutsProps) {
  const today = useProjectToday()
  const weekStart = useProjectWeekStart()
  useKeymap(
    'view',
    (event, context) => {
      if (context.typing || context.popupOpen) return false
      const command = dashboardShortcutCommand(event, { active, filters, filterState, today, weekStart })
      if (!command) return false
      onChange(withFilterValue(filters, filterState, command.filterId, command.value))
      return true
    },
    active,
  )
  return null
}

interface StickyFilterBarProps {
  dashboardId: string
  filters: DashboardFilter[]
  state: FilterState
  onChange: (state: FilterState) => void
  resolvedGrain: Grain | null
  problems: FilterProblems
  filterCapabilities?: FilterCapabilities
  edit?: FilterBarEdit
  filterHover?: FilterHoverHandlers
  insetStyle?: CSSProperties
}

function useStickyFilterBar() {
  const store = useLocalStore(createStickyFilterBarStore)
  const stuck = useStore(store)
  return { ref: store.observe, stuck }
}

export function StickyFilterBar({ edit, filterHover, insetStyle, ...props }: StickyFilterBarProps) {
  const { ref, stuck } = useStickyFilterBar()

  if (edit) return <FilterBar {...props} edit={edit} />

  return (
    <>
      <div aria-hidden ref={ref} className="pointer-events-none -mt-6 mb-3 h-3" />
      <div
        data-sticky-filter-bar=""
        data-stuck={stuck || undefined}
        style={insetStyle}
        className={cn(
          'sticky top-0 z-(--z-sticky) -my-3 py-3',
          stuck &&
            'bg-sticky-bar after:bg-divider backdrop-blur-sm after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-px',
        )}
      >
        <div className="w-full max-w-5xl px-8">
          <FilterBar {...props} filterHover={filterHover} overflow="popover" />
        </div>
      </div>
    </>
  )
}
