import { describe, expect, test } from 'bun:test'
import { lineUnderPointer } from './tooltip-line'

const SMAUG_THE = { left: 753, top: 267, right: 822, bottom: 285 }
const MAGNIFICENT = { left: 288, top: 290, right: 363, bottom: 308 }

describe('the line of a wrapped trigger a tooltip sits over', () => {
  test('is the line the pointer is on, the second as well as the first', () => {
    expect(lineUnderPointer([SMAUG_THE, MAGNIFICENT], { clientX: 325, clientY: 299 })).toBe(1)
    expect(lineUnderPointer([SMAUG_THE, MAGNIFICENT], { clientX: 787, clientY: 276 })).toBe(0)
  })

  test('takes a pointer on the edge of a line, where the hover began', () => {
    expect(lineUnderPointer([SMAUG_THE, MAGNIFICENT], { clientX: 287, clientY: 299 })).toBe(1)
  })

  test('is none for a trigger on one line, which keeps its whole box', () => {
    expect(lineUnderPointer([SMAUG_THE], { clientX: 787, clientY: 276 })).toBeUndefined()
  })

  test('is none without a pointer, a tooltip opened by the keyboard', () => {
    expect(lineUnderPointer([SMAUG_THE, MAGNIFICENT], undefined)).toBeUndefined()
  })

  test('is none for a pointer between the lines', () => {
    expect(lineUnderPointer([SMAUG_THE, MAGNIFICENT], { clientX: 550, clientY: 299 })).toBeUndefined()
  })
})
