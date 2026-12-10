import { asArray, effectiveSeries, resolveColor, type Result } from './chart-series'
import { resolvedWidget } from './resolved-widget'
import type { DashboardDef, WidgetData, WidgetDef } from '~/lib/engine'

export interface DashboardColors {
  synced: ReadonlyMap<string, string>
  pinned: ReadonlyMap<string, string>
}

const CHART_TOKEN = /^chart-([1-5])$/
const PALETTE_SLOTS = 5

export function distinctSeriesValues(
  result: Result | null | undefined,
  column: string | undefined,
): string[] {
  if (!result || !column) return []
  const seen = new Set<string>()
  const values: string[] = []
  for (const row of result.rows) {
    const key = String(row[column] ?? '(none)')
    if (seen.has(key)) continue
    seen.add(key)
    values.push(key)
  }
  return values
}

function wideYColumns(widget: WidgetDef, result: Result | null | undefined): string[] {
  const named = asArray(widget.y)
  if (named.length > 0) return named
  if (!result) return []
  const x = widget.x ?? result.columns[0]?.name ?? ''
  return result.columns.filter((c) => c.name !== x && c.name !== widget.series).map((c) => c.name)
}

function cartesianColorKeys(widget: WidgetDef, result: Result | null | undefined, breakdown: string | null) {
  const series = effectiveSeries(widget, breakdown)
  return series ? distinctSeriesValues(result, series) : wideYColumns(widget, result)
}

function pieColorKeys(widget: WidgetDef, result: Result | null | undefined) {
  return distinctSeriesValues(result, widget.x ?? result?.columns[0]?.name)
}

function scatterColorKeys(widget: WidgetDef, result: Result | null | undefined, breakdown: string | null) {
  const series = effectiveSeries(widget, breakdown)
  return series ? distinctSeriesValues(result, series) : asArray(widget.y)
}

function widgetColorKeys(widget: WidgetDef, data: WidgetData | undefined): string[] {
  const result = data?.result
  const breakdown = data?.breakdown ?? null
  switch (widget.type) {
    case 'bar':
    case 'line':
    case 'area':
      return cartesianColorKeys(widget, result, breakdown)
    case 'pie':
      return pieColorKeys(widget, result)
    case 'scatter':
      return scatterColorKeys(widget, result, breakdown)
    case 'kpi':
    case 'table':
    case 'pivot':
    case 'funnel':
    case 'waterfall':
    case 'cohort':
      return []
  }
}

function pinnedChartSlots(pinned: ReadonlyMap<string, string>): Set<number> {
  const taken = new Set<number>()
  for (const token of pinned.values()) {
    const match = CHART_TOKEN.exec(token)
    if (match) taken.add(Number(match[1]) - 1)
  }
  return taken
}

function slotColorToken(slot: number): string {
  return slot < PALETTE_SLOTS ? `chart-${slot + 1}` : resolveColor(undefined, slot)
}

export function dashboardColors(
  dashboard: DashboardDef,
  resultsById: ReadonlyMap<string, WidgetData>,
): DashboardColors | undefined {
  const pinnedEntries = Object.entries(dashboard.seriesColors ?? {})
  if (!dashboard.syncColors && pinnedEntries.length === 0) return undefined

  const pinned = new Map<string, string>(pinnedEntries)
  if (!dashboard.syncColors) return { synced: pinned, pinned }

  const synced = new Map<string, string>(pinned)
  const taken = pinnedChartSlots(pinned)
  let nextSlot = 0

  function assignNext(): string {
    while (nextSlot < PALETTE_SLOTS && taken.has(nextSlot)) nextSlot += 1
    const token = slotColorToken(nextSlot)
    nextSlot += 1
    return token
  }

  for (const block of dashboard.blocks) {
    if (block.type === 'text') continue
    const data = resultsById.get(block.id)
    const resolved = resolvedWidget(block, data)
    for (const key of widgetColorKeys(resolved, data)) {
      if (!synced.has(key)) synced.set(key, assignNext())
    }
  }

  return { synced, pinned }
}
