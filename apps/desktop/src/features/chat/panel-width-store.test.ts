import { describe, expect, test } from 'bun:test'
import { DEFAULT_PANEL_WIDTH, panelDragging, panelWidthShown } from '~/features/chat/panel-width-reducer'
import { createPanelWidthStore, readSavedPanelWidth } from '~/features/chat/panel-width-store'

describe('readSavedPanelWidth', () => {
  test('returns a positive saved number and falls back to the default otherwise', () => {
    expect(readSavedPanelWidth('620')).toBe(620)
    expect(readSavedPanelWidth(null)).toBe(DEFAULT_PANEL_WIDTH)
    expect(readSavedPanelWidth('')).toBe(DEFAULT_PANEL_WIDTH)
    expect(readSavedPanelWidth('0')).toBe(DEFAULT_PANEL_WIDTH)
    expect(readSavedPanelWidth('-100')).toBe(DEFAULT_PANEL_WIDTH)
    expect(readSavedPanelWidth('not-a-number')).toBe(DEFAULT_PANEL_WIDTH)
    expect(readSavedPanelWidth('Infinity')).toBe(DEFAULT_PANEL_WIDTH)
  })
})

describe('panel width module store', () => {
  function setup(saved = DEFAULT_PANEL_WIDTH, rowWidth = 1800) {
    const writes: number[] = []
    let cursorHolds = 0
    let cursorReleases = 0
    const store = createPanelWidthStore({
      readWidth: () => saved,
      writeWidth: (width) => writes.push(width),
      initialRowWidth: () => rowWidth,
      holdCursor: () => {
        cursorHolds += 1
        return () => {
          cursorReleases += 1
        }
      },
    })
    return {
      store,
      writes,
      cursor: () => ({ holds: cursorHolds, releases: cursorReleases }),
    }
  }

  test('holds cursor while dragging, releases on end, and persists dragged width', () => {
    const { store, writes, cursor } = setup(540, 1800)
    store.dispatch({ type: 'drag-started', x: 1260 })
    expect(panelDragging(store.getSnapshot())).toBe(true)
    expect(cursor()).toEqual({ holds: 1, releases: 0 })
    expect(writes).toEqual([])

    store.dispatch({ type: 'drag-moved', x: 1159.6 })
    store.dispatch({ type: 'drag-ended' })
    expect(panelDragging(store.getSnapshot())).toBe(false)
    expect(panelWidthShown(store.getSnapshot())).toBe(640)
    expect(cursor()).toEqual({ holds: 1, releases: 1 })
    expect(writes).toEqual([640])

    store.dispose()
  })

  test('a press without moving releases cursor without writing to storage', () => {
    const { store, writes, cursor } = setup(540, 1800)
    store.dispatch({ type: 'drag-started', x: 1260 })
    store.dispatch({ type: 'drag-ended' })
    expect(cursor()).toEqual({ holds: 1, releases: 1 })
    expect(writes).toEqual([])
    store.dispose()
  })

  test('double-clicking resets to the default width and writes it each time', () => {
    const { store, writes } = setup(700, 1800)
    store.dispatch({ type: 'handle-double-clicked' })
    store.dispatch({ type: 'handle-double-clicked' })
    expect(panelWidthShown(store.getSnapshot())).toBe(DEFAULT_PANEL_WIDTH)
    expect(writes).toEqual([DEFAULT_PANEL_WIDTH, DEFAULT_PANEL_WIDTH])
    store.dispose()
  })

  test('dispose releases an active drag cursor', () => {
    const { store, cursor } = setup(540, 1800)
    store.dispatch({ type: 'drag-started', x: 1260 })
    expect(cursor()).toEqual({ holds: 1, releases: 0 })
    store.dispose()
    expect(cursor()).toEqual({ holds: 1, releases: 1 })
  })
})
