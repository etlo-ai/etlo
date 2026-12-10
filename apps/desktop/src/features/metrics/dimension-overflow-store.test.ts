import { describe, expect, test } from 'bun:test'
import {
  createDimensionOverflowStore,
  visibleDimensionCount,
} from '~/features/metrics/dimension-overflow-store'
import type { ResizeObserverFn } from '~/lib/browser'

describe('visibleDimensionCount', () => {
  test('shows every dimension when they all fit on one line without an overflow badge', () => {
    expect(visibleDimensionCount(280, [62, 58, 56, 76], 32, 4)).toBe(4)
  })

  test('reserves space for the overflow badge and collapses trailing dimensions onto it', () => {
    expect(visibleDimensionCount(300, [62, 58, 56, 76, 62, 50], 32, 4)).toBe(4)
    expect(visibleDimensionCount(250, [62, 58, 56, 76, 62, 50], 32, 4)).toBe(3)
  })

  test('collapses all dimensions when not even the first fits alongside the overflow badge', () => {
    expect(visibleDimensionCount(80, [70, 60], 32, 4)).toBe(0)
  })

  test('never hides a single dimension or an unmeasured container', () => {
    expect(visibleDimensionCount(40, [90], 32, 4)).toBe(1)
    expect(visibleDimensionCount(0, [62, 58, 56], 32, 4)).toBe(3)
    expect(visibleDimensionCount(200, [], 32, 4)).toBe(0)
  })
})

describe('createDimensionOverflowStore', () => {
  test('recalculates visible count on container and probe resize and disconnects observers on cleanup', () => {
    const resizeCallbacks = new Map<Element, () => void>()
    const disconnected: Element[] = []
    const observe: ResizeObserverFn = (target, onResize) => {
      const elements = Array.isArray(target) ? target : [target]
      for (const element of elements) resizeCallbacks.set(element, onResize)
      return () => {
        for (const element of elements) {
          resizeCallbacks.delete(element)
          disconnected.push(element)
        }
      }
    }

    let containerWidthPx = 420
    let badgeWidthsPx = [62, 58, 56, 76, 62, 50, 32]
    const container = {
      getBoundingClientRect: () => ({ width: containerWidthPx }),
    } as unknown as HTMLElement
    const probeChildren = badgeWidthsPx.map((_, index) => ({
      getBoundingClientRect: () => ({ width: badgeWidthsPx[index] ?? 0 }),
    })) as unknown as HTMLElement[]
    const probe = {
      getBoundingClientRect: () => ({ width: badgeWidthsPx.reduce((a, b) => a + b, 0) }),
      children: probeChildren,
    } as unknown as HTMLElement

    const store = createDimensionOverflowStore(6, 4, observe)
    const stopContainer = store.observeContainer(container)
    const stopProbe = store.observeProbe(probe)

    expect(store.getSnapshot()).toBe(6)

    containerWidthPx = 300
    resizeCallbacks.get(container)?.()
    expect(store.getSnapshot()).toBe(4)

    badgeWidthsPx = [110, 58, 56, 76, 62, 50, 32]
    resizeCallbacks.get(probeChildren[0]!)?.()
    expect(store.getSnapshot()).toBe(3)

    containerWidthPx = 500
    resizeCallbacks.get(container)?.()
    expect(store.getSnapshot()).toBe(6)

    stopContainer?.()
    stopProbe?.()
    expect(disconnected).toEqual([container, probe, ...probeChildren])
  })
})
