import { describe, expect, test } from 'bun:test'
import { HEIGHT_PX } from '~/features/dashboard/blocks'
import {
  blockContainerStyle,
  createBlockVisibilityStore,
  createViewportObserver,
  initialEagerBlockIds,
  type BlockVisibility,
} from '~/features/dashboard/viewport-priority'
import type { IntersectionHub } from '~/lib/browser'

interface FakeHubRecord {
  options: IntersectionObserverInit | undefined
  listeners: Map<Element, (entry: IntersectionObserverEntry) => void>
  disconnected: boolean
  emit: (target: Element, isIntersecting: boolean) => void
}

function createFakeHubFactory() {
  const hubs: FakeHubRecord[] = []
  const factory = (options?: IntersectionObserverInit): IntersectionHub => {
    const listeners = new Map<Element, (entry: IntersectionObserverEntry) => void>()
    const record: FakeHubRecord = {
      options,
      listeners,
      disconnected: false,
      emit(target, isIntersecting) {
        listeners.get(target)?.({ target, isIntersecting } as IntersectionObserverEntry)
      },
    }
    hubs.push(record)
    return {
      observe(element, onChange) {
        listeners.set(element, onChange)
        return () => {
          listeners.delete(element)
        }
      },
      disconnect() {
        record.disconnected = true
        listeners.clear()
      },
    }
  }
  return { hubs, factory }
}

function fakeElement(root: Element | null = null): Element {
  return {
    closest: (selector: string) => (selector === '[data-scroll-pane]' ? root : null),
  } as unknown as Element
}

describe('createViewportObserver', () => {
  test('shares one hub per scroll pane with generous rootMargin and disconnects when empty', () => {
    const { hubs, factory } = createFakeHubFactory()
    const observer = createViewportObserver(factory)
    const scrollPane = {} as Element
    const first = fakeElement(scrollPane)
    const second = fakeElement(scrollPane)

    const firstEvents: boolean[] = []
    const secondEvents: boolean[] = []
    const stopFirst = observer.observe(first, (visible) => firstEvents.push(visible))
    const stopSecond = observer.observe(second, (visible) => secondEvents.push(visible))

    expect(hubs).toHaveLength(1)
    expect(hubs[0]?.options).toEqual({ root: scrollPane, rootMargin: '600px 0px' })
    expect(hubs[0]?.disconnected).toBe(false)

    hubs[0]?.emit(first, false)
    hubs[0]?.emit(second, true)
    expect(firstEvents).toEqual([false])
    expect(secondEvents).toEqual([true])

    stopFirst()
    expect(hubs[0]?.disconnected).toBe(false)

    stopSecond()
    expect(hubs[0]?.disconnected).toBe(true)

    const stopAgain = observer.observe(first, (visible) => firstEvents.push(visible))
    expect(hubs).toHaveLength(2)
    expect(hubs[1]?.disconnected).toBe(false)
    stopAgain()
    expect(hubs[1]?.disconnected).toBe(true)
  })

  test('falls back to viewport root null when outside a scroll pane', () => {
    const { hubs, factory } = createFakeHubFactory()
    const observer = createViewportObserver(factory)
    const stop = observer.observe(fakeElement(null), () => {})

    expect(hubs).toHaveLength(1)
    expect(hubs[0]?.options).toEqual({ root: null, rootMargin: '600px 0px' })
    stop()
  })
})

describe('createBlockVisibilityStore', () => {
  test('defaults to visible, updates on intersection changes, and resets on cleanup', () => {
    const { hubs, factory } = createFakeHubFactory()
    const observer = createViewportObserver(factory)
    const store = createBlockVisibilityStore(observer)
    const element = fakeElement(null)

    const snapshots: BlockVisibility[] = []
    const unsubscribe = store.subscribe(() => snapshots.push(store.getSnapshot()))

    expect(store.getSnapshot()).toEqual({ visible: true, everVisible: true })

    const stop = store.observe(element)
    hubs[0]?.emit(element, true)
    expect(snapshots).toEqual([])

    hubs[0]?.emit(element, false)
    expect(store.getSnapshot()).toEqual({ visible: false, everVisible: true })
    expect(snapshots).toEqual([{ visible: false, everVisible: true }])

    hubs[0]?.emit(element, true)
    expect(store.getSnapshot()).toEqual({ visible: true, everVisible: true })
    expect(snapshots).toEqual([
      { visible: false, everVisible: true },
      { visible: true, everVisible: true },
    ])

    hubs[0]?.emit(element, false)
    expect(store.getSnapshot()).toEqual({ visible: false, everVisible: true })
    stop?.()
    expect(store.getSnapshot()).toEqual({ visible: true, everVisible: true })
    expect(hubs[0]?.disconnected).toBe(true)

    unsubscribe()
  })

  test('honors an initial off-screen state, ignores cleanup without latching everVisible, and latches once seen', () => {
    const { hubs, factory } = createFakeHubFactory()
    const observer = createViewportObserver(factory)
    const store = createBlockVisibilityStore(observer, false)
    const element = fakeElement(null)

    expect(store.getSnapshot()).toEqual({ visible: false, everVisible: false })

    const firstStop = store.observe(element)
    firstStop?.()
    expect(store.getSnapshot()).toEqual({ visible: false, everVisible: false })

    const stop = store.observe(element)
    hubs[1]?.emit(element, false)
    expect(store.getSnapshot()).toEqual({ visible: false, everVisible: false })

    hubs[1]?.emit(element, true)
    expect(store.getSnapshot()).toEqual({ visible: true, everVisible: true })

    hubs[1]?.emit(element, false)
    expect(store.getSnapshot()).toEqual({ visible: false, everVisible: true })

    stop?.()
    expect(store.getSnapshot()).toEqual({ visible: false, everVisible: true })
  })
})

describe('initialEagerBlockIds', () => {
  test('marks blocks starting within the viewport eager and defers rows below the fold', () => {
    const blocks = [
      { id: 'summary', widget: false, width: 'full' as const, height: 'short' as const },
      { id: 'kpi-1', widget: true, width: 'quarter' as const, height: 'short' as const },
      { id: 'kpi-2', widget: true, width: 'quarter' as const, height: 'short' as const },
      { id: 'kpi-3', widget: true, width: 'quarter' as const, height: 'short' as const },
      { id: 'kpi-4', widget: true, width: 'quarter' as const, height: 'short' as const },
      { id: 'trend', widget: true, width: 'full' as const, height: 'medium' as const },
      { id: 'below-1', widget: true, width: 'half' as const, height: 'medium' as const },
      { id: 'below-2', widget: true, width: 'half' as const, height: 'medium' as const },
      { id: 'far-below', widget: true, width: 'full' as const, height: 'tall' as const },
    ]

    const eager = initialEagerBlockIds(blocks, 700)
    expect([...eager]).toEqual(['summary', 'kpi-1', 'kpi-2', 'kpi-3', 'kpi-4', 'trend'])
    expect(eager.has('below-1')).toBe(false)
    expect(eager.has('below-2')).toBe(false)
    expect(eager.has('far-below')).toBe(false)

    const tallViewport = initialEagerBlockIds(blocks, 1200)
    expect(tallViewport.has('below-1')).toBe(true)
    expect(tallViewport.has('below-2')).toBe(true)
    expect(tallViewport.has('far-below')).toBe(true)
  })

  test('marks every block eager when the viewport height is unknown or zero', () => {
    const blocks = [
      { id: 'top', widget: true, width: 'full' as const, height: 'tall' as const },
      { id: 'bottom', widget: true, width: 'full' as const, height: 'tall' as const },
    ]
    expect([...initialEagerBlockIds(blocks, 0)]).toEqual(['top', 'bottom'])
    expect([...initialEagerBlockIds(blocks, -100)]).toEqual(['top', 'bottom'])
  })
})

describe('blockContainerStyle', () => {
  test('applies content-visibility auto and exact contain-intrinsic-block-size to view-mode widgets', () => {
    for (const height of ['short', 'medium', 'tall'] as const) {
      const result = blockContainerStyle({
        widget: true,
        width: 'half',
        height,
        editing: false,
        dragging: false,
      })
      expect(result.isolateOffScreen).toBe(true)
      expect(result.style).toEqual({
        gridColumn: 'span 6',
        height: HEIGHT_PX[height],
        contentVisibility: 'auto',
        containIntrinsicBlockSize: `${HEIGHT_PX[height]}px`,
      })
    }
  })

  test('disables content-visibility during editing, dragging, and on variable-height text blocks', () => {
    expect(
      blockContainerStyle({ widget: true, width: 'full', height: 'medium', editing: true, dragging: false }),
    ).toEqual({
      isolateOffScreen: false,
      style: { gridColumn: 'span 12', height: HEIGHT_PX.medium },
    })

    expect(
      blockContainerStyle({ widget: true, width: 'full', height: 'medium', editing: false, dragging: true }),
    ).toEqual({
      isolateOffScreen: false,
      style: { gridColumn: 'span 12', height: HEIGHT_PX.medium },
    })

    expect(
      blockContainerStyle({
        widget: false,
        width: 'full',
        height: 'medium',
        editing: false,
        dragging: false,
      }),
    ).toEqual({
      isolateOffScreen: false,
      style: { gridColumn: 'span 12', height: undefined },
    })
  })
})
