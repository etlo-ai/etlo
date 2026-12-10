import type { DashboardFilter, IgnoresFilters, WidgetType } from '~/lib/engine'

export type ExploreControl = 'grain' | 'breakdown' | 'rows' | 'filters'

export interface MissingControl {
  control: ExploreControl
  line: string
  addable: boolean
}

interface Declared {
  type: WidgetType
  grainFilter: string | null
  ignoresFilters: IgnoresFilters
  filters?: readonly DashboardFilter[]
  breakdowns: readonly unknown[]
  hasRows: boolean
}

function ignoredFiltersOf(declared: Declared): DashboardFilter[] {
  if (!Array.isArray(declared.ignoresFilters) || !declared.filters) return []
  return declared.ignoresFilters
    .map((id) => declared.filters?.find((filter) => filter.id === id))
    .filter((filter): filter is DashboardFilter => filter !== undefined)
}

function joinLabels(labels: readonly string[]): string {
  if (labels.length <= 1) return labels[0] ?? ''
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`
  return `${labels.slice(0, -1).join(', ')}, and ${labels.at(-1)}`
}

function missingGrain(declared: Declared, ignored: readonly DashboardFilter[]): MissingControl[] {
  if (declared.ignoresFilters === true) {
    const line = "This widget ignores the dashboard's filters, its grain included."
    return [{ control: 'grain', line, addable: false }]
  }
  if (declared.grainFilter !== null) return []
  const ignoredGrain = ignored.find((filter) => filter.type === 'grain')
  if (ignoredGrain) {
    return [
      {
        control: 'grain',
        line: `${ignoredGrain.label} is fixed to its default on this widget.`,
        addable: false,
      },
    ]
  }
  return [{ control: 'grain', line: "This widget's query doesn't offer a grain.", addable: true }]
}

function missingFixedFilters(ignored: readonly DashboardFilter[]): MissingControl[] {
  const nonGrain = ignored.filter((filter) => filter.type !== 'grain')
  if (nonGrain.length === 0) return []
  const labels = nonGrain.map((filter) => filter.label)
  const line =
    labels.length === 1
      ? `${labels[0]} is fixed to its default on this widget.`
      : `${joinLabels(labels)} are fixed to their defaults on this widget.`
  return [{ control: 'filters', line, addable: false }]
}

export function missingControls(declared: Declared): MissingControl[] {
  const ignored = ignoredFiltersOf(declared)
  const missing = [...missingGrain(declared, ignored), ...missingFixedFilters(ignored)]
  if (declared.type === 'table') return missing
  if (declared.breakdowns.length === 0) {
    const line = "This widget's query doesn't offer a breakdown."
    missing.push({ control: 'breakdown', line, addable: true })
  }
  if (!declared.hasRows) {
    missing.push({
      control: 'rows',
      line: "This widget doesn't state its rows, so a point has no rows behind and no value can be kept.",
      addable: true,
    })
  }
  return missing
}

export function requestToAdd(control: ExploreControl, widgetTitle: string): string {
  const widget = `"${widgetTitle}"`
  switch (control) {
    case 'grain':
      return `Make ${widget} offer a grain in the explore view, so a reader can change how it is bucketed.`
    case 'breakdown':
      return `Make ${widget} offer a breakdown in the explore view: list the columns a reader may split it by.`
    case 'rows':
      return `Make ${widget} state its rows, so a point has rows behind it and a value can be kept in the explore view.`
    case 'filters':
      return `Let ${widget} respond to the dashboard filters in the explore view.`
  }
}
