import * as React from 'react'
import { px, type LinearScale, type PlotRect } from '@etlo/charts'

const AXIS_LABEL_SIZE_PX = 11

export interface PlotReferenceDef {
  readonly value?: number | undefined
  readonly to?: number | undefined
  readonly x?: string | number | undefined
  readonly label?: string | undefined
}

function renderVerticalEvent(
  line: PlotReferenceDef,
  index: number,
  plot: PlotRect,
  xOfCategory?: (value: string | number) => number | undefined,
) {
  if (line.x === undefined) return null
  const xPos = xOfCategory?.(line.x)
  if (xPos === undefined || !Number.isFinite(xPos)) return null
  if (xPos < plot.x - 1 || xPos > plot.x + plot.width + 1) return null
  const x = px(xPos)
  return (
    <g key={index}>
      <line
        data-slot="chart-event"
        x1={x}
        x2={x}
        y1={px(plot.y)}
        y2={px(plot.y + plot.height)}
        stroke="var(--chart-goal)"
        strokeWidth={1.5}
        strokeDasharray="5 4"
      />
      {line.label && (
        <text
          data-slot="chart-goal-label"
          x={px(x - 5)}
          y={px(plot.y + 13)}
          textAnchor="end"
          fontSize={AXIS_LABEL_SIZE_PX}
          className="fill-chart-axis"
        >
          {line.label}
        </text>
      )}
    </g>
  )
}

function renderVerticalBand(
  line: PlotReferenceDef,
  index: number,
  plot: PlotRect,
  yScale: LinearScale,
  bandClipId: string,
) {
  if (line.value === undefined || line.to === undefined) return null
  const y1 = yScale.map(line.value)
  const y2 = yScale.map(line.to)
  if (!Number.isFinite(y1) || !Number.isFinite(y2)) return null
  const rawTop = Math.min(y1, y2)
  const rawBottom = Math.max(y1, y2)
  const visibleTop = Math.max(plot.y, rawTop)
  const visibleBottom = Math.min(plot.y + plot.height, rawBottom)
  if (visibleBottom <= visibleTop) return null
  return (
    <g key={index} pointerEvents="none">
      <g clipPath={`url(#${bandClipId})`}>
        <rect
          data-slot="chart-band"
          x={px(plot.x)}
          y={px(rawTop)}
          width={px(plot.width)}
          height={px(rawBottom - rawTop)}
          fill="var(--chart-goal)"
          fillOpacity={0.12}
          stroke="var(--chart-goal)"
          strokeOpacity={0.35}
          strokeDasharray="4 4"
        />
      </g>
      {line.label && (
        <text
          data-slot="chart-goal-label"
          x={px(plot.x + 6)}
          y={px(visibleTop + 13)}
          fontSize={AXIS_LABEL_SIZE_PX}
          className="fill-chart-axis"
        >
          {line.label}
        </text>
      )}
    </g>
  )
}

function renderVerticalReference(
  line: PlotReferenceDef,
  index: number,
  plot: PlotRect,
  yScale: LinearScale,
  bandClipId: string,
  xOfCategory?: (value: string | number) => number | undefined,
) {
  if (line.x !== undefined) return renderVerticalEvent(line, index, plot, xOfCategory)
  if (line.value === undefined) return null
  if (line.to !== undefined) return renderVerticalBand(line, index, plot, yScale, bandClipId)
  const yPos = yScale.map(line.value)
  if (!Number.isFinite(yPos) || yPos < plot.y - 1 || yPos > plot.y + plot.height + 1) return null
  const y = px(yPos)
  return (
    <g key={index}>
      <line
        data-slot="chart-goal"
        x1={px(plot.x)}
        x2={px(plot.x + plot.width)}
        y1={y}
        y2={y}
        stroke="var(--chart-goal)"
        strokeWidth={1.5}
        strokeDasharray="5 4"
      />
      {line.label && (
        <text
          data-slot="chart-goal-label"
          x={px(plot.x + 6)}
          y={px(y + 13)}
          fontSize={AXIS_LABEL_SIZE_PX}
          className="fill-chart-axis"
        >
          {line.label}
        </text>
      )}
    </g>
  )
}

function renderHorizontalEvent(
  line: PlotReferenceDef,
  index: number,
  plot: PlotRect,
  yOfCategory?: (value: string | number) => number | undefined,
) {
  if (line.x === undefined) return null
  const yPos = yOfCategory?.(line.x)
  if (yPos === undefined || !Number.isFinite(yPos)) return null
  if (yPos < plot.y - 1 || yPos > plot.y + plot.height + 1) return null
  const y = px(yPos)
  return (
    <g key={index}>
      <line
        data-slot="chart-event"
        x1={px(plot.x)}
        x2={px(plot.x + plot.width)}
        y1={y}
        y2={y}
        stroke="var(--chart-goal)"
        strokeWidth={1.5}
        strokeDasharray="5 4"
      />
      {line.label && (
        <text
          data-slot="chart-goal-label"
          x={px(plot.x + 6)}
          y={px(y + 13)}
          fontSize={AXIS_LABEL_SIZE_PX}
          className="fill-chart-axis"
        >
          {line.label}
        </text>
      )}
    </g>
  )
}

function renderHorizontalBand(
  line: PlotReferenceDef,
  index: number,
  plot: PlotRect,
  xScale: LinearScale,
  bandClipId: string,
) {
  if (line.value === undefined || line.to === undefined) return null
  const x1 = xScale.map(line.value)
  const x2 = xScale.map(line.to)
  if (!Number.isFinite(x1) || !Number.isFinite(x2)) return null
  const rawLeft = Math.min(x1, x2)
  const rawRight = Math.max(x1, x2)
  const visibleLeft = Math.max(plot.x, rawLeft)
  const visibleRight = Math.min(plot.x + plot.width, rawRight)
  if (visibleRight <= visibleLeft) return null
  return (
    <g key={index} pointerEvents="none">
      <g clipPath={`url(#${bandClipId})`}>
        <rect
          data-slot="chart-band"
          x={px(rawLeft)}
          y={px(plot.y)}
          width={px(rawRight - rawLeft)}
          height={px(plot.height)}
          fill="var(--chart-goal)"
          fillOpacity={0.12}
          stroke="var(--chart-goal)"
          strokeOpacity={0.35}
          strokeDasharray="4 4"
        />
      </g>
      {line.label && (
        <text
          data-slot="chart-goal-label"
          x={px(visibleLeft + 6)}
          y={px(plot.y + 13)}
          fontSize={AXIS_LABEL_SIZE_PX}
          className="fill-chart-axis"
        >
          {line.label}
        </text>
      )}
    </g>
  )
}

function renderHorizontalReference(
  line: PlotReferenceDef,
  index: number,
  plot: PlotRect,
  xScale: LinearScale,
  bandClipId: string,
  yOfCategory?: (value: string | number) => number | undefined,
) {
  if (line.x !== undefined) return renderHorizontalEvent(line, index, plot, yOfCategory)
  if (line.value === undefined) return null
  if (line.to !== undefined) return renderHorizontalBand(line, index, plot, xScale, bandClipId)
  const xPos = xScale.map(line.value)
  if (!Number.isFinite(xPos) || xPos < plot.x - 1 || xPos > plot.x + plot.width + 1) return null
  const x = px(xPos)
  return (
    <g key={index}>
      <line
        data-slot="chart-goal"
        x1={x}
        x2={x}
        y1={px(plot.y)}
        y2={px(plot.y + plot.height)}
        stroke="var(--chart-goal)"
        strokeWidth={1.5}
        strokeDasharray="5 4"
      />
      {line.label && (
        <text
          data-slot="chart-goal-label"
          x={px(x)}
          y={px(plot.y - 5)}
          textAnchor="middle"
          fontSize={AXIS_LABEL_SIZE_PX}
          className="fill-chart-axis"
        >
          {line.label}
        </text>
      )}
    </g>
  )
}

function isBandRef(line: PlotReferenceDef): boolean {
  return line.x === undefined && line.value !== undefined && line.to !== undefined
}

export function PlotReferenceLines({
  lines,
  across,
  plot,
  valueScale,
  categoryCoord,
  filter = 'all',
}: {
  lines: readonly PlotReferenceDef[] | undefined
  across: 'x' | 'y'
  plot: PlotRect
  valueScale: LinearScale
  categoryCoord?: (value: string | number) => number | undefined
  filter?: 'all' | 'bands' | 'lines'
}) {
  const bandClipId = `ref-band-${React.useId().replaceAll(':', '')}`
  if (!lines?.length) return null
  const hasBands = filter !== 'lines' && lines.some(isBandRef)
  return (
    <>
      {hasBands && (
        <defs>
          <clipPath id={bandClipId}>
            <rect x={plot.x} y={plot.y} width={plot.width} height={plot.height} />
          </clipPath>
        </defs>
      )}
      {lines.map((line, index) => {
        if (filter === 'bands' && !isBandRef(line)) return null
        if (filter === 'lines' && isBandRef(line)) return null
        return across === 'y'
          ? renderVerticalReference(line, index, plot, valueScale, bandClipId, categoryCoord)
          : renderHorizontalReference(line, index, plot, valueScale, bandClipId, categoryCoord)
      })}
    </>
  )
}
