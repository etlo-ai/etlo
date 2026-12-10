import { useId, type KeyboardEvent, type MouseEvent, type TouchEvent } from 'react'
import { computePlotRect, createCategoryScale, createLinearScale, px } from '@etlo/charts'
import { ChartContainer, ChartTooltipFrame, useChartSize } from '~/components/ui/chart'
import {
  ChartPlotSurface,
  PlotAnimatedGroup,
  PlotGrid,
  PlotHoverCursor,
  PlotProvider,
  PlotReferenceLines,
  PlotXCategoryAxis,
  PlotYAxis,
  stepAxisEvent,
} from '~/components/ui/chart-plot'
import { valueDomain, type Result } from '~/features/dashboard/widgets/chart-series'
import { useChartAnimates } from '~/features/dashboard/widgets/chart-animation'
import { createChartHoverStore } from '~/features/dashboard/widgets/chart-hover-store'
import { axisLayout } from '~/features/dashboard/widgets/chart-interaction'
import { BAR_CATEGORY_GAP } from '~/features/dashboard/widgets/dense-bars'
import type { ChartPick } from '~/features/dashboard/drill/drill-actions'
import { tickStyle } from '~/features/dashboard/widgets/print-style'
import { waterfallSteps, type StepKind, type WaterfallStep } from '~/features/dashboard/widgets/waterfall'
import { waterfallBridges } from '~/features/dashboard/widgets/waterfall-bridges'
import { textWidth } from '~/features/dashboard/text/text-fit'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { WidgetDef } from '~/lib/engine'
import { formatValue } from '~/lib/format'
import { useCornerRadius } from '~/lib/use-appearance'
import { cn } from '~/lib/cn'
import { WidgetEmpty } from '~/features/dashboard/widgets/widget-empty'

interface WaterfallWidgetProps {
  widget: WidgetDef
  result: Result
  currency?: string
  onPick?: (pick: ChartPick) => void
}

const STEP_COLORS: Record<StepKind, { label: string; color: string }> = {
  rise: { label: 'Rise', color: 'var(--chart-2)' },
  fall: { label: 'Fall', color: 'var(--chart-5)' },
  total: { label: 'Total', color: 'var(--chart-1)' },
}

const FLAT_MARK_PX = 2

interface WaterfallBar {
  label: string
  range: [number, number]
  step: WaterfallStep
}

interface WaterfallCanvasProps {
  widget: WidgetDef
  bars: readonly WaterfallBar[]
  steps: readonly WaterfallStep[]
  domain: ReturnType<typeof valueDomain>
  radius: number
  animate: boolean
  durationMs: number
  tick: (value: number) => string
  signed: (value: number) => string
  format: (value: number) => string
  onBarClick?: (bar: WaterfallBar, event: MouseEvent) => void
}

function WaterfallBarsLayer({
  bars,
  xScale,
  yScale,
  radius,
  onBarClick,
}: {
  bars: readonly WaterfallBar[]
  xScale: ReturnType<typeof createCategoryScale>
  yScale: ReturnType<typeof createLinearScale>
  radius: number
  onBarClick?: (bar: WaterfallBar, event: MouseEvent) => void
}) {
  const exactWidth = xScale.bandWidthPx * (1 - 2 * BAR_CATEGORY_GAP)
  const barWidth = exactWidth > 1 ? Math.round(exactWidth) : Math.max(1, exactWidth)
  const barInset = xScale.bandWidthPx * BAR_CATEGORY_GAP
  return (
    <g>
      {bars.map((bar, i) => {
        const yLow = yScale.map(bar.range[0])
        const yHigh = yScale.map(bar.range[1])
        const rawHeight = Math.abs(yLow - yHigh)
        const height = Math.max(FLAT_MARK_PX, rawHeight)
        const top = rawHeight < FLAT_MARK_PX ? Math.max(yLow, yHigh) - FLAT_MARK_PX : Math.min(yLow, yHigh)
        return (
          <rect
            key={i}
            data-slot="chart-bar"
            data-step={bar.step.kind}
            x={px(xScale.bandStartPx(i) + barInset)}
            y={px(top)}
            width={px(barWidth)}
            height={px(height)}
            rx={radius}
            ry={radius}
            fill={`var(--color-${bar.step.kind})`}
            className={cn(onBarClick && 'cursor-pointer')}
            onClick={onBarClick ? (event) => onBarClick(bar, event) : undefined}
          />
        )
      })}
    </g>
  )
}

function WaterfallBridgesLayer({ bridges }: { bridges: ReturnType<typeof waterfallBridges> }) {
  if (bridges.length === 0) return null
  return (
    <g pointerEvents="none">
      {bridges.map((bridge, i) => (
        <line
          key={i}
          x1={px(bridge.x1)}
          x2={px(bridge.x2)}
          y1={px(bridge.y)}
          y2={px(bridge.y)}
          stroke="var(--chart-grid)"
          strokeWidth={1}
          strokeDasharray="3 3"
        />
      ))}
    </g>
  )
}

interface WaterfallHover {
  readonly row: number
  readonly y: number
}

function sameWaterfallHover(a: WaterfallHover, b: WaterfallHover): boolean {
  return a.row === b.row && Math.abs(a.y - b.y) < 1
}

function WaterfallHoverTooltip({
  hoverStore,
  bars,
  xScale,
  signed,
  format,
}: {
  hoverStore: ReturnType<typeof createChartHoverStore<WaterfallHover>>
  bars: readonly WaterfallBar[]
  xScale: ReturnType<typeof createCategoryScale>
  signed: (value: number) => string
  format: (value: number) => string
}) {
  const hovered = useStore(hoverStore)
  if (!hovered) return null
  const bar = bars[hovered.row]
  if (!bar) return null
  return (
    <ChartTooltipFrame coordinate={{ x: xScale.xOf(hovered.row), y: hovered.y }}>
      <div className="font-medium wrap-anywhere">{bar.label}</div>
      <StepTooltip step={bar.step} signed={signed} format={format} />
    </ChartTooltipFrame>
  )
}

function WaterfallHoverBand({
  rowStore,
  plot,
  xScale,
}: {
  rowStore: ReturnType<typeof createChartHoverStore<number>>
  plot: ReturnType<typeof computePlotRect>
  xScale: ReturnType<typeof createCategoryScale>
}) {
  const hoveredRow = useStore(rowStore)
  if (hoveredRow === null) return null
  return (
    <PlotHoverCursor plot={plot} mode="band" xPx={xScale.xOf(hoveredRow)} bandWidthPx={xScale.bandWidthPx} />
  )
}

function buildWaterfallScales(
  widget: WidgetDef,
  bars: readonly WaterfallBar[],
  steps: readonly WaterfallStep[],
  domain: WaterfallCanvasProps['domain'],
  size: { width: number; height: number },
) {
  const titles = axisLayout(widget)
  const plot = computePlotRect(size.width, size.height, {
    top: 8,
    right: 8,
    bottom: titles.xHeight ?? 30,
    left: titles.leftWidth,
  })
  const yScale = createLinearScale({
    dataMin: steps.reduce((low, s) => Math.min(low, s.from, s.to), 0),
    dataMax: steps.reduce((high, s) => Math.max(high, s.from, s.to), 0),
    rangeStartPx: plot.y + plot.height,
    rangeEndPx: plot.y,
    domain,
  })
  const xScale = createCategoryScale({
    count: bars.length,
    rangeStartPx: plot.x,
    rangeEndPx: plot.x + plot.width,
    banded: true,
  })
  return { titles, plot, yScale, xScale }
}

function waterfallOrigin(
  plot: ReturnType<typeof computePlotRect>,
  yScale: ReturnType<typeof createLinearScale>,
): string {
  return `0px ${px(Math.min(plot.y + plot.height, Math.max(plot.y, yScale.map(0))))}px`
}

function WaterfallClipDef({
  clip,
  clipId,
  plot,
}: {
  clip: boolean
  clipId: string
  plot: ReturnType<typeof computePlotRect>
}) {
  if (!clip) return null
  return (
    <defs>
      <clipPath id={clipId}>
        <rect x={plot.x} y={plot.y} width={plot.width} height={plot.height} />
      </clipPath>
    </defs>
  )
}

function WaterfallCanvas({
  widget,
  bars,
  steps,
  domain,
  radius,
  animate,
  durationMs,
  tick,
  signed,
  format,
  onBarClick,
}: WaterfallCanvasProps) {
  const size = useChartSize()
  const clipId = `wf-clip-${useId().replaceAll(':', '')}`
  const hoverStore = useLocalStore(() => createChartHoverStore<WaterfallHover>(sameWaterfallHover))
  const rowStore = useLocalStore(() => createChartHoverStore<number>())
  if (!size) return null

  const { titles, plot, yScale, xScale } = buildWaterfallScales(widget, bars, steps, domain, size)
  const bridges = waterfallBridges(steps, plot, yScale.map)
  const labels = bars.map((b) => b.label)
  const clipped = domain !== undefined

  function updatePointer(clientX: number, clientY: number, rect: DOMRect) {
    const y = clientY - rect.top
    if (y < plot.y || y > plot.y + plot.height) {
      hoverStore.clear()
      rowStore.clear()
      return
    }
    const row = xScale.indexAt(clientX - rect.left)
    rowStore.set(row)
    hoverStore.set(row === null ? null : { row, y })
  }

  function handleMove(event: MouseEvent<HTMLDivElement>) {
    updatePointer(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect())
  }

  function handleTouch(event: TouchEvent<HTMLDivElement>) {
    const touch = event.touches[0]
    if (touch) updatePointer(touch.clientX, touch.clientY, event.currentTarget.getBoundingClientRect())
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const next = stepAxisEvent(rowStore.getSnapshot(), bars.length, event)
    if (next === undefined) return
    event.preventDefault()
    rowStore.set(next)
    hoverStore.set(next === null ? null : { row: next, y: plot.y + plot.height / 2 })
  }

  function handleLeave() {
    hoverStore.clear()
    rowStore.clear()
  }

  return (
    <PlotProvider
      value={{
        width: size.width,
        height: size.height,
        plot,
        xCategory: xScale,
        xLinear: null,
        yLeft: yScale,
        yRight: null,
      }}
      hoveredRow={null}
    >
      <ChartPlotSurface
        width={size.width}
        height={size.height}
        plot={plot}
        tabIndex={0}
        ariaLabel={widget.title || 'Waterfall chart'}
        onMouseMove={handleMove}
        onMouseLeave={handleLeave}
        onTouchStart={handleTouch}
        onTouchMove={handleTouch}
        onKeyDown={handleKeyDown}
        onBlur={handleLeave}
        tooltip={
          <WaterfallHoverTooltip
            hoverStore={hoverStore}
            bars={bars}
            xScale={xScale}
            signed={signed}
            format={format}
          />
        }
      >
        <PlotGrid plot={plot} yTicks={yScale.ticks} yScale={yScale} />
        <PlotYAxis
          plot={plot}
          scale={yScale}
          side="left"
          format={tick}
          axisLabel={widget.yAxis?.label?.trim()}
          widthPx={titles.leftWidth}
        />
        <PlotXCategoryAxis
          plot={plot}
          labels={labels}
          banded
          axisLabel={widget.xAxis?.label?.trim()}
          measureWidthPx={textWidth}
        />
        <WaterfallHoverBand rowStore={rowStore} plot={plot} xScale={xScale} />
        <WaterfallBridgesLayer bridges={bridges} />
        <PlotReferenceLines
          lines={widget.referenceLines}
          across="y"
          plot={plot}
          valueScale={yScale}
          categoryCoord={(value) => {
            const idx = labels.indexOf(String(value))
            return idx >= 0 ? xScale.xOf(idx) : undefined
          }}
          filter="bands"
        />
        <WaterfallClipDef clip={clipped} clipId={clipId} plot={plot} />
        <PlotAnimatedGroup
          animate={animate}
          durationMs={durationMs}
          kind="bar"
          clipPath={clipped ? `url(#${clipId})` : undefined}
          origin={waterfallOrigin(plot, yScale)}
        >
          <WaterfallBarsLayer
            bars={bars}
            xScale={xScale}
            yScale={yScale}
            radius={radius}
            onBarClick={onBarClick}
          />
        </PlotAnimatedGroup>
        <PlotReferenceLines
          lines={widget.referenceLines}
          across="y"
          plot={plot}
          valueScale={yScale}
          categoryCoord={(value) => {
            const idx = labels.indexOf(String(value))
            return idx >= 0 ? xScale.xOf(idx) : undefined
          }}
          filter="lines"
        />
      </ChartPlotSurface>
    </PlotProvider>
  )
}

export function WaterfallWidget({ widget, result, currency, onPick }: WaterfallWidgetProps) {
  const { animate, drawingKey, durationMs } = useChartAnimates(result, { bars: 0, points: 0 })
  const radius = Math.min(2, useCornerRadius())
  const waterfall = waterfallSteps(widget, result)
  if (waterfall.steps.length === 0) return <WidgetEmpty />
  const bars: WaterfallBar[] = waterfall.steps.map((step) => ({
    label: step.label,
    range: [Math.min(step.from, step.to), Math.max(step.from, step.to)],
    step,
  }))
  const format = (value: number) => formatValue(value, { ...waterfall.print, currency })
  const tick = (value: number) => formatValue(value, { ...tickStyle(waterfall.print), currency })
  const signed = (value: number) => (value > 0 ? `+${format(value)}` : format(value))
  const floor = waterfall.steps.reduce((low, step) => Math.min(low, step.from, step.to), 0)
  const domain = valueDomain(widget.yAxis, floor)

  function barClick(bar: WaterfallBar, event: MouseEvent) {
    if (bar.step.value === null || !onPick) return
    onPick({
      x: { column: waterfall.x, value: bar.step.value },
      anchor: { x: event.clientX, y: event.clientY },
    })
  }

  return (
    <ChartContainer key={drawingKey} config={STEP_COLORS} className="aspect-auto h-full min-h-24 w-full">
      <WaterfallCanvas
        widget={widget}
        bars={bars}
        steps={waterfall.steps}
        domain={domain}
        radius={radius}
        animate={animate}
        durationMs={durationMs}
        tick={tick}
        signed={signed}
        format={format}
        onBarClick={onPick ? barClick : undefined}
      />
    </ChartContainer>
  )
}

interface StepTooltipProps {
  step: WaterfallStep
  signed: (value: number) => string
  format: (value: number) => string
}

function StepTooltip({ step, signed, format }: StepTooltipProps) {
  const swatch = (
    <span className="size-2 shrink-0 rounded-xs" style={{ background: STEP_COLORS[step.kind].color }} />
  )
  if (step.kind === 'total') {
    return (
      <div className="flex w-full items-center gap-2">
        {swatch}
        <span className="text-muted-foreground mr-auto pr-4">Total</span>
        <span className="font-mono font-medium tabular-nums">{format(step.to)}</span>
      </div>
    )
  }
  return (
    <div className="grid w-full gap-1">
      <div className="flex items-center gap-2">
        {swatch}
        <span className="text-muted-foreground mr-auto pr-4">Change</span>
        <span className="font-mono font-medium tabular-nums">{signed(step.change)}</span>
      </div>
      <div className="flex items-center gap-2">
        <span className="size-2 shrink-0" />
        <span className="text-muted-foreground mr-auto pr-4">Total after</span>
        <span className="font-mono font-medium tabular-nums">{format(step.to)}</span>
      </div>
    </div>
  )
}
