import { describe, expect, test } from 'bun:test'
import type { WidgetData, WidgetDef } from '~/lib/engine'
import { funnelLayout, funnelRibbon, funnelSteps } from './funnel'

type Result = NonNullable<WidgetData['result']>

const widget: WidgetDef = {
  id: 'stage_funnel',
  title: 'Pipeline funnel',
  type: 'funnel',
  x: 'stage',
  y: 'deals',
  sql: '',
}

function result(rows: Result['rows']): Result {
  return {
    columns: [
      { name: 'stage', type: 'VARCHAR', kind: 'string' },
      { name: 'deals', type: 'BIGINT', kind: 'number' },
    ],
    rows,
  }
}

const rows = [
  { stage: 'appointment', deals: 200 },
  { stage: 'qualified', deals: 150 },
  { stage: 'proposal', deals: 60 },
  { stage: 'closed_won', deals: 45 },
]

describe('funnelSteps', () => {
  test('steps keep the query order; each carries its share of the first step and its drop from the one before', () => {
    const { steps } = funnelSteps(widget, result(rows))
    expect(steps.map((step) => step.label)).toEqual(['appointment', 'qualified', 'proposal', 'closed_won'])
    expect(steps.map((step) => step.share)).toEqual([1, 0.75, 0.3, 0.225])
    expect(steps.map((step) => step.drop)).toEqual([null, -0.25, -0.6, -0.25])
  })

  test('bars shrink with the share of the first step', () => {
    const { steps } = funnelSteps(widget, result(rows))
    expect(steps.map((step) => step.width)).toEqual([1, 0.75, 0.3, 0.225])
  })

  test('a step larger than the one before shows a rise, and the widest bar is the largest step', () => {
    const { steps } = funnelSteps(
      widget,
      result([
        { stage: 'a', deals: 100 },
        { stage: 'b', deals: 120 },
        { stage: 'c', deals: 30 },
      ]),
    )
    expect(steps.map((step) => step.share)).toEqual([1, 1.2, 0.3])
    expect(steps.map((step) => step.drop)).toEqual([null, 0.2, -0.75])
    expect(steps.map((step) => step.width)).toEqual([100 / 120, 1, 30 / 120])
  })

  test('a step without a number has no share, no drop and no bar, and the next step compares with the last number', () => {
    const { steps } = funnelSteps(
      widget,
      result([
        { stage: 'a', deals: 50 },
        { stage: 'b', deals: null },
        { stage: 'c', deals: 25 },
      ]),
    )
    expect(steps.map((step) => step.count)).toEqual([50, null, 25])
    expect(steps.map((step) => step.share)).toEqual([1, null, 0.5])
    expect(steps.map((step) => step.drop)).toEqual([null, null, -0.5])
    expect(steps.map((step) => step.width)).toEqual([1, 0, 0.5])
  })

  test('a first step of zero gives no shares; a zero before a step gives no drop', () => {
    const { steps } = funnelSteps(
      widget,
      result([
        { stage: 'a', deals: 0 },
        { stage: 'b', deals: 10 },
      ]),
    )
    expect(steps.map((step) => step.share)).toEqual([null, null])
    expect(steps.map((step) => step.drop)).toEqual([null, null])
    expect(steps.map((step) => step.width)).toEqual([0, 1])
  })

  test('a step reads its x value, with its configured label, and a null step reads "(none)"', () => {
    const labelled = { ...widget, columns: { closed_won: { label: 'Won' } } }
    const { steps } = funnelSteps(labelled, result([...rows, { stage: null, deals: 1 }]))
    expect(steps.map((step) => step.label)).toEqual(['appointment', 'qualified', 'proposal', 'Won', '(none)'])
    expect(steps.map((step) => step.value)).toEqual([
      'appointment',
      'qualified',
      'proposal',
      'closed_won',
      null,
    ])
  })

  test('counts format by y’s column format, else the widget format', () => {
    expect(funnelSteps({ ...widget, format: 'currency' }, result(rows)).print.format).toBe('currency')
    expect(
      funnelSteps({ ...widget, format: 'currency', columns: { deals: { format: 'number' } } }, result(rows))
        .print.format,
    ).toBe('number')
  })

  test('a funnel the engine would refuse, without x or y, is an error naming the widget', () => {
    expect(() => funnelSteps({ ...widget, x: undefined }, result(rows))).toThrow(
      'funnel widget "stage_funnel" needs x and y',
    )
    expect(() => funnelSteps({ ...widget, y: undefined }, result(rows))).toThrow('needs x and y')
  })

  test('each step carries its step-to-step conversion ratio, dropped count, and previous step label', () => {
    const { steps } = funnelSteps(widget, result(rows))
    expect(steps.map((step) => step.conversion)).toEqual([null, 0.75, 0.4, 0.75])
    expect(steps.map((step) => step.dropped)).toEqual([null, 50, 90, 15])
    expect(steps.map((step) => step.previousLabel)).toEqual([null, 'appointment', 'qualified', 'proposal'])
  })

  test('increasing, equal, zero, negative, and null steps handle conversion and dropped safely', () => {
    const increasing = funnelSteps(
      widget,
      result([
        { stage: 'signup', deals: 100 },
        { stage: 'activated', deals: 120 },
        { stage: 'paid', deals: 120 },
        { stage: 'retained', deals: 30 },
      ]),
    ).steps
    expect(increasing.map((step) => step.conversion)).toEqual([null, 1.2, 1, 0.25])
    expect(increasing.map((step) => step.dropped)).toEqual([null, null, 0, 90])

    const withZero = funnelSteps(
      widget,
      result([
        { stage: 'a', deals: 50 },
        { stage: 'b', deals: 0 },
        { stage: 'c', deals: 10 },
        { stage: 'd', deals: 0 },
        { stage: 'e', deals: 0 },
      ]),
    ).steps
    expect(withZero.map((step) => step.conversion)).toEqual([null, 0, null, 0, null])
    expect(withZero.map((step) => step.dropped)).toEqual([null, 50, null, 10, 0])

    const withNegative = funnelSteps(
      widget,
      result([
        { stage: 'a', deals: -10 },
        { stage: 'b', deals: 5 },
      ]),
    ).steps
    expect(withNegative.map((step) => step.conversion)).toEqual([null, null])
    expect(withNegative.map((step) => step.dropped)).toEqual([null, null])

    const withNull = funnelSteps(
      widget,
      result([
        { stage: 'signup', deals: 50 },
        { stage: 'missing', deals: null },
        { stage: 'paid', deals: 25 },
      ]),
    ).steps
    expect(withNull.map((step) => step.conversion)).toEqual([null, null, 0.5])
    expect(withNull.map((step) => step.dropped)).toEqual([null, null, 25])
    expect(withNull.map((step) => step.previousLabel)).toEqual([null, null, 'signup'])
  })

  test('each step resolves palette default, y-column color, or per-step color override', () => {
    const colored: WidgetDef = {
      ...widget,
      columns: {
        deals: { color: 'chart-2' },
        qualified: { color: 'chart-4' },
        closed_won: { label: 'Won', color: '#22c55e' },
      },
    }
    const { steps } = funnelSteps(colored, result(rows))
    expect(steps.map((step) => step.color)).toEqual([
      'var(--chart-2)',
      'var(--chart-4)',
      'var(--chart-2)',
      '#22c55e',
    ])

    const defaults = funnelSteps(widget, result(rows)).steps
    expect(defaults.map((step) => step.color)).toEqual([
      'var(--chart-1)',
      'var(--chart-1)',
      'var(--chart-1)',
      'var(--chart-1)',
    ])
  })

  test('pinnedColors colors matching steps while leaving unpinned steps monochromatic and respecting per-step overrides', () => {
    const pinned = new Map<string, string>([
      ['qualified', 'chart-3'],
      ['closed_won', 'chart-5'],
    ])
    const overridden: WidgetDef = {
      ...widget,
      columns: { closed_won: { color: 'chart-2' } },
    }
    const { steps } = funnelSteps(overridden, result(rows), pinned)
    expect(steps.map((step) => step.color)).toEqual([
      'var(--chart-1)',
      'var(--chart-3)',
      'var(--chart-1)',
      'var(--chart-2)',
    ])
  })
})

describe('funnelLayout', () => {
  test('chooses vertical when steps fit within 6 columns and at least 88px per step', () => {
    expect(funnelLayout(1, 88)).toBe('vertical')
    expect(funnelLayout(4, 352)).toBe('vertical')
    expect(funnelLayout(6, 528)).toBe('vertical')
    expect(funnelLayout(4, 600)).toBe('vertical')
  })

  test('falls back to horizontal when there are more than 6 steps or less than 88px per step', () => {
    expect(funnelLayout(7, 1200)).toBe('horizontal')
    expect(funnelLayout(4, 351)).toBe('horizontal')
    expect(funnelLayout(6, 527)).toBe('horizontal')
    expect(funnelLayout(1, 87)).toBe('horizontal')
    expect(funnelLayout(4, 0)).toBe('horizontal')
    expect(funnelLayout(0, 500)).toBe('horizontal')
  })
})

describe('funnelRibbon', () => {
  test('connects top of the left bar to top of the right bar along the bottom baseline', () => {
    expect(funnelRibbon(1, 0.6)).toEqual({
      fromY: 0,
      toY: 40,
      points: '0,0 100,40 100,100 0,100',
    })
    expect(funnelRibbon(0.5, 0.25)).toEqual({
      fromY: 50,
      toY: 75,
      points: '0,50 100,75 100,100 0,100',
    })
  })

  test('returns null when both adjacent bars have zero height', () => {
    expect(funnelRibbon(0, 0)).toBeNull()
  })
})
