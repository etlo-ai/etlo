import {
  inheritsWidgetFormat,
  insideBraces,
  liveValueState,
  readLiveValue,
  type LiveValueNoValue,
  type LiveValueReference,
  type LiveValueState,
} from '@etlo/live-value'
import { comparisonName } from '~/features/dashboard/filters/comparison-label'
import { filterReading, type ShownFilter } from '~/features/dashboard/filters/filter-reading'
import { dateLabel } from '~/features/dashboard/filters/grain'
import { kpiChange, type KpiChange } from '~/features/dashboard/widgets/kpi'
import { labelStyle, printStyle, type PrintStyle } from '~/features/dashboard/widgets/print-style'
import type { BlockDef, DashboardFilter, WidgetData, WidgetDef } from '~/lib/engine'
import { formatMoment, formatValue } from '~/lib/format'

export interface LiveValueDashboard {
  blocks: readonly BlockDef[]
  results: readonly WidgetData[]
  currency: string | undefined
  filters: readonly ShownFilter[]
  slowReload: boolean
}

export type LiveValueReading =
  | { state: 'value'; text: string; widget: WidgetDef }
  | { state: 'change'; change: KpiChange; widget: WidgetDef }
  | { state: 'filter-value'; text: string; filter: DashboardFilter }
  | { state: 'no-value'; noValue: LiveValueNoValue; widget: WidgetDef }
  | { state: 'broken'; missing: string }

export type LiveValueShown =
  | { look: 'value' | 'no-value' | 'broken'; text: string; hover: string; spoken: string }
  | { look: 'change'; text: string; hover: string; spoken: string; change: KpiChange }

export type LiveValueTarget =
  | { kind: 'widget'; id: string }
  | { kind: 'filter'; id: string }
  | { kind: 'none' }

export type LiveValueClick =
  | { kind: 'go-to'; target: Exclude<LiveValueTarget, { kind: 'none' }> }
  | { kind: 'to-text' }

export type LiveValueLook = LiveValueShown['look']

const NO_VALUE = '—'
const KPI_LABELLED_COLUMNS = new Set(['previous', 'goal'])

const isWidget = (block: BlockDef): block is WidgetDef => block.type !== 'text'

function columnPrint(widget: WidgetDef, run: WidgetData, column: string): PrintStyle {
  const style = printStyle(widget, column, { inherit: inheritsWidgetFormat(widget, run, column) })
  return widget.type === 'kpi' && KPI_LABELLED_COLUMNS.has(column) ? labelStyle(style) : style
}

type ShownFilterOf = DashboardFilter & { shown: ShownFilter }

function reading(
  state: LiveValueState<WidgetDef, WidgetData, ShownFilterOf>,
  currency: string | undefined,
): LiveValueReading {
  switch (state.state) {
    case 'cell': {
      const { widget, run, column, value } = state
      const style = columnPrint(widget, run, column)
      const text =
        dateLabel(value) ?? formatValue(value, { ...style, currency, compact: style.compact ?? false })
      return { state: 'value', text, widget }
    }
    case 'change': {
      const { widget } = state
      const { format } = columnPrint(widget, state.run, 'value')
      const change = kpiChange(state.value, state.previous, { format, lowerIsBetter: widget.lowerIsBetter })
      if (change === null) return { state: 'no-value', noValue: { reason: 'earlier-zero' }, widget }
      return { state: 'change', change, widget }
    }
    case 'comparison': {
      const name = comparisonName(state.comparison, { short: true })
      if (name === null) {
        return { state: 'no-value', noValue: { reason: 'all-time', of: 'comparison' }, widget: state.widget }
      }
      return { state: 'value', text: name, widget: state.widget }
    }
    case 'filter':
      return { state: 'filter-value', text: filterReading(state.filter.shown).text, filter: state.filter }
    case 'no-value': {
      const { state: _state, widget, ...noValue } = state
      return { state: 'no-value', noValue, widget }
    }
    case 'broken':
      return { state: 'broken', missing: state.missing }
  }
}

function resolveLiveValue(reference: LiveValueReference, dashboard: LiveValueDashboard): LiveValueReading {
  const subject = {
    widgets: dashboard.blocks.filter(isWidget),
    results: dashboard.results,
    filters: dashboard.filters.map((shown) => ({ ...shown.filter, shown })),
  }
  return reading(liveValueState(reference, subject), dashboard.currency)
}

function noValueHover(widget: WidgetDef, noValue: LiveValueNoValue) {
  switch (noValue.reason) {
    case 'query-failed':
      return `${widget.title} couldn't run: ${noValue.error}`
    case 'no-rows':
      return `${widget.title} returned no rows`
    case 'empty':
      return `${widget.title} has no value in the column ${noValue.column} of its ${noValue.row} row`
    case 'not-run':
      return `${widget.title} hasn't run yet`
    case 'earlier-zero':
      return `${widget.title} has no change to show: its earlier value is zero`
    case 'all-time':
      return noValue.of === 'change'
        ? `${widget.title} has no change to show: under all time there is no earlier period`
        : `${widget.title} compares with no period: under all time there is no earlier period`
  }
}

function sourceHover(widget: WidgetDef, dashboard: LiveValueDashboard, nowMs: number) {
  const computedAt = dashboard.results.find((r) => r.id === widget.id)?.computedAt ?? null
  if (computedAt === null) return widget.title
  return `${widget.title} · as of ${formatMoment(Date.parse(computedAt), nowMs)}`
}

function shownText(source: string, reading: LiveValueReading) {
  switch (reading.state) {
    case 'value':
    case 'filter-value':
      return reading.text
    case 'change':
      return reading.change.text
    case 'no-value':
      return NO_VALUE
    case 'broken':
      return insideBraces(source)
  }
}

export const liveValueText = (source: string, dashboard: LiveValueDashboard) =>
  shownText(source, resolveLiveValue(readLiveValue(source), dashboard))

function liveValueShown(
  source: string,
  reading: LiveValueReading,
  dashboard: LiveValueDashboard,
  nowMs: number,
): LiveValueShown {
  switch (reading.state) {
    case 'value':
      return {
        look: 'value',
        text: reading.text,
        hover: sourceHover(reading.widget, dashboard, nowMs),
        spoken: `${reading.text}, from ${reading.widget.title}`,
      }
    case 'change':
      return {
        look: 'change',
        text: reading.change.text,
        hover: sourceHover(reading.widget, dashboard, nowMs),
        spoken: `${reading.change.text}, from ${reading.widget.title}`,
        change: reading.change,
      }
    case 'filter-value':
      return {
        look: 'value',
        text: reading.text,
        hover: reading.filter.label,
        spoken: `${reading.text}, from ${reading.filter.label}`,
      }
    case 'no-value': {
      const hover = noValueHover(reading.widget, reading.noValue)
      return { look: 'no-value', text: NO_VALUE, hover, spoken: `No value: ${hover}` }
    }
    case 'broken': {
      const text = insideBraces(source)
      return {
        look: 'broken',
        text,
        hover: reading.missing,
        spoken: `Broken value ${text}: ${reading.missing}`,
      }
    }
  }
}

export const showLiveValue = (source: string, dashboard: LiveValueDashboard, nowMs: number) =>
  liveValueShown(source, resolveLiveValue(readLiveValue(source), dashboard), dashboard, nowMs)

export function liveValueTarget(
  reference: LiveValueReference,
  dashboard: LiveValueDashboard,
): LiveValueTarget {
  switch (reference.kind) {
    case 'malformed':
      return { kind: 'none' }
    case 'filter':
      return dashboard.filters.some((shown) => shown.filter.id === reference.filter)
        ? { kind: 'filter', id: reference.filter }
        : { kind: 'none' }
    case 'column':
    case 'change':
    case 'comparison':
      return dashboard.blocks.some((block) => isWidget(block) && block.id === reference.widget)
        ? { kind: 'widget', id: reference.widget }
        : { kind: 'none' }
  }
}

export function liveValueClick(target: LiveValueTarget, { editing }: { editing: boolean }): LiveValueClick {
  if (editing || target.kind === 'none') return { kind: 'to-text' }
  return { kind: 'go-to', target }
}

export const dimsOnSlowReload = (result: WidgetData | undefined) => (result?.filters.length ?? 0) > 0

export function liveValueDims(target: LiveValueTarget, dashboard: LiveValueDashboard) {
  if (!dashboard.slowReload || target.kind !== 'widget') return false
  return dimsOnSlowReload(dashboard.results.find((r) => r.id === target.id))
}
