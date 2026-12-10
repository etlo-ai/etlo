import { describe, expect, test } from 'bun:test'
import {
  createTableScrollStore,
  horizontalNudgesOf,
  nudgeDistancePx,
  scrollStrengthOf,
  type TableScrollNudges,
  type TableScrollObserver,
} from './table-scroll-store'

describe('scrollStrengthOf', () => {
  test('returns 0 on every edge when content fits inside the viewport', () => {
    expect(
      scrollStrengthOf({
        scrollLeft: 0,
        scrollTop: 0,
        scrollWidth: 400,
        scrollHeight: 200,
        clientWidth: 400,
        clientHeight: 200,
      }),
    ).toEqual({ left: 0, right: 0, top: 0, bottom: 0 })
  })

  test('ramps proportionally over the first and last 24px of scroll', () => {
    expect(
      scrollStrengthOf({
        scrollLeft: 12,
        scrollTop: 6,
        scrollWidth: 600,
        scrollHeight: 400,
        clientWidth: 400,
        clientHeight: 200,
      }),
    ).toEqual({ left: 0.5, right: 1, top: 0.25, bottom: 1 })

    expect(
      scrollStrengthOf({
        scrollLeft: 188,
        scrollTop: 194,
        scrollWidth: 600,
        scrollHeight: 400,
        clientWidth: 400,
        clientHeight: 200,
      }),
    ).toEqual({ left: 1, right: 0.5, top: 1, bottom: 0.25 })
  })

  test('ignores 1px subpixel rounding noise', () => {
    expect(
      scrollStrengthOf({
        scrollLeft: 0.5,
        scrollTop: 0.8,
        scrollWidth: 400.6,
        scrollHeight: 200.9,
        clientWidth: 400,
        clientHeight: 200,
      }),
    ).toEqual({ left: 0, right: 0, top: 0, bottom: 0 })
  })
})

describe('horizontalNudgesOf', () => {
  test('reports left/right availability across horizontal scroll positions', () => {
    expect(
      horizontalNudgesOf({
        scrollLeft: 0,
        scrollTop: 0,
        scrollWidth: 800,
        scrollHeight: 200,
        clientWidth: 400,
        clientHeight: 200,
      }),
    ).toEqual({ left: false, right: true })

    expect(
      horizontalNudgesOf({
        scrollLeft: 100,
        scrollTop: 0,
        scrollWidth: 800,
        scrollHeight: 200,
        clientWidth: 400,
        clientHeight: 200,
      }),
    ).toEqual({ left: true, right: true })

    expect(
      horizontalNudgesOf({
        scrollLeft: 400,
        scrollTop: 0,
        scrollWidth: 800,
        scrollHeight: 200,
        clientWidth: 400,
        clientHeight: 200,
      }),
    ).toEqual({ left: true, right: false })
  })
})

describe('createTableScrollStore', () => {
  test('publishes horizontal nudge changes only when values flip and nudges the active scrollport', () => {
    let emitNudges: ((nudges: TableScrollNudges) => void) | undefined
    const scrolled: ScrollToOptions[] = []
    const fakeScrollport = {
      clientWidth: 500,
      scrollBy: (options: ScrollToOptions) => scrolled.push(options),
    } as unknown as HTMLElement

    const observer: TableScrollObserver = {
      observe: (_wrapper, onNudges, onScrollport) => {
        emitNudges = onNudges
        onScrollport(fakeScrollport)
        onNudges({ left: false, right: true })
        return () => {
          onScrollport(null)
        }
      },
    }

    const store = createTableScrollStore(observer)
    let notifications = 0
    store.subscribe(() => {
      notifications += 1
    })

    const cleanup = store.observe({} as HTMLElement)
    expect(store.getSnapshot()).toEqual({ left: false, right: true })
    expect(notifications).toBe(1)

    emitNudges?.({ left: false, right: true })
    expect(notifications).toBe(1)

    store.nudgeX(1)
    store.nudgeX(-1)
    expect(scrolled).toEqual([
      { left: nudgeDistancePx(500), behavior: 'smooth' },
      { left: -nudgeDistancePx(500), behavior: 'smooth' },
    ])

    cleanup?.()
    expect(store.getSnapshot()).toEqual({ left: false, right: false })
  })
})
