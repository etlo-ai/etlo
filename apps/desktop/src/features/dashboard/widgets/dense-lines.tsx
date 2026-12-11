import { useId, type CSSProperties, type MouseEvent } from 'react'
import { curveRunPath } from '@etlo/charts'
import { PlotMorphLine, PlotMorphStage } from '~/components/ui/chart-morph'
import { usePlotContext, usePlotHoverRow } from '~/components/ui/chart-plot'
import { textWidth } from '~/features/dashboard/text/text-fit'
import { INITIAL_ANIMATION_MS } from '~/features/dashboard/widgets/chart-draw-in-reducer'
import { OPACITY_TRANSITION } from '~/features/dashboard/widgets/chart-interaction'
import type { AxisSide, Series } from '~/features/dashboard/widgets/chart-series'
import { seriesOpacity } from '~/features/dashboard/widgets/chart-series-visibility-store'
import type { Plot } from '~/features/dashboard/widgets/dense-bars'
import { drawingX, overlapsRect, type PlacedRect } from '~/features/dashboard/widgets/dense-chart-geometry'
import { isolatedPointIndices } from '~/features/dashboard/widgets/line-points'
import { labelStyle } from '~/features/dashboard/widgets/print-style'
import { formatValue } from '~/lib/format'

export type LineCurve = 'linear' | 'smooth' | 'step'

const LINE_STROKE_WIDTH = 2
const ISOLATED_DOT_RADIUS = 3
const ACTIVE_DOT_RADIUS = 4
const LINE_LABEL_FONT_SIZE = 10.5
const LINE_LABEL_ABOVE_PX = 6
const LINE_LABEL_TOP_PAD_PX = 10
const LINE_LABEL_PAD_X_PX = 3
const LINE_LABEL_ROW_GAP_PX = 14

export interface LinePoint {
  row: number
  x: number
  y: number
  value: number
}

export interface LinePointOptions {
  banded: boolean
  xAt?: (row: number) => number | undefined
}

function geometricX(row: number, count: number, plot: Plot, banded: boolean): number {
  if (banded) return plot.x + ((row + 0.5) * plot.width) / count
  if (count <= 1) return plot.x + plot.width / 2
  return plot.x + (row / (count - 1)) * plot.width
}

export function linePoints(
  rows: readonly Record<string, unknown>[],
  key: string,
  plot: Plot,
  yOf: (value: number) => number | undefined,
  options: LinePointOptions,
): (LinePoint | null)[] {
  const count = rows.length
  return rows.map((row, index) => {
    const value = row[key]
    if (typeof value !== 'number' || !Number.isFinite(value)) return null
    const y = yOf(value)
    if (y === undefined || !Number.isFinite(y)) return null
    const x = options.xAt?.(index) ?? geometricX(index, count, plot, options.banded)
    return { row: index, x, y, value }
  })
}

function splitRuns(points: readonly (LinePoint | null)[]): LinePoint[][] {
  const runs: LinePoint[][] = []
  let current: LinePoint[] = []
  for (const point of points) {
    if (point === null) {
      if (current.length >= 2) runs.push(current)
      current = []
      continue
    }
    current.push(point)
  }
  if (current.length >= 2) runs.push(current)
  return runs
}

function collectRuns(points: readonly (LinePoint | null)[], connectNulls: boolean): LinePoint[][] {
  if (!connectNulls) return splitRuns(points)
  const defined = points.filter((point): point is LinePoint => point !== null)
  return defined.length >= 2 ? [defined] : []
}

export function lineSegments(
  points: readonly (LinePoint | null)[],
  openRow: number,
  connectNulls = false,
): { doneRuns: LinePoint[][]; openRuns: LinePoint[][] } {
  if (openRow <= 0) return { doneRuns: collectRuns(points, connectNulls), openRuns: [] }
  const doneSlice = points.slice(0, openRow)
  const doneRuns = collectRuns(doneSlice, connectNulls)
  const prev = connectNulls
    ? (doneSlice.findLast((point): point is LinePoint => point !== null) ?? null)
    : (points[openRow - 1] ?? null)
  const open = points[openRow] ?? null
  const openRuns = prev !== null && open !== null ? [[prev, open]] : []
  return { doneRuns, openRuns }
}

function runPath(run: readonly LinePoint[], curve: LineCurve): string {
  if (run.length < 2) return ''
  return curveRunPath(run, curve, true)
}

export function linePath(runs: readonly (readonly LinePoint[])[], curve: LineCurve): string {
  return runs.map((run) => runPath(run, curve)).join('')
}

export function nearestLineRow(x: number, plot: Plot, rows: number, banded: boolean): number {
  if (rows <= 1) return 0
  if (banded) {
    const row = Math.floor(((x - plot.x) / plot.width) * rows)
    return Math.min(Math.max(row, 0), rows - 1)
  }
  const row = Math.round(((x - plot.x) / plot.width) * (rows - 1))
  return Math.min(Math.max(row, 0), rows - 1)
}

export interface LineValueLabel {
  key: string
  row: number
  seriesKey: string
  x: number
  y: number
  text: string
}

export function lineValueLabels(
  entries: readonly { series: Series; points: readonly (LinePoint | null)[] }[],
  plot: Plot,
  currency?: string,
): LineValueLabel[] {
  const labels: LineValueLabel[] = []
  const placed: PlacedRect[] = []
  for (const { series, points } of entries) {
    for (const point of points) {
      if (point === null) continue
      const text = formatValue(point.value, { ...labelStyle(series.print), currency })
      if (!text) continue
      const half = textWidth(text, LINE_LABEL_FONT_SIZE) / 2 + LINE_LABEL_PAD_X_PX
      const y = Math.max(plot.y + LINE_LABEL_TOP_PAD_PX, point.y - LINE_LABEL_ABOVE_PX)
      const rect: PlacedRect = { left: point.x - half, right: point.x + half, y }
      if (overlapsRect(placed, rect, LINE_LABEL_ROW_GAP_PX)) continue
      placed.push(rect)
      labels.push({
        key: `${series.key}-${point.row}`,
        row: point.row,
        seriesKey: series.key,
        x: point.x,
        y,
        text,
      })
    }
  }
  return labels
}

interface DrawnLineSeries {
  series: Series
  index: number
  points: (LinePoint | null)[]
  donePath: string
  openPath: string
  isolated: LinePoint[]
}

function isolatedPoints(
  rows: readonly Record<string, unknown>[],
  key: string,
  points: readonly (LinePoint | null)[],
  connectNulls: boolean,
): LinePoint[] {
  if (connectNulls) {
    const defined = points.filter((point): point is LinePoint => point !== null)
    return defined.length === 1 ? defined : []
  }
  const isolatedSet = isolatedPointIndices(rows, key)
  return points.filter((point): point is LinePoint => point !== null && isolatedSet.has(point.row))
}

function buildDrawnLines(
  rows: readonly Record<string, unknown>[],
  series: readonly Series[],
  plot: Plot,
  scales: Record<AxisSide, ((value: number) => number | undefined) | undefined>,
  options: {
    curve: LineCurve
    openRow: number
    banded: boolean
    connectNulls: boolean
    xAt?: (row: number) => number | undefined
    seriesIndex?: (series: Series) => number
  },
): DrawnLineSeries[] {
  const drawn: DrawnLineSeries[] = []
  for (const [i, s] of series.entries()) {
    const yOf = scales[s.axis]
    if (!yOf) continue
    const points = linePoints(rows, s.key, plot, yOf, { banded: options.banded, xAt: options.xAt })
    const { doneRuns, openRuns } = lineSegments(points, options.openRow, options.connectNulls)
    const isolated = isolatedPoints(rows, s.key, points, options.connectNulls)
    drawn.push({
      series: s,
      index: options.seriesIndex ? options.seriesIndex(s) : i,
      points,
      donePath: linePath(doneRuns, options.curve),
      openPath: linePath(openRuns, options.curve),
      isolated,
    })
  }
  return drawn
}

function ActiveLineDots({
  drawn,
  hoveredSeries,
}: {
  drawn: readonly DrawnLineSeries[]
  hoveredSeries: string | null
}) {
  const hoveredRow = usePlotHoverRow()
  if (hoveredRow === null || hoveredRow < 0) return null
  return (
    <g pointerEvents="none">
      {drawn.map(({ series: s, points }) => {
        const point = points[hoveredRow]
        if (!point) return null
        return (
          <circle
            key={s.key}
            cx={point.x}
            cy={point.y}
            r={ACTIVE_DOT_RADIUS}
            fill={`var(--color-${s.key})`}
            stroke="var(--card)"
            strokeWidth={2}
            opacity={seriesOpacity(s.key, hoveredSeries)}
            style={OPACITY_TRANSITION}
          />
        )
      })}
    </g>
  )
}

function LineLabelsLayer({
  labels,
  hoveredSeries,
  animate,
  durationMs,
}: {
  labels: readonly LineValueLabel[]
  hoveredSeries: string | null
  animate: boolean
  durationMs: number
}) {
  if (labels.length === 0) return null
  const drawStyle = animate ? ({ '--chart-draw-duration': `${durationMs}ms` } as CSSProperties) : undefined
  return (
    <g className={animate ? 'chart-line-draw-in' : undefined} style={drawStyle}>
      {labels.map((label) => (
        <text
          key={label.key}
          data-line-label=""
          x={label.x}
          y={label.y}
          textAnchor="middle"
          fontSize={LINE_LABEL_FONT_SIZE}
          opacity={seriesOpacity(label.seriesKey, hoveredSeries)}
          style={OPACITY_TRANSITION}
          className="fill-foreground pointer-events-none font-mono tracking-wide"
        >
          {label.text}
        </text>
      ))}
    </g>
  )
}

export interface DenseLinesProps {
  rows: Record<string, unknown>[]
  series: Series[]
  curve: LineCurve
  openRow: number
  banded?: boolean
  clip?: boolean
  connectNulls?: boolean
  hoveredSeries?: string | null
  showLabels?: boolean
  currency?: string
  animate?: boolean
  durationMs?: number
  capturePlotClicks?: boolean
  dashArray?: (series: Series) => string | undefined
  seriesIndex?: (series: Series) => number
  onPick?: (row: number, series: Series | undefined, event: MouseEvent) => void
}

function makeLinePicker(
  onPick: DenseLinesProps['onPick'],
  plot: Plot,
  rowCount: number,
  banded: boolean,
): (s?: Series) => ((event: MouseEvent<SVGElement>) => void) | undefined {
  return (s?: Series) =>
    onPick &&
    ((event: MouseEvent<SVGElement>) => {
      if (s !== undefined) event.stopPropagation()
      const x = drawingX(event)
      if (x !== undefined) onPick(nearestLineRow(x, plot, rowCount, banded), s, event)
    })
}

function openLineMorphPoints(
  points: readonly (LinePoint | null)[],
  openRow: number,
  connectNulls: boolean,
): (LinePoint | null)[] {
  if (openRow <= 0 || openRow >= points.length) return []
  if (!connectNulls) return points.slice(openRow - 1, openRow + 1)
  for (let i = openRow - 1; i >= 0; i -= 1) {
    if (points[i]) return [points[i] ?? null, points[openRow] ?? null]
  }
  return []
}

function DenseLineSeriesLayer({
  drawn,
  curve,
  connectNulls,
  openRow,
  hoveredSeries,
  dashArray,
  pointer,
  pick,
}: {
  drawn: readonly DrawnLineSeries[]
  curve: LineCurve
  connectNulls: boolean
  openRow: number
  hoveredSeries: string | null
  dashArray?: (series: Series) => string | undefined
  pointer: string | undefined
  pick: (s?: Series) => ((event: MouseEvent<SVGElement>) => void) | undefined
}) {
  return drawn.map(({ series: s, index, points, donePath, openPath, isolated }) => {
    const color = `var(--color-${s.key})`
    const splitOpen = openRow > 0 && openRow < points.length
    const donePoints = splitOpen ? points.slice(0, openRow) : points
    const openPoints = splitOpen ? openLineMorphPoints(points, openRow, connectNulls) : []
    return (
      <g
        key={`${s.key}:${s.label}`}
        className={pointer}
        opacity={seriesOpacity(s.key, hoveredSeries)}
        style={OPACITY_TRANSITION}
        onClick={pick(s)}
      >
        {donePath && (
          <PlotMorphLine
            path={donePath}
            points={donePoints}
            curve={curve}
            connectNulls={connectNulls}
            stroke={color}
            strokeWidth={LINE_STROKE_WIDTH}
            strokeDasharray={dashArray?.(s)}
            dataSeries={index}
          />
        )}
        {openPath && (
          <PlotMorphLine
            path={openPath}
            points={openPoints}
            curve={curve}
            connectNulls={connectNulls}
            stroke={color}
            strokeWidth={LINE_STROKE_WIDTH}
            strokeDasharray="4 4"
            dataSeries={index}
          />
        )}
        {isolated.map((point) => (
          <circle
            key={point.row}
            data-line-isolated-dot=""
            cx={point.x}
            cy={point.y}
            r={ISOLATED_DOT_RADIUS}
            fill={color}
          />
        ))}
      </g>
    )
  })
}

function LineClipDef({ clip, clipId, plot }: { clip: boolean; clipId: string; plot: Plot }) {
  if (!clip) return null
  return (
    <defs>
      <clipPath id={clipId}>
        <rect x={plot.x} y={plot.y} width={plot.width} height={plot.height} />
      </clipPath>
    </defs>
  )
}

function resolveLineOptions(props: DenseLinesProps) {
  return {
    banded: props.banded ?? false,
    clip: props.clip ?? false,
    connectNulls: props.connectNulls ?? false,
    hoveredSeries: props.hoveredSeries ?? null,
    showLabels: props.showLabels ?? false,
    animate: props.animate ?? false,
    durationMs: props.durationMs ?? INITIAL_ANIMATION_MS,
    capturePlotClicks: props.capturePlotClicks ?? true,
  }
}

function LinePlotClickCapture({
  enabled,
  plot,
  pointer,
  onClick,
}: {
  enabled: boolean
  plot: Plot
  pointer: string | undefined
  onClick: ((event: MouseEvent<SVGElement>) => void) | undefined
}) {
  if (!enabled || !onClick) return null
  return <rect {...plot} fill="transparent" className={pointer} onClick={onClick} />
}

function DenseLinesBody({
  props,
  ctx,
  clipId,
}: {
  props: DenseLinesProps
  ctx: NonNullable<ReturnType<typeof usePlotContext>>
  clipId: string
}) {
  const { rows, series, curve, openRow, currency, dashArray, seriesIndex, onPick } = props
  const options = resolveLineOptions(props)
  const plot = ctx.plot
  const scales = { left: ctx.yLeft?.map, right: ctx.yRight?.map }
  const drawn = buildDrawnLines(rows, series, plot, scales, {
    curve,
    openRow,
    banded: options.banded,
    connectNulls: options.connectNulls,
    xAt: ctx.xCategory?.xOf,
    seriesIndex,
  })
  const labels = options.showLabels ? lineValueLabels(drawn, plot, currency) : []
  const pick = makeLinePicker(onPick, plot, rows.length, options.banded)
  const pointer = onPick ? 'cursor-pointer' : undefined

  return (
    <>
      <g>
        <LineClipDef clip={options.clip} clipId={clipId} plot={plot} />
        <LinePlotClickCapture
          enabled={options.capturePlotClicks}
          plot={plot}
          pointer={pointer}
          onClick={pick()}
        />
        <PlotMorphStage
          animate={options.animate}
          durationMs={options.durationMs}
          kind="line"
          plot={plot}
          zeroY={ctx.yLeft?.map(0)}
          clipPath={options.clip ? `url(#${clipId})` : undefined}
        >
          <DenseLineSeriesLayer
            drawn={drawn}
            curve={curve}
            connectNulls={options.connectNulls}
            openRow={openRow}
            hoveredSeries={options.hoveredSeries}
            dashArray={dashArray}
            pointer={pointer}
            pick={pick}
          />
        </PlotMorphStage>
      </g>
      <ActiveLineDots drawn={drawn} hoveredSeries={options.hoveredSeries} />
      <LineLabelsLayer
        labels={labels}
        hoveredSeries={options.hoveredSeries}
        animate={options.animate}
        durationMs={options.durationMs}
      />
    </>
  )
}

export function DenseLines(props: DenseLinesProps) {
  const clipId = `line-clip-${useId().replaceAll(':', '')}`
  const ctx = usePlotContext()
  if (!ctx || props.rows.length === 0 || props.series.length === 0) return null
  return <DenseLinesBody props={props} ctx={ctx} clipId={clipId} />
}
