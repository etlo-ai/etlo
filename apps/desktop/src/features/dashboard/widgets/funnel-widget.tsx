import { Fragment, type MouseEvent } from 'react'
import { cn } from '~/lib/cn'
import { tooltipSide } from '~/components/ui/chart-tooltip-side'
import { FOCUS_RING } from '~/components/ui/focus'
import { POPUP_SURFACE } from '~/components/ui/surface'
import type { ChartPick } from '~/features/dashboard/drill/drill-actions'
import type { Result } from '~/features/dashboard/widgets/chart-series'
import { TooltipFacts, type TooltipFact } from '~/features/dashboard/widgets/chart-tooltip-content'
import { barEndRadius } from '~/features/dashboard/widgets/dense-bars'
import {
  funnelLayout,
  funnelRibbon,
  funnelSteps,
  type FunnelLayout,
  type FunnelStep,
} from '~/features/dashboard/widgets/funnel'
import { createFunnelWidgetStore, type FunnelHover } from '~/features/dashboard/widgets/funnel-widget-store'
import { useElementSize } from '~/hooks/use-element-width'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { WidgetDef } from '~/lib/engine'
import { formatValue } from '~/lib/format'
import { useCornerRadius } from '~/lib/use-appearance'
import { WidgetEmpty } from '~/features/dashboard/widgets/widget-empty'

interface FunnelWidgetProps {
  widget: WidgetDef
  result: Result
  currency?: string
  pinnedColors?: ReadonlyMap<string, string>
  onPick?: (pick: ChartPick) => void
}

const TOOLTIP_ESTIMATED_HEIGHT_PX = 120
const VERTICAL_TOOLTIP_TOP_PX = 44

function formatPercent(value: number) {
  return formatValue(value, { format: 'percent' })
}

function verticalGridColumns(stepCount: number) {
  if (stepCount <= 1) return 'minmax(0, 1fr)'
  return Array.from({ length: stepCount * 2 - 1 }, (_, slot) =>
    slot % 2 === 0 ? 'minmax(0, 1.5fr)' : 'minmax(2.25rem, 0.75fr)',
  ).join(' ')
}

function hoverAnchor(
  element: HTMLElement,
  index: number,
  stepCount: number,
  layout: FunnelLayout,
  containerWidthPx: number,
): FunnelHover {
  const container = element.closest<HTMLElement>('[data-funnel="root"]')
  const fallbackX = containerWidthPx > 0 ? ((index + 0.5) / Math.max(stepCount, 1)) * containerWidthPx : 0
  if (!container) return { index, anchorXPx: fallbackX, anchorYPx: VERTICAL_TOOLTIP_TOP_PX }
  const containerRect = container.getBoundingClientRect()
  const stepRect = element.getBoundingClientRect()
  const measuredX = stepRect.width > 0 ? stepRect.left - containerRect.left + stepRect.width / 2 : fallbackX
  const anchorYPx =
    layout === 'vertical' ? VERTICAL_TOOLTIP_TOP_PX : Math.max(4, stepRect.top - containerRect.top)
  return { index, anchorXPx: measuredX, anchorYPx }
}

function tooltipTopPx(anchorYPx: number, containerHeightPx: number) {
  if (containerHeightPx <= 0) return Math.max(4, anchorYPx)
  const maxTop = Math.max(4, containerHeightPx - TOOLTIP_ESTIMATED_HEIGHT_PX)
  return Math.max(4, Math.min(anchorYPx, maxTop))
}

function droppedText(step: FunnelStep, formatExact: (value: unknown) => string) {
  if (step.dropped === null) return null
  const prefix = step.dropped > 0 ? '−' : ''
  const count = `${prefix}${formatExact(step.dropped)}`
  return step.previousLabel ? `${count} from ${step.previousLabel}` : count
}

function stepFacts(step: FunnelStep, formatExact: (value: unknown) => string): TooltipFact[] {
  const facts: TooltipFact[] = [{ label: 'Count', valueText: formatExact(step.count) }]
  if (step.share !== null) facts.push({ label: 'Of first step', valueText: formatPercent(step.share) })
  if (step.conversion !== null) {
    facts.push({ label: 'Step conversion', valueText: formatPercent(step.conversion) })
  }
  const dropped = droppedText(step, formatExact)
  if (dropped !== null) facts.push({ label: 'Dropped', valueText: dropped })
  return facts
}

function stepAnchor(event: MouseEvent<HTMLElement>): ChartPick['anchor'] {
  const byKeyboard = event.detail === 0
  if (!byKeyboard) return { x: event.clientX, y: event.clientY }
  const rect = event.currentTarget.getBoundingClientRect()
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
}

const STEP_PICKABLE = `cursor-pointer ${FOCUS_RING}`

export function FunnelWidget({ widget, result, currency, pinnedColors, onPick }: FunnelWidgetProps) {
  const [containerRef, containerSize] = useElementSize()
  const hoverStore = useLocalStore(createFunnelWidgetStore)
  const hover = useStore(hoverStore)
  const radius = barEndRadius(useCornerRadius())
  const funnel = funnelSteps(widget, result, pinnedColors)
  if (funnel.steps.length === 0) return <WidgetEmpty />

  const layout = funnelLayout(funnel.steps.length, containerSize.width)
  const formatCount = (value: unknown) => formatValue(value, { ...funnel.print, currency })
  const formatExact = (value: unknown) => formatValue(value, { ...funnel.print, compact: false, currency })

  function pickStep(step: FunnelStep, anchor: ChartPick['anchor']) {
    onPick?.({ x: { column: funnel.x, value: step.value }, anchor })
  }

  function hoverStep(index: number, element: HTMLElement) {
    hoverStore.hover(hoverAnchor(element, index, funnel.steps.length, layout, containerSize.width))
  }

  const hoveredStep = hover ? funnel.steps[hover.index] : undefined
  const hoveredIndex = hoveredStep && hover ? hover.index : null

  return (
    <div
      ref={containerRef}
      data-funnel="root"
      className="relative h-full w-full"
      onMouseLeave={() => hoverStore.leave()}
    >
      {layout === 'vertical' ? (
        <VerticalFunnel
          steps={funnel.steps}
          radius={radius}
          hoveredIndex={hoveredIndex}
          formatCount={formatCount}
          onHoverStep={hoverStep}
          onLeaveStep={hoverStore.leave}
          onPickStep={onPick ? pickStep : undefined}
        />
      ) : (
        <HorizontalFunnel
          steps={funnel.steps}
          radius={radius}
          hoveredIndex={hoveredIndex}
          formatCount={formatCount}
          onHoverStep={hoverStep}
          onLeaveStep={hoverStore.leave}
          onPickStep={onPick ? pickStep : undefined}
        />
      )}
      {hover && hoveredStep && (
        <FunnelTooltip
          step={hoveredStep}
          hover={hover}
          containerWidthPx={containerSize.width}
          containerHeightPx={containerSize.height}
          formatExact={formatExact}
        />
      )}
    </div>
  )
}

interface FunnelLayoutProps {
  steps: FunnelStep[]
  radius: number
  hoveredIndex: number | null
  formatCount: (value: unknown) => string
  onHoverStep: (index: number, element: HTMLElement) => void
  onLeaveStep: (index: number) => void
  onPickStep: ((step: FunnelStep, anchor: ChartPick['anchor']) => void) | undefined
}

function VerticalFunnel({
  steps,
  radius,
  hoveredIndex,
  formatCount,
  onHoverStep,
  onLeaveStep,
  onPickStep,
}: FunnelLayoutProps) {
  const singleStep = steps.length === 1
  return (
    <div
      data-funnel="vertical"
      className={cn(
        'grid h-full w-full grid-rows-[auto_minmax(4.5rem,1fr)_auto] items-stretch',
        singleStep && 'mx-auto max-w-48',
      )}
      style={{ gridTemplateColumns: verticalGridColumns(steps.length) }}
    >
      {steps.map((step, i) => {
        const nextStep = steps[i + 1]
        return (
          <Fragment key={i}>
            <VerticalStepColumn
              index={i}
              step={step}
              radius={radius}
              hoveredIndex={hoveredIndex}
              formatCount={formatCount}
              onHoverStep={onHoverStep}
              onLeaveStep={onLeaveStep}
              onPickStep={onPickStep}
            />
            {nextStep && (
              <FunnelConnector
                column={i * 2 + 2}
                fromStep={step}
                toStep={nextStep}
                highlighted={hoveredIndex === i || hoveredIndex === i + 1}
              />
            )}
          </Fragment>
        )
      })}
    </div>
  )
}

interface VerticalStepColumnProps {
  index: number
  step: FunnelStep
  radius: number
  hoveredIndex: number | null
  formatCount: (value: unknown) => string
  onHoverStep: (index: number, element: HTMLElement) => void
  onLeaveStep: (index: number) => void
  onPickStep: ((step: FunnelStep, anchor: ChartPick['anchor']) => void) | undefined
}

function VerticalStepColumn({
  index,
  step,
  radius,
  hoveredIndex,
  formatCount,
  onHoverStep,
  onLeaveStep,
  onPickStep,
}: VerticalStepColumnProps) {
  const isHovered = hoveredIndex === index
  const dimmed = hoveredIndex !== null && !isHovered
  const shareText = step.share !== null ? formatPercent(step.share) : '—'

  return (
    <button
      type="button"
      aria-label={step.label}
      aria-disabled={onPickStep === undefined}
      tabIndex={onPickStep ? 0 : -1}
      data-funnel="step"
      data-step-index={index}
      style={{ gridColumn: index * 2 + 1, gridRow: '1 / 4' }}
      className={cn(
        'row-span-3 grid cursor-default grid-rows-subgrid rounded-md',
        isHovered && 'bg-subtle',
        onPickStep && STEP_PICKABLE,
      )}
      onMouseEnter={(event) => onHoverStep(index, event.currentTarget)}
      onMouseLeave={() => onLeaveStep(index)}
      onFocus={(event) => onHoverStep(index, event.currentTarget)}
      onBlur={() => onLeaveStep(index)}
      onClick={onPickStep && ((event) => onPickStep(step, stepAnchor(event)))}
    >
      <span className="flex min-w-0 flex-col items-center justify-end px-1 pt-1 pb-3 text-center">
        <span className="text-foreground text-sm leading-tight font-semibold tabular-nums">{shareText}</span>
        <span className="text-muted-foreground mt-0.5 max-w-full truncate text-2xs leading-tight tabular-nums">
          {formatCount(step.count)}
        </span>
      </span>
      <span className="border-divider flex h-full items-end border-b">
        <span
          data-funnel="bar"
          className={cn('w-full transition-opacity duration-150', dimmed && 'opacity-70')}
          style={{
            height: `${step.width * 100}%`,
            minHeight: step.width > 0 ? '2px' : undefined,
            background: step.color,
            borderTopLeftRadius: radius,
            borderTopRightRadius: radius,
          }}
        />
      </span>
      <span className="flex min-w-0 items-baseline justify-center gap-1 px-1 pt-2 pb-1 text-xs">
        <span className="text-muted-foreground shrink-0 font-mono text-2xs tabular-nums">{index + 1}</span>
        <span className="text-muted-foreground truncate">{step.label}</span>
      </span>
    </button>
  )
}

interface FunnelConnectorProps {
  column: number
  fromStep: FunnelStep
  toStep: FunnelStep
  highlighted: boolean
}

function FunnelConnector({ column, fromStep, toStep, highlighted }: FunnelConnectorProps) {
  const ribbon = funnelRibbon(fromStep.width, toStep.width)
  return (
    <div
      style={{ gridColumn: column, gridRow: '2 / 3' }}
      className="border-divider relative flex h-full items-center justify-center border-b"
    >
      {ribbon && (
        <svg
          data-funnel="ribbon"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 h-full w-full"
        >
          <polygon points={ribbon.points} fill={fromStep.color} fillOpacity={highlighted ? 0.16 : 0.09} />
          <line
            x1="0"
            y1={ribbon.fromY}
            x2="100"
            y2={ribbon.toY}
            stroke={fromStep.color}
            strokeOpacity={highlighted ? 0.32 : 0.16}
            strokeWidth="1"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      )}
      {toStep.conversion !== null && (
        <span
          data-funnel="conversion"
          className={cn(
            'bg-card relative z-10 rounded-full px-1.5 py-0.5 text-2xs font-medium whitespace-nowrap tabular-nums',
            highlighted ? 'text-foreground' : 'text-muted-foreground',
          )}
        >
          {formatPercent(toStep.conversion)}
        </span>
      )}
    </div>
  )
}

function HorizontalFunnel({
  steps,
  radius,
  hoveredIndex,
  formatCount,
  onHoverStep,
  onLeaveStep,
  onPickStep,
}: FunnelLayoutProps) {
  return (
    <div data-funnel="horizontal" className="flex h-full flex-col gap-1 overflow-y-auto">
      {steps.map((step, i) => {
        const isHovered = hoveredIndex === i
        const dimmed = hoveredIndex !== null && !isHovered
        return (
          <button
            key={i}
            type="button"
            aria-label={step.label}
            aria-disabled={onPickStep === undefined}
            tabIndex={onPickStep ? 0 : -1}
            data-funnel="step"
            data-step-index={i}
            className={cn(
              'grid max-h-11 min-h-7 flex-1 shrink-0 cursor-default grid-cols-[minmax(0,min(8.5rem,36%))_minmax(0,1fr)_auto] items-center gap-3 rounded-md px-2 text-left text-xs',
              isHovered && 'bg-subtle',
              onPickStep && STEP_PICKABLE,
            )}
            onMouseEnter={(event) => onHoverStep(i, event.currentTarget)}
            onMouseLeave={() => onLeaveStep(i)}
            onFocus={(event) => onHoverStep(i, event.currentTarget)}
            onBlur={() => onLeaveStep(i)}
            onClick={onPickStep && ((event) => onPickStep(step, stepAnchor(event)))}
          >
            <span className="flex min-w-0 items-baseline gap-1.5">
              <span className="text-muted-foreground shrink-0 font-mono text-2xs tabular-nums">{i + 1}</span>
              <span className="text-muted-foreground truncate">{step.label}</span>
            </span>
            <span className="border-divider flex h-full items-center border-l">
              <span
                data-funnel="bar"
                className={cn('h-[68%] min-h-3.5 transition-opacity duration-150', dimmed && 'opacity-70')}
                style={{
                  width: `${step.width * 100}%`,
                  minWidth: step.width > 0 ? '2px' : undefined,
                  background: step.color,
                  borderTopRightRadius: radius,
                  borderBottomRightRadius: radius,
                }}
              />
            </span>
            <span className="flex items-baseline justify-end gap-2 whitespace-nowrap tabular-nums">
              {step.share !== null && (
                <span className="text-foreground font-semibold">{formatPercent(step.share)}</span>
              )}
              <span className="text-muted-foreground text-2xs">{formatCount(step.count)}</span>
            </span>
          </button>
        )
      })}
    </div>
  )
}

interface FunnelTooltipProps {
  step: FunnelStep
  hover: FunnelHover
  containerWidthPx: number
  containerHeightPx: number
  formatExact: (value: unknown) => string
}

function FunnelTooltip({
  step,
  hover,
  containerWidthPx,
  containerHeightPx,
  formatExact,
}: FunnelTooltipProps) {
  const placed = tooltipSide(hover.anchorXPx, containerWidthPx)
  const top = tooltipTopPx(hover.anchorYPx, containerHeightPx)
  const rows = stepFacts(step, formatExact)

  return (
    <div
      style={{ top }}
      className={cn(
        'pointer-events-none absolute inset-x-0 z-(--z-sticky) flex',
        placed.side === 'left-of-point' && 'flex-row-reverse',
      )}
    >
      <div
        className="min-w-0 shrink"
        style={{ flexBasis: placed.side === 'right-of-point' ? placed.fromLeftPx : placed.fromRightPx }}
      />
      <div
        data-slot="chart-tooltip"
        className={cn(
          POPUP_SURFACE,
          'grid max-w-full min-w-44 shrink-0 items-start gap-1.5 px-3 py-1.5 text-xs',
        )}
      >
        <TooltipFacts header={step.label} color={step.color} rows={rows} />
      </div>
    </div>
  )
}
