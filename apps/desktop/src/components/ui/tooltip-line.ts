export interface LineBox {
  left: number
  top: number
  right: number
  bottom: number
}

export interface PointerAt {
  clientX: number
  clientY: number
}

const POINTER_SLACK_PX = 2

export function lineUnderPointer(lines: LineBox[], pointer: PointerAt | undefined): number | undefined {
  if (lines.length < 2 || !pointer) return undefined
  const index = lines.findIndex(
    (line) =>
      pointer.clientX >= line.left - POINTER_SLACK_PX &&
      pointer.clientX <= line.right + POINTER_SLACK_PX &&
      pointer.clientY >= line.top - POINTER_SLACK_PX &&
      pointer.clientY <= line.bottom + POINTER_SLACK_PX,
  )
  return index === -1 ? undefined : index
}
