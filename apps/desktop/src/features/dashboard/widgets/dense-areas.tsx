import { useId, type ReactNode } from 'react'
import { areaPath, type ChartCurve, type PlotPoint } from '@etlo/charts'
import { PlotMorphArea, PlotMorphStage } from '~/components/ui/chart-morph'
import { usePlotContext, usePlotHoverRow } from '~/components/ui/chart-plot'
import { INITIAL_ANIMATION_MS } from '~/features/dashboard/widgets/chart-draw-in-reducer'
import { OPACITY_TRANSITION } from '~/features/dashboard/widgets/chart-interaction'
import type { AxisSide, Series } from '~/features/dashboard/widgets/chart-series'
import { seriesOpacity } from '~/features/dashboard/widgets/chart-series-visibility-store'
import { valueSpans, type Stacking } from '~/features/dashboard/widgets/dense-bars'

export interface DenseAreasProps {
  rows: Record<string, unknown>[]
  series: Series[]
  stacking: Stacking
  curve: ChartCurve
  openRow: number
  clip?: boolean
  connectNulls?: boolean
  hoveredSeries?: string | null
  animate?: boolean
  durationMs?: number
  dashArray?: (series: Series) => string | undefined
  seriesIndex?: (series: Series) => number
  beforeActiveDots?: ReactNode
}

interface DrawnArea {
  readonly series: Series
  readonly index: number
  readonly doneStroke: string
  readonly doneFill: string
  readonly openStroke: string
  readonly openFill: string
  readonly topPoints: readonly (PlotPoint | null)[]
  readonly isolatedPoints: readonly PlotPoint[]
  readonly doneTopPoints: readonly (PlotPoint | null)[]
  readonly doneBasePoints: readonly (PlotPoint | null)[]
  readonly openTopPoints: readonly (PlotPoint | null)[]
  readonly openBasePoints: readonly (PlotPoint | null)[]
}

const ACTIVE_DOT_RADIUS = 4
const ISOLATED_AREA_DOT_RADIUS = 3

function resolveYPoint(
  value: number | null,
  x: number,
  yOf: (value: number) => number | undefined,
): PlotPoint | null {
  if (value === null || !Number.isFinite(value)) return null
  const y = yOf(value)
  return y !== undefined && Number.isFinite(y) ? { x, y } : null
}

function rangeCell(raw: unknown): readonly [number, number] | null {
  if (!Array.isArray(raw) || raw.length !== 2) return null
  if (typeof raw[0] !== 'number' || typeof raw[1] !== 'number') return null
  if (!Number.isFinite(raw[0]) || !Number.isFinite(raw[1])) return null
  return [raw[0], raw[1]]
}

function hasNumericCell(raw: unknown): boolean {
  if (typeof raw === 'number' && Number.isFinite(raw)) return true
  return rangeCell(raw) !== null
}

function unstackedAreaPair(
  raw: unknown,
  x: number,
  yOf: (value: number) => number | undefined,
): { top: PlotPoint | null; base: PlotPoint | null } {
  const range = rangeCell(raw)
  if (range) return { top: resolveYPoint(range[1], x, yOf), base: resolveYPoint(range[0], x, yOf) }
  const num = typeof raw === 'number' && Number.isFinite(raw) ? raw : null
  return { top: resolveYPoint(num, x, yOf), base: num === null ? null : resolveYPoint(0, x, yOf) }
}

function buildAreaPoints(
  rows: readonly Record<string, unknown>[],
  series: Series,
  spans: readonly [number, number][] | undefined,
  stacking: Stacking,
  connectNulls: boolean,
  xOf: (row: number) => number,
  yOf: (value: number) => number | undefined,
): { topPoints: (PlotPoint | null)[]; basePoints: (PlotPoint | null)[]; hasRange: boolean } {
  const topPoints: (PlotPoint | null)[] = []
  const basePoints: (PlotPoint | null)[] = []
  let hasRange = false
  for (let i = 0; i < rows.length; i += 1) {
    const x = xOf(i)
    const raw = rows[i]?.[series.key]
    if (stacking === 'none') {
      if (rangeCell(raw) !== null) hasRange = true
      const pair = unstackedAreaPair(raw, x, yOf)
      topPoints.push(pair.top)
      basePoints.push(pair.base)
      continue
    }
    const span = spans?.[i]
    const valid = span !== undefined && hasNumericCell(raw)
    if (valid) {
      topPoints.push(resolveYPoint(span[1], x, yOf))
      basePoints.push(resolveYPoint(span[0], x, yOf))
    } else if (connectNulls && span !== undefined) {
      const zero = resolveYPoint(span[0], x, yOf)
      topPoints.push(zero)
      basePoints.push(zero)
    } else {
      topPoints.push(null)
      basePoints.push(null)
    }
  }
  return { topPoints, basePoints, hasRange }
}

function isolatedAreaPoints(points: readonly (PlotPoint | null)[], connectNulls: boolean): PlotPoint[] {
  if (connectNulls) {
    const defined = points.filter((p): p is PlotPoint => p !== null)
    return defined.length === 1 ? defined : []
  }
  const isolated: PlotPoint[] = []
  for (let i = 0; i < points.length; i += 1) {
    const curr = points[i]
    if (!curr) continue
    if (!points[i - 1] && !points[i + 1]) isolated.push(curr)
  }
  return isolated
}

function lastDefinedAnchor(
  topPoints: readonly (PlotPoint | null)[],
  basePoints: readonly (PlotPoint | null)[],
  beforeIndex: number,
  connectNulls: boolean,
): number {
  if (!connectNulls) return beforeIndex - 1
  for (let i = beforeIndex - 1; i >= 0; i -= 1) {
    if (topPoints[i] && basePoints[i]) return i
  }
  return -1
}

function splitOpenArea(
  topPoints: readonly (PlotPoint | null)[],
  basePoints: readonly (PlotPoint | null)[],
  openRow: number,
  curve: ChartCurve,
  connectNulls: boolean,
  strokeBase: boolean,
) {
  if (openRow <= 0 || openRow >= topPoints.length) {
    const full = areaPath({ topPoints, basePoints, curve, connectNulls, strokeBase })
    return {
      doneStroke: full.strokePath,
      doneFill: full.fillPath,
      openStroke: '',
      openFill: '',
      doneTopPoints: topPoints,
      doneBasePoints: basePoints,
      openTopPoints: [] as readonly (PlotPoint | null)[],
      openBasePoints: [] as readonly (PlotPoint | null)[],
    }
  }
  const doneTop = topPoints.slice(0, openRow)
  const doneBase = basePoints.slice(0, openRow)
  const done = areaPath({ topPoints: doneTop, basePoints: doneBase, curve, connectNulls, strokeBase })
  const anchor = lastDefinedAnchor(topPoints, basePoints, openRow, connectNulls)
  const openTop: (PlotPoint | null)[] =
    anchor >= 0 ? [topPoints[anchor] ?? null, topPoints[openRow] ?? null] : []
  const openBase: (PlotPoint | null)[] =
    anchor >= 0 ? [basePoints[anchor] ?? null, basePoints[openRow] ?? null] : []
  const open = areaPath({ topPoints: openTop, basePoints: openBase, curve, connectNulls, strokeBase })
  return {
    doneStroke: done.strokePath,
    doneFill: done.fillPath,
    openStroke: open.strokePath,
    openFill: open.fillPath,
    doneTopPoints: doneTop,
    doneBasePoints: doneBase,
    openTopPoints: openTop,
    openBasePoints: openBase,
  }
}

function buildDrawnAreas(
  rows: Record<string, unknown>[],
  series: readonly Series[],
  stacking: Stacking,
  curve: ChartCurve,
  openRow: number,
  connectNulls: boolean,
  xOf: (row: number) => number,
  scales: Record<AxisSide, ((value: number) => number | undefined) | undefined>,
  seriesIndex?: (series: Series) => number,
): DrawnArea[] {
  const spansByKey = new Map<string, [number, number][]>()
  if (stacking !== 'none') {
    for (const side of ['left', 'right'] as const) {
      const keys = series.filter((s) => s.axis === side).map((s) => s.key)
      for (const [k, s] of valueSpans(rows, keys, stacking)) spansByKey.set(k, s)
    }
  }
  const splitRow = stacking === 'none' ? openRow : -1
  const out: DrawnArea[] = []
  for (const [i, s] of series.entries()) {
    const yOf = scales[s.axis]
    if (!yOf) continue
    const { topPoints, basePoints, hasRange } = buildAreaPoints(
      rows,
      s,
      spansByKey.get(s.key),
      stacking,
      connectNulls,
      xOf,
      yOf,
    )
    const parts = splitOpenArea(topPoints, basePoints, splitRow, curve, connectNulls, hasRange)
    out.push({
      series: s,
      index: seriesIndex ? seriesIndex(s) : i,
      ...parts,
      topPoints,
      isolatedPoints: isolatedAreaPoints(topPoints, connectNulls),
    })
  }
  return out
}

function ActiveAreaDots({
  drawn,
  hoveredSeries,
}: {
  drawn: readonly DrawnArea[]
  hoveredSeries: string | null
}) {
  const hoveredRow = usePlotHoverRow()
  if (hoveredRow === null || hoveredRow < 0) return null
  return (
    <g pointerEvents="none">
      {drawn.map(({ series: s, topPoints }) => {
        const pt = topPoints[hoveredRow]
        if (!pt) return null
        return (
          <circle
            key={s.key}
            cx={pt.x}
            cy={pt.y}
            r={ACTIVE_DOT_RADIUS}
            fill={`var(--color-${s.key})`}
            stroke="none"
            opacity={seriesOpacity(s.key, hoveredSeries)}
            style={OPACITY_TRANSITION}
          />
        )
      })}
    </g>
  )
}

function DrawnAreaGroup({
  item,
  baseFill,
  curve,
  connectNulls,
  hoveredSeries,
  dashArray,
}: {
  item: DrawnArea
  baseFill: number
  curve: ChartCurve
  connectNulls: boolean
  hoveredSeries: string | null
  dashArray?: (series: Series) => string | undefined
}) {
  const {
    series: s,
    index,
    doneStroke,
    doneFill,
    openStroke,
    openFill,
    doneTopPoints,
    doneBasePoints,
    openTopPoints,
    openBasePoints,
  } = item
  const opacity = seriesOpacity(s.key, hoveredSeries)
  const color = `var(--color-${s.key})`
  return (
    <g style={OPACITY_TRANSITION}>
      {(doneFill || doneStroke) && (
        <PlotMorphArea
          fillPath={doneFill}
          strokePath={doneStroke}
          topPoints={doneTopPoints}
          basePoints={doneBasePoints}
          curve={curve}
          connectNulls={connectNulls}
          color={color}
          fillOpacity={baseFill * opacity}
          strokeOpacity={opacity}
          strokeDasharray={dashArray?.(s)}
          dataSeries={index}
        />
      )}
      {(openFill || openStroke) && (
        <PlotMorphArea
          fillPath={openFill}
          strokePath={openStroke}
          topPoints={openTopPoints}
          basePoints={openBasePoints}
          curve={curve}
          connectNulls={connectNulls}
          color={color}
          fillOpacity={0.06 * opacity}
          strokeOpacity={opacity}
          strokeDasharray="4 4"
          dataSeries={index}
        />
      )}
    </g>
  )
}

function IsolatedAreaDots({
  drawn,
  hoveredSeries,
  clipPath,
}: {
  drawn: readonly DrawnArea[]
  hoveredSeries: string | null
  clipPath?: string | undefined
}) {
  if (!drawn.some((item) => item.isolatedPoints.length > 0)) return null
  return (
    <g clipPath={clipPath}>
      {drawn.map((item) => {
        const opacity = seriesOpacity(item.series.key, hoveredSeries)
        const color = `var(--color-${item.series.key})`
        return item.isolatedPoints.map((pt, idx) => (
          <circle
            key={`${item.series.key}-iso-${idx}`}
            data-slot="chart-area"
            data-series={item.index}
            cx={pt.x}
            cy={pt.y}
            r={ISOLATED_AREA_DOT_RADIUS}
            fill={color}
            fillOpacity={opacity}
          />
        ))
      })}
    </g>
  )
}

const UNCLIPPED_Y_PAD_PX = 6

function AreaClipDef({
  clip,
  clipId,
  plot,
}: {
  clip: boolean
  clipId: string
  plot: { x: number; y: number; width: number; height: number }
}) {
  return (
    <defs>
      <clipPath id={clipId}>
        <rect
          x={plot.x}
          y={clip ? plot.y : plot.y - UNCLIPPED_Y_PAD_PX}
          width={plot.width}
          height={clip ? plot.height : plot.height + UNCLIPPED_Y_PAD_PX * 2}
        />
      </clipPath>
    </defs>
  )
}

function resolveAreaOptions(props: DenseAreasProps) {
  return {
    clip: props.clip ?? false,
    connectNulls: props.connectNulls ?? false,
    hoveredSeries: props.hoveredSeries ?? null,
    animate: props.animate ?? false,
    durationMs: props.durationMs ?? INITIAL_ANIMATION_MS,
  }
}

function areaBaseFill(stacking: Stacking): number {
  return stacking !== 'none' ? 0.4 : 0.15
}

function areaZeroY(yLeft: { map: (value: number) => number } | null | undefined): number | undefined {
  return yLeft ? yLeft.map(0) : undefined
}

function areaResetKey(drawn: readonly DrawnArea[], stacking: Stacking): string | undefined {
  return stacking !== 'none' ? drawn.map((entry) => entry.series.label).join('\0') : undefined
}

export function DenseAreas(props: DenseAreasProps) {
  const { rows, series, stacking, curve, openRow, dashArray, seriesIndex } = props
  const options = resolveAreaOptions(props)
  const clipId = `area-clip-${useId().replaceAll(':', '')}`
  const ctx = usePlotContext()
  const xOf = ctx?.xCategory?.xOf
  if (!ctx || !xOf || rows.length === 0 || series.length === 0) return null

  const drawn = buildDrawnAreas(
    rows,
    series,
    stacking,
    curve,
    openRow,
    options.connectNulls,
    xOf,
    { left: ctx.yLeft?.map, right: ctx.yRight?.map },
    seriesIndex,
  )
  const baseFill = areaBaseFill(stacking)

  return (
    <>
      <AreaClipDef clip={options.clip} clipId={clipId} plot={ctx.plot} />
      <PlotMorphStage
        animate={options.animate}
        durationMs={options.durationMs}
        kind="line"
        plot={ctx.plot}
        zeroY={areaZeroY(ctx.yLeft)}
        resetKey={areaResetKey(drawn, stacking)}
        clipPath={`url(#${clipId})`}
      >
        {drawn.map((item) => (
          <DrawnAreaGroup
            key={`${item.series.key}:${item.series.label}`}
            item={item}
            baseFill={baseFill}
            curve={curve}
            connectNulls={options.connectNulls}
            hoveredSeries={options.hoveredSeries}
            dashArray={dashArray}
          />
        ))}
      </PlotMorphStage>
      <IsolatedAreaDots
        drawn={drawn}
        hoveredSeries={options.hoveredSeries}
        clipPath={options.clip ? `url(#${clipId})` : undefined}
      />
      {props.beforeActiveDots}
      <ActiveAreaDots drawn={drawn} hoveredSeries={options.hoveredSeries} />
    </>
  )
}
