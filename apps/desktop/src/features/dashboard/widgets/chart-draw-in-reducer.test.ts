import { expect, test } from 'bun:test'
import {
  CHART_ANIMATION_EASING,
  chartAnimation,
  chartDrawInReducer,
  FILTER_SHIFT_ANIMATION_MS,
  firstDrawIn,
  INITIAL_ANIMATION_MS,
  NOTHING_DRAWN_IN,
  startChartDrawIn,
  type ChartDrawIn,
  type ChartDrawInEffect,
  type ChartDrawInEvent,
} from '~/features/dashboard/widgets/chart-draw-in-reducer'

const first = { rows: [1, 2, 3] }
const filtered = { rows: [1, 2] }
const initialMotion = { durationMs: INITIAL_ANIMATION_MS, easing: CHART_ANIMATION_EASING }
const filterMotion = { durationMs: FILTER_SHIFT_ANIMATION_MS, easing: CHART_ANIMATION_EASING }
const drawnIn = (result: unknown): ChartDrawInEvent => ({ type: 'rows-drawn-in', result })
const caught = (result: unknown): ChartDrawInEvent => ({ type: 'resize-caught-rows', result })
const shown = (result: unknown, drawsIn: boolean, resizing: boolean): ChartDrawInEvent => ({
  type: 'rows-shown',
  result,
  drawsIn,
  resizing,
})

function run(events: ChartDrawInEvent[], initial: ChartDrawIn = NOTHING_DRAWN_IN) {
  const effects: ChartDrawInEffect[] = []
  const state = events.reduce<ChartDrawIn>(
    (current, event) => chartDrawInReducer(current, event, (effect) => void effects.push(effect)),
    initial,
  )
  return { state, effects }
}

const after = (events: ChartDrawInEvent[]) => run(events).state
const still = { drawsIn: true, resizing: false }
const resizing = { drawsIn: true, resizing: true }

test('startChartDrawIn watches draw-in and respects prior draw-in memory', () => {
  const effects: ChartDrawInEffect[] = []
  expect(startChartDrawIn(first, true, (effect) => void effects.push(effect))).toEqual({
    initialResult: first,
    settledResult: first,
    drawingKey: 0,
  })
  expect(effects).toEqual([{ type: 'watch-draw-in' }])
})

test('new rows draw in with initial timing and schedule a draw-in wait', () => {
  expect(chartAnimation(after([]), first, still)).toEqual({
    animate: true,
    drawingKey: '0',
    ...initialMotion,
  })
  expect(run([shown(first, true, false)])).toEqual({
    state: NOTHING_DRAWN_IN,
    effects: [{ type: 'wait-draw-in', result: first }],
  })
})

test('rows drawn in stay still under the same key, so a redraw (the edit mode toggled) never blinks their labels', () => {
  const settled = run([drawnIn(first)])
  expect(chartAnimation(settled.state, first, still)).toEqual({
    animate: false,
    drawingKey: '0',
    ...initialMotion,
  })
  expect(settled.effects).toEqual([{ type: 'remember-rows', result: first }, { type: 'cancel-draw-in-wait' }])
})

test('changed rows (a filter changed) draw in with snappy filter-shift timing', () => {
  expect(chartAnimation(after([drawnIn(first)]), filtered, still)).toEqual({
    animate: true,
    drawingKey: '0',
    ...filterMotion,
  })
  expect(chartAnimation(firstDrawIn(first, false), filtered, still)).toEqual({
    animate: true,
    drawingKey: '0',
    ...filterMotion,
  })
  expect(chartAnimation(firstDrawIn(first, true), filtered, still)).toEqual({
    animate: true,
    drawingKey: '0',
    ...filterMotion,
  })
  expect(chartAnimation(after([drawnIn(first), drawnIn(filtered)]), filtered, still).animate).toBe(false)
})

test('rows a resize catches drawing in stop at once, as a drag redraws the chart at every step, and the chart is drawn anew under another key', () => {
  const caughtResult = run([caught(first)])
  expect(chartAnimation(caughtResult.state, first, still)).toEqual({
    animate: false,
    drawingKey: '1',
    ...initialMotion,
  })
  expect(caughtResult.effects).toEqual([
    { type: 'remember-rows', result: first },
    { type: 'cancel-draw-in-wait' },
  ])
})

test('rows a resize caught do not draw in again once the resize ends, which slid the chart in from the side', () => {
  const state = after([caught(first)])
  expect(chartAnimation(state, first, resizing)).toEqual(chartAnimation(state, first, still))
})

test('the render that sees a resize catch the rows shows what the reducer says once it hears of it', () => {
  for (const before of [after([]), after([drawnIn(first)]), after([caught(first)])]) {
    for (const rows of [first, filtered]) {
      const heard = run([caught(rows)], before).state
      expect(chartAnimation(before, rows, resizing).animate).toEqual(
        chartAnimation(heard, rows, resizing).animate,
      )
      expect(chartAnimation(before, rows, resizing).drawingKey).toEqual(
        chartAnimation(heard, rows, resizing).drawingKey,
      )
      expect(chartAnimation(before, rows, resizing).drawingKey).toEqual(
        chartAnimation(heard, rows, still).drawingKey,
      )
    }
  }
})

test('a resize caught twice for the same rows (React runs an effect twice in development) changes the key once', () => {
  expect(after([caught(first), caught(first)])).toEqual(after([caught(first)]))
})

test('a resize does not redraw rows that have drawn in', () => {
  const state = after([drawnIn(first)])
  expect(chartAnimation(state, first, resizing)).toEqual({
    animate: false,
    drawingKey: '0',
    ...initialMotion,
  })
  expect(run([caught(first)], state)).toEqual({ state, effects: [] })
})

test('rows that arrive during a resize are drawn under a new key without drawing in', () => {
  const state = after([drawnIn(first)])
  expect(chartAnimation(state, filtered, resizing)).toEqual({
    animate: false,
    drawingKey: '1',
    ...filterMotion,
  })
  const arrived = run([shown(filtered, true, true)], state)
  expect(chartAnimation(arrived.state, filtered, still)).toEqual({
    animate: false,
    drawingKey: '1',
    ...initialMotion,
  })
  expect(arrived.effects).toEqual([
    { type: 'remember-rows', result: filtered },
    { type: 'cancel-draw-in-wait' },
  ])
})

test('the draw-in ending after a resize caught the rows keeps the key the resize gave', () => {
  expect(after([caught(first), drawnIn(first)])).toEqual(after([caught(first)]))
})

test('a chart too dense to draw in never draws in, cancels any wait, and no resize redraws it', () => {
  for (const state of [still, resizing]) {
    expect(chartAnimation(after([]), first, { ...state, drawsIn: false })).toEqual({
      animate: false,
      drawingKey: '0-whole',
      ...initialMotion,
    })
  }
  expect(run([shown(first, false, false)])).toEqual({
    state: NOTHING_DRAWN_IN,
    effects: [{ type: 'cancel-draw-in-wait' }],
  })
})

test('a chart mounted again with rows it drew in before (back to a dashboard) starts still', () => {
  expect(chartAnimation(firstDrawIn(first, true), first, still)).toEqual({
    animate: false,
    drawingKey: '0',
    ...initialMotion,
  })
  expect(chartAnimation(firstDrawIn(first, false), first, still)).toEqual({
    animate: true,
    drawingKey: '0',
    ...initialMotion,
  })
})

test('rows that pass the draw-in limit while the rows before them draw in are drawn anew under another key', () => {
  const drawing = chartAnimation(after([]), first, still)
  const dense = chartAnimation(after([]), filtered, { ...still, drawsIn: false })
  expect(dense.animate).toBe(false)
  expect(dense.drawingKey).not.toBe(drawing.drawingKey)
})
