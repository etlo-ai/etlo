import { comparisonLabel } from '@etlo/calendar'
import { grainLabel } from '~/features/dashboard/filters/grain'
import {
  comparisonBucketLabel,
  INTERNAL_OVERLAY_KEYS,
  type TooltipOverlayContext,
} from '~/features/dashboard/widgets/chart-overlay'
import type { AxisSide, SeriesMark } from '~/features/dashboard/widgets/chart-series'
import type { Stacking } from '~/features/dashboard/widgets/dense-bars'
import type { KpiTone } from '~/features/dashboard/widgets/kpi'
import type { PrintStyle } from '~/features/dashboard/widgets/print-style'
import type { Grain } from '~/lib/engine'
import { formatPoints, formatValue } from '~/lib/format'

interface PieTooltipSeriesItem {
  key: string
  label: string
  color: string
  print: PrintStyle
}

export interface TooltipSeriesItem extends PieTooltipSeriesItem {
  axis: AxisSide
  mark: SeriesMark
}

interface TooltipEntry {
  key: string
  value: unknown
  color?: string
}

interface TooltipRow {
  key: string
  label: string
  color: string
  valueText: string
  shareText: string | null
}

interface TooltipTotal {
  label: string
  valueText: string
}

export interface TooltipComparison {
  label: string
  valueText: string
  deltaText: string | null
  deltaPercentText: string | null
  deltaTone: KpiTone
  deltaDirection: 1 | -1 | 0
  paceTail: boolean
}

interface TooltipRaw {
  label: string
  valueText: string
}

export interface ChartTooltipModel {
  header: string | null
  headerNote: string | null
  rows: TooltipRow[]
  total: TooltipTotal | null
  comparison: TooltipComparison | null
  raw: TooltipRaw | null
}

interface TooltipTimeContext {
  rows: readonly Record<string, unknown>[]
  xKey: string
  rowIndex: number
  grain: Grain
}

export interface SeriesTooltipInput {
  entries: readonly TooltipEntry[]
  series: readonly TooltipSeriesItem[]
  header: string | null
  stacking: Stacking
  currency?: string
  timeContext: TooltipTimeContext | null
  overlay?: TooltipOverlayContext
}

export interface PieTooltipInput {
  entry: TooltipEntry
  series: PieTooltipSeriesItem
  total: number
  currency?: string
}

interface StackGroup {
  entries: TooltipEntry[]
  sum: number
  numericCount: number
  hasNegative: boolean
  print: PrintStyle
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function sortEntriesDescending(entries: readonly TooltipEntry[]): TooltipEntry[] {
  if (entries.length <= 1) return [...entries]
  return [...entries].sort((a, b) => {
    const left = finiteNumber(a.value)
    const right = finiteNumber(b.value)
    if (left === null && right === null) return 0
    if (left === null) return 1
    if (right === null) return -1
    return right - left
  })
}

function stackGroupKey(item: TooltipSeriesItem | undefined): string | null {
  if (!item || (item.mark !== 'bar' && item.mark !== 'area')) return null
  return `${item.axis}:${item.mark}`
}

function stackGroupPrints(series: readonly TooltipSeriesItem[]): Map<string, PrintStyle> {
  const prints = new Map<string, PrintStyle>()
  for (const item of series) {
    const groupKey = stackGroupKey(item)
    if (groupKey !== null && !prints.has(groupKey)) prints.set(groupKey, item.print)
  }
  return prints
}

function addEntryToGroup(group: StackGroup, entry: TooltipEntry): void {
  group.entries.push(entry)
  const numeric = finiteNumber(entry.value)
  if (numeric === null) return
  group.sum += numeric
  group.numericCount += 1
  if (numeric < 0) group.hasNegative = true
}

function buildStackGroups(
  entries: readonly TooltipEntry[],
  series: readonly TooltipSeriesItem[],
  byKey: ReadonlyMap<string, TooltipSeriesItem>,
): Map<string, StackGroup> {
  const prints = stackGroupPrints(series)
  const groups = new Map<string, StackGroup>()
  for (const entry of entries) {
    const item = byKey.get(entry.key)
    const groupKey = stackGroupKey(item)
    if (groupKey === null || !item) continue
    let group = groups.get(groupKey)
    if (!group) {
      group = {
        entries: [],
        sum: 0,
        numericCount: 0,
        hasNegative: false,
        print: prints.get(groupKey) ?? item.print,
      }
      groups.set(groupKey, group)
    }
    addEntryToGroup(group, entry)
  }
  return groups
}

function compactPreviousLabel(previousX: unknown, currentX: unknown, grain: Grain): string {
  const prev = grainLabel(previousX, grain)
  if (grain !== 'month' && grain !== 'quarter') return prev
  const curr = grainLabel(currentX, grain)
  const prevSpace = prev.lastIndexOf(' ')
  const currSpace = curr.lastIndexOf(' ')
  if (prevSpace > 0 && currSpace > 0 && prev.slice(prevSpace) === curr.slice(currSpace)) {
    return prev.slice(0, prevSpace)
  }
  return prev
}

function findPreviousNumeric(
  rows: readonly Record<string, unknown>[],
  rowIndex: number,
  seriesKey: string,
): { index: number; value: number } | null {
  for (let i = rowIndex - 1; i >= 0; i -= 1) {
    const value = finiteNumber(rows[i]?.[seriesKey])
    if (value !== null) return { index: i, value }
  }
  return null
}

function formatRelativeDelta(current: number, previous: number, prevLabel: string): string {
  const relative = (current - previous) / Math.abs(previous)
  const sign = relative > 0 ? '+' : ''
  return `${sign}${formatValue(relative, { format: 'percent' })} vs ${prevLabel}`
}

function singleSeriesCurrent(
  series: readonly TooltipSeriesItem[],
  entries: readonly TooltipEntry[],
): { key: string; value: number } | null {
  const first = series[0]
  if (!first || series.length !== 1 || entries.length !== 1) return null
  const value = finiteNumber(entries[0]?.value)
  if (value === null) return null
  return { key: first.key, value }
}

function previousBucketDelta(
  timeContext: TooltipTimeContext | null,
  series: readonly TooltipSeriesItem[],
  entries: readonly TooltipEntry[],
  stacking: Stacking,
): string | null {
  if (timeContext === null || stacking !== 'none' || timeContext.rowIndex <= 0) return null
  const current = singleSeriesCurrent(series, entries)
  if (current === null) return null
  const previous = findPreviousNumeric(timeContext.rows, timeContext.rowIndex, current.key)
  if (previous === null || previous.value === 0) return null
  const prevRow = timeContext.rows[previous.index]
  const currRow = timeContext.rows[timeContext.rowIndex]
  if (!prevRow || !currRow) return null
  const prevLabel = compactPreviousLabel(
    prevRow[timeContext.xKey],
    currRow[timeContext.xKey],
    timeContext.grain,
  )
  return formatRelativeDelta(current.value, previous.value, prevLabel)
}

function formatRowValue(
  value: unknown,
  print: PrintStyle | undefined,
  stacking: Stacking,
  group: StackGroup | undefined,
  currency: string | undefined,
): string {
  if (stacking !== 'percent' || group === undefined) return formatValue(value, { ...print, currency })
  const numeric = finiteNumber(value)
  if (numeric === null) return formatValue(value, { ...print, currency })
  if (group.sum === 0) return formatValue(0, { format: 'percent' })
  return formatValue(numeric / group.sum, { format: 'percent' })
}

function formatShareText(value: unknown, stacking: Stacking, group: StackGroup | undefined): string | null {
  if (
    stacking !== 'stacked' ||
    group === undefined ||
    group.entries.length <= 1 ||
    group.hasNegative ||
    group.sum <= 0
  ) {
    return null
  }
  const numeric = finiteNumber(value)
  if (numeric === null) return null
  return formatValue(numeric / group.sum, { format: 'percent' })
}

function buildStackTotal(
  groups: ReadonlyMap<string, StackGroup>,
  stacking: Stacking,
  currency: string | undefined,
): TooltipTotal | null {
  if (stacking !== 'stacked') return null
  const stackedGroups = [...groups.values()].filter(
    (group) => group.entries.length > 1 && group.numericCount > 0,
  )
  if (stackedGroups.length !== 1) return null
  const [group] = stackedGroups
  if (!group) return null
  return {
    label: 'Total',
    valueText: formatValue(group.sum, { ...group.print, currency }),
  }
}

function signedAbsoluteDelta(delta: number, print: PrintStyle, currency: string | undefined): string {
  if (print.format === 'percent') return formatPoints(delta)
  const sign = delta > 0 ? '+' : delta < 0 ? '-' : ''
  return `${sign}${formatValue(Math.abs(delta), { ...print, currency })}`
}

function deltaToneOf(delta: number | null, lowerIsBetter: boolean): KpiTone {
  if (delta === null || delta === 0) return 'flat'
  return delta > 0 !== lowerIsBetter ? 'good' : 'bad'
}

function comparisonDateLabel(overlay: TooltipOverlayContext, grain: Grain | null): string {
  const point = overlay.comparisonPoint
  if (point?.comparisonBucket && grain !== null) {
    return comparisonBucketLabel(point.comparisonBucket, point.bucket, grain)
  }
  return comparisonLabel(overlay.comparisonKind ?? 'previous')
}

function signedPercentDelta(deltaPercent: number | null, format: PrintStyle['format']): string | null {
  if (format === 'percent' || deltaPercent === null) return null
  return `${deltaPercent > 0 ? '+' : ''}${formatValue(deltaPercent, { format: 'percent' })}`
}

function buildTooltipComparison(
  overlay: TooltipOverlayContext | undefined,
  primary: TooltipSeriesItem | undefined,
  grain: Grain | null,
  currency: string | undefined,
): TooltipComparison | null {
  const point = overlay?.comparisonPoint
  if (!overlay || !point || !primary) return null
  const label = comparisonDateLabel(overlay, grain)
  const valueText = formatValue(point.comparisonValue, { ...primary.print, currency })
  if (point.paceTail || point.delta === null) {
    return {
      label,
      valueText,
      deltaText: null,
      deltaPercentText: null,
      deltaTone: 'flat',
      deltaDirection: 0,
      paceTail: point.paceTail,
    }
  }
  return {
    label,
    valueText,
    deltaText: signedAbsoluteDelta(point.delta, primary.print, currency),
    deltaPercentText: signedPercentDelta(point.deltaPercent, primary.print.format),
    deltaTone: deltaToneOf(point.delta, Boolean(overlay.lowerIsBetter)),
    deltaDirection: point.delta > 0 ? 1 : point.delta < 0 ? -1 : 0,
    paceTail: false,
  }
}

function buildTooltipRaw(
  overlay: TooltipOverlayContext | undefined,
  primary: TooltipSeriesItem | undefined,
  currency: string | undefined,
): TooltipRaw | null {
  if (overlay?.calculation?.kind !== 'rolling' || !overlay.rawPoint || !primary) return null
  return {
    label: 'Raw',
    valueText: formatValue(overlay.rawPoint.value, { ...primary.print, currency }),
  }
}

function visibleTooltipEntries(
  entries: readonly TooltipEntry[],
  series: readonly TooltipSeriesItem[],
  overlay: TooltipOverlayContext | undefined,
): TooltipEntry[] {
  const filtered = entries.filter((entry) => !INTERNAL_OVERLAY_KEYS.has(entry.key))
  if (filtered.length > 0 || !overlay?.comparisonPoint) return filtered
  const primary = series[0]
  return primary ? [{ key: primary.key, value: null, color: primary.color }] : []
}

export function buildSeriesTooltip({
  entries,
  series,
  header,
  stacking,
  currency,
  timeContext,
  overlay,
}: SeriesTooltipInput): ChartTooltipModel {
  const byKey = new Map(series.map((item) => [item.key, item]))
  const visibleEntries = visibleTooltipEntries(entries, series, overlay)
  const sorted = sortEntriesDescending(visibleEntries)
  const groups = buildStackGroups(sorted, series, byKey)
  const rows: TooltipRow[] = sorted.map((entry) => {
    const item = byKey.get(entry.key)
    const groupKey = stackGroupKey(item)
    const group = groupKey !== null ? groups.get(groupKey) : undefined
    return {
      key: entry.key,
      label: item?.label ?? entry.key,
      color: entry.color ?? item?.color ?? 'var(--foreground)',
      valueText: formatRowValue(entry.value, item?.print, stacking, group, currency),
      shareText: formatShareText(entry.value, stacking, group),
    }
  })
  const total = buildStackTotal(groups, stacking, currency)
  const comparison = buildTooltipComparison(overlay, series[0], timeContext?.grain ?? null, currency)
  const raw = buildTooltipRaw(overlay, series[0], currency)
  const headerNote = comparison !== null ? null : previousBucketDelta(timeContext, series, sorted, stacking)
  return { header, headerNote, rows, total, comparison, raw }
}

export function buildPieTooltip({ entry, series, total, currency }: PieTooltipInput): ChartTooltipModel {
  const numeric = finiteNumber(entry.value)
  const showShare = series.print.format !== 'percent' && numeric !== null && numeric >= 0 && total > 0
  return {
    header: null,
    headerNote: null,
    rows: [
      {
        key: series.key,
        label: series.label,
        color: entry.color ?? series.color,
        valueText: formatValue(entry.value, { ...series.print, currency }),
        shareText: showShare ? formatValue(numeric / total, { format: 'percent' }) : null,
      },
    ],
    total: null,
    comparison: null,
    raw: null,
  }
}
