import { fitItemsWithin, observeResize, type ResizeObserverFn } from '~/lib/browser'
import { createStore } from '~/lib/store'

const DIMENSION_GAP_PX = 4

export function visibleDimensionCount(
  availableWidthPx: number,
  itemWidthsPx: readonly number[],
  overflowBadgeWidthPx: number,
  gapPx: number = DIMENSION_GAP_PX,
): number {
  const total = itemWidthsPx.length
  if (total <= 1 || availableWidthPx <= 0) return total

  const totalNaturalPx = itemWidthsPx.reduce((sum, widthPx) => sum + widthPx, 0) + (total - 1) * gapPx
  if (totalNaturalPx <= availableWidthPx) return total

  return fitItemsWithin(availableWidthPx - overflowBadgeWidthPx - gapPx, itemWidthsPx, gapPx)
}

export function createDimensionOverflowStore(
  initialCount: number,
  gapPx: number = DIMENSION_GAP_PX,
  observe: ResizeObserverFn = observeResize,
) {
  let container: HTMLElement | null = null
  let probe: HTMLElement | null = null

  function measure(publish: (next: number) => void) {
    if (!container || !probe) return
    const childWidthsPx = Array.from(probe.children, (child) =>
      Math.ceil(child.getBoundingClientRect().width),
    )
    if (childWidthsPx.length < 2) return
    const itemWidthsPx = childWidthsPx.slice(0, -1)
    const overflowBadgeWidthPx = childWidthsPx.at(-1) ?? 0
    const availableWidthPx = Math.floor(container.getBoundingClientRect().width)
    publish(visibleDimensionCount(availableWidthPx, itemWidthsPx, overflowBadgeWidthPx, gapPx))
  }

  return createStore(initialCount, (_read, publish) => ({
    observeContainer: (element: HTMLElement | null) => {
      container = element
      if (!element) return undefined
      measure(publish)
      const stop = observe(element, () => measure(publish))
      return () => {
        stop()
        if (container === element) container = null
      }
    },
    observeProbe: (element: HTMLElement | null) => {
      probe = element
      if (!element) return undefined
      measure(publish)
      const stop = observe([element, ...Array.from(element.children)], () => measure(publish))
      return () => {
        stop()
        if (probe === element) probe = null
      }
    },
  }))
}
