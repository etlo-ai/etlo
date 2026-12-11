import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import {
  collapseAreaToBase,
  collapseLineRunsToBaseline,
  compactAreaPoints,
  compactLinePoints,
  compactLineRuns,
  easeOutCubic,
  interpolateAreaGeometry,
  interpolateBarBoxes,
  interpolateLinePath,
  interpolateLineRuns,
  interpolatePoints,
  lineRunsNearlyEqual,
  resamplePoints,
} from './index'

describe('morph geometry interpolation', () => {
  const finitePointArb = fc.record({
    x: fc.double({ min: 0, max: 1000, noNaN: true, noDefaultInfinity: true }),
    y: fc.double({ min: 0, max: 600, noNaN: true, noDefaultInfinity: true }),
  })

  test('property: resamplePoints preserves exact endpoints and returns finite points', () => {
    fc.assert(
      fc.property(
        fc.array(finitePointArb, { minLength: 2, maxLength: 24 }),
        fc.integer({ min: 2, max: 32 }),
        (pts, count) => {
          const out = resamplePoints(pts, count)
          expect(out).toHaveLength(count)
          expect(out[0]).toEqual(pts[0])
          expect(out[count - 1]).toEqual(pts[pts.length - 1])
          for (const p of out) {
            expect(Number.isFinite(p.x)).toBe(true)
            expect(Number.isFinite(p.y)).toBe(true)
          }
        },
      ),
      { numRuns: 100 },
    )
  })

  test('property: interpolateLinePath and interpolateAreaGeometry never emit NaN across all curves', () => {
    const curveArb = fc.constantFrom('linear' as const, 'smooth' as const, 'step' as const)
    fc.assert(
      fc.property(
        fc.array(finitePointArb, { minLength: 2, maxLength: 16 }),
        fc.array(finitePointArb, { minLength: 2, maxLength: 16 }),
        fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
        curveArb,
        (a, b, t, curve) => {
          const eased = easeOutCubic(t)
          expect(eased).toBeGreaterThanOrEqual(0)
          expect(eased).toBeLessThanOrEqual(1)

          const lineD = interpolateLinePath(a, b, eased, curve)
          expect(lineD).not.toMatch(/NaN|Infinity|undefined/)

          const fromGeo = { top: a, base: a.map((p) => ({ x: p.x, y: 600 })) }
          const toGeo = { top: b, base: b.map((p) => ({ x: p.x, y: 600 })) }
          const { paths } = interpolateAreaGeometry(fromGeo, toGeo, eased, curve)
          expect(paths.fillPath).not.toMatch(/NaN|Infinity|undefined/)
          expect(paths.strokePath).not.toMatch(/NaN|Infinity|undefined/)
        },
      ),
      { numRuns: 200 },
    )
    const subnormal = [
      { x: 0, y: 0 },
      { x: 5e-324, y: 8.881784197001252e-16 },
    ]
    expect(interpolateLinePath(subnormal, subnormal, 0, 'smooth')).not.toMatch(/NaN|Infinity|undefined/)
  })

  test('interpolatePoints aligns monotonic curves vertically and keeps stacked area and bar seams closed', () => {
    const a = [
      { x: 0, y: 100 },
      { x: 100, y: 50 },
    ]
    const b = [
      { x: 0, y: 20 },
      { x: 50, y: 80 },
      { x: 100, y: 10 },
    ]
    expect(interpolatePoints(a, b, 0)).toEqual([
      { x: 0, y: 100 },
      { x: 50, y: 75 },
      { x: 100, y: 50 },
    ])
    expect(interpolatePoints(a, b, 1)).toEqual(b)
    const mid = interpolatePoints(a, b, 0.5)
    expect(mid.map((p) => p.x)).toEqual([0, 50, 100])
    expect(compactLinePoints([{ x: 0, y: 10 }, null, { x: 20, y: 30 }], false)).toBeNull()
    expect(compactLinePoints([{ x: 0, y: 10 }, null, { x: 20, y: 30 }], true)).toHaveLength(2)

    const geo = compactAreaPoints(
      [
        { x: 0, y: 40 },
        { x: 100, y: 20 },
      ],
      [
        { x: 0, y: 100 },
        { x: 100, y: 100 },
      ],
      false,
    )
    expect(geo).not.toBeNull()
    expect(collapseAreaToBase(geo!).top).toEqual(geo!.base)

    const stackedAreaLayer0 = {
      top: [
        { x: 0, y: 120 },
        { x: 100, y: 140 },
      ],
      base: [
        { x: 0, y: 200 },
        { x: 100, y: 200 },
      ],
    }
    const stackedAreaLayer1 = {
      top: [
        { x: 0, y: 50 },
        { x: 100, y: 80 },
      ],
      base: [
        { x: 0, y: 120 },
        { x: 100, y: 140 },
      ],
    }
    const midArea0 = interpolateAreaGeometry(
      collapseAreaToBase(stackedAreaLayer0, 200),
      stackedAreaLayer0,
      0.4,
      'linear',
    )
    const midArea1 = interpolateAreaGeometry(
      collapseAreaToBase(stackedAreaLayer1, 200),
      stackedAreaLayer1,
      0.4,
      'linear',
    )
    expect(midArea1.geometry.base).toEqual(midArea0.geometry.top)

    const sameSlotBars = interpolateBarBoxes(
      [
        { row: 0, crossStart: 10, crossSize: 20, mainBase: 100, mainEnd: 50 },
        { row: 2, crossStart: 70, crossSize: 20, mainBase: 100, mainEnd: 40 },
      ],
      [
        { row: 0, crossStart: 10, crossSize: 20, mainBase: 100, mainEnd: 20 },
        { row: 1, crossStart: 40, crossSize: 20, mainBase: 100, mainEnd: 60 },
      ],
      0.5,
    )
    expect(sameSlotBars[0]).toEqual({ row: 0, crossStart: 10, crossSize: 20, mainBase: 100, mainEnd: 35 })
    expect(sameSlotBars[1]).toEqual({ row: 1, crossStart: 40, crossSize: 20, mainBase: 100, mainEnd: 80 })
    expect(sameSlotBars[2]).toEqual({ row: 2, crossStart: 70, crossSize: 20, mainBase: 100, mainEnd: 70 })

    const refilteredBars = interpolateBarBoxes(
      [{ row: 0, crossStart: 5, crossSize: 12, mainBase: 100, mainEnd: 50 }],
      [{ row: 0, crossStart: 24, crossSize: 64, mainBase: 100, mainEnd: 20 }],
      0.5,
      100,
    )
    expect(refilteredBars[0]).toEqual({ row: 0, crossStart: 24, crossSize: 64, mainBase: 100, mainEnd: 60 })

    const stackZero = 200
    const s0 = interpolateBarBoxes(
      [{ row: 0, crossStart: 5, crossSize: 12, mainBase: 200, mainEnd: 150 }],
      [{ row: 0, crossStart: 20, crossSize: 30, mainBase: 200, mainEnd: 120 }],
      0.5,
      stackZero,
    )
    const s1 = interpolateBarBoxes(
      [{ row: 0, crossStart: 5, crossSize: 12, mainBase: 150, mainEnd: 100 }],
      [{ row: 0, crossStart: 20, crossSize: 30, mainBase: 120, mainEnd: 40 }],
      0.5,
      stackZero,
    )
    expect(s1[0]?.mainBase).toBe(s0[0]?.mainEnd)

    const anchoredBottom = interpolateBarBoxes(
      [{ row: 0, crossStart: 20, crossSize: 30, mainBase: 200, mainEnd: 150 }],
      [{ row: 0, crossStart: 20, crossSize: 30, mainBase: 200, mainEnd: 100 }],
      0.5,
      stackZero,
    )
    const anchoredTopAppearing = interpolateBarBoxes(
      [{ row: 0, crossStart: 20, crossSize: 30, mainBase: 150, mainEnd: 150 }],
      [{ row: 0, crossStart: 20, crossSize: 30, mainBase: 100, mainEnd: 40 }],
      0.5,
      stackZero,
    )
    expect(anchoredTopAppearing[0]?.mainBase).toBe(anchoredBottom[0]?.mainEnd)

    const dense90 = Array.from({ length: 90 }, (_, i) => ({ x: i * 10, y: i % 2 === 0 ? 10 : 90 }))
    expect(interpolatePoints(dense90, dense90, 0.5)).toHaveLength(90)
  })

  test('compactLineRuns and interpolateLineRuns morph gapped lines without bridging across nulls', () => {
    const gapped = [{ x: 0, y: 100 }, { x: 10, y: 80 }, null, { x: 30, y: 60 }, { x: 40, y: 40 }]
    const runs = compactLineRuns(gapped, false)
    expect(runs).toHaveLength(2)
    expect(compactLineRuns(gapped, true)).toHaveLength(1)
    expect(compactLineRuns([{ x: 0, y: 10 }, null, { x: 20, y: 30 }], false)).toBeNull()

    const collapsed = collapseLineRunsToBaseline(runs!, 200)
    expect(lineRunsNearlyEqual(collapsed, runs!)).toBe(false)
    const mid = interpolateLineRuns(collapsed, runs!, 0.5, 'linear')
    expect(mid.runs).toEqual([
      [
        { x: 0, y: 150 },
        { x: 10, y: 140 },
      ],
      [
        { x: 30, y: 130 },
        { x: 40, y: 120 },
      ],
    ])
    expect(mid.path.match(/M/g)).toHaveLength(2)

    const twoRuns = [
      [
        { x: 0, y: 10 },
        { x: 10, y: 10 },
      ],
      [
        { x: 30, y: 20 },
        { x: 40, y: 20 },
      ],
    ]
    const threeRuns = [
      [
        { x: 0, y: 10 },
        { x: 10, y: 10 },
      ],
      [
        { x: 15, y: 15 },
        { x: 20, y: 15 },
        { x: 25, y: 15 },
        { x: 30, y: 15 },
      ],
      [
        { x: 35, y: 20 },
        { x: 40, y: 20 },
      ],
    ]
    const startFrame = interpolateLineRuns(twoRuns, threeRuns, 0, 'linear')
    expect(startFrame.runs[1]?.map((p) => p.x)).toEqual([15, 20, 25, 30])
  })
})
