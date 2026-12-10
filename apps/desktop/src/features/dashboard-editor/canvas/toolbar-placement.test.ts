import { describe, expect, test } from 'bun:test'
import {
  toolbarPlacement,
  type ToolbarSurroundings,
} from '~/features/dashboard-editor/canvas/toolbar-placement'

const canvasIn1440pxWindow = { left: 288, right: 944 }
const toolbar = { width: 501, height: 38 }

const placeIn1440pxWindow = (surroundings: Omit<ToolbarSurroundings, 'canvas'>) =>
  toolbarPlacement({ ...surroundings, canvas: canvasIn1440pxWindow })

describe("the block toolbar's place", () => {
  test("sits on the block's top edge at its left, half over the gap above, so it covers no block's content", () => {
    const block = { left: 288, top: 280, height: 320 }
    expect(placeIn1440pxWindow({ block, toolbar })).toEqual({ x: 0, y: -19 })
  })

  test('on a narrow block on the right it ends at the canvas edge rather than run under the column', () => {
    const block = { left: 736, top: 280, height: 320 }
    expect(placeIn1440pxWindow({ block, toolbar })).toEqual({ x: -293, y: -19 })
  })

  test('never starts left of the canvas, even wider than it', () => {
    const block = { left: 736, top: 280, height: 320 }
    const wide = { width: 800, height: 38 }
    expect(placeIn1440pxWindow({ block, toolbar: wide }).x).toBe(-448)
  })

  test("sits after a text block's first line, which starts right at its top edge, where the canvas has room", () => {
    const block = { left: 288, top: 280, height: 70 }
    const text = { width: 210, height: 38 }
    expect(placeIn1440pxWindow({ block, toolbar: text, firstLine: { right: 400 } })).toEqual({
      x: 120,
      y: -19,
    })
  })

  test("takes the canvas's right end when the first line is too long to sit after", () => {
    const block = { left: 288, top: 280, height: 70 }
    const text = { width: 210, height: 38 }
    expect(placeIn1440pxWindow({ block, toolbar: text, firstLine: { right: 900 } })).toEqual({
      x: 446,
      y: -19,
    })
  })

  test("keeps clear of the agent's tag on the block's top-right corner, beside it where there is room", () => {
    const block = { left: 288, top: 280, height: 320 }
    expect(placeIn1440pxWindow({ block, toolbar, tag: { left: 800 } })).toEqual({ x: 0, y: -19 })
    expect(placeIn1440pxWindow({ block, toolbar, tag: { left: 600 } })).toEqual({ x: 0, y: 301 })
  })

  test('moves left of the tag when that keeps it in the canvas, and to the bottom edge when it would not', () => {
    const block = { left: 500, top: 280, height: 320 }
    const tag = { left: 790 }
    expect(placeIn1440pxWindow({ block, toolbar: { width: 300, height: 38 }, tag })).toEqual({
      x: -18,
      y: -19,
    })
    expect(placeIn1440pxWindow({ block, toolbar, tag })).toEqual({ x: -57, y: 301 })
  })
})
