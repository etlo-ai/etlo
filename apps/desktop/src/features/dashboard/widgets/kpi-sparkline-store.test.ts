import { describe, expect, test } from 'bun:test'
import {
  createKpiSparklineStore,
  nearestSparklineIndex,
  sparklineBox,
  sparklinePoints,
} from './kpi-sparkline-store'

describe('createKpiSparklineStore', () => {
  test('tracks hovered index, ignores duplicate updates, and clears cleanly', () => {
    const store = createKpiSparklineStore()
    let calls = 0
    store.subscribe(() => {
      calls++
    })

    expect(store.getSnapshot()).toBeNull()
    store.clear()
    expect(calls).toBe(0)

    store.hover(2)
    expect(store.getSnapshot()).toBe(2)
    expect(calls).toBe(1)

    store.hover(2)
    expect(calls).toBe(1)

    store.clear()
    expect(store.getSnapshot()).toBeNull()
    expect(calls).toBe(2)
  })
})

describe('sparkline geometry', () => {
  test('maps values across width and height inside padding, centering flat lines', () => {
    expect(sparklinePoints([10, 20, 15], 106, 36, 3)).toEqual([
      { x: 3, y: 33 },
      { x: 53, y: 3 },
      { x: 103, y: 18 },
    ])
    expect(sparklinePoints([5, 5], 106, 36, 3)).toEqual([
      { x: 3, y: 18 },
      { x: 103, y: 18 },
    ])
  })

  test('a sparkline is as tall as the room its card has left, up to 32px, with less padding when squeezed', () => {
    expect(sparklineBox(60)).toEqual({ heightPx: 32, paddingPx: 4 })
    expect(sparklineBox(32)).toEqual({ heightPx: 32, paddingPx: 4 })
    expect(sparklineBox(24)).toEqual({ heightPx: 24, paddingPx: 4 })
    expect(sparklineBox(18)).toEqual({ heightPx: 18, paddingPx: 3 })
  })

  test('the padding never goes under 3px, the room the dot on the last point takes', () => {
    expect(sparklineBox(12)).toEqual({ heightPx: 12, paddingPx: 3 })
  })

  test('with under 12px left there is no sparkline, rather than one drawn past the card', () => {
    expect(sparklineBox(11)).toBeNull()
    expect(sparklineBox(0)).toBeNull()
  })

  test('nearestSparklineIndex clamps pointer offsets to valid point indices', () => {
    expect(nearestSparklineIndex(-10, 106, 3, 5)).toBe(0)
    expect(nearestSparklineIndex(3, 106, 3, 5)).toBe(0)
    expect(nearestSparklineIndex(53, 106, 3, 5)).toBe(2)
    expect(nearestSparklineIndex(103, 106, 3, 5)).toBe(4)
    expect(nearestSparklineIndex(200, 106, 3, 5)).toBe(4)
  })
})
