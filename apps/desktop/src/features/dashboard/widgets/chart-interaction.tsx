import type { MouseEvent, ReactNode } from 'react'
import { ChartLegendContent, type ChartConfig, type ChartLegendPayload } from '~/components/ui/chart'
import {
  createSeriesVisibilityStore,
  legendClickIntent,
  resolveSeriesVisibility,
} from '~/features/dashboard/widgets/chart-series-visibility-store'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { LegendPosition, WidgetDef } from '~/lib/engine'

export const OPACITY_TRANSITION = { transition: 'opacity 150ms ease' } as const

export function chartConfig(series: readonly { key: string; label: string; color: string }[]): ChartConfig {
  return Object.fromEntries(series.map((s) => [s.key, { label: s.label, color: s.color }]))
}

export function legendPayload(series: readonly { key: string }[]): ChartLegendPayload[] {
  return series.map((s) => ({
    value: s.key,
    dataKey: s.key,
    color: `var(--color-${s.key})`,
    type: 'rect',
  }))
}

export interface ChartLegendSlots {
  header?: ReactNode
  footer?: ReactNode
  aside?: ReactNode
}

export function legendLayoutProps(position: LegendPosition | undefined) {
  return {
    verticalAlign: position === 'top' ? ('top' as const) : ('bottom' as const),
    orientation: position === 'right' ? ('vertical' as const) : ('horizontal' as const),
  }
}

export function chartLegendSlots(
  legend: ReactNode | undefined,
  position: LegendPosition | undefined,
): ChartLegendSlots {
  if (!legend || position === 'none') return {}
  switch (position) {
    case 'top':
      return { header: legend }
    case 'right':
      return { aside: legend }
    case 'bottom':
    case undefined:
      return { footer: legend }
  }
}

export function axisLayout(widget: WidgetDef) {
  const hasX = Boolean(widget.xAxis?.label?.trim())
  const hasLeft = Boolean(widget.yAxis?.label?.trim())
  const hasRight = Boolean(widget.yAxis?.rightLabel?.trim())
  return {
    xHeight: hasX ? 44 : undefined,
    leftWidth: hasLeft ? 72 : 56,
    rightWidth: hasRight ? 72 : 56,
  }
}

export function buildSeriesLegend(
  series: readonly { key: string }[],
  position: WidgetDef['legend'],
  legendProps: ReturnType<typeof useSeriesVisibility>['legendProps'],
) {
  if (series.length <= 1 || position === 'none') return undefined
  return (
    <ChartLegendContent payload={legendPayload(series)} {...legendLayoutProps(position)} {...legendProps} />
  )
}

export function dashedStroke(series: { dashed?: boolean }) {
  return series.dashed ? '5 4' : undefined
}

function legendItemKey(item: ChartLegendPayload): string {
  return String(item.dataKey ?? item.value ?? '')
}

export function useSeriesVisibility(
  series: readonly { key: string; label: string }[],
  disabled: boolean,
  onPickItem?: (item: ChartLegendPayload, event: MouseEvent) => void,
) {
  const store = useLocalStore(createSeriesVisibilityStore)
  const state = useStore(store)
  const keys = series.map((item) => item.key)
  const signature = series.map((item) => `${item.key}:${item.label}`).join('\0')
  const { hidden, hovered } = resolveSeriesVisibility(state, keys, { signature, disabled })

  function handleClick(item: ChartLegendPayload, event: MouseEvent) {
    const key = legendItemKey(item)
    const intent = legendClickIntent(event, onPickItem !== undefined)
    switch (intent) {
      case 'pick':
        onPickItem?.(item, event)
        return
      case 'solo':
        store.solo(key, keys, { signature })
        return
      case 'toggle':
        store.toggle(key, keys, signature)
        return
      case 'ignore':
        return
    }
  }

  function handleDoubleClick(item: ChartLegendPayload) {
    store.solo(legendItemKey(item), keys, { signature, fromDoubleClick: true })
  }

  function handleHover(item: ChartLegendPayload | null) {
    if (item === null) store.clearHover()
    else store.hover(legendItemKey(item), keys, signature)
  }

  const interactive = !disabled && series.length > 1
  const clickable = interactive || (!disabled && onPickItem !== undefined)
  return {
    hidden,
    hovered,
    legendProps: {
      hiddenKeys: hidden,
      hoveredKey: hovered,
      onItemClick: clickable ? handleClick : undefined,
      onItemDoubleClick: interactive ? handleDoubleClick : undefined,
      onItemHover: interactive ? handleHover : undefined,
      onShowAll: interactive && hidden.size > 0 ? () => store.showAll(keys, signature) : undefined,
    },
  }
}
