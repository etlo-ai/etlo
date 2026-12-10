import type { MouseEvent } from 'react'

export interface PlacedRect {
  left: number
  right: number
  y: number
}

export function px(value: number): number {
  return Math.round(value * 100) / 100
}

export function overlapsRect(
  placed: readonly PlacedRect[],
  candidate: PlacedRect,
  rowGapPx: number,
): boolean {
  return placed.some(
    (other) =>
      Math.abs(other.y - candidate.y) < rowGapPx &&
      candidate.left < other.right &&
      candidate.right > other.left,
  )
}

export function drawingX(event: MouseEvent<SVGElement>): number | undefined {
  const svg = event.currentTarget.ownerSVGElement
  if (!svg) return undefined
  const toDrawing = svg.getScreenCTM?.()?.inverse()
  if (toDrawing) return new DOMPoint(event.clientX, event.clientY).matrixTransform(toDrawing).x
  return event.clientX - svg.getBoundingClientRect().left
}
