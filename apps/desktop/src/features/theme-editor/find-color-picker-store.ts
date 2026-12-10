import { createStore } from '~/lib/store'

export interface PickerRect {
  left: number
  top: number
  width: number
  height: number
}

function sameRect(before: PickerRect | undefined, after: PickerRect | undefined) {
  if (before === after) return true
  if (!before || !after) return false
  return (
    before.left === after.left &&
    before.top === after.top &&
    before.width === after.width &&
    before.height === after.height
  )
}

export function createFindColorPicker() {
  return createStore<
    PickerRect | undefined,
    {
      hover: (rect: PickerRect | undefined) => void
      clear: () => void
    }
  >(
    undefined,
    (_read, publish) => ({
      hover: (rect) => publish(rect),
      clear: () => publish(undefined),
    }),
    sameRect,
  )
}
