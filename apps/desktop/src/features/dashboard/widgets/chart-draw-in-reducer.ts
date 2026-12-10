import type { Exec } from '~/lib/effect-store'

export const INITIAL_ANIMATION_MS = 200
export const FILTER_SHIFT_ANIMATION_MS = 140
export const CHART_ANIMATION_EASING = 'ease-out' as const

export interface ChartDrawIn {
  initialResult: unknown
  settledResult: unknown
  drawingKey: number
}

export type ChartDrawInEvent =
  | { type: 'rows-shown'; result: unknown; drawsIn: boolean; resizing: boolean }
  | { type: 'rows-drawn-in'; result: unknown }
  | { type: 'resize-caught-rows'; result: unknown }

export type ChartDrawInEffect =
  | { type: 'watch-draw-in' }
  | { type: 'remember-rows'; result: unknown }
  | { type: 'wait-draw-in'; result: unknown }
  | { type: 'cancel-draw-in-wait' }

export const NOTHING_DRAWN_IN: ChartDrawIn = {
  initialResult: undefined,
  settledResult: undefined,
  drawingKey: 0,
}

export function firstDrawIn(result: unknown, drawnInBefore: boolean): ChartDrawIn {
  return drawnInBefore
    ? { initialResult: result, settledResult: result, drawingKey: 0 }
    : { initialResult: result, settledResult: undefined, drawingKey: 0 }
}

export function startChartDrawIn(
  result: unknown,
  drawnInBefore: boolean,
  exec: Exec<ChartDrawInEffect>,
): ChartDrawIn {
  exec({ type: 'watch-draw-in' })
  return firstDrawIn(result, drawnInBefore)
}

export function chartDrawInReducer(
  state: ChartDrawIn,
  event: ChartDrawInEvent,
  exec: Exec<ChartDrawInEffect>,
): ChartDrawIn {
  switch (event.type) {
    case 'rows-shown':
      if (!drawingIn(state, event.result, event.drawsIn)) {
        exec({ type: 'cancel-draw-in-wait' })
        return state
      }
      if (event.resizing) {
        exec({ type: 'remember-rows', result: event.result })
        exec({ type: 'cancel-draw-in-wait' })
        return settledAnew(state, event.result)
      }
      exec({ type: 'wait-draw-in', result: event.result })
      return state
    case 'rows-drawn-in':
      if (state.settledResult === event.result) return state
      exec({ type: 'remember-rows', result: event.result })
      exec({ type: 'cancel-draw-in-wait' })
      return { ...state, settledResult: event.result }
    case 'resize-caught-rows':
      if (state.settledResult === event.result) return state
      exec({ type: 'remember-rows', result: event.result })
      exec({ type: 'cancel-draw-in-wait' })
      return settledAnew(state, event.result)
  }
}

export interface ChartAnimation {
  animate: boolean
  drawingKey: string
  durationMs: number
  easing: typeof CHART_ANIMATION_EASING
}

export function sameChartAnimation(before: ChartAnimation, after: ChartAnimation) {
  return (
    before.animate === after.animate &&
    before.drawingKey === after.drawingKey &&
    before.durationMs === after.durationMs &&
    before.easing === after.easing
  )
}

export function drawingIn(state: ChartDrawIn, result: unknown, drawsIn: boolean) {
  return drawsIn && state.settledResult !== result
}

function animationDurationMs(state: ChartDrawIn, result: unknown): number {
  const isFilterShift =
    (state.initialResult !== undefined && state.initialResult !== result) ||
    (state.settledResult !== undefined && state.settledResult !== result)
  return isFilterShift ? FILTER_SHIFT_ANIMATION_MS : INITIAL_ANIMATION_MS
}

export function chartAnimation(
  state: ChartDrawIn,
  result: unknown,
  { drawsIn, resizing }: { drawsIn: boolean; resizing: boolean },
): ChartAnimation {
  const durationMs = animationDurationMs(state, result)
  if (drawingIn(state, result, drawsIn) && resizing) {
    return {
      animate: false,
      drawingKey: keyOf(settledAnew(state, result), drawsIn),
      durationMs,
      easing: CHART_ANIMATION_EASING,
    }
  }
  return {
    animate: drawingIn(state, result, drawsIn),
    drawingKey: keyOf(state, drawsIn),
    durationMs,
    easing: CHART_ANIMATION_EASING,
  }
}

// Recharts: rows too dense to draw in can arrive while a draw-in runs, and that draw-in never ends either.
function keyOf(state: ChartDrawIn, drawsIn: boolean) {
  return drawsIn ? `${state.drawingKey}` : `${state.drawingKey}-whole`
}

// Recharts: a draw-in cut short by turning animation off never ends, and a bar chart's value labels wait for its end, so the chart is drawn anew under another key.
function settledAnew(state: ChartDrawIn, result: unknown): ChartDrawIn {
  return {
    ...state,
    settledResult: result,
    drawingKey: state.drawingKey + 1,
  }
}
