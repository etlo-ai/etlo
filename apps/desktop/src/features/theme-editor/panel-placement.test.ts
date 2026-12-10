import { describe, expect, test } from 'bun:test'
import { panelHeight, panelPlacement } from './panel-placement'

const WINDOW = { width: 1440, height: 900 }
const PANEL = 320

describe('where the theme editor floats', () => {
  test('until it is moved, at the window’s right, under its header', () => {
    expect(panelPlacement(undefined, PANEL, WINDOW)).toEqual({ x: 1440 - 320 - 16, y: 56 })
  })

  test('where it was moved to', () => {
    expect(panelPlacement({ x: 200, y: 120 }, PANEL, WINDOW)).toEqual({ x: 200, y: 120 })
  })

  test('never so far off the window that its header can’t be taken to move it back', () => {
    expect(panelPlacement({ x: -500, y: -40 }, PANEL, WINDOW)).toEqual({ x: 8, y: 8 })
    expect(panelPlacement({ x: 1400, y: 880 }, PANEL, WINDOW)).toEqual({ x: 1440 - 320 - 8, y: 900 - 48 })
  })

  test('a window narrower than the panel puts it at the left', () => {
    expect(panelPlacement({ x: 100, y: 100 }, PANEL, { width: 300, height: 900 })).toEqual({ x: 8, y: 100 })
  })
})

describe('how tall the theme editor may be', () => {
  test('at its first place in a 1000 px window, it ends above the window’s edge, so Save can be reached', () => {
    const window = { width: 1600, height: 1000 }
    const place = panelPlacement(undefined, PANEL, window)
    expect(place.y + panelHeight(place, window)).toBe(1000 - 8)
  })

  test('moved down, it is shorter, down to its header', () => {
    expect(panelHeight({ x: 8, y: 600 }, WINDOW)).toBe(900 - 600 - 8)
    expect(panelHeight({ x: 8, y: 900 - 48 }, WINDOW)).toBe(48)
  })
})
