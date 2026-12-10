import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ZoomInIcon } from 'lucide-react'
import { CopyIcon, FilterIcon } from '~/components/icons'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from '~/components/ui/dropdown-menu'
import { toast } from '~/components/ui/toast'
import { filterOptionsQuery } from '~/features/dashboard/dashboard-data'
import {
  displayValue,
  filterActions,
  otherRowNote,
  pickTitle,
  type ChartPick,
} from '~/features/dashboard/drill/drill-actions'
import { ItemText, RowsBehindItems } from '~/features/dashboard/drill/rows-behind-items'
import { grainDrill, type GrainDrill } from '~/features/dashboard/filters/grain-drill'
import { selectOptionKey } from '~/features/dashboard/filters/select-filter-logic'
import { useProjectWeekStart } from '~/lib/project'
import type { RowsBehindChoice } from '~/features/explore/point-actions'
import type {
  DashboardFilter,
  ExplorePoint,
  FilterCapabilities,
  FilterValues,
  Grain,
  SelectItemValue,
  WidgetDef,
} from '~/lib/engine'

interface DrillPopoverProps {
  open: boolean
  pick: ChartPick
  widget: WidgetDef
  resolvedX: string | undefined
  dashboardId: string
  filters: DashboardFilter[]
  filterState?: FilterValues
  filterCapabilities?: FilterCapabilities
  rowsBehind: RowsBehindChoice[]
  copyValue: string | null
  grain: Grain | null
  grainFilter: string | null
  onFilter: (filter: DashboardFilter, value: SelectItemValue) => void
  onDrill: (values: GrainDrill['values']) => void
  onRowsBehind: (point: ExplorePoint) => void
  onClose: () => void
  onClosed: () => void
}

export function DrillPopover({
  open,
  pick,
  widget,
  resolvedX,
  dashboardId,
  filters,
  filterState,
  filterCapabilities,
  rowsBehind,
  copyValue,
  grain,
  grainFilter,
  onFilter,
  onDrill,
  onRowsBehind,
  onClose,
  onClosed,
}: DrillPopoverProps) {
  const weekStart = useProjectWeekStart()
  const queryClient = useQueryClient()
  const options = useQuery(filterOptionsQuery(dashboardId, filters, filterState, queryClient))
  const anchor = { getBoundingClientRect: () => DOMRect.fromRect(pick.anchor) }
  const otherNote = otherRowNote(widget, pick)
  const filterItems = otherNote
    ? []
    : filterActions(pick, widget, resolvedX, filters, options.data, filterCapabilities)
  const drill =
    pick.x && !otherNote ? grainDrill(pick.x.value, { grain, grainFilter }, filters, weekStart) : null
  const title = pickTitle(pick) || widget.title

  function copy(text: string) {
    void navigator.clipboard.writeText(text).then(
      () => toast({ title: 'Copied', type: 'success' }),
      () => toast({ title: "Couldn't copy to the clipboard", type: 'error' }),
    )
  }

  return (
    // UI SDK: a modal menu, the default, disables pointer interactions outside it.
    <DropdownMenu
      open={open}
      modal={false}
      onOpenChange={(next) => !next && onClose()}
      onOpenChangeComplete={(next) => {
        if (!next) onClosed()
      }}
    >
      <DropdownMenuContent anchor={anchor} align="start" side="bottom" className="w-auto max-w-96 min-w-56">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="truncate" title={title}>
            {title}
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          {otherNote && (
            <p className="text-muted-foreground max-w-64 px-2 py-1 text-xs/relaxed">{otherNote}</p>
          )}
          <RowsBehindItems choices={rowsBehind} onRowsBehind={onRowsBehind} />
          {drill && (
            <DropdownMenuItem label={drill.label} onClick={() => onDrill(drill.values)}>
              <ZoomInIcon />
              <ItemText label={drill.label} />
            </DropdownMenuItem>
          )}
          {filterItems.map((item) => {
            const shownValue = displayValue(item.value)
            return (
              <DropdownMenuItem
                key={`filter:${item.filter.id}:${selectOptionKey(item.value)}`}
                label="Filter dashboard"
                title={`Filter dashboard: ${item.filter.label} = ${shownValue}`}
                onClick={() => onFilter(item.filter, item.value)}
              >
                <FilterIcon />
                <ItemText label="Filter dashboard" detail={`${item.filter.label} = ${shownValue}`} />
              </DropdownMenuItem>
            )
          })}
          {copyValue !== null && (
            <DropdownMenuItem label="Copy value" onClick={() => copy(copyValue)}>
              <CopyIcon />
              <ItemText label="Copy value" />
            </DropdownMenuItem>
          )}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
