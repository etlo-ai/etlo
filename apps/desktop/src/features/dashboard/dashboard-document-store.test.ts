import { describe, expect, test } from 'bun:test'
import {
  createDashboardDocumentStore,
  createMeasuredWidthStore,
  resizeAnnouncement,
} from '~/features/dashboard/dashboard-document-store'
import type { BlockLayout } from '~/lib/engine'

const baseLayout: BlockLayout[] = [
  { id: 'a', width: 'half', height: 'medium' },
  { id: 'b', width: 'half', height: 'medium' },
]

describe('createMeasuredWidthStore', () => {
  test('starts unmeasured and updates when width changes', () => {
    const store = createMeasuredWidthStore()
    let calls = 0
    store.subscribe(() => {
      calls++
    })

    expect(store.getSnapshot()).toBeUndefined()
    store.measure(960)
    store.measure(960)
    expect(store.getSnapshot()).toBe(960)
    expect(calls).toBe(1)

    store.measure(640)
    expect(store.getSnapshot()).toBe(640)
    expect(calls).toBe(2)
  })

  test('can seed an initial width and ignores redundant measurements', () => {
    const store = createMeasuredWidthStore(960)
    let calls = 0
    store.subscribe(() => {
      calls++
    })

    expect(store.getSnapshot()).toBe(960)
    store.measure(960)
    expect(calls).toBe(0)
    store.measure(640)
    expect(store.getSnapshot()).toBe(640)
    expect(calls).toBe(1)
  })
})

describe('resizeAnnouncement', () => {
  test('announces width and height changes', () => {
    expect(resizeAnnouncement('Revenue', { width: 'full' })).toBe('Revenue is now Full width.')
    expect(resizeAnnouncement('Revenue', { height: 'tall' })).toBe('Revenue is now tall.')
    expect(resizeAnnouncement('Revenue', {})).toBeUndefined()
  })
})

describe('createDashboardDocumentStore', () => {
  test('drags preview layout and commits only when not canceled and layout changed', () => {
    const store = createDashboardDocumentStore()
    const committed: BlockLayout[][] = []
    const reordered: BlockLayout[] = [baseLayout[1]!, baseLayout[0]!]

    store.startDrag(baseLayout)
    expect(store.getSnapshot()).toEqual({ dragging: true, announcement: '', gestureLayout: baseLayout })

    store.previewLayout(reordered)
    expect(store.getSnapshot().gestureLayout).toEqual(reordered)

    store.endDrag(false, baseLayout, (next) => committed.push(next))
    expect(store.getSnapshot()).toEqual({ dragging: false, announcement: '', gestureLayout: null })
    expect(committed).toEqual([reordered])
  })

  test('canceling a drag discards the preview layout without committing', () => {
    const store = createDashboardDocumentStore()
    const committed: BlockLayout[][] = []
    const reordered: BlockLayout[] = [baseLayout[1]!, baseLayout[0]!]

    store.startDrag(baseLayout)
    store.previewLayout(reordered)
    store.endDrag(true, baseLayout, (next) => committed.push(next))

    expect(store.getSnapshot().dragging).toBe(false)
    expect(store.getSnapshot().gestureLayout).toBeNull()
    expect(committed).toEqual([])
  })

  test('pointer resize buffers changes in gestureLayout and commits once on endResize', () => {
    const store = createDashboardDocumentStore()
    const committed: BlockLayout[][] = []

    store.startResize(baseLayout)
    store.resize('a', 'Revenue', { width: 'full' }, baseLayout, (next) => committed.push(next))
    expect(committed).toEqual([])
    expect(store.getSnapshot().gestureLayout?.[0]?.width).toBe('full')
    expect(store.getSnapshot().announcement).toBe('Revenue is now Full width.')

    store.endResize(baseLayout, (next) => committed.push(next))
    expect(store.getSnapshot().gestureLayout).toBeNull()
    expect(committed).toHaveLength(1)
    expect(committed[0]?.[0]?.width).toBe('full')
  })

  test('keyboard resize outside a gesture commits immediately and updates the announcement', () => {
    const store = createDashboardDocumentStore()
    const committed: BlockLayout[][] = []

    store.resize('a', 'Revenue', { height: 'tall' }, baseLayout, (next) => committed.push(next))
    expect(store.getSnapshot().gestureLayout).toBeNull()
    expect(store.getSnapshot().announcement).toBe('Revenue is now tall.')
    expect(committed).toHaveLength(1)
    expect(committed[0]?.[0]?.height).toBe('tall')
  })
})
