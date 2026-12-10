import { describe, expect, test } from 'bun:test'
import type { WidgetDef } from '~/lib/engine'
import type { Result } from './chart-series'
import { waterfallSteps } from './waterfall'

const widget = (overrides: Partial<WidgetDef> = {}): WidgetDef => ({
  id: 'bridge',
  title: 'Pipeline bridge',
  type: 'waterfall',
  x: 'step',
  y: 'change',
  format: 'currency',
  sql: '',
  ...overrides,
})

function result(rows: Result['rows']): Result {
  return {
    columns: [
      { name: 'step', type: 'VARCHAR', kind: 'string' },
      { name: 'change', type: 'DOUBLE', kind: 'number' },
    ],
    rows,
  }
}

const movements = result([
  { step: 'New', change: 120 },
  { step: 'Won', change: -50 },
  { step: 'Lost', change: -30 },
])

describe('waterfallSteps', () => {
  test('each bar floats from the running total before its step to the total after it', () => {
    const { steps } = waterfallSteps(widget(), movements)
    expect(steps.map((s) => [s.label, s.kind, s.change, s.from, s.to])).toEqual([
      ['New', 'rise', 120, 0, 120],
      ['Won', 'fall', -50, 120, 70],
      ['Lost', 'fall', -30, 70, 40],
      ['Total', 'total', 40, 0, 40],
    ])
  })

  test('the total bar carries no x value, so a click on it has nothing to drill into', () => {
    const { steps } = waterfallSteps(widget(), movements)
    expect(steps[0]!.value).toBe('New')
    expect(steps.at(-1)!.value).toBeNull()
  })

  test('total: false drops the total bar', () => {
    const { steps } = waterfallSteps(widget({ total: false }), movements)
    expect(steps.map((s) => s.label)).toEqual(['New', 'Won', 'Lost'])
  })

  test('a zero or missing change is a flat step at the running total, not a gap', () => {
    const { steps } = waterfallSteps(
      widget({ total: false }),
      result([
        { step: 'New', change: 120 },
        { step: 'Slipped', change: 0 },
        { step: 'Lost', change: null },
        { step: 'Won', change: -20 },
      ]),
    )
    expect(steps.map((s) => [s.change, s.from, s.to])).toEqual([
      [120, 0, 120],
      [0, 120, 120],
      [0, 120, 120],
      [-20, 120, 100],
    ])
  })

  test('the running total may drop below zero and the total bar follows it', () => {
    const { steps } = waterfallSteps(
      widget(),
      result([
        { step: 'Churn', change: -100 },
        { step: 'Expansion', change: 30 },
      ]),
    )
    expect(steps.map((s) => [s.from, s.to])).toEqual([
      [0, -100],
      [-100, -70],
      [0, -70],
    ])
  })

  test('the columns are the widget’s x and y, the format the y column’s, else the widget’s', () => {
    const plain = waterfallSteps(widget(), movements)
    expect([plain.x, plain.y, plain.print.format]).toEqual(['step', 'change', 'currency'])
    const overridden = waterfallSteps(widget({ columns: { change: { format: 'number' } } }), movements)
    expect(overridden.print.format).toBe('number')
  })

  test('a null step label reads as "(none)"', () => {
    const { steps } = waterfallSteps(widget({ total: false }), result([{ step: null, change: 5 }]))
    expect(steps[0]!.label).toBe('(none)')
  })

  test('a step renamed in the widget’s columns reads by its new name and keeps its value to drill into', () => {
    const renamed = widget({ total: false, columns: { Won: { label: 'Closed won' } } })
    const { steps } = waterfallSteps(renamed, movements)
    expect(steps.map((step) => [step.value, step.label])).toEqual([
      ['New', 'New'],
      ['Won', 'Closed won'],
      ['Lost', 'Lost'],
    ])
  })

  test('a waterfall the engine would refuse, without x or y, is an error naming the widget', () => {
    expect(() => waterfallSteps(widget({ x: undefined }), movements)).toThrow(
      'waterfall widget "bridge" needs x and y',
    )
    expect(() => waterfallSteps(widget({ y: [] }), movements)).toThrow('needs x and y')
  })
})
