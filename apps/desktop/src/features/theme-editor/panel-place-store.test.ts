import { describe, expect, test } from 'bun:test'
import { createPanelPlaceStore, THEME_EDITOR_WIDTH_PX, type PlaceStorage } from './panel-place-store'

const WINDOW = { width: 1440, height: 900 }

function memoryStorage(initial: string | null = null) {
  let value = initial
  const writes: string[] = []
  const storage: PlaceStorage = {
    read: () => value,
    write: (next) => {
      value = next
      writes.push(next)
    },
  }
  return { storage, writes }
}

describe('theme editor panel place store', () => {
  test('reads a saved point from storage and ignores missing or corrupt entries', () => {
    expect(createPanelPlaceStore(memoryStorage().storage).getSnapshot()).toBeUndefined()
    expect(createPanelPlaceStore(memoryStorage('not-json').storage).getSnapshot()).toBeUndefined()
    expect(
      createPanelPlaceStore(memoryStorage(JSON.stringify({ x: 'bad', y: 10 })).storage).getSnapshot(),
    ).toBeUndefined()
    expect(
      createPanelPlaceStore(memoryStorage(JSON.stringify({ x: 120, y: 80 })).storage).getSnapshot(),
    ).toEqual({
      x: 120,
      y: 80,
    })
  })

  test('drags relative to the clamped starting place and saves once when the drag ends', () => {
    const { storage, writes } = memoryStorage()
    const store = createPanelPlaceStore(storage)
    const defaultX = WINDOW.width - THEME_EDITOR_WIDTH_PX - 16
    const defaultY = 56

    store.moveDrag({ x: 500, y: 500 })
    expect(store.getSnapshot()).toBeUndefined()

    store.startDrag({ x: 1200, y: 70 }, WINDOW)
    store.moveDrag({ x: 1100, y: 120 })
    expect(store.getSnapshot()).toEqual({ x: defaultX - 100, y: defaultY + 50 })
    expect(writes).toEqual([])

    store.endDrag(WINDOW)
    store.endDrag(WINDOW)
    expect(writes).toEqual([JSON.stringify({ x: defaultX - 100, y: defaultY + 50 })])

    store.moveDrag({ x: 200, y: 200 })
    expect(store.getSnapshot()).toEqual({ x: defaultX - 100, y: defaultY + 50 })
  })

  test('saves the clamped place when dragged past the window edges', () => {
    const { storage, writes } = memoryStorage(JSON.stringify({ x: 200, y: 100 }))
    const store = createPanelPlaceStore(storage)

    store.startDrag({ x: 220, y: 120 }, WINDOW)
    store.moveDrag({ x: -100, y: -100 })
    store.endDrag(WINDOW)

    expect(writes).toEqual([JSON.stringify({ x: 8, y: 8 })])
  })
})
