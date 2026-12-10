import { afterEach, describe, expect, jest, test } from 'bun:test'
import {
  createIntersectionHub,
  createResizeHub,
  observeIntersection,
  observeResize,
  scheduleTimeout,
} from '~/lib/browser'

const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function stubGlobal(name: 'ResizeObserver' | 'IntersectionObserver', value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  cleanups.push(() => {
    if (previous) Object.defineProperty(globalThis, name, previous)
    else Reflect.deleteProperty(globalThis, name)
  })
}

describe('scheduleTimeout', () => {
  test('fires after delay and returns a cancel handle', () => {
    jest.useFakeTimers()
    let fired = 0
    const cancelFirst = scheduleTimeout(() => {
      fired += 1
    }, 50)
    scheduleTimeout(() => {
      fired += 10
    }, 50)

    cancelFirst()
    jest.advanceTimersByTime(50)
    expect(fired).toBe(10)
  })
})

describe('observeResize and createResizeHub', () => {
  test('observeResize watches one or many elements and disconnects on cleanup', () => {
    const observed: Element[] = []
    let disconnected = false
    let notify: ResizeObserverCallback | undefined
    stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          notify = callback
        }
        observe(element: Element) {
          observed.push(element)
        }
        disconnect() {
          disconnected = true
        }
      },
    )
    const first = {} as Element
    const second = {} as Element
    const seen: ResizeObserverEntry[][] = []
    const stop = observeResize([first, second], (entries) => seen.push(entries))

    expect(observed).toEqual([first, second])
    const entries = [{ target: first } as ResizeObserverEntry]
    notify!(entries, {} as ResizeObserver)
    expect(seen).toEqual([entries])

    stop()
    expect(disconnected).toBe(true)
  })

  test('createResizeHub routes entries per element and unobserves on cleanup', () => {
    const unobserved: Element[] = []
    let notify: ResizeObserverCallback | undefined
    stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          notify = callback
        }
        observe() {}
        unobserve(element: Element) {
          unobserved.push(element)
        }
      },
    )
    const hub = createResizeHub()
    const target = {} as Element
    const seen: ResizeObserverEntry[] = []
    const stop = hub.observe(target, (entry) => seen.push(entry))

    const entry = { target } as ResizeObserverEntry
    notify!([entry], {} as ResizeObserver)
    expect(seen).toEqual([entry])

    stop()
    expect(unobserved).toEqual([target])
    notify!([entry], {} as ResizeObserver)
    expect(seen).toEqual([entry])
  })
})

describe('observeIntersection', () => {
  test('forwards options and disconnects on cleanup', () => {
    let seenOptions: IntersectionObserverInit | undefined
    let disconnected = false
    let notify: IntersectionObserverCallback | undefined
    stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          notify = callback
          seenOptions = options
        }
        observe() {}
        disconnect() {
          disconnected = true
        }
      },
    )
    const target = {} as Element
    const received: IntersectionObserverEntry[][] = []
    const stop = observeIntersection(target, (entries) => received.push(entries), { threshold: 0 })

    expect(seenOptions).toEqual({ threshold: 0 })
    const entries = [{ isIntersecting: false } as IntersectionObserverEntry]
    notify!(entries, {} as IntersectionObserver)
    expect(received).toEqual([entries])

    stop()
    expect(disconnected).toBe(true)
  })

  test('createIntersectionHub routes latest entry per element, unobserves on cleanup, and disconnects', () => {
    let seenOptions: IntersectionObserverInit | undefined
    const observed: Element[] = []
    const unobserved: Element[] = []
    let disconnected = false
    let notify: IntersectionObserverCallback | undefined
    stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          notify = callback
          seenOptions = options
        }
        observe(element: Element) {
          observed.push(element)
        }
        unobserve(element: Element) {
          unobserved.push(element)
        }
        disconnect() {
          disconnected = true
        }
      },
    )
    const hub = createIntersectionHub({ rootMargin: '200px 0px' })
    expect(seenOptions).toEqual({ rootMargin: '200px 0px' })

    const first = {} as Element
    const second = {} as Element
    const firstSeen: boolean[] = []
    const secondSeen: boolean[] = []
    const stopFirst = hub.observe(first, (entry) => firstSeen.push(entry.isIntersecting))
    hub.observe(second, (entry) => secondSeen.push(entry.isIntersecting))
    expect(observed).toEqual([first, second])

    notify!(
      [
        { target: first, isIntersecting: true } as IntersectionObserverEntry,
        { target: first, isIntersecting: false } as IntersectionObserverEntry,
        { target: second, isIntersecting: true } as IntersectionObserverEntry,
      ],
      {} as IntersectionObserver,
    )
    expect(firstSeen).toEqual([false])
    expect(secondSeen).toEqual([true])

    stopFirst()
    expect(unobserved).toEqual([first])
    notify!(
      [{ target: first, isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    )
    expect(firstSeen).toEqual([false])

    hub.disconnect()
    expect(disconnected).toBe(true)
  })

  test('createIntersectionHub returns a safe no-op hub when IntersectionObserver is absent', () => {
    stubGlobal('IntersectionObserver', undefined)
    const hub = createIntersectionHub({ rootMargin: '200px 0px' })
    const stop = hub.observe({} as Element, () => {})
    expect(() => stop()).not.toThrow()
    expect(() => hub.disconnect()).not.toThrow()
  })
})
