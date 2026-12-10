import { expect, test } from 'bun:test'
import { DONE_SUFFIX, OPEN_SUFFIX, splitOpenSegment, splitsLine } from './open-bucket'

test("a line's open stretch is split off: done up to the bucket before, open from there to the open one", () => {
  const rows = [
    { month: '2026-09', s0: 10 },
    { month: '2026-10', s0: 12 },
    { month: '2026-11', s0: 3 },
  ]
  expect(splitOpenSegment(rows, ['s0'], 2)).toEqual([
    { month: '2026-09', s0: 10, [`s0${DONE_SUFFIX}`]: 10, [`s0${OPEN_SUFFIX}`]: null },
    { month: '2026-10', s0: 12, [`s0${DONE_SUFFIX}`]: 12, [`s0${OPEN_SUFFIX}`]: 12 },
    { month: '2026-11', s0: 3, [`s0${DONE_SUFFIX}`]: null, [`s0${OPEN_SUFFIX}`]: 3 },
  ])
})

test('without an open bucket the rows are left as they are', () => {
  const rows = [{ month: '2026-09', s0: 10 }]
  expect(splitOpenSegment(rows, ['s0'], -1)).toBe(rows)
})

test('a series that starts in the open bucket has no stretch to dash, so it draws whole', () => {
  const rows = [{ month: '2026-11', s0: 3 }]
  expect(splitsLine(0)).toBe(false)
  expect(splitOpenSegment(rows, ['s0'], 0)).toBe(rows)
  expect(splitsLine(1)).toBe(true)
})

test('connectNulls anchors the open stretch at the last completed finite value before a null gap', () => {
  const rows = [
    { month: '2026-09', s0: 10 },
    { month: '2026-10', s0: null },
    { month: '2026-11', s0: 20 },
  ]
  expect(splitOpenSegment(rows, ['s0'], 2, true)).toEqual([
    { month: '2026-09', s0: 10, [`s0${DONE_SUFFIX}`]: 10, [`s0${OPEN_SUFFIX}`]: 10 },
    { month: '2026-10', s0: null, [`s0${DONE_SUFFIX}`]: null, [`s0${OPEN_SUFFIX}`]: null },
    { month: '2026-11', s0: 20, [`s0${DONE_SUFFIX}`]: null, [`s0${OPEN_SUFFIX}`]: 20 },
  ])
  expect(splitOpenSegment(rows, ['s0'], 2, false)).toEqual([
    { month: '2026-09', s0: 10, [`s0${DONE_SUFFIX}`]: 10, [`s0${OPEN_SUFFIX}`]: null },
    { month: '2026-10', s0: null, [`s0${DONE_SUFFIX}`]: null, [`s0${OPEN_SUFFIX}`]: null },
    { month: '2026-11', s0: 20, [`s0${DONE_SUFFIX}`]: null, [`s0${OPEN_SUFFIX}`]: 20 },
  ])
})
