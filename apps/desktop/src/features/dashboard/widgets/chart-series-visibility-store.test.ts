import { describe, expect, test } from 'bun:test'
import {
  DIMMED_SERIES_OPACITY,
  createSeriesVisibilityStore,
  legendClickIntent,
  resolveSeriesVisibility,
  seriesOpacity,
} from '~/features/dashboard/widgets/chart-series-visibility-store'

const KEYS = ['s0', 's1', 's2'] as const

describe('createSeriesVisibilityStore', () => {
  test('starts with all series visible and none hovered', () => {
    const store = createSeriesVisibilityStore()
    const resolved = resolveSeriesVisibility(store.getSnapshot(), KEYS)
    expect([...resolved.hidden]).toEqual([])
    expect(resolved.hovered).toBeNull()
  })

  test('toggling hides a visible series and shows a hidden one again', () => {
    const store = createSeriesVisibilityStore()
    store.toggle('s1', KEYS)
    expect([...resolveSeriesVisibility(store.getSnapshot(), KEYS).hidden]).toEqual(['s1'])
    store.toggle('s1', KEYS)
    expect([...resolveSeriesVisibility(store.getSnapshot(), KEYS).hidden]).toEqual([])
  })

  test('never hides the last visible series and restores all when clicking it', () => {
    const store = createSeriesVisibilityStore()
    store.toggle('s0', KEYS)
    store.toggle('s1', KEYS)
    expect([...resolveSeriesVisibility(store.getSnapshot(), KEYS).hidden]).toEqual(['s0', 's1'])
    store.toggle('s2', KEYS)
    expect([...resolveSeriesVisibility(store.getSnapshot(), KEYS).hidden]).toEqual([])
  })

  test('hiding the currently hovered series clears hover', () => {
    const store = createSeriesVisibilityStore()
    store.hover('s1', KEYS)
    expect(resolveSeriesVisibility(store.getSnapshot(), KEYS).hovered).toBe('s1')
    store.toggle('s1', KEYS)
    expect(resolveSeriesVisibility(store.getSnapshot(), KEYS).hovered).toBeNull()
  })

  test('solo hides all other series and repeating solo restores all', () => {
    const store = createSeriesVisibilityStore()
    store.solo('s1', KEYS)
    expect([...resolveSeriesVisibility(store.getSnapshot(), KEYS).hidden]).toEqual(['s0', 's2'])
    store.solo('s1', KEYS)
    expect([...resolveSeriesVisibility(store.getSnapshot(), KEYS).hidden]).toEqual([])
  })

  test('double-clicking an already-soloed series restores all even though click one fired first', () => {
    const store = createSeriesVisibilityStore()
    store.solo('s1', KEYS)
    store.toggle('s1', KEYS)
    store.solo('s1', KEYS, { fromDoubleClick: true })
    expect([...resolveSeriesVisibility(store.getSnapshot(), KEYS).hidden]).toEqual([])
  })

  test('double-clicking a visible series when others are visible solos it after click one toggled it', () => {
    const store = createSeriesVisibilityStore()
    store.toggle('s1', KEYS)
    store.solo('s1', KEYS, { fromDoubleClick: true })
    expect([...resolveSeriesVisibility(store.getSnapshot(), KEYS).hidden]).toEqual(['s0', 's2'])
  })

  test('hovering a hidden or unknown series leaves hover empty', () => {
    const store = createSeriesVisibilityStore()
    store.toggle('s1', KEYS)
    store.hover('s1', KEYS)
    expect(resolveSeriesVisibility(store.getSnapshot(), KEYS).hovered).toBeNull()
    store.hover('unknown', KEYS)
    expect(resolveSeriesVisibility(store.getSnapshot(), KEYS).hovered).toBeNull()
    store.hover('s0', KEYS)
    expect(resolveSeriesVisibility(store.getSnapshot(), KEYS).hovered).toBe('s0')
    store.clearHover()
    expect(resolveSeriesVisibility(store.getSnapshot(), KEYS).hovered).toBeNull()
  })

  test('showAll clears hidden series and hover', () => {
    const store = createSeriesVisibilityStore()
    store.toggle('s0', KEYS)
    store.hover('s2', KEYS)
    store.showAll(KEYS)
    const resolved = resolveSeriesVisibility(store.getSnapshot(), KEYS)
    expect([...resolved.hidden]).toEqual([])
    expect(resolved.hovered).toBeNull()
  })

  test('resets hidden and hover when series keys or signature change', () => {
    const store = createSeriesVisibilityStore()
    store.toggle('s0', KEYS, 's0:US\0s1:EU\0s2:APAC')
    store.hover('s1', KEYS, 's0:US\0s1:EU\0s2:APAC')

    const nextKeys = ['s0', 's1']
    expect([...resolveSeriesVisibility(store.getSnapshot(), nextKeys).hidden]).toEqual([])
    expect(resolveSeriesVisibility(store.getSnapshot(), nextKeys).hovered).toBeNull()

    const renamed = resolveSeriesVisibility(store.getSnapshot(), KEYS, {
      signature: 's0:EMEA\0s1:LATAM\0s2:NA',
    })
    expect([...renamed.hidden]).toEqual([])
    expect(renamed.hovered).toBeNull()
  })

  test('disables visibility and hover state in edit mode', () => {
    const store = createSeriesVisibilityStore()
    store.toggle('s0', KEYS)
    store.hover('s1', KEYS)
    const editing = resolveSeriesVisibility(store.getSnapshot(), KEYS, { disabled: true })
    expect([...editing.hidden]).toEqual([])
    expect(editing.hovered).toBeNull()
  })
})

describe('seriesOpacity', () => {
  test('returns full opacity when nothing is hovered or the key is hovered, and dims others', () => {
    expect(seriesOpacity('s0', null)).toBe(1)
    expect(seriesOpacity('s0', 's0')).toBe(1)
    expect(seriesOpacity('s1', 's0')).toBe(DIMMED_SERIES_OPACITY)
  })
})

describe('legendClickIntent', () => {
  const plain = { altKey: false, shiftKey: false, metaKey: false, ctrlKey: false, detail: 1 }

  test('dispatches normal click to toggle, alt/shift to solo, cmd/ctrl to pick when pickable', () => {
    expect(legendClickIntent(plain, false)).toBe('toggle')
    expect(legendClickIntent(plain, true)).toBe('toggle')
    expect(legendClickIntent({ ...plain, altKey: true }, true)).toBe('solo')
    expect(legendClickIntent({ ...plain, shiftKey: true }, false)).toBe('solo')
    expect(legendClickIntent({ ...plain, metaKey: true }, true)).toBe('pick')
    expect(legendClickIntent({ ...plain, ctrlKey: true }, true)).toBe('pick')
    expect(legendClickIntent({ ...plain, metaKey: true }, false)).toBe('ignore')
    expect(legendClickIntent({ ...plain, detail: 2 }, true)).toBe('ignore')
  })
})
