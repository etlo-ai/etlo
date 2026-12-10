import { readStored, writeStored } from '~/lib/storage'
import { createStore } from '~/lib/store'
import { panelPlacement, type Point, type Size } from './panel-placement'

export const THEME_EDITOR_WIDTH_PX = 320
const PLACE_KEY = 'etlo:theme-editor-place'

export interface PlaceStorage {
  read: () => string | null
  write: (value: string) => void
}

function parsePlace(raw: string | null): Point | undefined {
  try {
    const held = JSON.parse(raw ?? 'null') as Partial<Point> | null
    return typeof held?.x === 'number' && typeof held.y === 'number' ? { x: held.x, y: held.y } : undefined
  } catch {
    return undefined
  }
}

function samePoint(before: Point | undefined, after: Point | undefined) {
  if (before === after) return true
  if (!before || !after) return false
  return before.x === after.x && before.y === after.y
}

export function createPanelPlaceStore(storage: PlaceStorage, panelWidth = THEME_EDITOR_WIDTH_PX) {
  let drag: { from: Point; start: Point } | undefined
  return createStore(
    parsePlace(storage.read()),
    (read, publish) => ({
      startDrag: (pointer: Point, windowSize: Size) => {
        drag = { from: pointer, start: panelPlacement(read(), panelWidth, windowSize) }
      },
      moveDrag: (pointer: Point) => {
        if (!drag) return
        publish({ x: drag.start.x + pointer.x - drag.from.x, y: drag.start.y + pointer.y - drag.from.y })
      },
      endDrag: (windowSize: Size) => {
        if (!drag) return
        drag = undefined
        storage.write(JSON.stringify(panelPlacement(read(), panelWidth, windowSize)))
      },
    }),
    samePoint,
  )
}

export const themeEditorPlace = createPanelPlaceStore({
  read: () => readStored(PLACE_KEY),
  write: (value) => writeStored(PLACE_KEY, value),
})
