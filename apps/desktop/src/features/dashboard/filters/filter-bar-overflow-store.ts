import {
  FILTER_CONTROL_ATTRIBUTE,
  FILTER_OVERFLOW_TRIGGER_ATTRIBUTE,
} from '~/features/dashboard/text/live-value-go-to'
import {
  fitItemsWithin,
  observeAttribute,
  observeResize,
  scheduleTimeout,
  type ResizeObserverFn,
} from '~/lib/browser'
import { createStore } from '~/lib/store'

const POPOVER_EXIT_MS = 120

export interface OverflowLayout {
  gapPx: number
  resetReservePx: number
  moreReservePx: number
}

export const FILTER_BAR_OVERFLOW_LAYOUT: OverflowLayout = {
  gapPx: 8,
  resetReservePx: 92,
  moreReservePx: 104,
}

export function visibleFilterCount(
  availableWidthPx: number,
  itemWidthsPx: readonly number[],
  layout: OverflowLayout = FILTER_BAR_OVERFLOW_LAYOUT,
): number {
  const total = itemWidthsPx.length
  if (total === 0 || availableWidthPx <= 0) return total

  const totalNaturalPx =
    itemWidthsPx.reduce((sum, widthPx) => sum + widthPx, 0) + Math.max(0, total - 1) * layout.gapPx

  if (totalNaturalPx <= availableWidthPx - layout.resetReservePx) return total

  return fitItemsWithin(
    availableWidthPx - layout.resetReservePx - layout.moreReservePx - layout.gapPx,
    itemWidthsPx,
    layout.gapPx,
  )
}

export type AttributeObserverFn = (
  element: Element,
  attributeName: string,
  onChange: () => void,
) => () => void

export type ExitSchedulerFn = (callback: () => void, delayMs: number) => () => void

function openInlineMinimum(container: HTMLElement): number {
  if (typeof container.querySelectorAll !== 'function') return 0
  const slots = Array.from(container.querySelectorAll(`[${FILTER_CONTROL_ATTRIBUTE}]`))
  let minimum = 0
  for (let index = 0; index < slots.length; index += 1) {
    if (slots[index]?.querySelector('[aria-expanded="true"]') !== null) minimum = index + 1
  }
  return minimum
}

function isOverflowMenuOpen(container: HTMLElement): boolean {
  if (typeof container.querySelector !== 'function') return false
  return container.querySelector(`[${FILTER_OVERFLOW_TRIGGER_ATTRIBUTE}][aria-expanded="true"]`) !== null
}

export function createFilterBarOverflowStore(
  initialCount: number,
  layout: OverflowLayout = FILTER_BAR_OVERFLOW_LAYOUT,
  observe: ResizeObserverFn = observeResize,
  observeAttr: AttributeObserverFn = observeAttribute,
  scheduleExit: ExitSchedulerFn = scheduleTimeout,
) {
  let container: HTMLElement | null = null
  let probe: HTMLElement | null = null
  let cancelExit: (() => void) | null = null
  let hadOpenPopover = false
  let cachedItemWidthsPx: number[] | null = null

  function clearExitTimer() {
    if (!cancelExit) return
    cancelExit()
    cancelExit = null
  }

  function readItemWidths(force: boolean): number[] {
    if (!probe) return []
    if (!force && cachedItemWidthsPx && cachedItemWidthsPx.length === probe.children.length) {
      return cachedItemWidthsPx
    }
    cachedItemWidthsPx = Array.from(probe.children, (child) => child.getBoundingClientRect().width)
    return cachedItemWidthsPx
  }

  function readAvailableWidth(containerWidthPx: number | undefined): number {
    if (containerWidthPx !== undefined) return containerWidthPx
    return container ? container.getBoundingClientRect().width : 0
  }

  function measure(
    read: () => number,
    publish: (next: number) => void,
    containerWidthPx?: number,
    refreshProbe = true,
  ) {
    if (!container || !probe) return
    const itemWidthsPx = readItemWidths(refreshProbe)
    if (itemWidthsPx.length === 0) return
    const availableWidthPx = readAvailableWidth(containerWidthPx)
    const overflowOpen = isOverflowMenuOpen(container)
    const inlineMin = openInlineMinimum(container)
    hadOpenPopover = overflowOpen || inlineMin > 0
    if (overflowOpen) {
      const fitBesideMenu =
        availableWidthPx <= 0
          ? itemWidthsPx.length
          : fitItemsWithin(
              availableWidthPx - layout.resetReservePx - layout.moreReservePx - layout.gapPx,
              itemWidthsPx,
              layout.gapPx,
            )
      publish(Math.min(read(), fitBesideMenu))
      return
    }
    const fit = visibleFilterCount(availableWidthPx, itemWidthsPx, layout)
    publish(Math.min(itemWidthsPx.length, Math.max(fit, inlineMin)))
  }

  function handleExpandedChange(read: () => number, publish: (next: number) => void) {
    if (!container) return
    const nowOpen = isOverflowMenuOpen(container) || openInlineMinimum(container) > 0
    if (nowOpen) {
      clearExitTimer()
      hadOpenPopover = true
      measure(read, publish)
      return
    }
    if (!hadOpenPopover) {
      measure(read, publish)
      return
    }
    hadOpenPopover = false
    clearExitTimer()
    cancelExit = scheduleExit(() => {
      cancelExit = null
      measure(read, publish)
    }, POPOVER_EXIT_MS)
  }

  return createStore(initialCount, (read, publish) => ({
    observeContainer: (element: HTMLElement | null) => {
      container = element
      clearExitTimer()
      if (!element) return undefined
      measure(read, publish)
      const stopResize = observe(element, (entries) => {
        if (cancelExit) return
        const width = entries?.[0]?.contentRect?.width
        measure(read, publish, width !== undefined && Number.isFinite(width) ? width : undefined, false)
      })
      const stopAttr = observeAttr(element, 'aria-expanded', () => handleExpandedChange(read, publish))
      return () => {
        clearExitTimer()
        stopResize()
        stopAttr()
      }
    },
    observeProbe: (element: HTMLElement | null) => {
      probe = element
      cachedItemWidthsPx = null
      if (!element) return undefined
      measure(read, publish, undefined, true)
      return observe([element, ...Array.from(element.children)], () => {
        if (!cancelExit) measure(read, publish, undefined, true)
      })
    },
  }))
}
