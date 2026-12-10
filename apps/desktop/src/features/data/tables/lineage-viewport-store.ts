import { bandOf, type GraphBand } from '~/features/data/tables/lineage-flow-viewport'
import { observeResize } from '~/lib/browser'
import { createStore } from '~/lib/store'

export interface GraphViewport {
  band: GraphBand | null
  zoom: number
}

export const VIEW_VARIABLE = { x: '--lineage-x', y: '--lineage-y', zoom: '--lineage-zoom' } as const

const MIN_ZOOM = 0.1
const LEAST_ZOOM_TO_OPEN_AT = 0.4
const MAX_ZOOM = 1.5
const ZOOM_STEP = 1.25
const ZOOM_PER_WHEEL_PX = 0.002
const ZOOM_PER_PINCH_PX = 0.01
const DRAG_STARTS_AFTER_PX = 4
const FIT_MARGIN_PX = 24
const KEPT_IN_SIGHT_PX = 120

interface Watched {
  frame: HTMLElement
  canvas: HTMLElement
}

interface Point {
  xPx: number
  yPx: number
}

interface View extends Point {
  zoom: number
}

export const sameBand = (before: GraphBand | null, after: GraphBand | null) =>
  before === after ||
  (before !== null && after !== null && before.topPx === after.topPx && before.bottomPx === after.bottomPx)

const sameViewport = (before: GraphViewport, after: GraphViewport) =>
  before.zoom === after.zoom && sameBand(before.band, after.band)

const between = (value: number, least: number, most: number) => Math.min(most, Math.max(least, value))

const clampedZoom = (zoom: number) => between(zoom, MIN_ZOOM, MAX_ZOOM)

const middleOf = ({ frame }: Watched): Point => ({
  xPx: frame.clientWidth / 2,
  yPx: frame.clientHeight / 2,
})

function keptInSight({ frame, canvas }: Watched, view: View): View {
  const acrossPx = canvas.offsetWidth * view.zoom
  const downPx = canvas.offsetHeight * view.zoom
  const keptAcrossPx = Math.min(KEPT_IN_SIGHT_PX, frame.clientWidth / 2, acrossPx / 2)
  const keptDownPx = Math.min(KEPT_IN_SIGHT_PX, frame.clientHeight / 2, downPx / 2)
  return {
    zoom: view.zoom,
    xPx: between(view.xPx, keptAcrossPx - acrossPx, frame.clientWidth - keptAcrossPx),
    yPx: between(view.yPx, keptDownPx - downPx, frame.clientHeight - keptDownPx),
  }
}

function show({ frame }: Watched, view: View) {
  frame.style.setProperty(VIEW_VARIABLE.x, `${view.xPx}px`)
  frame.style.setProperty(VIEW_VARIABLE.y, `${view.yPx}px`)
  frame.style.setProperty(VIEW_VARIABLE.zoom, String(view.zoom))
}

function withInTheMiddle(watched: Watched, graph: Point, zoom: number): View {
  const middle = middleOf(watched)
  return { zoom, xPx: middle.xPx - graph.xPx * zoom, yPx: middle.yPx - graph.yPx * zoom }
}

function middleOfFocus({ canvas }: Watched): Point | null {
  const focus = canvas.querySelector<HTMLElement>('[data-lineage-focus]')
  if (!focus) return null
  return {
    xPx: focus.offsetLeft + focus.offsetWidth / 2,
    yPx: focus.offsetTop + focus.offsetHeight / 2,
  }
}

function fitted(watched: Watched, leastZoom: number): View {
  const { frame, canvas } = watched
  const acrossPx = frame.clientWidth - FIT_MARGIN_PX * 2
  const downPx = frame.clientHeight - FIT_MARGIN_PX * 2
  const whole = Math.min(1, acrossPx / canvas.offsetWidth, downPx / canvas.offsetHeight)
  const focus = whole < leastZoom ? middleOfFocus(watched) : null
  if (focus) return withInTheMiddle(watched, focus, leastZoom)
  const middle = { xPx: canvas.offsetWidth / 2, yPx: canvas.offsetHeight / 2 }
  return withInTheMiddle(watched, middle, clampedZoom(whole))
}

interface Press {
  startedAt: Point
  last: Point
  dragging: boolean
}

function swallowed(event: Event) {
  event.stopPropagation()
  event.preventDefault()
}

function dragToPan(frame: HTMLElement, panBy: (by: Point) => void) {
  let press: Press | null = null
  const noClickToSwallow = () => frame.removeEventListener('click', swallowed, true)
  const pressed = (event: PointerEvent) => {
    noClickToSwallow()
    if (event.button !== 0) return
    const at = { xPx: event.clientX, yPx: event.clientY }
    press = { startedAt: at, last: at, dragging: false }
  }
  const moved = (event: PointerEvent) => {
    if (event.buttons === 0) press = null
    if (!press) return
    const at = { xPx: event.clientX, yPx: event.clientY }
    const farPx = Math.hypot(at.xPx - press.startedAt.xPx, at.yPx - press.startedAt.yPx)
    if (!press.dragging && farPx < DRAG_STARTS_AFTER_PX) return
    const starting = !press.dragging
    panBy({ xPx: at.xPx - press.last.xPx, yPx: at.yPx - press.last.yPx })
    press = { ...press, last: at, dragging: true }
    if (starting) frame.setPointerCapture(event.pointerId)
  }
  const cancelled = () => {
    press = null
  }
  const released = () => {
    if (press?.dragging) frame.addEventListener('click', swallowed, { capture: true, once: true })
    press = null
  }
  frame.addEventListener('pointerdown', pressed)
  frame.addEventListener('pointermove', moved)
  frame.addEventListener('pointerup', released)
  frame.addEventListener('pointercancel', cancelled)
  frame.addEventListener('keydown', noClickToSwallow, true)
  return () => {
    frame.removeEventListener('pointerdown', pressed)
    frame.removeEventListener('pointermove', moved)
    frame.removeEventListener('pointerup', released)
    frame.removeEventListener('pointercancel', cancelled)
    frame.removeEventListener('keydown', noClickToSwallow, true)
    noClickToSwallow()
  }
}

interface ViewportMethods {
  watch: (frame: HTMLElement | null) => (() => void) | undefined
  zoomIn: () => void
  zoomOut: () => void
  fit: () => void
}

export type ResizeWatcher = (element: Element, onResize: () => void) => () => void

export function createGraphViewportStore(
  watchResize: ResizeWatcher = (element, onResize) => observeResize(element, onResize),
) {
  return createStore<GraphViewport, ViewportMethods>(
    { band: null, zoom: 1 },
    (read, publish) => {
      let watched: Watched | null = null
      let view: View = { xPx: 0, yPx: 0, zoom: 1 }
      let movedByHand = false
      let leastZoomToFitAt = LEAST_ZOOM_TO_OPEN_AT

      const moveTo = (next: View) => {
        if (!watched) return
        view = keptInSight(watched, next)
        show(watched, view)
        const heightPx = watched.frame.clientHeight
        const band = heightPx === 0 ? read().band : bandOf(-view.yPx / view.zoom, heightPx / view.zoom)
        publish({ zoom: view.zoom, band })
      }

      const zoomAbout = (zoom: number, at: Point) => {
        movedByHand = true
        const next = clampedZoom(zoom)
        const graph = { xPx: (at.xPx - view.xPx) / view.zoom, yPx: (at.yPx - view.yPx) / view.zoom }
        moveTo({ zoom: next, xPx: at.xPx - graph.xPx * next, yPx: at.yPx - graph.yPx * next })
      }

      const zoomAboutTheMiddle = (zoom: number) => {
        if (watched) zoomAbout(zoom, middleOf(watched))
      }

      const wheeled = (event: WheelEvent) => {
        if (!watched) return
        event.preventDefault()
        const corner = watched.frame.getBoundingClientRect()
        const perPx = event.ctrlKey ? ZOOM_PER_PINCH_PX : ZOOM_PER_WHEEL_PX
        zoomAbout(view.zoom * Math.exp(-event.deltaY * perPx), {
          xPx: event.clientX - corner.left,
          yPx: event.clientY - corner.top,
        })
      }

      const scrolledByTheBrowser = () => {
        if (!watched) return
        const { frame } = watched
        const by = { xPx: frame.scrollLeft, yPx: frame.scrollTop }
        if (by.xPx === 0 && by.yPx === 0) return
        frame.scrollLeft = 0
        frame.scrollTop = 0
        moveTo({ ...view, xPx: view.xPx - by.xPx, yPx: view.yPx - by.yPx })
      }

      return {
        watch: (frame) => {
          const canvas = frame?.querySelector<HTMLElement>('[data-lineage-canvas]')
          if (!frame || !canvas) return undefined
          const now = { frame, canvas }
          watched = now
          moveTo(read().band === null ? fitted(now, LEAST_ZOOM_TO_OPEN_AT) : view)
          frame.addEventListener('wheel', wheeled, { passive: false })
          frame.addEventListener('scroll', scrolledByTheBrowser)
          const stopDragging = dragToPan(frame, (by) => {
            movedByHand = true
            moveTo({ ...view, xPx: view.xPx + by.xPx, yPx: view.yPx + by.yPx })
          })
          const stopResize = watchResize(frame, () =>
            moveTo(movedByHand ? view : fitted(now, leastZoomToFitAt)),
          )
          return () => {
            frame.removeEventListener('wheel', wheeled)
            frame.removeEventListener('scroll', scrolledByTheBrowser)
            stopDragging()
            stopResize()
            if (watched === now) watched = null
          }
        },
        zoomIn: () => zoomAboutTheMiddle(view.zoom * ZOOM_STEP),
        zoomOut: () => zoomAboutTheMiddle(view.zoom / ZOOM_STEP),
        fit: () => {
          if (!watched) return
          movedByHand = false
          leastZoomToFitAt = MIN_ZOOM
          moveTo(fitted(watched, leastZoomToFitAt))
        },
      }
    },
    sameViewport,
  )
}
