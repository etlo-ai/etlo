import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createIntersectionHub, sharedResizeHub, type IntersectionHub } from '~/lib/browser'
import { FIRST_BOX, isHeld, redrawFor, type BoxReport, type BoxState, type Size } from './chart-redraw'

const REST_MS = 150

const ABOUT_A_WHEEL_STEP_PX = 120

const paneIntersectionHubs = new WeakMap<Element, IntersectionHub>()
let viewportIntersectionHub: IntersectionHub | undefined

function intersectionHubFor(root: Element | null): IntersectionHub {
  const options: IntersectionObserverInit = { root, rootMargin: `${ABOUT_A_WHEEL_STEP_PX}px 0px` }
  if (!root) {
    viewportIntersectionHub ??= createIntersectionHub(options)
    return viewportIntersectionHub
  }
  let hub = paneIntersectionHubs.get(root)
  if (!hub) {
    hub = createIntersectionHub(options)
    paneIntersectionHubs.set(root, hub)
  }
  return hub
}

function boxSize(box: HTMLElement): Size {
  return { width: box.clientWidth, height: box.clientHeight }
}

function entrySize(entry: ResizeObserverEntry | undefined, box: HTMLElement): Size {
  const rect = entry?.contentRect
  if (rect && Number.isFinite(rect.width) && Number.isFinite(rect.height)) {
    return { width: Math.round(rect.width), height: Math.round(rect.height) }
  }
  return boxSize(box)
}

// Chromium: with the viewport as root, a scroll pane still clips what it holds, so a rootMargin reaches nothing
// past the pane's edge.
function scrollPane(box: HTMLElement) {
  return box.closest('[data-scroll-pane]')
}

function markHeld(box: HTMLElement, held: boolean) {
  box.toggleAttribute('data-held', held)
}

export interface FrameQueue {
  add: (task: () => void) => void
  delete: (task: () => void) => void
}

export function frameQueue(requestFrame: (run: () => void) => void): FrameQueue {
  const tasks = new Set<() => void>()
  let asked = false
  const runOne = () => {
    asked = false
    const [next] = tasks
    if (!next) return
    tasks.delete(next)
    next()
    askForFrame()
  }
  const askForFrame = () => {
    if (asked || tasks.size === 0) return
    asked = true
    requestFrame(runOne)
  }
  return {
    add: (task) => {
      tasks.add(task)
      askForFrame()
    },
    delete: (task) => {
      tasks.delete(task)
    },
  }
}

const offScreenRedrawsOneAFrame = frameQueue((run) => requestAnimationFrame(run))

export function useDrawnSize(boxRef: RefObject<HTMLElement | null>): Size | undefined {
  const [drawn, setDrawn] = useState<Size>()
  const followedRef = useRef<BoxState>(FIRST_BOX)
  const heldRef = useRef(false)

  // oxlint-disable-next-line etlo/no-setter-in-effect -- the box's observers carry out what redrawFor (chart-redraw.ts, tested) decides: the effect observes, waits and queues, and decides nothing (ADR 0024)
  useLayoutEffect(() => {
    const box = boxRef.current
    if (!box) return
    let rest: ReturnType<typeof setTimeout> | undefined
    const setHeld = (held: boolean) => {
      if (heldRef.current === held) return
      heldRef.current = held
      markHeld(box, held)
    }
    const cancelPending = () => {
      clearTimeout(rest)
      offScreenRedrawsOneAFrame.delete(rested)
    }
    const carryOut = (report: BoxReport) => {
      if (report.type !== 'reported-off-screen' && report.size.width === 0 && report.size.height === 0) {
        if (followedRef.current !== FIRST_BOX) return
      }
      const { state, redraw } = redrawFor(followedRef.current, report)
      followedRef.current = state
      switch (redraw.type) {
        case 'draw':
          cancelPending()
          setDrawn(redraw.size)
          return
        case 'let-go':
          cancelPending()
          setHeld(false)
          return
        case 'hold':
          setHeld(true)
          cancelPending()
          rest = setTimeout(() => offScreenRedrawsOneAFrame.add(rested), REST_MS)
          return
        case 'none':
          return
      }
    }
    const rested = () => carryOut({ type: 'rested', size: boxSize(box) })
    // Chromium: an intersection observer first reports after the first paint, so a box counts as on screen until then.
    carryOut({ type: 'measured', size: boxSize(box) })
    const stopResize = sharedResizeHub().observe(box, (entry) =>
      carryOut({ type: 'resized', size: entrySize(entry, box) }),
    )
    const stopVisibility = intersectionHubFor(scrollPane(box)).observe(box, (entry) => {
      carryOut(
        entry.isIntersecting
          ? {
              type: 'reported-on-screen',
              size: entry.boundingClientRect
                ? {
                    width: Math.round(entry.boundingClientRect.width),
                    height: Math.round(entry.boundingClientRect.height),
                  }
                : boxSize(box),
            }
          : { type: 'reported-off-screen' },
      )
    })
    return () => {
      cancelPending()
      stopResize()
      stopVisibility()
    }
  }, [boxRef])

  useLayoutEffect(() => {
    const box = boxRef.current
    if (!box || !drawn || !heldRef.current) return
    const held = isHeld(drawn, boxSize(box))
    heldRef.current = held
    markHeld(box, held)
  }, [boxRef, drawn])

  return drawn
}
