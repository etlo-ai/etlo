import { describe, expect, test } from 'bun:test'
import type { WaterfallStep } from '~/features/dashboard/widgets/waterfall'
import { waterfallBridges } from '~/features/dashboard/widgets/waterfall-bridges'

const PLOT = { x: 10, y: 0, width: 120, height: 100 }
const yOf = (value: number) => 100 - value

const STEPS: WaterfallStep[] = [
  { value: 'New', label: 'New', kind: 'rise', change: 80, from: 0, to: 80 },
  { value: 'Churn', label: 'Churn', kind: 'fall', change: -30, from: 80, to: 50 },
  { value: null, label: 'Total', kind: 'total', change: 50, from: 0, to: 50 },
]

describe('waterfallBridges', () => {
  test('connects each step right edge to the next step left edge at its ending value', () => {
    expect(waterfallBridges(STEPS, PLOT, yOf)).toEqual([
      { x1: 46, x2: 54, y: 20 },
      { x1: 86, x2: 94, y: 50 },
    ])
  })

  test('returns no bridges for fewer than two steps', () => {
    expect(waterfallBridges([], PLOT, yOf)).toEqual([])
    expect(waterfallBridges(STEPS.slice(0, 1), PLOT, yOf)).toEqual([])
  })

  test('omits bridges whose y coordinate falls outside the plot or is unplaced', () => {
    const outOfBounds: WaterfallStep[] = [
      { value: 'Huge', label: 'Huge', kind: 'rise', change: 150, from: 0, to: 150 },
      { value: 'Back', label: 'Back', kind: 'fall', change: -100, from: 150, to: 50 },
      { value: null, label: 'Total', kind: 'total', change: 50, from: 0, to: 50 },
    ]
    expect(waterfallBridges(outOfBounds, PLOT, yOf)).toEqual([{ x1: 86, x2: 94, y: 50 }])
    expect(waterfallBridges(STEPS, PLOT, () => undefined)).toEqual([])
  })
})
