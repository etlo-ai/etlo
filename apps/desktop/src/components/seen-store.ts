import { createStore } from '~/lib/store'

const PRELOAD_MARGIN = '200px'

export interface SeenObserver {
  observe: (element: Element, onIntersect: () => void) => () => void
}

function browserSeenObserver(): SeenObserver {
  return {
    observe: (element, onIntersect) => {
      const observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) onIntersect()
        },
        { rootMargin: PRELOAD_MARGIN },
      )
      observer.observe(element)
      return () => observer.disconnect()
    },
  }
}

export function createSeenStore(observer: SeenObserver = browserSeenObserver()) {
  return createStore(false, (read, publish) => ({
    observe: (element: Element | null) => {
      if (!element || read()) return
      let done = false
      let stop: (() => void) | undefined
      stop = observer.observe(element, () => {
        done = true
        publish(true)
        stop?.()
        stop = undefined
      })
      if (done) {
        stop?.()
        stop = undefined
        return
      }
      return () => {
        stop?.()
        stop = undefined
      }
    },
  }))
}
