import { filterSupportsConditions, resolveFilterOptions } from '~/features/dashboard/filters/filter-reading'
import type {
  DashboardFilter,
  ExplorePoint,
  FilterCapabilities,
  FilterOptions,
  SelectItemValue,
  WidgetDef,
} from '~/lib/engine'

export type DrillTarget =
  | { kind: 'table'; table: string }
  | { kind: 'sql'; sql: string }
  | { kind: 'explore'; dashboardId: string; widgetId: string; point?: ExplorePoint }
  | { kind: 'explore-metric'; metricId: string; point?: ExplorePoint }

interface PickedValue {
  column: string
  value: unknown
}

export interface ChartPick {
  x?: PickedValue
  series?: PickedValue
  comparison?: true
  anchor: { x: number; y: number }
  direct?: boolean
}

export const xColumn = (widget: WidgetDef, firstColumn: string | undefined) => widget.x ?? firstColumn

export function effectivePickWidget(widget: WidgetDef, viewAsTable: boolean): WidgetDef {
  return viewAsTable && widget.type !== 'table' ? { ...widget, type: 'table', limit: undefined } : widget
}

export function canDrill(widget: WidgetDef, filters: DashboardFilter[], rowsBehind: boolean) {
  if (widget.type === 'table') return filters.some((filter) => filter.type === 'select')
  return widget.type !== 'kpi' || rowsBehind
}

export function tableCellMatchesFilter(
  column: string,
  value: unknown,
  filters: DashboardFilter[],
  capabilities?: FilterCapabilities,
): boolean {
  const match = filters.find((filter) => filter.type === 'select' && filter.id === column)
  if (!match) return false
  if (value === null || value === undefined) return filterSupportsConditions(capabilities, match.id)
  return true
}

const OTHER_LABEL = 'Other'

export function otherRowNote(widget: WidgetDef, pick: ChartPick): string | null {
  if (widget.limit === undefined || pick.x?.value !== OTHER_LABEL) return null
  return `Other sums the rows past the top ${widget.limit}; there is no single value to filter by or show rows for. Raise limit to see more of them.`
}

function pickedValues(pick: ChartPick) {
  const values: PickedValue[] = []
  if (pick.x) values.push(pick.x)
  if (pick.series) values.push(pick.series)
  return values
}

export const pickTitle = (pick: ChartPick) =>
  pickedValues(pick)
    .map((picked) => displayValue(picked.value))
    .join(' · ')

export function displayValue(value: unknown) {
  if (value === null || value === undefined) return '(none)'
  return String(value)
}

export function labelOf(value: unknown, labels: NonNullable<WidgetDef['columns']>) {
  const text = displayValue(value)
  return labels[text]?.label ?? text
}

export interface FilterAction {
  filter: DashboardFilter
  value: SelectItemValue
}

export type WidgetPickOutcome =
  | { kind: 'filter'; filter: DashboardFilter; value: SelectItemValue }
  | { kind: 'popover'; pick: ChartPick }
  | { kind: 'ignore' }

export function directFilterAction(
  pick: ChartPick,
  widget: WidgetDef,
  resolvedX: string | undefined,
  filters: DashboardFilter[],
  options: FilterOptions | undefined,
  capabilities?: FilterCapabilities,
): FilterAction | null {
  if (otherRowNote(widget, pick) !== null) return null
  return filterActions(pick, widget, resolvedX, filters, options, capabilities)[0] ?? null
}

export function resolveWidgetPick(
  pick: ChartPick,
  direct: boolean,
  widget: WidgetDef,
  resolvedX: string | undefined,
  filters: DashboardFilter[],
  options: FilterOptions | undefined,
  capabilities?: FilterCapabilities,
): WidgetPickOutcome {
  if (!direct) return { kind: 'popover', pick }
  const action = directFilterAction(pick, widget, resolvedX, filters, options, capabilities)
  return action ? { kind: 'filter', ...action } : { kind: 'ignore' }
}

function pickCandidates(
  pick: ChartPick,
  widget: WidgetDef,
  resolvedX: string | undefined,
  filterId: string,
): { picked: PickedValue; byColumn: boolean }[] {
  const candidates: { picked: PickedValue; byColumn: boolean }[] = []
  if (pick.x) {
    const drawnOnX = widget.type !== 'table' && widget.type !== 'scatter'
    const byColumn = pick.x.column === filterId || (drawnOnX && resolvedX === filterId)
    candidates.push({ picked: pick.x, byColumn })
  }
  if (pick.series) candidates.push({ picked: pick.series, byColumn: widget.series === filterId })
  return candidates
}

function dedupeFilterActions(actions: readonly FilterAction[]): FilterAction[] {
  const unique: FilterAction[] = []
  for (const action of actions) {
    if (!unique.some((seen) => seen.filter.id === action.filter.id && seen.value === action.value)) {
      unique.push(action)
    }
  }
  return unique
}

function matchCandidateValue(
  picked: PickedValue,
  byColumn: boolean,
  canMatchNull: boolean,
  allowListed: boolean,
  known: readonly { value: SelectItemValue }[],
): { matched: true; value: SelectItemValue } | { matched: false } {
  const isBlank = picked.value === null || picked.value === undefined
  if (isBlank) return byColumn && canMatchNull ? { matched: true, value: null } : { matched: false }
  const value = String(picked.value)
  if (byColumn) return { matched: true, value }
  return allowListed && known.some((option) => option.value === value)
    ? { matched: true, value }
    : { matched: false }
}

export function filterActions(
  pick: ChartPick,
  widget: WidgetDef,
  resolvedX: string | undefined,
  filters: DashboardFilter[],
  options: FilterOptions | undefined,
  capabilities?: FilterCapabilities,
) {
  const byColumnActions: FilterAction[] = []
  const fallbackActions: FilterAction[] = []
  const allowListed = widget.type !== 'table'
  for (const filter of filters) {
    if (filter.type !== 'select') continue
    const known = resolveFilterOptions(filter, options)?.options ?? []
    const canMatchNull = filterSupportsConditions(capabilities, filter.id)
    for (const { picked, byColumn } of pickCandidates(pick, widget, resolvedX, filter.id)) {
      const result = matchCandidateValue(picked, byColumn, canMatchNull, allowListed, known)
      if (!result.matched) continue
      ;(byColumn ? byColumnActions : fallbackActions).push({ filter, value: result.value })
    }
  }
  return dedupeFilterActions([...byColumnActions, ...fallbackActions])
}
