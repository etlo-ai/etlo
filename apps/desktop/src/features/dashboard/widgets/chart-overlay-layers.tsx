import { useId } from 'react'
import { usePlotContext, usePlotHoverRow } from '~/components/ui/chart-plot'
import {
  COMPARISON_KEY,
  paceFillPolygons,
  RAW_KEY,
  type PreparedOverlay,
} from '~/features/dashboard/widgets/chart-overlay'
import type { AxisSide, Series } from '~/features/dashboard/widgets/chart-series'
import type { Plot, Stacking } from '~/features/dashboard/widgets/dense-bars'
import {
  linePath,
  linePoints,
  lineSegments,
  type LineCurve,
  type LinePoint,
} from '~/features/dashboard/widgets/dense-lines'
import { isolatedPointIndices } from '~/features/dashboard/widgets/line-points'

const COMPARISON_STROKE_WIDTH = 1.75
const RAW_STROKE_WIDTH = 1.25
const ACTIVE_DOT_RADIUS = 3.5
const ISOLATED_DOT_RADIUS = 2.5

interface ExploreOverlayLayerProps {
  prepared: PreparedOverlay
  rows: readonly Record<string, unknown>[]
  primaryKey: string
  seriesColor: string
  curve: LineCurve
  banded: boolean
  clip: boolean
  drawComparisonLine: boolean
  lowerIsBetter?: boolean
  layer?: 'all' | 'under' | 'lines' | 'dots' | 'over'
}

function seriesPath(points: readonly (LinePoint | null)[], curve: LineCurve): string {
  return points.length > 0 ? linePath(lineSegments(points, -1).doneRuns, curve) : ''
}

function isolatedPointsOf(
  points: readonly (LinePoint | null)[],
  rows: readonly Record<string, unknown>[],
  key: string,
): LinePoint[] {
  if (points.length === 0) return []
  const isolatedSet = isolatedPointIndices(rows, key)
  return points.filter((point): point is LinePoint => point !== null && isolatedSet.has(point.row))
}

function OverlayClipDef({ clip, clipId, plot }: { clip: boolean; clipId: string; plot: Plot }) {
  if (!clip) return null
  return (
    <defs>
      <clipPath id={clipId}>
        <rect x={plot.x} y={plot.y} width={plot.width} height={plot.height} />
      </clipPath>
    </defs>
  )
}

function PaceFillLayer({
  aheadPath,
  behindPath,
  lowerIsBetter,
  clipAttr,
}: {
  aheadPath: string
  behindPath: string
  lowerIsBetter: boolean
  clipAttr: string | undefined
}) {
  if (!aheadPath && !behindPath) return null
  return (
    <g clipPath={clipAttr} pointerEvents="none">
      {aheadPath && (
        <path
          data-slot="chart-pace-fill"
          data-pace="ahead"
          d={aheadPath}
          fill={lowerIsBetter ? 'var(--destructive)' : 'var(--success)'}
          fillOpacity={0.11}
        />
      )}
      {behindPath && (
        <path
          data-slot="chart-pace-fill"
          data-pace="behind"
          d={behindPath}
          fill={lowerIsBetter ? 'var(--success)' : 'var(--destructive)'}
          fillOpacity={0.11}
        />
      )}
    </g>
  )
}

function OverlayLinesLayer({
  rawPath,
  comparisonPath,
  isolatedComparison,
  seriesColor,
  clipAttr,
}: {
  rawPath: string
  comparisonPath: string
  isolatedComparison: readonly LinePoint[]
  seriesColor: string
  clipAttr: string | undefined
}) {
  if (!rawPath && !comparisonPath && isolatedComparison.length === 0) return null
  return (
    <g clipPath={clipAttr} pointerEvents="none">
      {rawPath && (
        <path
          data-slot="chart-raw-line"
          d={rawPath}
          fill="none"
          stroke={seriesColor}
          strokeWidth={RAW_STROKE_WIDTH}
          strokeOpacity={0.28}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
      {comparisonPath && (
        <path
          data-slot="chart-comparison-line"
          d={comparisonPath}
          fill="none"
          stroke="var(--muted-foreground)"
          strokeOpacity={0.7}
          strokeWidth={COMPARISON_STROKE_WIDTH}
          strokeDasharray="5 4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
      {isolatedComparison.map((point) => (
        <circle
          key={point.row}
          data-slot="chart-comparison-dot"
          cx={point.x}
          cy={point.y}
          r={ISOLATED_DOT_RADIUS}
          fill="var(--muted-foreground)"
          fillOpacity={0.7}
        />
      ))}
    </g>
  )
}

function ActiveComparisonDot({ points }: { points: readonly (LinePoint | null)[] }) {
  const hoveredRow = usePlotHoverRow()
  if (hoveredRow === null || hoveredRow < 0) return null
  const point = points[hoveredRow]
  if (!point) return null
  return (
    <circle
      cx={point.x}
      cy={point.y}
      r={ACTIVE_DOT_RADIUS}
      fill="var(--muted-foreground)"
      stroke="var(--card)"
      strokeWidth={2}
      pointerEvents="none"
    />
  )
}

function computeOverlayGeometry(
  prepared: PreparedOverlay,
  rows: readonly Record<string, unknown>[],
  primaryKey: string,
  plot: Plot,
  yOf: (value: number) => number | undefined,
  opts: { banded: boolean; xAt?: (row: number) => number | undefined },
  drawComparisonLine: boolean,
  curve: LineCurve,
) {
  const comparisonPoints =
    drawComparisonLine && prepared.hasComparison ? linePoints(rows, COMPARISON_KEY, plot, yOf, opts) : []
  const rawPoints = prepared.hasRaw ? linePoints(rows, RAW_KEY, plot, yOf, opts) : []
  const currentPoints =
    drawComparisonLine && prepared.hasPaceFill ? linePoints(rows, primaryKey, plot, yOf, opts) : []
  const pace =
    currentPoints.length > 0 && comparisonPoints.length > 0
      ? paceFillPolygons(currentPoints, comparisonPoints)
      : { aheadPath: '', behindPath: '' }
  return {
    comparisonPoints,
    comparisonPath: seriesPath(comparisonPoints, curve),
    rawPath: seriesPath(rawPoints, curve),
    isolatedComparison: isolatedPointsOf(comparisonPoints, rows, COMPARISON_KEY),
    pace,
  }
}

const OVERLAY_FLAGS = {
  all: { pace: true, lines: true, dots: true },
  under: { pace: true, lines: false, dots: false },
  lines: { pace: false, lines: true, dots: false },
  dots: { pace: false, lines: false, dots: true },
  over: { pace: false, lines: true, dots: true },
} as const

function ExploreOverlayContent({
  geometry,
  seriesColor,
  lowerIsBetter = false,
  clipAttr,
  layer = 'all',
}: {
  geometry: ReturnType<typeof computeOverlayGeometry>
  seriesColor: string
  lowerIsBetter?: boolean | undefined
  clipAttr: string | undefined
  layer?: 'all' | 'under' | 'lines' | 'dots' | 'over' | undefined
}) {
  const show = OVERLAY_FLAGS[layer]
  return (
    <>
      {show.pace && (
        <PaceFillLayer
          aheadPath={geometry.pace.aheadPath}
          behindPath={geometry.pace.behindPath}
          lowerIsBetter={lowerIsBetter}
          clipAttr={clipAttr}
        />
      )}
      {show.lines && (
        <OverlayLinesLayer
          rawPath={geometry.rawPath}
          comparisonPath={geometry.comparisonPath}
          isolatedComparison={geometry.isolatedComparison}
          seriesColor={seriesColor}
          clipAttr={clipAttr}
        />
      )}
      {show.dots && <ActiveComparisonDot points={geometry.comparisonPoints} />}
    </>
  )
}

export function ExploreOverlayLayer(props: ExploreOverlayLayerProps) {
  const { prepared, rows, primaryKey, seriesColor, curve, banded, clip, drawComparisonLine } = props
  const clipId = `overlay-clip-${useId().replaceAll(':', '')}`
  const ctx = usePlotContext()
  const yOf = ctx?.yLeft?.map
  if (!prepared.active || !ctx || !yOf || rows.length === 0) return null

  const geometry = computeOverlayGeometry(
    prepared,
    rows,
    primaryKey,
    ctx.plot,
    yOf,
    { banded, xAt: ctx.xCategory?.xOf },
    drawComparisonLine,
    curve,
  )
  const clipAttr = clip ? `url(#${clipId})` : undefined

  return (
    <>
      <OverlayClipDef clip={clip} clipId={clipId} plot={ctx.plot} />
      <ExploreOverlayContent
        geometry={geometry}
        seriesColor={seriesColor}
        lowerIsBetter={props.lowerIsBetter}
        clipAttr={clipAttr}
        layer={props.layer}
      />
    </>
  )
}

const HIGHLIGHT_DOT_RADIUS = 4

function fallbackRowX(rowIndex: number, count: number, plot: Plot, banded: boolean): number {
  if (banded) return plot.x + ((rowIndex + 0.5) * plot.width) / count
  if (count <= 1) return plot.x + plot.width / 2
  return plot.x + (rowIndex / (count - 1)) * plot.width
}

function finiteY(value: unknown, scale: ((n: number) => number | undefined) | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || !scale) return undefined
  const y = scale(value)
  return y !== undefined && Number.isFinite(y) ? y : undefined
}

interface HighlightDot {
  key: string
  y: number
  fill: string
  radius: number
  slot: 'chart-highlight-dot' | 'chart-highlight-comparison-dot'
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function isStackedMark(series: Series, stacking: Stacking): boolean {
  return stacking !== 'none' && (series.mark === 'area' || series.mark === 'bar')
}

function stackedAxisScale(
  row: Record<string, unknown>,
  series: readonly Series[],
  axis: AxisSide,
  stacking: Stacking,
): number {
  if (stacking !== 'percent') return 1
  let sum = 0
  for (const s of series) {
    if (s.axis !== axis || !isStackedMark(s, stacking)) continue
    sum += finiteNumber(row[s.key]) ?? 0
  }
  return sum !== 0 ? 1 / sum : 1
}

function dotValuesForRow(
  row: Record<string, unknown>,
  series: readonly Series[],
  stacking: Stacking,
): Map<string, number> {
  const values = new Map<string, number>()
  const running: Record<AxisSide, number> = { left: 0, right: 0 }
  const scales: Record<AxisSide, number> = {
    left: stackedAxisScale(row, series, 'left', stacking),
    right: stackedAxisScale(row, series, 'right', stacking),
  }
  for (const s of series) {
    const raw = finiteNumber(row[s.key])
    if (raw === undefined) continue
    if (isStackedMark(s, stacking)) {
      running[s.axis] += raw * scales[s.axis]
      values.set(s.key, running[s.axis])
    } else {
      values.set(s.key, raw)
    }
  }
  return values
}

function highlightDotsForRow(
  row: Record<string, unknown>,
  series: readonly Series[],
  stacking: Stacking,
  scales: Record<AxisSide, ((value: number) => number | undefined) | undefined>,
  hasComparison: boolean,
): HighlightDot[] {
  const dots: HighlightDot[] = []
  const dotValues = dotValuesForRow(row, series, stacking)
  for (const s of series) {
    const y = finiteY(dotValues.get(s.key), scales[s.axis])
    if (y !== undefined) {
      dots.push({
        key: s.key,
        y,
        fill: `var(--color-${s.key})`,
        radius: HIGHLIGHT_DOT_RADIUS,
        slot: 'chart-highlight-dot',
      })
    }
  }
  if (hasComparison) {
    const compY = finiteY(row[COMPARISON_KEY], scales.left)
    if (compY !== undefined) {
      dots.push({
        key: COMPARISON_KEY,
        y: compY,
        fill: 'var(--muted-foreground)',
        radius: ACTIVE_DOT_RADIUS,
        slot: 'chart-highlight-comparison-dot',
      })
    }
  }
  return dots
}

interface ChartHighlightLayerProps {
  rowIndex: number | null | undefined
  rows: readonly Record<string, unknown>[]
  series: readonly Series[]
  stacking?: Stacking
  banded: boolean
  hasComparison: boolean
}

function validRow(rowIndex: number | null | undefined, rows: readonly Record<string, unknown>[]) {
  if (rowIndex === null || rowIndex === undefined || rowIndex < 0) return undefined
  return rows[rowIndex]
}

export function ChartHighlightLayer({
  rowIndex,
  rows,
  series,
  stacking = 'none',
  banded,
  hasComparison,
}: ChartHighlightLayerProps) {
  const ctx = usePlotContext()
  const row = validRow(rowIndex, rows)
  if (!ctx || !row || rowIndex === null || rowIndex === undefined) return null

  const plot = ctx.plot
  const scales: Record<AxisSide, ((value: number) => number | undefined) | undefined> = {
    left: ctx.yLeft?.map,
    right: ctx.yRight?.map,
  }
  const x = ctx.xCategory?.xOf(rowIndex) ?? fallbackRowX(rowIndex, rows.length, plot, banded)
  const dots = highlightDotsForRow(row, series, stacking, scales, hasComparison)
  return (
    <g pointerEvents="none">
      <line
        data-slot="chart-highlight-guide"
        x1={x}
        x2={x}
        y1={plot.y}
        y2={plot.y + plot.height}
        stroke="var(--border)"
        strokeWidth={1}
      />
      {dots.map((dot) => (
        <circle
          key={dot.key}
          data-slot={dot.slot}
          cx={x}
          cy={dot.y}
          r={dot.radius}
          fill={dot.fill}
          stroke="var(--card)"
          strokeWidth={2}
        />
      ))}
    </g>
  )
}
