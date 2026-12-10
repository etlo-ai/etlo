import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act, memo, Profiler } from 'react'
import { HEIGHT_PX, toBlockLayout } from '~/features/dashboard/blocks'
import type { BlockDef } from '~/lib/engine'

GlobalRegistrator.register()
const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { DashboardDocument } = await import('~/features/dashboard/dashboard-document')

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
  for (const cleanup of cleanups.splice(0)) cleanup()
})

test('a narrow dashboard mounts blocks directly at their narrow column span instead of wide first', () => {
  const originalWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get() {
      return 500
    },
  })
  cleanups.push(() => {
    if (originalWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalWidth)
    else Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth')
  })

  const observedSpans: string[] = []
  function Probe() {
    const ref = (node: HTMLDivElement | null) => {
      if (!node) return
      const wrapper = node.closest('[data-block-id]') as HTMLElement | null
      if (wrapper) observedSpans.push(wrapper.style.gridColumn)
    }
    return <div ref={ref}>probe</div>
  }

  const blocks: BlockDef[] = [
    {
      id: 'unique_cards',
      title: 'Unique cards',
      type: 'kpi',
      width: 'quarter',
      height: 'short',
      sql: 'select 1 as value',
    },
  ]

  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })

  act(() => {
    root.render(
      <DashboardDocument
        blocks={blocks}
        layout={toBlockLayout(blocks)}
        editing={false}
        onLayoutChange={() => {}}
      >
        {() => <Probe />}
      </DashboardDocument>,
    )
  })

  expect(observedSpans).toEqual(['span 6'])
})

function stubClientWidth(widthPx: number) {
  const originalWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => widthPx,
  })
  cleanups.push(() => {
    if (originalWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalWidth)
    else Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth')
  })
}

function stubIntersectionObserver(implementation: unknown) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'IntersectionObserver')
  Object.defineProperty(globalThis, 'IntersectionObserver', {
    configurable: true,
    writable: true,
    value: implementation,
  })
  cleanups.push(() => {
    if (original) Object.defineProperty(globalThis, 'IntersectionObserver', original)
    else Reflect.deleteProperty(globalThis, 'IntersectionObserver')
  })
}

test('widget blocks apply content-visibility auto and exact contain-intrinsic-block-size in view mode only, leaving text blocks uncontained', () => {
  stubClientWidth(1000)
  const blocks: BlockDef[] = [
    { id: 'kpi_short', title: 'Short KPI', type: 'kpi', width: 'quarter', height: 'short', sql: 'select 1' },
    { id: 'chart_med', title: 'Medium Chart', type: 'bar', width: 'half', height: 'medium', sql: 'select 1' },
    { id: 'table_tall', title: 'Tall Table', type: 'table', width: 'full', height: 'tall', sql: 'select 1' },
    { id: 'intro', type: 'text', width: 'full', markdown: '# Overview' },
  ]
  const layout = toBlockLayout(blocks)

  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })

  act(() => {
    root.render(
      <DashboardDocument blocks={blocks} layout={layout} editing={false} onLayoutChange={() => {}}>
        {(block) => <div>{block.id}</div>}
      </DashboardDocument>,
    )
  })

  const shortEl = container.querySelector<HTMLElement>('[data-block-id="kpi_short"]')!
  const medEl = container.querySelector<HTMLElement>('[data-block-id="chart_med"]')!
  const tallEl = container.querySelector<HTMLElement>('[data-block-id="table_tall"]')!
  const textEl = container.querySelector<HTMLElement>('[data-block-id="intro"]')!

  expect(shortEl.style.contentVisibility).toBe('auto')
  expect(shortEl.style.containIntrinsicBlockSize).toBe(`${HEIGHT_PX.short}px`)
  expect(shortEl.dataset.contentVisibility).toBe('auto')

  expect(medEl.style.contentVisibility).toBe('auto')
  expect(medEl.style.containIntrinsicBlockSize).toBe(`${HEIGHT_PX.medium}px`)
  expect(medEl.dataset.contentVisibility).toBe('auto')

  expect(tallEl.style.contentVisibility).toBe('auto')
  expect(tallEl.style.containIntrinsicBlockSize).toBe(`${HEIGHT_PX.tall}px`)
  expect(tallEl.dataset.contentVisibility).toBe('auto')

  expect(textEl.style.contentVisibility).toBe('')
  expect(textEl.style.containIntrinsicBlockSize).toBe('')
  expect(textEl.dataset.contentVisibility).toBeUndefined()

  act(() => {
    root.render(
      <DashboardDocument blocks={blocks} layout={layout} editing onLayoutChange={() => {}}>
        {(block) => <div>{block.id}</div>}
      </DashboardDocument>,
    )
  })

  expect(shortEl.style.contentVisibility).toBe('')
  expect(shortEl.style.containIntrinsicBlockSize).toBe('')
  expect(shortEl.dataset.contentVisibility).toBeUndefined()

  act(() => {
    root.render(
      <DashboardDocument blocks={blocks} layout={layout} editing={false} onLayoutChange={() => {}}>
        {(block) => <div>{block.id}</div>}
      </DashboardDocument>,
    )
  })

  expect(shortEl.style.contentVisibility).toBe('auto')
  expect(shortEl.style.containIntrinsicBlockSize).toBe(`${HEIGHT_PX.short}px`)
  expect(shortEl.dataset.contentVisibility).toBe('auto')
})

test('DashboardDocument shares one IntersectionObserver per scroll pane and commits visible widgets before off-screen widgets', () => {
  stubClientWidth(1000)
  const instances: {
    options: IntersectionObserverInit | undefined
    observed: Set<Element>
    notify: IntersectionObserverCallback
  }[] = []
  stubIntersectionObserver(
    class {
      observed = new Set<Element>()
      constructor(notify: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        instances.push({ options, observed: this.observed, notify })
      }
      observe(element: Element) {
        this.observed.add(element)
      }
      unobserve(element: Element) {
        this.observed.delete(element)
      }
      disconnect() {
        this.observed.clear()
      }
    },
  )

  const blocks: BlockDef[] = [
    {
      id: 'offscreen_first',
      title: 'Offscreen First',
      type: 'bar',
      width: 'full',
      height: 'medium',
      sql: 'select 1',
    },
    {
      id: 'visible_second',
      title: 'Visible Second',
      type: 'kpi',
      width: 'half',
      height: 'short',
      sql: 'select 2',
    },
  ]
  const layout = toBlockLayout(blocks)

  const commitOrder: string[] = []
  const BlockProbe = memo(function BlockProbe({ id, revision }: { id: string; revision: number }) {
    return (
      <Profiler
        id={id}
        onRender={() => {
          commitOrder.push(`${id}:${revision}`)
        }}
      >
        <span>
          {id}-{revision}
        </span>
      </Profiler>
    )
  })

  const scrollPane = document.createElement('main')
  scrollPane.setAttribute('data-scroll-pane', '')
  const container = document.createElement('div')
  scrollPane.append(container)
  document.body.append(scrollPane)
  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    scrollPane.remove()
  })

  function renderDoc(revision: number) {
    root.render(
      <DashboardDocument blocks={blocks} layout={layout} editing={false} onLayoutChange={() => {}}>
        {(block) => <BlockProbe id={block.id} revision={revision} />}
      </DashboardDocument>,
    )
  }

  act(() => renderDoc(1))
  expect(instances).toHaveLength(1)
  expect(instances[0]?.options).toEqual({ root: scrollPane, rootMargin: '600px 0px' })
  expect(instances[0]?.observed.size).toBe(2)

  const offscreenEl = container.querySelector<HTMLElement>('[data-block-id="offscreen_first"]')!
  const visibleEl = container.querySelector<HTMLElement>('[data-block-id="visible_second"]')!
  commitOrder.length = 0

  act(() => {
    instances[0]?.notify(
      [
        { target: offscreenEl, isIntersecting: false } as unknown as IntersectionObserverEntry,
        { target: visibleEl, isIntersecting: true } as unknown as IntersectionObserverEntry,
      ],
      {} as IntersectionObserver,
    )
  })
  expect(commitOrder).toEqual([])

  act(() => renderDoc(2))
  expect(commitOrder).toEqual(['visible_second:2'])

  commitOrder.length = 0
  act(() => {
    instances[0]?.notify(
      [{ target: offscreenEl, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    )
  })
  expect(commitOrder).toEqual(['offscreen_first:2'])
})

test('DashboardDocument falls back gracefully when IntersectionObserver is unavailable', () => {
  stubClientWidth(1000)
  stubIntersectionObserver(undefined)
  const blocks: BlockDef[] = [
    { id: 'kpi_one', title: 'KPI One', type: 'kpi', width: 'half', height: 'short', sql: 'select 1' },
  ]
  const layout = toBlockLayout(blocks)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })

  act(() => {
    root.render(
      <DashboardDocument blocks={blocks} layout={layout} editing={false} onLayoutChange={() => {}}>
        {(block) => <span>{block.id}</span>}
      </DashboardDocument>,
    )
  })

  expect(container.textContent).toContain('kpi_one')
})

test('DashboardDocument does not re-render on pixel resizes within the same narrow bucket', () => {
  let widthPx = 1200
  const originalWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => widthPx,
  })
  const resizeCallbacks: (() => void)[] = []
  const OriginalResizeObserver = globalThis.ResizeObserver
  class FakeResizeObserver {
    callback: ResizeObserverCallback
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback
    }
    observe() {
      resizeCallbacks.push(() => this.callback([], this as unknown as ResizeObserver))
    }
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver
  cleanups.push(() => {
    globalThis.ResizeObserver = OriginalResizeObserver
    if (originalWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalWidth)
    else Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth')
  })

  let renders = 0
  const blocks: BlockDef[] = [
    { id: 'kpi_one', title: 'KPI One', type: 'kpi', width: 'half', height: 'short', sql: 'select 1' },
  ]
  const layout = toBlockLayout(blocks)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })

  act(() => {
    root.render(
      <Profiler
        id="dashboard-document"
        onRender={() => {
          renders += 1
        }}
      >
        <DashboardDocument blocks={blocks} layout={layout} editing={false} onLayoutChange={() => {}}>
          {(block) => <span>{block.id}</span>}
        </DashboardDocument>
      </Profiler>,
    )
  })

  const afterMount = renders
  for (let step = 1; step <= 10; step += 1) {
    widthPx = 1200 - step * 10
    act(() => {
      for (const cb of resizeCallbacks) cb()
    })
  }
  expect(renders - afterMount).toBe(0)
})
