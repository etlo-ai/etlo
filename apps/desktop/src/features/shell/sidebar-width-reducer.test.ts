import { expect, test } from 'bun:test'
import {
  DEFAULT_SIDEBAR_WIDTH,
  initialSidebarWidth,
  sidebarDragging,
  sidebarWidthReducer,
  type SidebarWidthEffect,
  type SidebarWidthEvent,
  type SidebarWidthState,
} from '~/features/shell/sidebar-width-reducer'

function run(state: SidebarWidthState, ...events: SidebarWidthEvent[]) {
  const effects: SidebarWidthEffect[] = []
  const end = events.reduce(
    (current, event) => sidebarWidthReducer(current, event, (e) => effects.push(e)),
    state,
  )
  return { state: end, effects }
}

test('a sidebar opens at its saved width, held between the stock width and 460px', () => {
  expect(initialSidebarWidth(300).width).toBe(300)
  expect(initialSidebarWidth(100).width).toBe(DEFAULT_SIDEBAR_WIDTH)
  expect(initialSidebarWidth(900).width).toBe(460)
})

test('dragging the edge widens the sidebar by as far as the pointer moved, and saves the width once let go', () => {
  const { state, effects } = run(
    initialSidebarWidth(256),
    { type: 'drag-started', x: 256 },
    { type: 'drag-moved', x: 300 },
    { type: 'drag-moved', x: 330 },
    { type: 'drag-ended' },
  )
  expect(state).toEqual({ width: 330 })
  expect(effects).toEqual([
    { type: 'hold-resize-cursor' },
    { type: 'release-resize-cursor' },
    { type: 'save-width', width: 330 },
  ])
})

test('the sidebar grows no smaller than the stock width and no wider than 460px', () => {
  const start = initialSidebarWidth(300)
  expect(run(start, { type: 'drag-started', x: 300 }, { type: 'drag-moved', x: 50 }).state.width).toBe(256)
  expect(run(start, { type: 'drag-started', x: 300 }, { type: 'drag-moved', x: 900 }).state.width).toBe(460)
})

test('a press on the edge without a move saves nothing and is no drag', () => {
  const pressed = run(
    initialSidebarWidth(300),
    { type: 'drag-started', x: 300 },
    { type: 'drag-moved', x: 300 },
  )
  expect(sidebarDragging(pressed.state)).toBe(false)
  const { effects } = run(pressed.state, { type: 'drag-ended' })
  expect(effects).toEqual([{ type: 'release-resize-cursor' }])
})

test('a double click on the edge puts the sidebar back at the stock width', () => {
  const { state, effects } = run(initialSidebarWidth(400), { type: 'handle-double-clicked' })
  expect(state).toEqual({ width: DEFAULT_SIDEBAR_WIDTH })
  expect(effects).toEqual([{ type: 'save-width', width: DEFAULT_SIDEBAR_WIDTH }])
})
