import * as React from 'react'
import { cn } from '~/lib/cn'
import { Button } from '~/components/ui/button'
import { useDrawnSize } from '~/components/ui/chart-size'
import { tooltipSide } from '~/components/ui/chart-tooltip-side'
import { POPUP_SURFACE } from '~/components/ui/surface'

const APPEARANCES = { light: '', dark: '.dark' } as const

export interface ChartLegendPayload {
  value?: unknown
  dataKey?: string | number
  color?: string
  type?: string
  payload?: Record<string, unknown>
}

const ChartSizeContext = React.createContext<{ width: number; height: number } | null>(null)

function useChartSize() {
  return React.useContext(ChartSizeContext)
}

function SizedChart({ className, children }: { className: string; children: React.ReactNode }) {
  const boxRef = React.useRef<HTMLDivElement>(null)
  const drawn = useDrawnSize(boxRef)
  return (
    <div ref={boxRef} className={cn('relative min-w-0 data-held:overflow-clip', className)}>
      {drawn && (
        <div className="absolute top-0 left-0">
          <ChartSizeContext.Provider value={drawn}>{children}</ChartSizeContext.Provider>
        </div>
      )}
    </div>
  )
}

export type ChartConfig = Record<
  string,
  {
    label?: React.ReactNode
    icon?: React.ComponentType
  } & (
    | { color?: string; appearance?: never }
    | { color?: never; appearance: Record<keyof typeof APPEARANCES, string> }
  )
>

type ChartContextProps = {
  config: ChartConfig
}

const ChartContext = React.createContext<ChartContextProps | null>(null)

function useChart() {
  const context = React.useContext(ChartContext)

  if (!context) {
    throw new Error('useChart must be used within a <ChartContainer />')
  }

  return context
}

function inlineChartColors(config: ChartConfig): {
  vars: Record<string, string> | undefined
  needsStyleTag: boolean
} {
  let vars: Record<string, string> | undefined
  for (const [key, itemConfig] of Object.entries(config)) {
    if (!SAFE_KEY.test(key)) continue
    if (itemConfig.appearance) return { vars: undefined, needsStyleTag: true }
    if (itemConfig.color && SAFE_COLOR.test(itemConfig.color)) {
      vars ??= {}
      vars[`--color-${key}`] = itemConfig.color
    }
  }
  return { vars, needsStyleTag: false }
}

function ChartContainer({
  id,
  className,
  children,
  config,
  header,
  footer,
  aside,
  style,
  ...props
}: React.ComponentProps<'div'> & {
  config: ChartConfig
  children: React.ReactNode
  header?: React.ReactNode
  footer?: React.ReactNode
  aside?: React.ReactNode
}) {
  const uniqueId = React.useId()
  const chartId = `chart-${id ?? uniqueId.replace(/:/g, '')}`
  const { vars, needsStyleTag } = inlineChartColors(config)
  const mergedStyle = vars ? ({ ...vars, ...style } as React.CSSProperties) : style
  const hasAside = aside !== undefined
  const hasVertical = header !== undefined || footer !== undefined
  const sizedClass = hasAside
    ? 'min-h-0 min-w-0 h-full flex-1'
    : hasVertical
      ? 'min-h-0 w-full flex-1'
      : 'size-full'

  return (
    <ChartContext.Provider value={{ config }}>
      <div
        data-slot="chart"
        data-chart={chartId}
        style={mergedStyle}
        className={cn(
          'flex aspect-video justify-center text-xs',
          hasAside ? 'flex-row items-center gap-3' : hasVertical && 'flex-col',
          className,
        )}
        {...props}
      >
        {needsStyleTag && <ChartStyle id={chartId} config={config} />}
        {!hasAside && header}
        <SizedChart className={sizedClass}>{children}</SizedChart>
        {!hasAside && footer}
        {hasAside && aside}
      </div>
    </ChartContext.Provider>
  )
}

const SAFE_KEY = /^[\w-]+$/
const SAFE_COLOR = /^[\w#%().,\s/-]+$/

const ChartStyle = ({ id, config }: { id: string; config: ChartConfig }) => {
  const colorConfig = Object.entries(config).filter(
    ([key, config]) => SAFE_KEY.test(key) && (config.appearance ?? config.color),
  )

  if (!colorConfig.length) {
    return null
  }

  return (
    <style
      dangerouslySetInnerHTML={{
        __html: Object.entries(APPEARANCES)
          .map(
            ([appearance, prefix]) => `
${prefix} [data-chart=${id}] {
${colorConfig
  .map(([key, itemConfig]) => {
    const color =
      itemConfig.appearance?.[appearance as keyof typeof itemConfig.appearance] ?? itemConfig.color
    return color && SAFE_COLOR.test(color) ? `  --color-${key}: ${color};` : null
  })
  .join('\n')}
}
`,
          )
          .join('\n'),
      }}
    />
  )
}

const TOOLTIP_Y_OFFSET_PX = 10

interface TooltipBounds {
  readonly top: number
  readonly bottom: number
}

const TooltipBoundsContext = React.createContext<TooltipBounds | null>(null)

function ChartTooltipBoundsProvider({
  bounds,
  children,
}: {
  bounds: TooltipBounds | null
  children: React.ReactNode
}) {
  return <TooltipBoundsContext.Provider value={bounds}>{children}</TooltipBoundsContext.Provider>
}

function tooltipTopPx(y: number | undefined, minTop: number, maxBottom: number, tipHeight: number): number {
  if (y === undefined || !Number.isFinite(y) || maxBottom <= minTop) return minTop
  if (y + TOOLTIP_Y_OFFSET_PX + tipHeight <= maxBottom) return Math.max(minTop, y + TOOLTIP_Y_OFFSET_PX)
  if (y - tipHeight - TOOLTIP_Y_OFFSET_PX >= minTop) return y - tipHeight - TOOLTIP_Y_OFFSET_PX
  return minTop
}

function ChartTooltipFrame({
  coordinate,
  markRadiusPx,
  className,
  children,
}: {
  coordinate?: { x?: number; y?: number }
  markRadiusPx?: number
  className?: string
  children: React.ReactNode
}) {
  const chartSize = useChartSize()
  const bounds = React.useContext(TooltipBoundsContext)
  const chartWidth = chartSize?.width ?? 0
  const chartHeight = chartSize?.height ?? 0
  const minTop = bounds ? bounds.top : 0
  const maxBottom = bounds ? bounds.bottom : chartHeight
  const wrapRef = React.useRef<HTMLDivElement>(null)
  const tipRef = React.useRef<HTMLDivElement>(null)
  const placed = tooltipSide(coordinate?.x ?? 0, chartWidth, markRadiusPx)

  React.useLayoutEffect(() => {
    const wrap = wrapRef.current
    if (!wrap) return
    const tipHeight = tipRef.current?.offsetHeight ?? 0
    const topPx = tooltipTopPx(coordinate?.y, minTop, maxBottom, tipHeight)
    wrap.style.transform = `translate3d(0, ${Math.round(topPx)}px, 0)`
  }, [coordinate?.y, minTop, maxBottom, children])

  return (
    <div ref={wrapRef} className={cn('flex', placed.side === 'left-of-point' && 'flex-row-reverse')}>
      <div
        className="min-w-0 shrink"
        style={{ flexBasis: placed.side === 'right-of-point' ? placed.fromLeftPx : placed.fromRightPx }}
      />
      <div
        ref={tipRef}
        data-slot="chart-tooltip"
        className={cn(
          POPUP_SURFACE,
          'grid max-w-full min-w-32 shrink-0 items-start gap-1.5 px-3 py-1.5 text-xs',
          className,
        )}
      >
        {children}
      </div>
    </div>
  )
}

function legendItemStateClass(interactive: boolean, hidden: boolean, dimmed: boolean) {
  return cn(
    'flex items-center gap-1.5 whitespace-nowrap transition-opacity [&>svg]:h-3 [&>svg]:w-3 [&>svg]:text-muted-foreground',
    interactive && 'select-none',
    hidden && 'text-muted-foreground line-through opacity-55',
    dimmed && 'opacity-50',
  )
}

function legendItemKey(item: ChartLegendPayload): string {
  return String(item.dataKey ?? item.value ?? '')
}

function LegendItemSwatch({
  icon: Icon,
  hideIcon,
  color,
  hidden,
}: {
  icon?: React.ComponentType
  hideIcon: boolean
  color?: string
  hidden: boolean
}) {
  if (Icon && !hideIcon) return <Icon />
  return (
    <div
      data-slot="chart-legend-swatch"
      className={cn('h-2 w-2 shrink-0 rounded-xs', hidden && 'opacity-45')}
      style={{ backgroundColor: color }}
    />
  )
}

function LegendItem({
  item,
  index,
  config,
  nameKey,
  hideIcon,
  itemValue,
  hidden,
  dimmed,
  interactive,
  onItemClick,
  onItemDoubleClick,
  onItemHover,
}: {
  item: ChartLegendPayload
  index: number
  config: ChartConfig
  nameKey?: string
  hideIcon: boolean
  itemValue?: (item: ChartLegendPayload) => React.ReactNode
  hidden: boolean
  dimmed: boolean
  interactive: boolean
  onItemClick?: (item: ChartLegendPayload, event: React.MouseEvent<HTMLDivElement>) => void
  onItemDoubleClick?: (item: ChartLegendPayload, event: React.MouseEvent<HTMLDivElement>) => void
  onItemHover?: (item: ChartLegendPayload | null) => void
}) {
  const key = `${nameKey ?? item.dataKey ?? 'value'}`
  const itemConfig = getPayloadConfigFromPayload(config, item, key)
  const hoverProps = onItemHover
    ? { onMouseEnter: () => onItemHover(item), onMouseLeave: () => onItemHover(null) }
    : undefined

  return (
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- pointer-only: the legend is a summary, and callers give keyboard users another route to the action
    <div
      data-slot="chart-legend-item"
      data-series={index}
      data-hidden={hidden ? '' : undefined}
      onClick={onItemClick && ((event) => onItemClick(item, event))}
      onDoubleClick={onItemDoubleClick && ((event) => onItemDoubleClick(item, event))}
      {...hoverProps}
      className={legendItemStateClass(interactive, hidden, dimmed)}
    >
      <LegendItemSwatch icon={itemConfig?.icon} hideIcon={hideIcon} color={item.color} hidden={hidden} />
      {itemConfig?.label}
      {itemValue && <span className="text-muted-foreground tabular-nums">{itemValue(item)}</span>}
    </div>
  )
}

function hasHiddenSeries(hiddenKeys?: ReadonlySet<string>, onShowAll?: () => void) {
  return Boolean(hiddenKeys && hiddenKeys.size > 0 && onShowAll)
}

function ChartLegendContent({
  className,
  hideIcon = false,
  payload,
  verticalAlign = 'bottom',
  orientation = 'horizontal',
  nameKey,
  itemValue,
  hiddenKeys,
  hoveredKey,
  onItemClick,
  onItemDoubleClick,
  onItemHover,
  onShowAll,
}: React.ComponentProps<'div'> & {
  hideIcon?: boolean
  payload?: readonly ChartLegendPayload[]
  verticalAlign?: 'top' | 'bottom'
  orientation?: 'horizontal' | 'vertical'
  nameKey?: string
  itemValue?: (item: ChartLegendPayload) => React.ReactNode
  hiddenKeys?: ReadonlySet<string>
  hoveredKey?: string | null
  onItemClick?: (item: ChartLegendPayload, event: React.MouseEvent<HTMLDivElement>) => void
  onItemDoubleClick?: (item: ChartLegendPayload, event: React.MouseEvent<HTMLDivElement>) => void
  onItemHover?: (item: ChartLegendPayload | null) => void
  onShowAll?: () => void
}) {
  const { config } = useChart()

  if (!payload?.length) {
    return null
  }

  const interactive = Boolean(onItemClick || onItemDoubleClick)
  const showReset = hasHiddenSeries(hiddenKeys, onShowAll)
  const clearHover = onItemHover ? () => onItemHover(null) : undefined

  return (
    <div
      data-slot="chart-legend"
      data-orientation={orientation}
      onMouseLeave={clearHover}
      className={cn(
        orientation === 'vertical'
          ? 'flex max-h-full max-w-44 shrink-0 flex-col items-start justify-center gap-1.5 overflow-y-auto'
          : [
              'flex flex-wrap items-center justify-center gap-x-4 gap-y-1',
              verticalAlign === 'top' ? 'pb-3' : 'pt-3',
            ],
        className,
      )}
    >
      {payload
        .filter((item) => item.type !== 'none')
        .map((item, index) => {
          const itemKey = legendItemKey(item)
          const isHidden = hiddenKeys?.has(itemKey) === true
          const isDimmed = !isHidden && hoveredKey != null && hoveredKey !== itemKey
          return (
            <LegendItem
              key={index}
              item={item}
              index={index}
              config={config}
              nameKey={nameKey}
              hideIcon={hideIcon}
              itemValue={itemValue}
              hidden={isHidden}
              dimmed={isDimmed}
              interactive={interactive}
              onItemClick={onItemClick}
              onItemDoubleClick={onItemDoubleClick}
              onItemHover={onItemHover}
            />
          )
        })}
      {showReset && (
        <Button
          type="button"
          variant="text"
          size="inline"
          onClick={onShowAll}
          className="text-muted-foreground hover:text-foreground text-xs font-normal underline-offset-2"
        >
          Show all
        </Button>
      )}
    </div>
  )
}

function getPayloadConfigFromPayload(config: ChartConfig, payload: unknown, key: string) {
  if (typeof payload !== 'object' || payload === null) {
    return undefined
  }

  const payloadPayload =
    'payload' in payload && typeof payload.payload === 'object' && payload.payload !== null
      ? payload.payload
      : undefined

  let configLabelKey: string = key

  if (key in payload && typeof payload[key as keyof typeof payload] === 'string') {
    configLabelKey = payload[key as keyof typeof payload] as string
  } else if (
    payloadPayload &&
    key in payloadPayload &&
    typeof payloadPayload[key as keyof typeof payloadPayload] === 'string'
  ) {
    configLabelKey = payloadPayload[key as keyof typeof payloadPayload] as string
  }

  return configLabelKey in config ? config[configLabelKey] : config[key]
}

export {
  ChartContainer,
  ChartTooltipBoundsProvider,
  ChartTooltipFrame,
  ChartLegendContent,
  ChartStyle,
  useChartSize,
}
