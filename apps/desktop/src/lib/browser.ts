export const SCROLL_RESTORED_EVENT = 'etlo:scroll-restored'

export function viewportHeight(): number {
  return typeof window === 'undefined' ? 0 : window.innerHeight
}

export function scheduleTimeout(callback: () => void, ms: number): () => void {
  const timer = setTimeout(callback, ms)
  return () => clearTimeout(timer)
}

export function scheduleAnimationFrame(callback: () => void): () => void {
  if (typeof requestAnimationFrame === 'function') {
    const handle = requestAnimationFrame(() => callback())
    return () => cancelAnimationFrame(handle)
  }
  let cancelled = false
  queueMicrotask(() => {
    if (!cancelled) callback()
  })
  return () => {
    cancelled = true
  }
}

export type ResizeObserverFn = (
  target: Element | readonly Element[],
  onResize: (entries?: ResizeObserverEntry[]) => void,
) => () => void

export function fitItemsWithin(budgetPx: number, itemWidthsPx: readonly number[], gapPx: number): number {
  let usedPx = 0
  let fit = 0
  for (const widthPx of itemWidthsPx) {
    const nextUsedPx = fit === 0 ? widthPx : usedPx + gapPx + widthPx
    if (nextUsedPx > budgetPx) break
    usedPx = nextUsedPx
    fit += 1
  }
  return fit
}

export function holdBodyCursor(cursor: string): () => void {
  const { style } = document.body
  const { userSelect, cursor: previous } = style
  style.userSelect = 'none'
  style.cursor = cursor
  return () => {
    style.userSelect = userSelect
    style.cursor = previous
  }
}

interface PointerDragEvent {
  button: number
  clientX: number
  clientY: number
  pointerId: number
  currentTarget: { setPointerCapture(pointerId: number): void }
  preventDefault(): void
}

export function pointerDragHandleProps(handlers: {
  onStart: (event: PointerDragEvent) => void
  onMove: (event: PointerDragEvent) => void
  onEnd: () => void
  onCancel: () => void
  onDoubleClick: () => void
}) {
  return {
    onPointerDown: (event: PointerDragEvent) => {
      if (event.button !== 0) return
      event.preventDefault()
      event.currentTarget.setPointerCapture(event.pointerId)
      handlers.onStart(event)
    },
    onPointerMove: (event: PointerDragEvent) => handlers.onMove(event),
    onPointerUp: handlers.onEnd,
    onPointerCancel: handlers.onCancel,
    onLostPointerCapture: handlers.onCancel,
    onDoubleClick: handlers.onDoubleClick,
  }
}

export function observeResize(
  target: Element | readonly Element[],
  onResize: (entries: ResizeObserverEntry[]) => void,
): () => void {
  const observer = new ResizeObserver(onResize)
  const elements = Array.isArray(target) ? target : [target]
  for (const element of elements) observer.observe(element)
  return () => observer.disconnect()
}

export function observeAttribute(element: Element, attributeName: string, onChange: () => void): () => void {
  if (typeof MutationObserver === 'undefined') return () => {}
  const observer = new MutationObserver(() => onChange())
  observer.observe(element, { attributes: true, subtree: true, attributeFilter: [attributeName] })
  return () => observer.disconnect()
}

export function observeChildren(element: Element, onChange: () => void): () => void {
  if (typeof MutationObserver === 'undefined') return () => {}
  const observer = new MutationObserver(() => onChange())
  observer.observe(element, { childList: true })
  return () => observer.disconnect()
}

interface ObserverTarget {
  observe(target: Element): void
  unobserve(target: Element): void
  disconnect(): void
}

function createObserverHub<Entry>(
  createObserver: (dispatch: (target: Element, entry: Entry) => void) => ObserverTarget,
) {
  const listeners = new WeakMap<Element, Set<(entry: Entry) => void>>()
  const observer = createObserver((target, entry) => {
    const set = listeners.get(target)
    if (!set) return
    for (const listener of set) listener(entry)
  })
  return {
    observe(element: Element, onEvent: (entry: Entry) => void): () => void {
      let set = listeners.get(element)
      if (!set) {
        set = new Set()
        listeners.set(element, set)
        observer.observe(element)
      }
      set.add(onEvent)
      return () => {
        const current = listeners.get(element)
        if (!current) return
        current.delete(onEvent)
        if (current.size === 0) {
          observer.unobserve(element)
          listeners.delete(element)
        }
      }
    },
    disconnect() {
      observer.disconnect()
    },
  }
}

export interface ResizeHub {
  observe: (element: Element, onResize: (entry: ResizeObserverEntry) => void) => () => void
}

export function createResizeHub(): ResizeHub {
  if (typeof ResizeObserver === 'undefined') {
    return { observe: () => () => {} }
  }
  const hub = createObserverHub<ResizeObserverEntry>(
    (dispatch) =>
      new ResizeObserver((entries) => {
        for (const entry of entries) dispatch(entry.target, entry)
      }),
  )
  return { observe: (element, onResize) => hub.observe(element, onResize) }
}

let sharedResizeHubInstance: ResizeHub | undefined

export function sharedResizeHub(): ResizeHub {
  sharedResizeHubInstance ??= createResizeHub()
  return sharedResizeHubInstance
}

export function observeIntersection(
  element: Element,
  onChange: (entries: IntersectionObserverEntry[]) => void,
  options?: IntersectionObserverInit,
): () => void {
  const observer = new IntersectionObserver(onChange, options)
  observer.observe(element)
  return () => observer.disconnect()
}

export interface IntersectionHub {
  observe: (element: Element, onChange: (entry: IntersectionObserverEntry) => void) => () => void
  disconnect: () => void
}

export function createIntersectionHub(options?: IntersectionObserverInit): IntersectionHub {
  if (typeof IntersectionObserver === 'undefined') {
    return {
      observe: (element, onChange) => {
        onChange({ target: element, isIntersecting: true } as IntersectionObserverEntry)
        return () => {}
      },
      disconnect: () => {},
    }
  }
  return createObserverHub<IntersectionObserverEntry>(
    (dispatch) =>
      new IntersectionObserver((entries) => {
        // Chromium: a busy frame can deliver several entries for the same element in one batch, the latest last.
        const latest = new Map<Element, IntersectionObserverEntry>()
        for (const entry of entries) latest.set(entry.target, entry)
        for (const [target, entry] of latest) dispatch(target, entry)
      }, options),
  )
}
