import { printStyle, type PrintStyle } from '~/features/dashboard/widgets/print-style'
import type { WidgetDef } from '~/lib/engine'
import { xyColumns, type Result } from '~/features/dashboard/widgets/chart-series'
import { labelOf } from '~/features/dashboard/drill/drill-actions'

export type StepKind = 'rise' | 'fall' | 'total'

export interface WaterfallStep {
  value: unknown
  label: string
  kind: StepKind
  change: number
  from: number
  to: number
}

export interface Waterfall {
  x: string
  y: string
  steps: WaterfallStep[]
  print: PrintStyle
}

export function waterfallSteps(widget: WidgetDef, result: Result): Waterfall {
  const { x, y } = xyColumns(widget)
  const steps: WaterfallStep[] = []
  let total = 0
  for (const row of result.rows) {
    const raw = row[y]
    const change = typeof raw === 'number' ? raw : 0
    steps.push({
      value: row[x],
      label: labelOf(row[x], widget.columns ?? {}),
      kind: change < 0 ? 'fall' : 'rise',
      change,
      from: total,
      to: total + change,
    })
    total += change
  }
  if (widget.total !== false) {
    steps.push({ value: null, label: 'Total', kind: 'total', change: total, from: 0, to: total })
  }
  return { x, y, steps, print: printStyle(widget, y) }
}
