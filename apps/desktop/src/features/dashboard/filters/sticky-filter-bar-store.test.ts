import { describe, expect, test } from 'bun:test'
import {
  createStickyFilterBarStore,
  isSentinelStuck,
  type StickyObserver,
} from '~/features/dashboard/filters/sticky-filter-bar-store'

function fakeRect(rect: Partial<DOMRect>): DOMRect {
  return {
    x: 0,
    y: 0,
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    width: 0,
    height: 0,
    toJSON: () => ({}),
    ...rect,
  }
}

function fakeElement(rect: Partial<DOMRect>): Element {
  return { getBoundingClientRect: () => fakeRect(rect) } as unknown as Element
}

describe('isSentinelStuck', () => {
  test('returns false when sentinel has zero layout box', () => {
    expect(isSentinelStuck(fakeElement({ width: 0, height: 0, bottom: -10 }), null)).toBe(false)
  })

  test('returns true when sentinel bottom is at or above scroll root top', () => {
    const root = fakeElement({ top: 49, width: 1000, height: 800 })
    expect(isSentinelStuck(fakeElement({ width: 1000, height: 12, bottom: 49 }), root)).toBe(true)
    expect(isSentinelStuck(fakeElement({ width: 1000, height: 12, bottom: -100 }), root)).toBe(true)
    expect(isSentinelStuck(fakeElement({ width: 1000, height: 12, bottom: 120 }), root)).toBe(false)
  })
})

describe('createStickyFilterBarStore', () => {
  test('publishes observer transitions and resets to unstuck on detach', () => {
    let report: ((stuck: boolean) => void) | undefined
    let stopped = false
    const observer: StickyObserver = {
      observe: (_element, onChange) => {
        report = onChange
        onChange(true)
        return () => {
          stopped = true
        }
      },
    }
    const store = createStickyFilterBarStore(observer)
    expect(store.getSnapshot()).toBe(false)

    const detach = store.observe(fakeElement({ width: 100, height: 12 }))
    expect(store.getSnapshot()).toBe(true)

    report?.(false)
    expect(store.getSnapshot()).toBe(false)

    report?.(true)
    expect(store.getSnapshot()).toBe(true)

    detach?.()
    expect(stopped).toBe(true)
    expect(store.getSnapshot()).toBe(false)
  })
})
