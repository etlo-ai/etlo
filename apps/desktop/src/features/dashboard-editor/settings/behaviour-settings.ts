import { asArray } from '~/features/dashboard/widgets/chart-series'
import { inferGrain } from '~/features/dashboard/filters/grain'
import type { DashboardFilter, IgnoresFilters, WidgetData, WidgetDef, WidgetType } from '~/lib/engine'

export function widgetReadableFilters(
  widget: Pick<WidgetDef, 'ignoresFilters'>,
  data: Pick<WidgetData, 'filters'> | undefined,
  filters: readonly DashboardFilter[],
): DashboardFilter[] {
  const read = new Set(data?.filters ?? [])
  if (Array.isArray(widget.ignoresFilters)) {
    for (const id of widget.ignoresFilters) read.add(id)
  }
  return filters.filter((filter) => read.has(filter.id))
}

export function toggleIgnoredFilter(
  current: IgnoresFilters | undefined,
  filterId: string,
  ignore: boolean,
): IgnoresFilters | undefined {
  const list = Array.isArray(current) ? current : []
  if (ignore) return list.includes(filterId) ? list : [...list, filterId]
  const next = list.filter((id) => id !== filterId)
  return next.length > 0 ? next : undefined
}

export function offersTopRows(widget: WidgetDef, data: Pick<WidgetData, 'result'> | undefined) {
  if (widget.type !== 'bar' && widget.type !== 'pie') return false
  return widget.limit !== undefined || periodOf(widget, data?.result ?? null) === null
}

function periodOf(widget: WidgetDef, result: WidgetData['result']) {
  const x = widget.x ?? result?.columns[0]?.name
  if (!result || x === undefined) return null
  return inferGrain(result.rows.map((row) => row[x]))
}

export function topRowsProblem(widget: WidgetDef): string | null {
  if (widget.limit !== undefined) return null
  if (widget.series) return 'Top rows ranks whole bars; set Split by to None in Data to use it'
  if (asArray(widget.y).length !== 1) return 'Top rows ranks by one value; keep one in Data'
  if (!widget.x) return 'Top rows needs an X axis to label Other; pick one in Data'
  return null
}

export function parseLimit(text: string): number | undefined | null {
  if (text.trim() === '') return undefined
  const limit = Number(text)
  return Number.isInteger(limit) && limit >= 1 ? limit : null
}

const PERIOD_TYPES = new Set<WidgetType>(['bar', 'line', 'area'])

export function offersCompletePeriods(
  widget: WidgetDef,
  data: Pick<WidgetData, 'grain' | 'result'> | undefined,
): boolean {
  if (!PERIOD_TYPES.has(widget.type)) return false
  if (widget.completePeriodsOnly || data?.grain) return true
  return periodOf(widget, data?.result ?? null) !== null
}

export function completePeriodsProblem(
  widget: WidgetDef,
  data: Pick<WidgetData, 'grain' | 'result'> | undefined,
): string | null {
  if (widget.completePeriodsOnly || !data || data.grain !== null) return null
  const period = periodOf(widget, data.result) ?? 'period'
  return (
    `This query makes its own ${period}s rather than taking them from a grain filter, so the running ${period} ` +
    'is drawn hatched instead. To hide it, ask the agent to group by a grain filter.'
  )
}
