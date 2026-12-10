import { observeResize, type ResizeObserverFn } from '~/lib/browser'
import { createStore } from '~/lib/store'

export interface TableScrollNudges {
  left: boolean
  right: boolean
}

export interface TableScrollStrength {
  left: number
  right: number
  top: number
  bottom: number
}

export interface ScrollMetrics {
  scrollLeft: number
  scrollTop: number
  scrollWidth: number
  scrollHeight: number
  clientWidth: number
  clientHeight: number
}

const EDGE_TOLERANCE_PX = 1
const SHADOW_RAMP_PX = 24
const MIN_NUDGE_PX = 160
const NUDGE_RATIO = 0.6

const NO_NUDGES: TableScrollNudges = { left: false, right: false }

const clamp01 = (value: number) => Math.max(0, Math.min(1, value))

export function scrollStrengthOf(metrics: ScrollMetrics): TableScrollStrength {
  const maxX = Math.max(0, metrics.scrollWidth - metrics.clientWidth)
  const maxY = Math.max(0, metrics.scrollHeight - metrics.clientHeight)
  return {
    left: maxX > EDGE_TOLERANCE_PX ? clamp01(metrics.scrollLeft / SHADOW_RAMP_PX) : 0,
    right: maxX > EDGE_TOLERANCE_PX ? clamp01((maxX - metrics.scrollLeft) / SHADOW_RAMP_PX) : 0,
    top: maxY > EDGE_TOLERANCE_PX ? clamp01(metrics.scrollTop / SHADOW_RAMP_PX) : 0,
    bottom: maxY > EDGE_TOLERANCE_PX ? clamp01((maxY - metrics.scrollTop) / SHADOW_RAMP_PX) : 0,
  }
}

export function horizontalNudgesOf(metrics: ScrollMetrics): TableScrollNudges {
  const maxX = Math.max(0, metrics.scrollWidth - metrics.clientWidth)
  return {
    left: metrics.scrollLeft > EDGE_TOLERANCE_PX,
    right: maxX - metrics.scrollLeft > EDGE_TOLERANCE_PX,
  }
}

function sameNudges(a: TableScrollNudges, b: TableScrollNudges): boolean {
  return a.left === b.left && a.right === b.right
}

export function nudgeDistancePx(clientWidth: number): number {
  return Math.max(MIN_NUDGE_PX, Math.round(clientWidth * NUDGE_RATIO))
}

function createShadowVarWriter(wrapper: HTMLElement) {
  let last: TableScrollStrength | undefined
  return (strength: TableScrollStrength) => {
    if (last?.left !== strength.left) wrapper.style.setProperty('--table-shadow-left', String(strength.left))
    if (last?.right !== strength.right) {
      wrapper.style.setProperty('--table-shadow-right', String(strength.right))
    }
    if (last?.top !== strength.top) wrapper.style.setProperty('--table-shadow-top', String(strength.top))
    if (last?.bottom !== strength.bottom) {
      wrapper.style.setProperty('--table-shadow-bottom', String(strength.bottom))
    }
    last = strength
  }
}

export interface TableScrollObserver {
  observe: (
    wrapper: HTMLElement,
    onNudges: (nudges: TableScrollNudges) => void,
    onScrollport: (scrollport: HTMLElement | null) => void,
  ) => () => void
}

function readScrollMetrics(scrollport: HTMLElement): ScrollMetrics {
  return {
    scrollLeft: scrollport.scrollLeft,
    scrollTop: scrollport.scrollTop,
    scrollWidth: scrollport.scrollWidth,
    scrollHeight: scrollport.scrollHeight,
    clientWidth: scrollport.clientWidth,
    clientHeight: scrollport.clientHeight,
  }
}

function browserTableScrollObserver(resize: ResizeObserverFn = observeResize): TableScrollObserver {
  return {
    observe: (wrapper, onNudges, onScrollport) => {
      const writeShadowVars = createShadowVarWriter(wrapper)
      const scrollport = wrapper.querySelector<HTMLElement>('[data-slot="table-container"]')
      if (!scrollport) {
        onScrollport(null)
        writeShadowVars({ left: 0, right: 0, top: 0, bottom: 0 })
        onNudges(NO_NUDGES)
        return () => {}
      }
      onScrollport(scrollport)
      const sync = () => {
        const metrics = readScrollMetrics(scrollport)
        writeShadowVars(scrollStrengthOf(metrics))
        onNudges(horizontalNudgesOf(metrics))
      }
      sync()
      scrollport.addEventListener('scroll', sync, { passive: true })
      const table = scrollport.querySelector<HTMLElement>('[data-slot="table"]')
      const targets = table ? [scrollport, table] : [scrollport]
      const stopResize = resize(targets, sync)
      return () => {
        scrollport.removeEventListener('scroll', sync)
        stopResize()
        onScrollport(null)
      }
    },
  }
}

export function createTableScrollStore(observer: TableScrollObserver = browserTableScrollObserver()) {
  let scrollport: HTMLElement | null = null

  return createStore(NO_NUDGES, (read, publish) => {
    const update = (next: TableScrollNudges) => {
      if (!sameNudges(read(), next)) publish(next)
    }
    return {
      observe: (wrapper: HTMLElement | null) => {
        if (!wrapper) {
          scrollport = null
          update(NO_NUDGES)
          return
        }
        const stop = observer.observe(wrapper, update, (el) => {
          scrollport = el
        })
        return () => {
          stop()
          scrollport = null
          update(NO_NUDGES)
        }
      },
      nudgeX: (direction: -1 | 1) => {
        if (!scrollport) return
        scrollport.scrollBy({
          left: direction * nudgeDistancePx(scrollport.clientWidth),
          behavior: 'smooth',
        })
      },
    }
  })
}
