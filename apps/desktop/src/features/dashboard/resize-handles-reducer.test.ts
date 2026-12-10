import { expect, test } from 'bun:test'
import {
  resizeHandlesReducer,
  startResizeHandles,
  type ResizeHandlesEffect,
  type ResizeHandlesEvent,
  type ResizeHandlesState,
} from '~/features/dashboard/resize-handles-reducer'
import type { BlockLayout } from '~/lib/engine'

const grid = { columnPx: 80, gapPx: 16 }
const item: BlockLayout = { id: 'chart', width: 'half', height: 'medium' }

function run(events: ResizeHandlesEvent[], initial: ResizeHandlesState = null) {
  const effects: ResizeHandlesEffect[] = []
  const state = events.reduce(
    (current, event) => resizeHandlesReducer(current, event, (effect) => void effects.push(effect)),
    initial,
  )
  return { state, effects }
}

test('initial state starts watching lifecycle and has no active drag', () => {
  const effects: ResizeHandlesEffect[] = []
  const state = startResizeHandles((effect) => void effects.push(effect))
  expect(state).toBeNull()
  expect(effects).toEqual([{ type: 'watch-lifecycle' }])
})

test('starting a width drag holds the cursor, notifies start, and updates size when crossing a width step', () => {
  const { state, effects } = run([
    { type: 'drag-started', axis: 'width', origin: 100, grid },
    { type: 'drag-moved', clientX: 600, clientY: 0, current: item },
    { type: 'drag-moved', clientX: 1200, clientY: 0, current: item },
  ])
  expect(state).toEqual({ axis: 'width', origin: 100, grid })
  expect(effects).toEqual([
    { type: 'hold-cursor', axis: 'width' },
    { type: 'notify-start' },
    { type: 'notify-resize', size: { width: 'full' } },
  ])
})

test('moving a height drag notifies when height changes and ignores unchanged moves', () => {
  const { effects } = run([
    { type: 'drag-started', axis: 'height', origin: 50, grid },
    { type: 'drag-moved', clientX: 0, clientY: 600, current: item },
    { type: 'drag-moved', clientX: 0, clientY: 600, current: { ...item, height: 'tall' } },
  ])
  expect(effects).toEqual([
    { type: 'hold-cursor', axis: 'height' },
    { type: 'notify-start' },
    { type: 'notify-resize', size: { height: 'tall' } },
  ])
})

test('ending a drag releases the cursor and notifies end, and ending while idle is a no-op', () => {
  expect(run([{ type: 'drag-ended' }])).toEqual({ state: null, effects: [] })

  const { state, effects } = run([
    { type: 'drag-started', axis: 'width', origin: 0, grid },
    { type: 'drag-ended' },
  ])
  expect(state).toBeNull()
  expect(effects).toEqual([
    { type: 'hold-cursor', axis: 'width' },
    { type: 'notify-start' },
    { type: 'release-cursor' },
    { type: 'notify-end' },
  ])
})
