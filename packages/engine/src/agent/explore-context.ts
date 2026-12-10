import { comparisonLabel, GRAIN_UNIT, type Grain } from '@etlo/calendar'
import type { ExploreCalculation, ExploreComparison } from '../dashboards/explore-availability.ts'
import type { ExploreView } from '../dashboards/explore-view.ts'
import type { FilterValues } from '../dashboards/filters.ts'
import type { ExploreNarrowing, NarrowingValue } from '../dashboards/rows-behind/index.ts'
import type { WidgetDef, WidgetType } from '../shared/types.ts'

export interface ExploreViewContext extends ExploreView {
  widget?: WidgetDef
}

export interface ExploreViewSnapshot {
  widget: { id: string; title: string | null }
  filterValues: FilterValues
  grain: Grain | null
  breakdown: string | null
  narrowings: ExploreNarrowing[]
  chartType: WidgetType | null
  comparison: ExploreComparison | null
  calculation: ExploreCalculation | null
  paceTarget: number | null
  point: ClickedPoint | null
}

interface ClickedPoint {
  x?: NarrowingValue
  series?: NarrowingValue
  comparison: boolean
  value?: NarrowingValue
  comparisonValue?: NarrowingValue
  comparisonBucket?: string
}

function snapshotAnalysis(view: ExploreViewContext) {
  return {
    comparison: view.comparison ?? null,
    calculation: view.calculation ?? null,
    paceTarget: view.paceTarget ?? null,
  }
}

export function exploreViewSnapshot(view: ExploreViewContext): ExploreViewSnapshot {
  return {
    widget: { id: view.widgetId, title: view.widget?.title ?? null },
    filterValues: view.filters ?? {},
    grain: view.grain ?? null,
    breakdown: breakdownInEffect(view),
    narrowings: view.narrowings ?? [],
    chartType: view.chartType ?? view.widget?.type ?? null,
    ...snapshotAnalysis(view),
    point: view.point ? { ...view.point, comparison: view.point.comparison === true } : null,
  }
}

function breakdownInEffect({ breakdown, widget }: ExploreViewContext) {
  if (breakdown !== undefined) return breakdown
  return widget?.breakdown ?? null
}

export function exploreViewLines(dashboardId: string, view: ExploreViewSnapshot): string[] {
  const title = view.widget.title === null ? '' : ` ("${view.widget.title}")`
  return [
    `The user was looking at the widget "${view.widget.id}"${title} of the dashboard "${dashboardId}" in the explore view; get_dashboard reads its sql and rows.`,
    Object.keys(view.filterValues).length > 0
      ? `The filter values there (the others at their defaults): ${JSON.stringify(view.filterValues)}`
      : 'Every filter there was at its default.',
    cutLine(view),
    ...narrowingLines(view.narrowings),
    view.point
      ? pointLine(view.point)
      : 'No point was clicked: the message is about the widget as it was cut.',
  ]
}

function comparisonSegment(comparison: ExploreComparison | null, paceTarget: number | null): string[] {
  if (comparison === null) return []
  const label = comparisonLabel(comparison).toLowerCase()
  const pace = paceTarget !== null ? ` (pace target: ${paceTarget})` : ''
  return [`Comparison: ${label}${pace}.`]
}

function calculationSegment(calculation: ExploreCalculation | null, grain: Grain | null): string[] {
  if (calculation === null) return []
  if (calculation.kind === 'cumulative') return ['Calculation: cumulative.']
  const windowLabel =
    grain === null ? `${calculation.window}-bucket` : `${calculation.window}${GRAIN_UNIT[grain]}`
  return [`Calculation: ${windowLabel} rolling average.`]
}

function cutLine(view: ExploreViewSnapshot) {
  const grain = view.grain === null ? [] : [`Grain: ${view.grain}.`]
  const breakdown = view.breakdown === null ? 'No breakdown.' : `Breakdown: ${view.breakdown}.`
  const chartType = view.chartType === null ? [] : [`Chart type: ${view.chartType}.`]
  return [
    ...grain,
    breakdown,
    ...chartType,
    ...comparisonSegment(view.comparison ?? null, view.paceTarget ?? null),
    ...calculationSegment(view.calculation ?? null, view.grain),
  ].join(' ')
}

function narrowingLines(narrowings: ExploreNarrowing[]) {
  if (narrowings.length === 0) return []
  const kept = narrowings.map(({ column, value }) => valueOf(column, value))
  return [`Narrowed to the widget rows where ${kept.join(', ')}.`]
}

function comparisonPointNote(point: ClickedPoint): string {
  if (point.comparison) {
    return point.comparisonBucket ? ` (comparison bucket ${JSON.stringify(point.comparisonBucket)})` : ''
  }
  return ''
}

function pairedComparisonNote(point: ClickedPoint): string {
  if (point.comparison || point.comparisonValue === undefined) return ''
  const at = point.comparisonBucket ? ` at ${JSON.stringify(point.comparisonBucket)}` : ''
  return ` (comparison: ${JSON.stringify(point.comparisonValue)}${at})`
}

function pointLine(point: ClickedPoint) {
  const parts = [
    point.x === undefined ? undefined : valueOf('x', point.x),
    point.series === undefined ? undefined : valueOf('series', point.series),
  ].filter((part) => part !== undefined)
  const which = point.comparison ? 'comparison value' : 'value'
  const at = parts.length > 0 ? ` at ${parts.join(', ')}` : ''
  const amount = point.value === undefined ? '' : `: ${JSON.stringify(point.value)}`
  return `The clicked point is the ${which}${at}${comparisonPointNote(point)}${amount}${pairedComparisonNote(point)}.`
}

function valueOf(name: string, value: NarrowingValue) {
  return value === null ? `${name} is null` : `${name} = ${JSON.stringify(value)}`
}
