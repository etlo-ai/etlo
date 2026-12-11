import type { MouseEvent } from 'react'
import {
  horizontalBarPaths,
  horizontalBarRectPath,
  px,
  type HorizontalBarBox,
  type MorphBarBox,
  type PlotRect,
} from '@etlo/charts'
import { PlotMorphBarPath } from '~/components/ui/chart-morph'
import { textWidth } from '~/features/dashboard/text/text-fit'
import { OPACITY_TRANSITION } from '~/features/dashboard/widgets/chart-interaction'
import type { Series } from '~/features/dashboard/widgets/chart-series'
import { seriesOpacity } from '~/features/dashboard/widgets/chart-series-visibility-store'
import { barLanes, type Lane, type Stacking } from '~/features/dashboard/widgets/dense-bars'
import { labelStyle } from '~/features/dashboard/widgets/print-style'
import { cn } from '~/lib/cn'
import { formatValue } from '~/lib/format'

const LABEL_FONT_SIZE = 10.5

function splitOpenSpans(spans: [number, number][], openRow: number) {
  if (openRow < 0) return { closed: spans, open: [] as [number, number][] }
  const closed = spans.map((span, row): [number, number] => (row === openRow ? [0, 0] : span))
  const open = spans.map((span, row): [number, number] => (row === openRow ? span : [0, 0]))
  return { closed, open }
}

interface PlacedHorizontalLabel {
  readonly key: string
  readonly x: number
  readonly y: number
  readonly anchor: 'start' | 'middle' | 'end'
  readonly text: string
}

function horizontalLabelPlacement(
  box: HorizontalBarBox,
  raw: number,
  stacked: boolean,
  plotLeftPx: number,
  labelWidthPx: number,
): { x: number; anchor: 'start' | 'middle' | 'end' } {
  if (stacked) return { x: box.x + box.width / 2, anchor: 'middle' }
  if (raw < 0 && box.x - plotLeftPx >= labelWidthPx + 8) return { x: box.x - 4, anchor: 'end' }
  return { x: box.x + box.width + 4, anchor: 'start' }
}

function buildHorizontalLabel(
  box: HorizontalBarBox,
  raw: unknown,
  series: Series,
  stacked: boolean,
  plotLeftPx: number,
  currency?: string,
): PlacedHorizontalLabel | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null
  const text = formatValue(raw, { ...labelStyle(series.print), currency })
  if (!text) return null
  const widthPx = textWidth(text, LABEL_FONT_SIZE)
  if (stacked && box.width < widthPx + 6) return null
  const { x, anchor } = horizontalLabelPlacement(box, raw, stacked, plotLeftPx, widthPx)
  return {
    key: `${series.key}-${box.row}`,
    x: px(x),
    y: px(box.y + box.height / 2),
    anchor,
    text,
  }
}

function HorizontalBarValueLabels({
  boxes,
  data,
  series,
  stacked,
  plot,
  currency,
}: {
  boxes: readonly HorizontalBarBox[]
  data: Record<string, unknown>[]
  series: Series
  stacked: boolean
  plot: PlotRect
  currency?: string
}) {
  const placed = boxes
    .filter((box) => box.x + box.width >= plot.x && box.x <= plot.x + plot.width)
    .map((box) => {
      const clampedBox = {
        ...box,
        x: Math.max(plot.x, box.x),
        width: Math.max(0, Math.min(plot.x + plot.width, box.x + box.width) - Math.max(plot.x, box.x)),
      }
      return buildHorizontalLabel(clampedBox, data[box.row]?.[series.key], series, stacked, plot.x, currency)
    })
    .filter((label): label is PlacedHorizontalLabel => label !== null)
  return (
    <>
      {placed.map((label) => (
        <text
          key={label.key}
          x={label.x}
          y={label.y}
          dy="0.355em"
          textAnchor={label.anchor}
          fontSize={LABEL_FONT_SIZE}
          className={cn('pointer-events-none font-mono', stacked ? 'fill-background' : 'fill-foreground')}
        >
          {label.text}
        </text>
      ))}
    </>
  )
}

function toHorizontalMorphBoxes(
  spans: readonly [number, number][],
  rowHeightPx: number,
  plot: PlotRect,
  lane: Lane,
  xOf: (value: number) => number,
  includeZeroWidth: boolean,
): MorphBarBox[] {
  const out: MorphBarBox[] = []
  for (let row = 0; row < spans.length; row += 1) {
    const span = spans[row]
    if (!span) continue
    const mainBase = xOf(span[0])
    const mainEnd = xOf(span[1])
    if (!Number.isFinite(mainBase) || !Number.isFinite(mainEnd)) continue
    if (!includeZeroWidth && Math.abs(mainEnd - mainBase) <= 0) continue
    out.push({
      row,
      crossStart: plot.y + row * rowHeightPx + lane.offset,
      crossSize: lane.width,
      mainBase,
      mainEnd,
    })
  }
  return out
}

function buildHorizontalMorphPath(
  boxes: readonly MorphBarBox[],
  endRadius: number,
  roundEnd: (row: number) => boolean,
): string {
  const parts: string[] = []
  for (const box of boxes) {
    const width = Math.abs(box.mainEnd - box.mainBase)
    if (width <= 0.01) continue
    const rect: HorizontalBarBox = {
      row: box.row,
      x: Math.min(box.mainBase, box.mainEnd),
      y: box.crossStart,
      width,
      height: box.crossSize,
    }
    parts.push(horizontalBarRectPath(rect, roundEnd(box.row) ? endRadius : 0, box.mainEnd < box.mainBase))
  }
  return parts.join('')
}

function computeHorizSeriesGeometry(
  s: Series,
  rows: number,
  spans: [number, number][],
  openRow: number,
  rowHeightPx: number,
  plot: PlotRect,
  xOf: (value: number) => number,
  lane: Lane,
  endRadius: number,
  rounds: (s: Series, row: number) => boolean,
  stacked: boolean,
) {
  const { closed, open } = splitOpenSpans(spans, openRow)
  const closedRes = horizontalBarPaths({
    rows,
    spans: closed,
    rowHeightPx,
    plot,
    xOf,
    laneOffsetPx: lane.offset,
    laneHeightPx: lane.width,
    endRadiusPx: endRadius,
    roundEnd: (row) => rounds(s, row),
  })
  const openRes =
    open.length > 0
      ? horizontalBarPaths({
          rows,
          spans: open,
          rowHeightPx,
          plot,
          xOf,
          laneOffsetPx: lane.offset,
          laneHeightPx: lane.width,
          endRadiusPx: endRadius,
          roundEnd: (row) => rounds(s, row),
        })
      : null
  const allMorphBoxes = toHorizontalMorphBoxes(spans, rowHeightPx, plot, lane, xOf, stacked)
  return {
    closedPath: closedRes.path,
    openPath: openRes?.path ?? '',
    closedMorphBoxes: openRow < 0 ? allMorphBoxes : allMorphBoxes.filter((b) => b.row !== openRow),
    openMorphBoxes: openRow < 0 ? [] : allMorphBoxes.filter((b) => b.row === openRow),
    boxes: openRes ? [...closedRes.boxes, ...openRes.boxes] : closedRes.boxes,
  }
}

function HorizontalBarSeriesGroup({
  s,
  data,
  series,
  spans,
  rounds,
  stacked,
  lane,
  endRadius,
  openRow,
  hatchId,
  hoveredSeries,
  rowHeightPx,
  plot,
  xOf,
  hasValueLabels,
  currency,
  mode = 'bars',
  onPick,
}: {
  s: Series
  data: Record<string, unknown>[]
  series: Series[]
  spans: [number, number][]
  rounds: (s: Series, row: number) => boolean
  stacked: boolean
  lane: Lane
  endRadius: number
  openRow: number
  hatchId: (series: Series) => string
  hoveredSeries: string | null
  rowHeightPx: number
  plot: PlotRect
  xOf: (value: number) => number
  hasValueLabels: boolean
  currency?: string
  mode?: 'bars' | 'labels'
  onPick?: (rowIndex: number, series: Series | undefined, event: MouseEvent) => void
}) {
  const { closedPath, openPath, closedMorphBoxes, openMorphBoxes, boxes } = computeHorizSeriesGeometry(
    s,
    data.length,
    spans,
    openRow,
    rowHeightPx,
    plot,
    xOf,
    lane,
    endRadius,
    rounds,
    stacked,
  )
  const seriesIdx = series.indexOf(s)
  const buildPath = (nextBoxes: readonly MorphBarBox[]) =>
    buildHorizontalMorphPath(nextBoxes, endRadius, (row) => rounds(s, row))

  if (mode === 'labels') {
    if (!hasValueLabels) return null
    return (
      <g opacity={seriesOpacity(s.key, hoveredSeries)} style={OPACITY_TRANSITION} pointerEvents="none">
        <HorizontalBarValueLabels
          boxes={boxes}
          data={data}
          series={s}
          stacked={stacked}
          plot={plot}
          currency={currency}
        />
      </g>
    )
  }

  function handleSeriesClick(event: MouseEvent<SVGGElement>) {
    const rect = event.currentTarget.ownerSVGElement?.getBoundingClientRect()
    if (!rect) return
    const row = Math.floor((event.clientY - rect.top - plot.y) / rowHeightPx)
    if (row >= 0 && row < data.length) {
      event.stopPropagation()
      onPick?.(row, s, event)
    }
  }

  const rawZero = xOf(0)
  const zeroMain = Number.isFinite(rawZero)
    ? Math.min(Math.max(rawZero, plot.x), plot.x + plot.width)
    : plot.x

  return (
    <g
      opacity={seriesOpacity(s.key, hoveredSeries)}
      style={OPACITY_TRANSITION}
      className={onPick ? 'cursor-pointer' : undefined}
      onClick={onPick ? handleSeriesClick : undefined}
    >
      {closedMorphBoxes.length > 0 && (
        <PlotMorphBarPath
          dataSlot="chart-bar"
          dataSeries={seriesIdx}
          path={closedPath}
          boxes={closedMorphBoxes}
          buildPath={buildPath}
          zeroMain={zeroMain}
          fill={`var(--color-${s.key})`}
        />
      )}
      {openMorphBoxes.length > 0 && (
        <PlotMorphBarPath
          dataSlot="chart-bar"
          dataSeries={seriesIdx}
          path={openPath}
          boxes={openMorphBoxes}
          buildPath={buildPath}
          zeroMain={zeroMain}
          fill={`url(#${hatchId(s)})`}
        />
      )}
    </g>
  )
}

export function HorizontalBarsLayer({
  data,
  series,
  visibleSeries,
  spansByKey,
  rounds,
  stacking,
  endRadius,
  openRow,
  hatchId,
  hoveredSeries,
  rowHeightPx,
  plot,
  xOf,
  hasValueLabels,
  currency,
  mode = 'bars',
  onPick,
}: {
  data: Record<string, unknown>[]
  series: Series[]
  visibleSeries: Series[]
  spansByKey: Map<string, [number, number][]>
  rounds: (s: Series, row: number) => boolean
  stacking: Stacking
  endRadius: number
  openRow: number
  hatchId: (series: Series) => string
  hoveredSeries: string | null
  rowHeightPx: number
  plot: PlotRect
  xOf: (value: number) => number
  hasValueLabels: boolean
  currency?: string
  mode?: 'bars' | 'labels'
  onPick?: (rowIndex: number, series: Series | undefined, event: MouseEvent) => void
}) {
  const stacked = stacking !== 'none'
  const lanes = barLanes(rowHeightPx, stacked ? 1 : Math.max(1, visibleSeries.length))
  const fallbackLane: Lane = { offset: rowHeightPx * 0.1, width: rowHeightPx * 0.8 }

  return (
    <g>
      {visibleSeries.map((s, visIdx) => {
        const spans = spansByKey.get(s.key)
        if (!spans) return null
        const lane = (stacked ? lanes[0] : lanes[visIdx]) ?? fallbackLane
        return (
          <HorizontalBarSeriesGroup
            key={`${s.key}:${s.label}`}
            s={s}
            data={data}
            series={series}
            spans={spans}
            rounds={rounds}
            stacked={stacked}
            lane={lane}
            endRadius={endRadius}
            openRow={openRow}
            hatchId={hatchId}
            hoveredSeries={hoveredSeries}
            rowHeightPx={rowHeightPx}
            plot={plot}
            xOf={xOf}
            hasValueLabels={hasValueLabels}
            currency={currency}
            mode={mode}
            onPick={onPick}
          />
        )
      })}
    </g>
  )
}
