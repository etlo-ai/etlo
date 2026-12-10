import { createStore } from '~/lib/store'

export const DEFAULT_FLOATING_WIDTH = 440
export const DEFAULT_FLOATING_HEIGHT = 580
export const MIN_FLOATING_WIDTH = 380
export const MAX_FLOATING_WIDTH = 640
export const MIN_FLOATING_HEIGHT = 420
export const MAX_FLOATING_HEIGHT = 780

export type FloatingResizeAxis = 'left' | 'bottom' | 'bottom-left'

interface ActiveDrag {
  axis: FloatingResizeAxis
  startX: number
  startY: number
  startWidth: number
  startHeight: number
}

export interface FloatingChatSizeState {
  width: number
  height: number
  drag: ActiveDrag | undefined
}

export interface FloatingChatSizeDeps {
  readSaved: () => string | null
  writeSaved: (value: string) => void
  readViewport: () => { width: number; height: number }
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, Math.round(value)))
}

export function clampFloatingWidth(width: number, viewportWidth: number) {
  const maxW = Math.max(MIN_FLOATING_WIDTH, Math.min(MAX_FLOATING_WIDTH, viewportWidth - 280))
  return clamp(width, MIN_FLOATING_WIDTH, maxW)
}

export function clampFloatingHeight(height: number, viewportHeight: number) {
  const maxH = Math.max(MIN_FLOATING_HEIGHT, Math.min(MAX_FLOATING_HEIGHT, viewportHeight - 84))
  return clamp(height, MIN_FLOATING_HEIGHT, maxH)
}

export function parseSavedFloatingSize(raw: string | null): { width: number; height: number } {
  if (!raw) return { width: DEFAULT_FLOATING_WIDTH, height: DEFAULT_FLOATING_HEIGHT }
  const parts = raw.split('x')
  if (parts.length !== 2) return { width: DEFAULT_FLOATING_WIDTH, height: DEFAULT_FLOATING_HEIGHT }
  const width = Number(parts[0])
  const height = Number(parts[1])
  if (!Number.isFinite(width) || !Number.isFinite(height)) {
    return { width: DEFAULT_FLOATING_WIDTH, height: DEFAULT_FLOATING_HEIGHT }
  }
  return {
    width: clamp(width, MIN_FLOATING_WIDTH, MAX_FLOATING_WIDTH),
    height: clamp(height, MIN_FLOATING_HEIGHT, MAX_FLOATING_HEIGHT),
  }
}

export function createFloatingChatSizeStore(deps: FloatingChatSizeDeps) {
  const initial = parseSavedFloatingSize(deps.readSaved())
  return createStore<
    FloatingChatSizeState,
    {
      start: (axis: FloatingResizeAxis, x: number, y: number) => void
      move: (x: number, y: number) => void
      end: () => void
      cancel: () => void
      reset: () => void
    }
  >({ width: initial.width, height: initial.height, drag: undefined }, (read, publish) => ({
    start: (axis, x, y) => {
      const current = read()
      publish({
        ...current,
        drag: { axis, startX: x, startY: y, startWidth: current.width, startHeight: current.height },
      })
    },
    move: (x, y) => {
      const current = read()
      if (!current.drag) return
      const viewport = deps.readViewport()
      const { axis, startX, startY, startWidth, startHeight } = current.drag
      const width =
        axis === 'bottom' ? startWidth : clampFloatingWidth(startWidth + (startX - x), viewport.width)
      const height =
        axis === 'left' ? startHeight : clampFloatingHeight(startHeight + (y - startY), viewport.height)
      publish({ ...current, width, height })
    },
    end: () => {
      const current = read()
      if (!current.drag) return
      deps.writeSaved(`${current.width}x${current.height}`)
      publish({ ...current, drag: undefined })
    },
    cancel: () => {
      const current = read()
      if (!current.drag) return
      publish({ width: current.drag.startWidth, height: current.drag.startHeight, drag: undefined })
    },
    reset: () => {
      deps.writeSaved(`${DEFAULT_FLOATING_WIDTH}x${DEFAULT_FLOATING_HEIGHT}`)
      publish({ width: DEFAULT_FLOATING_WIDTH, height: DEFAULT_FLOATING_HEIGHT, drag: undefined })
    },
  }))
}
