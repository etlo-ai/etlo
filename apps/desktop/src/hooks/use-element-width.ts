import { useState } from 'react'
import { sharedResizeHub } from '~/lib/browser'

const NOT_YET_MOUNTED = { width: 0, height: 0 }

export function measureOnResize(node: Element, measure: (entry?: ResizeObserverEntry) => void) {
  // React: a ref callback runs while React commits, and state it sets renders before the paint.
  measure()
  return sharedResizeHub().observe(node, measure)
}

export function useElementWidth() {
  const [ref, size] = useElementSize()
  return [ref, size.width] as const
}

export function useElementSize() {
  const [size, setSize] = useState(NOT_YET_MOUNTED)
  // React: the compiler keeps a function that closes over nothing that changes the same from render to render.
  const ref = (node: HTMLElement | null) => {
    if (!node) return
    return measureOnResize(node, (entry) => {
      const rect = entry?.contentRect
      const width = rect && Number.isFinite(rect.width) ? Math.round(rect.width) : node.clientWidth
      const height = rect && Number.isFinite(rect.height) ? Math.round(rect.height) : node.clientHeight
      if (width === 0 && height === 0) return
      setSize((last) => (last.width === width && last.height === height ? last : { width, height }))
    })
  }
  return [ref, size] as const
}
