import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act, memo, Profiler, StrictMode, useEffect } from 'react'
import { createBlockVisibilityStore, createViewportObserver } from '~/features/dashboard/viewport-priority'
import type { IntersectionHub } from '~/lib/browser'

GlobalRegistrator.register()
const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { flushSync } = await import('react-dom')
const { ViewportBlock } = await import('~/features/dashboard/viewport-block')

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
  if (actEnvironment) Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', actEnvironment)
  else Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
})

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function createControlledObserver() {
  const listeners = new Map<Element, (entry: IntersectionObserverEntry) => void>()
  const observer = createViewportObserver((): IntersectionHub => ({
    observe(element, onChange) {
      listeners.set(element, onChange)
      return () => void listeners.delete(element)
    },
    disconnect() {
      listeners.clear()
    },
  }))
  return {
    observer,
    setVisible: (element: Element, isIntersecting: boolean) => {
      listeners.get(element)?.({ target: element, isIntersecting } as IntersectionObserverEntry)
    },
  }
}

test('off-screen blocks freeze updates until scrolling back into view or entering immediate mode', () => {
  const { observer, setVisible } = createControlledObserver()
  const offScreenStore = createBlockVisibilityStore(observer)
  const visibleStore = createBlockVisibilityStore(observer)

  const commitOrder: string[] = []
  const container = document.createElement('div')
  document.body.append(container)
  const Probe = memo(function Probe({ id, value }: { id: string; value: number }) {
    return (
      <Profiler
        id={id}
        onRender={() => {
          commitOrder.push(`${id}:${value}`)
        }}
      >
        <span data-probe={id}>{value}</span>
      </Profiler>
    )
  })

  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })

  function renderTree(value: number, immediate = false) {
    root.render(
      <div>
        <div ref={offScreenStore.observe} data-slot="off-screen">
          <ViewportBlock visibility={offScreenStore} immediate={immediate}>
            <Probe id="offscreen" value={value} />
          </ViewportBlock>
        </div>
        <div ref={visibleStore.observe} data-slot="visible">
          <ViewportBlock visibility={visibleStore} immediate={immediate}>
            <Probe id="visible" value={value} />
          </ViewportBlock>
        </div>
      </div>,
    )
  }

  act(() => renderTree(1))
  expect(commitOrder).toEqual(['offscreen:1', 'visible:1'])

  const offScreenEl = container.querySelector('[data-slot="off-screen"]')!
  const visibleEl = container.querySelector('[data-slot="visible"]')!
  commitOrder.length = 0

  act(() => {
    setVisible(offScreenEl, false)
    setVisible(visibleEl, true)
  })
  expect(commitOrder).toEqual([])

  act(() => renderTree(2))
  expect(commitOrder).toEqual(['visible:2'])
  expect(container.querySelector('[data-probe="offscreen"]')?.textContent).toBe('1')
  expect(container.querySelector('[data-probe="visible"]')?.textContent).toBe('2')

  commitOrder.length = 0
  act(() => setVisible(offScreenEl, true))
  expect(commitOrder).toEqual(['offscreen:2'])
  expect(container.querySelector('[data-probe="offscreen"]')?.textContent).toBe('2')

  commitOrder.length = 0
  act(() => setVisible(offScreenEl, false))
  act(() => renderTree(3, true))
  expect(commitOrder).toEqual(['offscreen:3', 'visible:3'])

  commitOrder.length = 0
  act(() => renderTree(4, false))
  expect(commitOrder).toEqual(['offscreen:4', 'visible:4'])
})

test('blocks starting off-screen stay unmounted until intersecting or immediate mode', () => {
  const { observer, setVisible } = createControlledObserver()
  const eagerStore = createBlockVisibilityStore(observer, true)
  const scrolledStore = createBlockVisibilityStore(observer, false)
  const belowStore = createBlockVisibilityStore(observer, false)
  const immediateStore = createBlockVisibilityStore(observer, false)

  const mounted: string[] = []
  const container = document.createElement('div')
  document.body.append(container)

  function Leaf({ id }: { id: string }) {
    mounted.push(id)
    return <span data-leaf={id}>{id}</span>
  }

  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })

  act(() => {
    flushSync(() => {
      root.render(
        <div>
          <ViewportBlock visibility={eagerStore} immediate={false}>
            <Leaf id="above-fold" />
          </ViewportBlock>
          <div ref={scrolledStore.observe} data-slot="scrolled">
            <ViewportBlock visibility={scrolledStore} immediate={false}>
              <Leaf id="scrolled-in" />
            </ViewportBlock>
          </div>
          <ViewportBlock visibility={belowStore} immediate={false}>
            <Leaf id="below-fold" />
          </ViewportBlock>
          <ViewportBlock visibility={immediateStore} immediate={true}>
            <Leaf id="editing-below-fold" />
          </ViewportBlock>
        </div>,
      )
    })
  })

  expect(mounted).toEqual(['above-fold', 'editing-below-fold'])
  expect(container.querySelector('[data-leaf="scrolled-in"]')).toBeNull()
  expect(container.querySelector('[data-leaf="below-fold"]')).toBeNull()

  const scrolledEl = container.querySelector('[data-slot="scrolled"]')!
  act(() => setVisible(scrolledEl, true))
  expect(container.querySelector('[data-leaf="scrolled-in"]')?.textContent).toBe('scrolled-in')
  expect(container.querySelector('[data-leaf="below-fold"]')).toBeNull()

  act(() => setVisible(scrolledEl, false))
  expect(container.querySelector('[data-leaf="scrolled-in"]')?.textContent).toBe('scrolled-in')
})

test('StrictMode keeps below-fold blocks unmounted until intersecting and never transiently unmounts on scroll out', () => {
  const { observer, setVisible } = createControlledObserver()
  const scrolledStore = createBlockVisibilityStore(observer, false)
  const events: string[] = []
  const container = document.createElement('div')
  document.body.append(container)

  function TrackedLeaf({ id }: { id: string }) {
    useEffect(() => {
      events.push(`mount:${id}`)
      return () => {
        events.push(`unmount:${id}`)
      }
    }, [id])
    return <span data-tracked={id}>{id}</span>
  }

  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })

  act(() => {
    root.render(
      <StrictMode>
        <div ref={scrolledStore.observe} data-slot="strict-scrolled">
          <ViewportBlock visibility={scrolledStore} immediate={false}>
            <TrackedLeaf id="scrolled" />
          </ViewportBlock>
        </div>
      </StrictMode>,
    )
  })

  const scrolledEl = container.querySelector('[data-slot="strict-scrolled"]')!
  act(() => setVisible(scrolledEl, false))
  expect(events).toEqual([])
  expect(container.querySelector('[data-tracked="scrolled"]')).toBeNull()

  act(() => {
    flushSync(() => setVisible(scrolledEl, true))
    expect(container.querySelector('[data-tracked="scrolled"]')?.textContent).toBe('scrolled')
    flushSync(() => setVisible(scrolledEl, false))
    expect(container.querySelector('[data-tracked="scrolled"]')?.textContent).toBe('scrolled')
  })
})
