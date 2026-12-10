import { observeIntersection, SCROLL_RESTORED_EVENT } from '~/lib/browser'
import { createStore } from '~/lib/store'

export interface StickyObserver {
  observe: (element: Element, onChange: (stuck: boolean) => void) => () => void
}

export function isSentinelStuck(element: Element, root: Element | null): boolean {
  const rect = element.getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) return false
  const rootTop = root ? root.getBoundingClientRect().top : 0
  return rect.bottom <= rootTop + 0.5
}

function browserStickyObserver(): StickyObserver {
  return {
    observe: (element, onChange) => {
      const root = element.closest('[data-scroll-pane]')
      const sync = () => onChange(isSentinelStuck(element, root))
      sync()
      const scrollTarget: EventTarget = root ?? window
      scrollTarget.addEventListener(SCROLL_RESTORED_EVENT, sync)
      const stopIntersection = observeIntersection(
        element,
        (entries) => {
          const entry = entries.at(-1)
          if (entry) onChange(!entry.isIntersecting)
        },
        { root, threshold: 0 },
      )
      return () => {
        scrollTarget.removeEventListener(SCROLL_RESTORED_EVENT, sync)
        stopIntersection()
      }
    },
  }
}

export function createStickyFilterBarStore(observer: StickyObserver = browserStickyObserver()) {
  return createStore(false, (read, publish) => {
    const set = (stuck: boolean) => {
      if (read() !== stuck) publish(stuck)
    }
    return {
      observe: (element: Element | null) => {
        if (!element) {
          set(false)
          return
        }
        const stop = observer.observe(element, set)
        return () => {
          stop()
          set(false)
        }
      },
    }
  })
}
