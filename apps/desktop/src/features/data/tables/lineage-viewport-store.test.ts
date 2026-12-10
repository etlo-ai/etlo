import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { bandOf } from '~/features/data/tables/lineage-flow-viewport'
import { createGraphViewportStore, VIEW_VARIABLE } from '~/features/data/tables/lineage-viewport-store'

const cleanups: (() => void)[] = []
const resizes: (() => void)[] = []

function testResizeWatcher(_element: Element, onResize: () => void) {
  resizes.push(onResize)
  return () => {
    const index = resizes.indexOf(onResize)
    if (index !== -1) resizes.splice(index, 1)
  }
}

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  resizes.length = 0
})

function sized<Sized extends HTMLElement>(element: Sized, sizes: Record<string, number>): Sized {
  for (const [name, value] of Object.entries(sizes)) {
    Object.defineProperty(element, name, { value, configurable: true })
  }
  return element
}

interface Sizes {
  heightPx?: number
  graphWidthPx?: number
  graphHeightPx?: number
  focusTopPx?: number
}

const TALL: Sizes = { graphWidthPx: 1_704, graphHeightPx: 10_000, focusTopPx: 5_000 }

function graphOf({ heightPx = 600, graphWidthPx = 800, graphHeightPx = 400, focusTopPx = 100 }: Sizes) {
  const frame = sized(document.createElement('div'), { clientHeight: heightPx, clientWidth: 900 })
  frame.setPointerCapture = () => {}
  const canvas = sized(document.createElement('div'), {
    offsetWidth: graphWidthPx,
    offsetHeight: graphHeightPx,
  })
  canvas.dataset.lineageCanvas = ''
  const focus = sized(document.createElement('div'), {
    offsetTop: focusTopPx,
    offsetLeft: 300,
    offsetHeight: 200,
    offsetWidth: 236,
  })
  focus.dataset.lineageFocus = 'true'
  const title = document.createElement('button')
  focus.append(title)
  canvas.append(focus)
  frame.append(canvas)
  document.body.append(frame)
  cleanups.push(() => frame.remove())
  return { frame, title }
}

function watched(sizes: Sizes = {}) {
  const store = createGraphViewportStore(testResizeWatcher)
  const graph = graphOf(sizes)
  const stop = store.watch(graph.frame)
  cleanups.push(() => stop?.())
  const shown = () => ({
    xPx: Number.parseFloat(graph.frame.style.getPropertyValue(VIEW_VARIABLE.x)),
    yPx: Number.parseFloat(graph.frame.style.getPropertyValue(VIEW_VARIABLE.y)),
    zoom: Number(graph.frame.style.getPropertyValue(VIEW_VARIABLE.zoom)),
  })
  const graphPointAt = (xPx: number, yPx: number) => {
    const view = shown()
    return { xPx: (xPx - view.xPx) / view.zoom, yPx: (yPx - view.yPx) / view.zoom }
  }
  return { store, ...graph, shown, graphPointAt, stop: () => stop?.() }
}

const pointer = (type: string, at: { x: number; y: number }, buttons = type === 'pointerup' ? 0 : 1) =>
  new PointerEvent(type, { clientX: at.x, clientY: at.y, button: 0, buttons, bubbles: true })

function wheel(held: { deltaY: number; ctrlKey: boolean; clientX: number; clientY: number }) {
  const event = new WheelEvent('wheel', { deltaY: held.deltaY, cancelable: true })
  for (const [name, value] of Object.entries(held)) {
    if (name !== 'deltaY') Object.defineProperty(event, name, { value })
  }
  return event
}

test('a graph that fits opens whole, at full size, in the middle', () => {
  const { store, shown } = watched()

  expect(shown()).toEqual({ xPx: 450 - 400, yPx: 300 - 200, zoom: 1 })
  expect(store.getSnapshot()).toEqual({ zoom: 1, band: bandOf(-100, 600) })
})

test('a wider graph opens zoomed out until it fits, still in the middle', () => {
  const { shown } = watched({ graphWidthPx: 1_704, graphHeightPx: 1_000 })

  expect(shown()).toEqual({ xPx: 450 - 852 * 0.5, yPx: 300 - 500 * 0.5, zoom: 0.5 })
})

test('a graph too tall to read whole opens on its focused table, no smaller than can be read', () => {
  const { store, shown } = watched(TALL)

  expect(shown().zoom).toBe(0.4)
  expect(shown().xPx).toBeCloseTo(450 - 418 * 0.4)
  expect(shown().yPx).toBeCloseTo(300 - 5_100 * 0.4)
  expect(store.getSnapshot().band).toEqual(bandOf((5_100 * 0.4 - 300) / 0.4, 600 / 0.4))
})

test('watching again, as a render may, leaves the graph where it was dragged to', () => {
  const { store, frame, shown, stop } = watched()
  const opened = shown()
  frame.dispatchEvent(pointer('pointerdown', { x: 400, y: 300 }))
  frame.dispatchEvent(pointer('pointermove', { x: 400, y: 100 }))
  frame.dispatchEvent(pointer('pointerup', { x: 400, y: 100 }))
  const dragged = shown()
  stop()

  const stopAgain = store.watch(frame)
  cleanups.push(() => stopAgain?.())

  expect(shown()).toEqual(dragged)
  expect(dragged.yPx).toBe(opened.yPx - 200)
})

test('a graph with no height yet, one not laid out, is not measured', () => {
  const { store } = watched({ heightPx: 0 })

  expect(store.getSnapshot().band).toBeNull()
})

test('the zoom buttons keep the middle of the view where it was, show more of the graph, and stop at the limits', () => {
  const { store, graphPointAt } = watched()
  const middle = graphPointAt(450, 300)

  store.zoomOut()

  const { zoom, band } = store.getSnapshot()
  expect(zoom).toBe(0.8)
  expect(graphPointAt(450, 300).yPx).toBeCloseTo(middle.yPx)
  expect(graphPointAt(450, 300).xPx).toBeCloseTo(middle.xPx)
  expect(band!.bottomPx - band!.topPx).toBeGreaterThan(600 + 400)

  for (let press = 0; press < 20; press++) store.zoomOut()
  expect(store.getSnapshot().zoom).toBe(0.1)
  for (let press = 0; press < 20; press++) store.zoomIn()
  expect(store.getSnapshot().zoom).toBe(1.5)
})

test('the wheel zooms about the pointer, a pinch faster, and neither scrolls the page', () => {
  const { store, frame, graphPointAt } = watched()
  const under = graphPointAt(200, 100)

  const turned = wheel({ deltaY: 100, ctrlKey: false, clientX: 200, clientY: 100 })
  frame.dispatchEvent(turned)

  expect(turned.defaultPrevented).toBe(true)
  expect(store.getSnapshot().zoom).toBeCloseTo(Math.exp(-0.2))
  expect(graphPointAt(200, 100).xPx).toBeCloseTo(under.xPx)
  expect(graphPointAt(200, 100).yPx).toBeCloseTo(under.yPx)

  frame.dispatchEvent(wheel({ deltaY: -10, ctrlKey: true, clientX: 200, clientY: 100 }))
  expect(store.getSnapshot().zoom).toBeCloseTo(Math.exp(-0.2) * Math.exp(0.1))
})

test('a drag from anywhere on the graph moves it with the pointer, and the click that ends it reaches no node', () => {
  const { frame, title, shown } = watched()
  const before = shown()
  let clicks = 0
  title.addEventListener('click', () => clicks++)

  title.dispatchEvent(pointer('pointerdown', { x: 400, y: 300 }))
  frame.dispatchEvent(pointer('pointermove', { x: 398, y: 299 }))
  expect(shown()).toEqual(before)

  frame.dispatchEvent(pointer('pointermove', { x: 370, y: 250 }))
  expect(shown()).toEqual({ xPx: before.xPx - 30, yPx: before.yPx - 50, zoom: 1 })

  frame.dispatchEvent(pointer('pointerup', { x: 370, y: 250 }))
  title.click()
  expect(clicks).toBe(0)

  frame.dispatchEvent(pointer('pointermove', { x: 300, y: 100 }))
  expect(shown().yPx).toBe(before.yPx - 50)
})

test('a press that does not move is a click on what was pressed', () => {
  const { frame, title, shown } = watched()
  const before = shown()
  let clicks = 0
  title.addEventListener('click', () => clicks++)

  title.dispatchEvent(pointer('pointerdown', { x: 400, y: 300 }))
  frame.dispatchEvent(pointer('pointerup', { x: 400, y: 300 }))
  title.click()

  expect(clicks).toBe(1)
  expect(shown()).toEqual(before)
})

test('the graph cannot be dragged out of sight', () => {
  const { frame, shown } = watched()

  frame.dispatchEvent(pointer('pointerdown', { x: 400, y: 300 }))
  frame.dispatchEvent(pointer('pointermove', { x: 9_000, y: 9_000 }))

  expect(shown()).toEqual({ xPx: 900 - 120, yPx: 600 - 120, zoom: 1 })
})

test('a scroll the browser makes to show a focused node is taken as a move of the graph', () => {
  const { frame, shown } = watched()
  const before = shown()

  frame.scrollTop = 50
  frame.dispatchEvent(new Event('scroll'))

  expect(frame.scrollTop).toBe(0)
  expect(shown().yPx).toBe(before.yPx - 50)
})

test('Fit brings the whole graph back into the middle after it was zoomed and dragged', () => {
  const { store, frame, shown } = watched({ graphWidthPx: 1_704, graphHeightPx: 1_000 })
  store.zoomIn()
  frame.dispatchEvent(pointer('pointerdown', { x: 400, y: 300 }))
  frame.dispatchEvent(pointer('pointermove', { x: 100, y: 100 }))
  frame.dispatchEvent(pointer('pointerup', { x: 100, y: 100 }))

  store.fit()

  expect(shown()).toEqual({ xPx: 450 - 852 * 0.5, yPx: 300 - 500 * 0.5, zoom: 0.5 })
})

test('Fit on a graph too tall to show whole zooms out as far as zoom goes, around the focused table', () => {
  const { store, shown } = watched(TALL)

  store.fit()

  expect(shown().zoom).toBe(0.1)
  expect(shown().xPx).toBeCloseTo(450 - 418 * 0.1)
  expect(shown().yPx).toBeCloseTo(300 - 5_100 * 0.1)
})

test('a frame that changes size keeps the graph in the middle, until the graph has been moved by hand', () => {
  const { frame, shown } = watched()
  const resize = (heightPx: number) => {
    sized(frame, { clientHeight: heightPx })
    resizes.at(-1)!()
  }

  resize(800)
  expect(shown()).toEqual({ xPx: 450 - 400, yPx: 400 - 200, zoom: 1 })

  frame.dispatchEvent(pointer('pointerdown', { x: 400, y: 300 }))
  frame.dispatchEvent(pointer('pointermove', { x: 400, y: 250 }))
  frame.dispatchEvent(pointer('pointerup', { x: 400, y: 250 }))
  resize(600)

  expect(shown()).toEqual({ xPx: 450 - 400, yPx: 400 - 200 - 50, zoom: 1 })
})

test('a press let go of outside the graph, before it became a drag, does not pan when the pointer comes back', () => {
  const { frame, shown } = watched()
  const before = shown()

  frame.dispatchEvent(pointer('pointerdown', { x: 2, y: 300 }))
  frame.dispatchEvent(pointer('pointermove', { x: 200, y: 300 }, 0))

  expect(shown()).toEqual(before)
})

test('a cancelled drag, and a drag whose click never came, leave the next key press on a node alone', () => {
  const { frame, title } = watched()
  let clicks = 0
  title.addEventListener('click', () => clicks++)

  frame.dispatchEvent(pointer('pointerdown', { x: 400, y: 300 }))
  frame.dispatchEvent(pointer('pointermove', { x: 300, y: 300 }))
  frame.dispatchEvent(pointer('pointercancel', { x: 300, y: 300 }))
  title.click()
  expect(clicks).toBe(1)

  frame.dispatchEvent(pointer('pointerdown', { x: 400, y: 300 }))
  frame.dispatchEvent(pointer('pointermove', { x: 300, y: 300 }))
  frame.dispatchEvent(pointer('pointerup', { x: 300, y: 300 }))
  title.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  title.click()
  expect(clicks).toBe(2)
})

test('a frame smaller than the margin kept in sight still shows the fitted graph', () => {
  const { store, frame, shown } = watched({ graphWidthPx: 400, graphHeightPx: 191 })
  sized(frame, { clientHeight: 80 })

  store.fit()

  const { yPx, zoom } = shown()
  expect(yPx).toBeGreaterThanOrEqual(0)
  expect(yPx + 191 * zoom).toBeLessThanOrEqual(80)
})

test('a resize after Fit keeps the zoom Fit chose, however far out', () => {
  const { store, frame, shown } = watched(TALL)
  store.fit()
  expect(shown().zoom).toBe(0.1)

  sized(frame, { clientHeight: 602 })
  resizes.at(-1)!()

  expect(shown().zoom).toBe(0.1)
})
