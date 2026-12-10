import { comparisonLabel, type Day } from '@etlo/calendar'
import { grainLabel } from '~/features/dashboard/filters/grain'
import type { Series } from '~/features/dashboard/widgets/chart-series'
import { px } from '~/features/dashboard/widgets/dense-chart-geometry'
import type { LinePoint } from '~/features/dashboard/widgets/dense-lines'
import type {
  ExploreAlignedPoint,
  ExploreCalculation,
  ExploreComparison,
  ExploreComparisonData,
  ExploreRawPoint,
  Grain,
} from '~/lib/engine'

export const COMPARISON_KEY = '__cmp'
export const RAW_KEY = '__raw'

export const INTERNAL_OVERLAY_KEYS: ReadonlySet<string> = new Set([COMPARISON_KEY, RAW_KEY])

export interface ChartOverlay {
  comparison: ExploreComparisonData | null
  calculation: ExploreCalculation | null
  rawSeries: ExploreRawPoint[] | null
  showRawBehind: boolean
}

export interface PreparedOverlay {
  active: boolean
  hasComparison: boolean
  hasRaw: boolean
  hasPaceFill: boolean
  rows: Record<string, unknown>[]
  comparisonSeries: Series | null
  overlayAxisKeys: string[]
}

export interface TooltipOverlayContext {
  comparisonKind: ExploreComparison | null
  comparisonPoint: ExploreAlignedPoint | null
  calculation: ExploreCalculation | null
  rawPoint: ExploreRawPoint | null
  lowerIsBetter?: boolean
}

function emptyPreparedOverlay(rows: Record<string, unknown>[]): PreparedOverlay {
  return {
    active: false,
    hasComparison: false,
    hasRaw: false,
    hasPaceFill: false,
    rows,
    comparisonSeries: null,
    overlayAxisKeys: [],
  }
}

function hasRawOverlay(overlay: ChartOverlay): boolean {
  return (
    overlay.showRawBehind &&
    overlay.calculation?.kind === 'rolling' &&
    overlay.rawSeries !== null &&
    overlay.rawSeries.length > 0
  )
}

function comparisonBarSeries(primary: Series, comparison: ExploreComparisonData | null): Series | null {
  if (!comparison || comparison.points.length === 0) return null
  return {
    key: COMPARISON_KEY,
    label: comparisonLabel(comparison.kind),
    color: primary.color,
    print: primary.print,
    mark: 'bar',
    axis: primary.axis,
  }
}

function augmentOverlayRows(
  rows: Record<string, unknown>[],
  points: readonly ExploreAlignedPoint[] | null,
  rawSeries: readonly ExploreRawPoint[] | null,
): Record<string, unknown>[] {
  return rows.map((row, index) => {
    const next: Record<string, unknown> = { ...row }
    if (points !== null) next[COMPARISON_KEY] = points[index]?.comparisonValue ?? null
    if (rawSeries !== null) next[RAW_KEY] = rawSeries[index]?.value ?? null
    return next
  })
}

function comparisonPointsOf(overlay: ChartOverlay): readonly ExploreAlignedPoint[] | null {
  if (overlay.comparison === null || overlay.comparison.points.length === 0) return null
  return overlay.comparison.points
}

function overlayAxisKeysOf(hasComparison: boolean, hasRaw: boolean): string[] {
  const keys: string[] = []
  if (hasComparison) keys.push(COMPARISON_KEY)
  if (hasRaw) keys.push(RAW_KEY)
  return keys
}

export function prepareChartOverlay(
  rows: Record<string, unknown>[],
  series: readonly Series[],
  overlay: ChartOverlay | undefined,
): PreparedOverlay {
  const primary = series.length === 1 ? series[0] : undefined
  if (!overlay || !primary) return emptyPreparedOverlay(rows)
  const points = comparisonPointsOf(overlay)
  const rawSeries = hasRawOverlay(overlay) ? overlay.rawSeries : null
  if (points === null && rawSeries === null) return emptyPreparedOverlay(rows)
  const hasComparison = points !== null
  const hasRaw = rawSeries !== null
  return {
    active: true,
    hasComparison,
    hasRaw,
    hasPaceFill: hasComparison && overlay.calculation?.kind === 'cumulative',
    rows: augmentOverlayRows(rows, points, rawSeries),
    comparisonSeries: comparisonBarSeries(primary, overlay.comparison),
    overlayAxisKeys: overlayAxisKeysOf(hasComparison, hasRaw),
  }
}

interface Coord {
  x: number
  y: number
}

function polygonPath(points: readonly Coord[]): string {
  const [first, ...rest] = points
  if (!first) return ''
  return `M${px(first.x)},${px(first.y)}${rest.map((p) => `L${px(p.x)},${px(p.y)}`).join('')}Z`
}

function appendSegmentPolygons(
  c0: LinePoint,
  c1: LinePoint,
  p0: LinePoint,
  p1: LinePoint,
  ahead: string[],
  behind: string[],
): void {
  const d0 = c0.value - p0.value
  const d1 = c1.value - p1.value
  if (d0 >= 0 && d1 >= 0) {
    ahead.push(polygonPath([c0, c1, p1, p0]))
    return
  }
  if (d0 <= 0 && d1 <= 0) {
    behind.push(polygonPath([c0, c1, p1, p0]))
    return
  }
  const t = d0 / (d0 - d1)
  const mid: Coord = { x: c0.x + t * (c1.x - c0.x), y: c0.y + t * (c1.y - c0.y) }
  const firstBucket = d0 > 0 ? ahead : behind
  const secondBucket = d1 > 0 ? ahead : behind
  firstBucket.push(polygonPath([c0, mid, p0]))
  secondBucket.push(polygonPath([mid, c1, p1]))
}

export function paceFillPolygons(
  currentPoints: readonly (LinePoint | null)[],
  comparisonPoints: readonly (LinePoint | null)[],
): { aheadPath: string; behindPath: string } {
  const ahead: string[] = []
  const behind: string[] = []
  const count = Math.min(currentPoints.length, comparisonPoints.length)
  for (let i = 0; i < count - 1; i += 1) {
    const c0 = currentPoints[i]
    const c1 = currentPoints[i + 1]
    const p0 = comparisonPoints[i]
    const p1 = comparisonPoints[i + 1]
    if (!c0 || !c1 || !p0 || !p1) continue
    appendSegmentPolygons(c0, c1, p0, p1, ahead, behind)
  }
  return { aheadPath: ahead.join(''), behindPath: behind.join('') }
}

export function comparisonBucketLabel(comparisonBucket: Day, currentBucket: Day, grain: Grain): string {
  const label = grainLabel(comparisonBucket, grain)
  if ((grain === 'day' || grain === 'week') && comparisonBucket.slice(0, 4) !== currentBucket.slice(0, 4)) {
    return `${label}, ${comparisonBucket.slice(0, 4)}`
  }
  return label
}

function rawPointAt(overlay: ChartOverlay, rowIndex: number): ExploreRawPoint | null {
  if (overlay.calculation?.kind !== 'rolling' || overlay.rawSeries === null) return null
  return overlay.rawSeries[rowIndex] ?? null
}

export function tooltipOverlayForRow(
  overlay: ChartOverlay | undefined,
  rowIndex: number,
  lowerIsBetter?: boolean,
): TooltipOverlayContext | null {
  if (!overlay || rowIndex < 0) return null
  const comparisonPoint = overlay.comparison?.points[rowIndex] ?? null
  const rawPoint = rawPointAt(overlay, rowIndex)
  if (comparisonPoint === null && rawPoint === null) return null
  return {
    comparisonKind: overlay.comparison?.kind ?? null,
    comparisonPoint,
    calculation: overlay.calculation,
    rawPoint,
    lowerIsBetter,
  }
}
