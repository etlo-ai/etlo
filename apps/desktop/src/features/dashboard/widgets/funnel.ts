import { resolveColor, xyColumns, type Result } from '~/features/dashboard/widgets/chart-series'
import { displayValue, labelOf } from '~/features/dashboard/drill/drill-actions'
import { printStyle, type PrintStyle } from '~/features/dashboard/widgets/print-style'
import type { WidgetDef } from '~/lib/engine'

export interface FunnelStep {
  value: unknown
  label: string
  count: number | null
  share: number | null
  drop: number | null
  conversion: number | null
  dropped: number | null
  previousLabel: string | null
  width: number
  color: string
}

export interface Funnel {
  x: string
  steps: FunnelStep[]
  print: PrintStyle
}

export function funnelSteps(
  widget: WidgetDef,
  result: Result,
  pinnedColors?: ReadonlyMap<string, string>,
): Funnel {
  const { x, y } = xyColumns(widget)
  const columns = widget.columns ?? {}
  const barColor = columns[y]?.color
  const counts = result.rows.map((row) => countOf(row[y]))
  const first = counts[0] ?? null
  const largest = Math.max(0, ...counts.filter((count): count is number => count !== null))

  let previous: PreviousStep | null = null
  const steps = result.rows.map((row, i): FunnelStep => {
    const count = counts[i] ?? null
    const value = row[x]
    const label = labelOf(value, columns)
    const comparison = i === 0 ? EMPTY_COMPARISON : compareToPrevious(count, previous)
    const step: FunnelStep = {
      value,
      label,
      count,
      share: ratio(count, first),
      ...comparison,
      width: barWidth(count, largest),
      color: stepColor(value, label, columns, barColor, pinnedColors),
    }
    if (count !== null) previous = { count, label }
    return step
  })

  return { x, steps, print: printStyle(widget, y) }
}

interface PreviousStep {
  count: number
  label: string
}

interface StepComparison {
  drop: number | null
  conversion: number | null
  dropped: number | null
  previousLabel: string | null
}

const EMPTY_COMPARISON: StepComparison = {
  drop: null,
  conversion: null,
  dropped: null,
  previousLabel: null,
}

function compareToPrevious(count: number | null, previous: PreviousStep | null): StepComparison {
  if (count === null || previous === null) return EMPTY_COMPARISON
  return {
    drop: change(count, previous.count),
    conversion: conversionRate(count, previous.count),
    dropped: droppedCount(count, previous.count),
    previousLabel: previous.label,
  }
}

function barWidth(count: number | null, largest: number) {
  return largest > 0 && count !== null ? count / largest : 0
}

function stepColor(
  value: unknown,
  label: string,
  columns: NonNullable<WidgetDef['columns']>,
  barColor: string | undefined,
  pinnedColors?: ReadonlyMap<string, string>,
) {
  const rawKey = displayValue(value)
  return resolveColor(
    columns[rawKey]?.color ??
      columns[label]?.color ??
      pinnedColors?.get(rawKey) ??
      pinnedColors?.get(label) ??
      barColor,
    0,
  )
}

function countOf(value: unknown) {
  return typeof value === 'number' ? value : null
}

function ratio(count: number | null, base: number | null) {
  if (count === null || base === null || base === 0) return null
  return count / base
}

function change(count: number | null, before: number | null) {
  if (count === null || before === null || before === 0) return null
  return (count - before) / before
}

function conversionRate(count: number | null, before: number | null) {
  if (count === null || before === null || before <= 0) return null
  return count / before
}

function droppedCount(count: number | null, before: number | null) {
  if (count === null || before === null || count > before) return null
  return before - count
}

const FUNNEL_VERTICAL_MAX_STEPS = 6
const FUNNEL_MIN_STEP_WIDTH_PX = 88

export type FunnelLayout = 'vertical' | 'horizontal'

export function funnelLayout(stepCount: number, containerWidthPx: number): FunnelLayout {
  if (stepCount <= 0 || stepCount > FUNNEL_VERTICAL_MAX_STEPS) return 'horizontal'
  return containerWidthPx >= stepCount * FUNNEL_MIN_STEP_WIDTH_PX ? 'vertical' : 'horizontal'
}

export interface FunnelRibbon {
  fromY: number
  toY: number
  points: string
}

export function funnelRibbon(fromWidth: number, toWidth: number): FunnelRibbon | null {
  const left = clampUnit(fromWidth)
  const right = clampUnit(toWidth)
  if (left === 0 && right === 0) return null
  const fromY = percentFromTop(left)
  const toY = percentFromTop(right)
  return { fromY, toY, points: `0,${fromY} 100,${toY} 100,100 0,100` }
}

function clampUnit(value: number) {
  return Math.max(0, Math.min(1, value))
}

function percentFromTop(ratioValue: number) {
  return Math.round((1 - ratioValue) * 10000) / 100
}
