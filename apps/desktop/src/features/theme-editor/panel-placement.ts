export interface Point {
  x: number
  y: number
}

export interface Size {
  width: number
  height: number
}

const MARGIN = 8
const FIRST_GAP = 16
const HEADER_HEIGHT = 56
const HEADER_KEPT = 48

export function panelPlacement(moved: Point | undefined, panelWidth: number, window: Size): Point {
  const wanted = moved ?? { x: window.width - panelWidth - FIRST_GAP, y: HEADER_HEIGHT }
  const right = Math.max(MARGIN, window.width - panelWidth - MARGIN)
  const bottom = Math.max(MARGIN, window.height - HEADER_KEPT)
  return {
    x: Math.min(right, Math.max(MARGIN, wanted.x)),
    y: Math.min(bottom, Math.max(MARGIN, wanted.y)),
  }
}

export function panelHeight(place: Point, window: Size): number {
  return Math.max(HEADER_KEPT, window.height - place.y - MARGIN)
}
