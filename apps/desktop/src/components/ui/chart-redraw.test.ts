import { describe, expect, test } from 'bun:test'
import { FIRST_BOX, isHeld, redrawFor, type BoxReport, type BoxState } from './chart-redraw'

const wide = { width: 600, height: 240 }
const narrow = { width: 480, height: 240 }

function follow(reports: BoxReport[], from: BoxState = FIRST_BOX) {
  let state = from
  return reports.map((report) => {
    const next = redrawFor(state, report)
    state = next.state
    return next.redraw
  })
}

const drawnWide: BoxReport[] = [{ type: 'measured', size: wide }]

describe('a box on screen', () => {
  test('first measured, draws at its size', () => {
    expect(follow([{ type: 'measured', size: narrow }])).toEqual([{ type: 'draw', size: narrow }])
  })

  test('redraws at once at each new size', () => {
    expect(
      follow([
        ...drawnWide,
        { type: 'resized', size: narrow },
        { type: 'resized', size: { width: 400, height: 240 } },
      ]),
    ).toEqual([
      { type: 'draw', size: wide },
      { type: 'draw', size: narrow },
      { type: 'draw', size: { width: 400, height: 240 } },
    ])
  })

  test('counts as on screen until its first report says otherwise, whenever the effect starts again', () => {
    expect(
      follow([
        ...drawnWide,
        { type: 'reported-off-screen' },
        { type: 'measured', size: narrow },
        { type: 'resized', size: wide },
      ]),
    ).toEqual([
      { type: 'draw', size: wide },
      { type: 'none' },
      { type: 'draw', size: narrow },
      { type: 'draw', size: wide },
    ])
  })
})

describe('a box off screen', () => {
  test('holds at each new size, and redraws at the last once it has rested', () => {
    expect(
      follow([
        ...drawnWide,
        { type: 'reported-off-screen' },
        { type: 'resized', size: narrow },
        { type: 'resized', size: { width: 400, height: 240 } },
        { type: 'rested', size: { width: 400, height: 240 } },
      ]),
    ).toEqual([
      { type: 'draw', size: wide },
      { type: 'none' },
      { type: 'hold' },
      { type: 'hold' },
      { type: 'draw', size: { width: 400, height: 240 } },
    ])
  })

  test('reported off screen, changes nothing and needs no size: a rest under way goes on', () => {
    expect(
      follow([
        ...drawnWide,
        { type: 'reported-off-screen' },
        { type: 'resized', size: narrow },
        { type: 'reported-off-screen' },
      ]),
    ).toEqual([{ type: 'draw', size: wide }, { type: 'none' }, { type: 'hold' }, { type: 'none' }])
  })

  test('scrolled back into view while held, redraws at once', () => {
    expect(
      follow([
        ...drawnWide,
        { type: 'reported-off-screen' },
        { type: 'resized', size: narrow },
        { type: 'reported-on-screen', size: narrow },
      ]),
    ).toEqual([
      { type: 'draw', size: wide },
      { type: 'none' },
      { type: 'hold' },
      { type: 'draw', size: narrow },
    ])
  })
})

describe('a box back at its drawing’s size', () => {
  test('lets go of its clip and redraws nothing, off screen before its rest', () => {
    expect(
      follow([
        ...drawnWide,
        { type: 'reported-off-screen' },
        { type: 'resized', size: narrow },
        { type: 'resized', size: wide },
      ]),
    ).toEqual([{ type: 'draw', size: wide }, { type: 'none' }, { type: 'hold' }, { type: 'let-go' }])
  })

  test('lets go on screen, at its rest, and when the effect starts again', () => {
    expect(
      follow([
        ...drawnWide,
        { type: 'resized', size: wide },
        { type: 'rested', size: wide },
        { type: 'reported-on-screen', size: wide },
        { type: 'measured', size: wide },
      ]),
    ).toEqual([
      { type: 'draw', size: wide },
      { type: 'let-go' },
      { type: 'let-go' },
      { type: 'let-go' },
      { type: 'let-go' },
    ])
  })

  test('is not clipped once drawn, and a box at another size than its drawing is', () => {
    expect(isHeld(wide, wide)).toBe(false)
    expect(isHeld(wide, narrow)).toBe(true)
    expect(isHeld(wide, { width: 600, height: 200 })).toBe(true)
  })
})

test('the size is noted when asked for: a box back at its drawn size before React draws the next redraws at it', () => {
  expect(follow([...drawnWide, { type: 'resized', size: narrow }, { type: 'resized', size: wide }])).toEqual([
    { type: 'draw', size: wide },
    { type: 'draw', size: narrow },
    { type: 'draw', size: wide },
  ])
})
