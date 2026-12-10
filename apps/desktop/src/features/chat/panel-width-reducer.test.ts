import { describe, expect, test } from 'bun:test'
import {
  initialPanelWidth,
  leavesRoomToEdit,
  panelDragging,
  panelRoomToEdit,
  panelWidthIn,
  panelWidthReducer,
  panelWidthShown,
  type PanelWidthEvent,
  type PanelWidthState,
} from '~/features/chat/panel-width-reducer'
import { reducerTester } from '~/lib/reducer-tester'

const SIDEBAR_WIDTH_PX = 256

const from = (state: PanelWidthState, ...events: PanelWidthEvent[]) =>
  reducerTester(panelWidthReducer, state).send(...events)
const wide = () => initialPanelWidth(540, 1800)
const rowResized = (width: number): PanelWidthEvent => ({ type: 'row-resized', width })
const dragStarted = (x: number): PanelWidthEvent => ({ type: 'drag-started', x })
const dragMoved = (x: number): PanelWidthEvent => ({ type: 'drag-moved', x })
const dragEnded: PanelWidthEvent = { type: 'drag-ended' }

describe("the right column's width beside the view", () => {
  test('keeps the width the user chose where the row has room for it and a dashboard in its wide layout', () => {
    expect(panelWidthIn(540, 1800)).toBe(540)
  })

  test('narrows to leave the view its room where it can: a 1440px window with the sidebar open', () => {
    const row = 1440 - SIDEBAR_WIDTH_PX
    const width = panelWidthIn(540, row)
    expect(width).toBe(464)
    expect(leavesRoomToEdit(row, width)).toBe(true)
  })

  test('stops at the width its Settings need, and then the view has no room to edit', () => {
    const width = panelWidthIn(540, 900)
    expect(width).toBe(460)
    expect(leavesRoomToEdit(900, width)).toBe(false)
  })

  test('never takes more than its share of a narrow row, so the view keeps some of it', () => {
    expect(panelWidthIn(540, 644)).toBe(386)
  })
})

describe('the row resized', () => {
  test('shrinking the window and growing it again brings back the width the user chose', () => {
    const shrunk = from(wide(), rowResized(900))
    expect(panelWidthShown(shrunk.state())).toBe(460)
    expect(panelRoomToEdit(shrunk.state())).toBe(false)

    const grown = shrunk.send(rowResized(1800))
    expect(panelWidthShown(grown.state())).toBe(540)
    expect(panelRoomToEdit(grown.state())).toBe(true)
  })

  test('asks for nothing to be saved', () => {
    expect(from(wide(), rowResized(900), rowResized(1800)).effects()).toEqual([])
  })

  test('the observer reporting the width the row already has changes nothing', () => {
    const state = wide()
    expect(from(state, rowResized(1800)).state()).toBe(state)
  })
})

describe('a drag on the handle', () => {
  test("follows the pointer from the panel's fixed right edge and saves where it was let go", () => {
    const dragging = from(wide(), dragStarted(1260), dragMoved(1200))
    expect(panelDragging(dragging.state())).toBe(true)
    expect(panelWidthShown(dragging.state())).toBe(600)
    expect(dragging.effects()).toEqual([{ type: 'hold-resize-cursor' }])

    const ended = dragging.send(dragMoved(1160), dragEnded)
    expect(panelDragging(ended.state())).toBe(false)
    expect(panelWidthShown(ended.state())).toBe(640)
    expect(ended.effects()).toEqual([
      { type: 'hold-resize-cursor' },
      { type: 'release-resize-cursor' },
      { type: 'save-width', width: 640 },
    ])
  })

  test('stops at the rules for the row it is in, and what it was let go at is the width chosen', () => {
    const widest = from(wide(), dragStarted(1260), dragMoved(0), dragEnded)
    expect(panelWidthShown(widest.state())).toBe(1080)
    expect(widest.effects()).toContainEqual({ type: 'save-width', width: 1080 })
    expect(from(wide(), dragStarted(1260), dragMoved(1790), dragEnded).effects()).toContainEqual({
      type: 'save-width',
      width: 460,
    })
  })

  test('a width dragged to in a narrow row stays chosen once the row grows', () => {
    const ended = from(initialPanelWidth(540, 1184), dragStarted(720), dragMoved(800), dragEnded)
    expect(panelWidthShown(ended.state())).toBe(460)
    expect(panelWidthShown(ended.send(rowResized(1800)).state())).toBe(460)
  })

  test('never gets stuck on a lost pointer: a cancel or a lost capture ends it and keeps the width dragged to', () => {
    const cancelled = from(wide(), dragStarted(1260), dragMoved(1200), { type: 'drag-cancelled' })
    expect(panelDragging(cancelled.state())).toBe(false)
    expect(panelWidthShown(cancelled.state())).toBe(600)
    expect(cancelled.effects()).toEqual([
      { type: 'hold-resize-cursor' },
      { type: 'release-resize-cursor' },
      { type: 'save-width', width: 600 },
    ])
  })

  test('the capture lost after the pointer is let go asks for nothing more', () => {
    const ended = from(wide(), dragStarted(1260), dragMoved(1200), dragEnded)
    const afterEnd = ended.state()
    const effectsAfterEnd = [...ended.effects()]
    expect(ended.send({ type: 'drag-cancelled' }).state()).toBe(afterEnd)
    expect(ended.send(dragEnded).state()).toBe(afterEnd)
    expect(ended.effects()).toEqual(effectsAfterEnd)
  })

  test('a pointer moving over the handle with no drag on changes nothing', () => {
    const state = wide()
    expect(from(state, dragMoved(900)).state()).toBe(state)
  })

  test('a press let go without moving chooses no width', () => {
    const narrow = initialPanelWidth(540, 1184)
    const clicked = from(narrow, dragStarted(720), dragEnded)
    expect(panelDragging(clicked.state())).toBe(false)
    expect(clicked.effects()).toEqual([{ type: 'hold-resize-cursor' }, { type: 'release-resize-cursor' }])
    expect(panelWidthShown(clicked.send(rowResized(1800)).state())).toBe(540)
  })

  test('a pointer move that stays where the press was (a pen changing pressure) is not a move', () => {
    const narrow = initialPanelWidth(540, 1184)
    const pressed = from(narrow, dragStarted(720), dragMoved(720), dragEnded)
    expect(pressed.effects()).toEqual([{ type: 'hold-resize-cursor' }, { type: 'release-resize-cursor' }])
    expect(panelWidthShown(pressed.send(rowResized(1800)).state())).toBe(540)
  })

  test('a second press while a drag is on keeps what the first one dragged to and holds cursor once', () => {
    const ended = from(wide(), dragStarted(1260), dragMoved(1200), dragStarted(1200), dragEnded)
    expect(panelWidthShown(ended.state())).toBe(600)
    expect(ended.effects()).toEqual([
      { type: 'hold-resize-cursor' },
      { type: 'release-resize-cursor' },
      { type: 'save-width', width: 600 },
    ])
  })
})

describe('a double click on the handle', () => {
  test('resets to the default width and saves it', () => {
    const reset = from(wide(), dragStarted(1260), dragMoved(1000), dragEnded, {
      type: 'handle-double-clicked',
    })
    expect(panelWidthShown(reset.state())).toBe(540)
    expect(reset.effects().at(-1)).toEqual({ type: 'save-width', width: 540 })
  })

  test('the two presses before it leave the reset where it is', () => {
    const chosen = from(wide(), dragStarted(1260), dragMoved(1000), dragEnded)
    const doubleClicked = chosen.send(dragStarted(1000), dragEnded, dragStarted(1000), dragEnded, {
      type: 'handle-double-clicked',
    })
    expect(panelWidthShown(doubleClicked.state())).toBe(540)
    expect(doubleClicked.effects().at(-1)).toEqual({ type: 'save-width', width: 540 })
  })

  test('each reset asks for its own save, so one after another is carried out too', () => {
    const reset = from(wide(), { type: 'handle-double-clicked' }, { type: 'handle-double-clicked' })
    expect(reset.effects()).toEqual([
      { type: 'save-width', width: 540 },
      { type: 'save-width', width: 540 },
    ])
  })
})
