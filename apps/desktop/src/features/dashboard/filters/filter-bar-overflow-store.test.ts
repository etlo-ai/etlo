import { describe, expect, test } from 'bun:test'
import {
  createFilterBarOverflowStore,
  FILTER_BAR_OVERFLOW_LAYOUT,
  visibleFilterCount,
  type AttributeObserverFn,
} from '~/features/dashboard/filters/filter-bar-overflow-store'
import type { ResizeObserverFn } from '~/lib/browser'

function fakeElement(widthPx: number, childWidthsPx: number[] = []): HTMLElement {
  const children = childWidthsPx.map((childWidthPx) => ({
    getBoundingClientRect: () => ({ width: childWidthPx }),
  }))
  return {
    getBoundingClientRect: () => ({ width: widthPx }),
    children,
  } as unknown as HTMLElement
}

describe('visibleFilterCount', () => {
  const layout = { gapPx: 8, resetReservePx: 92, moreReservePx: 104 }

  test('keeps every filter inline when they fit beside the reserved reset slot', () => {
    expect(visibleFilterCount(500, [180, 90, 90], layout)).toBe(3)
  })

  test('spills trailing filters into overflow when reset reserve would be exceeded', () => {
    expect(visibleFilterCount(450, [180, 100, 100], layout)).toBe(1)
    expect(visibleFilterCount(520, [180, 100, 100, 100], layout)).toBe(2)
  })

  test('collapses every filter into the menu when not even the first fits without clipping', () => {
    expect(visibleFilterCount(180, [220, 100], layout)).toBe(0)
  })

  test('returns all filters when empty or unmeasured', () => {
    expect(visibleFilterCount(500, [], layout)).toBe(0)
    expect(visibleFilterCount(0, [180, 100], layout)).toBe(2)
  })
})

describe('createFilterBarOverflowStore', () => {
  test('recalculates visible count when container or probe children resize and disconnects on cleanup', () => {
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
    const observeAttr: AttributeObserverFn = () => () => {}

    let containerWidthPx = 700
    let chipWidthsPx = [200, 90, 90, 90]
    const container = {
      getBoundingClientRect: () => ({ width: containerWidthPx }),
    } as unknown as HTMLElement
    const probeChildren = chipWidthsPx.map((_, index) => ({
      getBoundingClientRect: () => ({ width: chipWidthsPx[index] ?? 0 }),
    })) as unknown as HTMLElement[]
    const probe = {
      getBoundingClientRect: () => ({ width: chipWidthsPx.reduce((a, b) => a + b, 0) }),
      children: probeChildren,
    } as unknown as HTMLElement

    const store = createFilterBarOverflowStore(4, FILTER_BAR_OVERFLOW_LAYOUT, observe, observeAttr)
    const stopContainer = store.observeContainer(container)
    const stopProbe = store.observeProbe(probe)

    expect(store.getSnapshot()).toBe(4)

    containerWidthPx = 520
    resizeCallbacks.get(container)?.()
    expect(store.getSnapshot()).toBe(2)

    chipWidthsPx = [260, 90, 90, 90]
    resizeCallbacks.get(probeChildren[0]!)?.()
    expect(store.getSnapshot()).toBe(1)

    containerWidthPx = 800
    resizeCallbacks.get(container)?.()
    expect(store.getSnapshot()).toBe(4)

    stopContainer?.()
    stopProbe?.()
    expect(disconnected).toEqual([container, probe, ...probeChildren])
  })

  test('keeps an open inline filter mounted until its popover finishes exiting', () => {
    let onProbeResize: (() => void) | undefined
    let onAttrChange: (() => void) | undefined
    let flushExit: (() => void) | undefined
    const observe: ResizeObserverFn = (target, onResize) => {
      if (Array.isArray(target)) onProbeResize = onResize
      return () => {}
    }
    const observeAttr: AttributeObserverFn = (_element, _attr, onChange) => {
      onAttrChange = onChange
      return () => {}
    }

    let secondChipOpen = true
    let chipWidthsPx = [180, 120, 100]
    const container = {
      getBoundingClientRect: () => ({ width: 520 }),
      querySelector: () => null,
      querySelectorAll: () => [
        { querySelector: () => null },
        { querySelector: () => (secondChipOpen ? {} : null) },
      ],
    } as unknown as HTMLElement
    const probe = {
      get children() {
        return chipWidthsPx.map((w) => fakeElement(w))
      },
    } as unknown as HTMLElement

    const store = createFilterBarOverflowStore(3, FILTER_BAR_OVERFLOW_LAYOUT, observe, observeAttr, (cb) => {
      flushExit = cb
      return () => {
        flushExit = undefined
      }
    })
    store.observeContainer(container)
    store.observeProbe(probe)
    expect(store.getSnapshot()).toBe(3)

    chipWidthsPx = [180, 220, 100]
    onProbeResize?.()
    expect(store.getSnapshot()).toBe(2)

    secondChipOpen = false
    onAttrChange?.()
    expect(store.getSnapshot()).toBe(2)

    flushExit?.()
    expect(store.getSnapshot()).toBe(1)
  })

  test('does not unmount an open overflow menu when a hidden filter shrinks on reset', () => {
    let onProbeResize: (() => void) | undefined
    let onAttrChange: (() => void) | undefined
    let flushExit: (() => void) | undefined
    const observe: ResizeObserverFn = (target, onResize) => {
      if (Array.isArray(target)) onProbeResize = onResize
      return () => {}
    }
    const observeAttr: AttributeObserverFn = (_element, _attr, onChange) => {
      onAttrChange = onChange
      return () => {}
    }

    let overflowOpen = false
    let chipWidthsPx = [140, 260]
    const container = {
      getBoundingClientRect: () => ({ width: 420 }),
      querySelector: () => (overflowOpen ? {} : null),
      querySelectorAll: () => [],
    } as unknown as HTMLElement
    const probe = {
      get children() {
        return chipWidthsPx.map((w) => fakeElement(w))
      },
    } as unknown as HTMLElement

    const store = createFilterBarOverflowStore(2, FILTER_BAR_OVERFLOW_LAYOUT, observe, observeAttr, (cb) => {
      flushExit = cb
      return () => {
        flushExit = undefined
      }
    })
    store.observeContainer(container)
    store.observeProbe(probe)
    expect(store.getSnapshot()).toBe(1)

    overflowOpen = true
    onAttrChange?.()
    chipWidthsPx = [140, 100]
    onProbeResize?.()
    expect(store.getSnapshot()).toBe(1)

    overflowOpen = false
    onAttrChange?.()
    expect(store.getSnapshot()).toBe(1)

    flushExit?.()
    expect(store.getSnapshot()).toBe(2)
  })

  test('shrinks inline count when container narrows while overflow menu is open so the trigger stays unclipped', () => {
    let onContainerResize: (() => void) | undefined
    let onAttrChange: (() => void) | undefined
    const observe: ResizeObserverFn = (target, onResize) => {
      if (!Array.isArray(target)) onContainerResize = onResize
      return () => {}
    }
    const observeAttr: AttributeObserverFn = (_element, _attr, onChange) => {
      onAttrChange = onChange
      return () => {}
    }

    let overflowOpen = false
    let containerWidthPx = 620
    const chipWidthsPx = [140, 140, 140, 140]
    const container = {
      getBoundingClientRect: () => ({ width: containerWidthPx }),
      querySelector: () => (overflowOpen ? {} : null),
      querySelectorAll: () => [],
    } as unknown as HTMLElement
    const probe = {
      get children() {
        return chipWidthsPx.map((w) => fakeElement(w))
      },
    } as unknown as HTMLElement

    const store = createFilterBarOverflowStore(4, FILTER_BAR_OVERFLOW_LAYOUT, observe, observeAttr)
    store.observeContainer(container)
    store.observeProbe(probe)
    expect(store.getSnapshot()).toBe(2)

    overflowOpen = true
    onAttrChange?.()
    containerWidthPx = 420
    onContainerResize?.()
    expect(store.getSnapshot()).toBe(1)

    containerWidthPx = 445
    chipWidthsPx.splice(0, chipWidthsPx.length, 140, 140, 42)
    onContainerResize?.()
    expect(store.getSnapshot()).toBe(1)
  })
})
