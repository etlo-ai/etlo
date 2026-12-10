export interface Size {
  width: number
  height: number
}

const NOTHING_ASKED = 'nothing-asked'

export interface BoxState {
  asked: Size | typeof NOTHING_ASKED
  onScreen: boolean
}

export const FIRST_BOX: BoxState = { asked: NOTHING_ASKED, onScreen: true }

export type BoxReport =
  | { type: 'measured'; size: Size }
  | { type: 'resized'; size: Size }
  | { type: 'rested'; size: Size }
  | { type: 'reported-on-screen'; size: Size }
  | { type: 'reported-off-screen' }

type Redraw = { type: 'draw'; size: Size } | { type: 'hold' } | { type: 'let-go' } | { type: 'none' }

function sameSize(a: Size, b: Size) {
  return a.width === b.width && a.height === b.height
}

export function redrawFor(state: BoxState, report: BoxReport): { state: BoxState; redraw: Redraw } {
  if (report.type === 'reported-off-screen') {
    return { state: { ...state, onScreen: false }, redraw: { type: 'none' } }
  }
  const onScreen = report.type === 'measured' || report.type === 'reported-on-screen' ? true : state.onScreen
  if (state.asked !== NOTHING_ASKED && sameSize(state.asked, report.size)) {
    return { state: { ...state, onScreen }, redraw: { type: 'let-go' } }
  }
  if (report.type === 'resized' && !onScreen) return { state, redraw: { type: 'hold' } }
  return { state: { asked: report.size, onScreen }, redraw: { type: 'draw', size: report.size } }
}

export function isHeld(drawn: Size, boxSize: Size): boolean {
  return !sameSize(drawn, boxSize)
}
