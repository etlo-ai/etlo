import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import {
  areaPath,
  computePlotRect,
  createCategoryScale,
  createLinearScale,
  estimateTextWidthPx,
  hitTestCategory,
  hitTestPie,
  hitTestScatter,
  horizontalBarPaths,
  niceTicks,
  pieSectors,
  scatterPath,
  selectCategoryTicks,
  selectNumericTicks,
} from './index'

describe('scales & niceTicks', () => {
  test('property: unbounded niceTicks always cover [min, max] with finite strictly increasing ticks', () => {
    fc.assert(
      fc.property(
        fc.double({ min: -1e7, max: 1e7, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: -1e7, max: 1e7, noNaN: true, noDefaultInfinity: true }),
        fc.integer({ min: 2, max: 10 }),
        (a, b, count) => {
          const lo = Math.min(a, b)
          const hi = Math.max(a, b)
          const { domain, ticks } = niceTicks(lo, hi, count)
          expect(domain[0]).toBeLessThanOrEqual(lo + 1e-6)
          expect(domain[1]).toBeGreaterThanOrEqual(hi - 1e-6)
          expect(domain[1]).toBeGreaterThan(domain[0])
          expect(ticks.length).toBeGreaterThanOrEqual(2)
          for (let i = 1; i < ticks.length; i += 1) {
            const curr = ticks[i]
            const prev = ticks[i - 1]
            expect(curr).toBeDefined()
            expect(prev).toBeDefined()
            if (curr !== undefined && prev !== undefined) expect(curr).toBeGreaterThan(prev)
          }
        },
      ),
      { numRuns: 200 },
    )
  })

  test('matches Recharts adaptive ticks, fixed bounds, mixed sign, and single-value centering', () => {
    expect(niceTicks(0, 13, 5, [0, 'auto']).ticks).toEqual([0, 4, 8, 12, 16])
    expect(niceTicks(0, 5, 5, [0, 'auto']).ticks).toEqual([0, 2, 4, 6, 8])
    expect(niceTicks(0, 4200, 5, [0, 'auto']).ticks).toEqual([0, 1500, 3000, 4500, 6000])
    expect(niceTicks(-55, 478, 5).ticks).toEqual([-200, 0, 200, 400, 600])
    expect(niceTicks(-30, 70, 5).ticks).toEqual([-30, 0, 30, 60, 90])
    expect(niceTicks(0, 0, 5).ticks).toEqual([0, 1, 2, 3, 4])
    expect(niceTicks(5, 5, 5).ticks).toEqual([3, 4, 5, 6, 7])
    expect(niceTicks(5, 5, 5, [0, 'auto']).ticks).toEqual([0, 2, 4, 6, 8])
    expect(niceTicks(0, 110, 5, [0, 110]).ticks).toEqual([0, 30, 60, 90, 110])
    expect(niceTicks(0, 100, 5, [10, 95]).ticks).toEqual([10, 35, 60, 85, 95])
    expect(niceTicks(1e12, 1e12 + 2, 5).ticks.length).toBeGreaterThanOrEqual(2)
    expect(niceTicks(9999999.999999976, 9999999.999999978, 2).ticks).toEqual([9999999, 10000000])
    expect(niceTicks(-9999999.999999978, -9999999.999999976, 2).ticks).toEqual([-10000000, -9999999])
  })

  test('respects explicit fixed domain bounds without expanding them', () => {
    const { domain, ticks } = niceTicks(-100, 500, 5, [10, 90])
    expect(domain).toEqual([10, 90])
    expect(ticks[0]).toBe(10)
    expect(ticks[ticks.length - 1]).toBe(90)
    for (const tick of ticks) {
      expect(tick).toBeGreaterThanOrEqual(10)
      expect(tick).toBeLessThanOrEqual(90)
    }
  })

  test('handles all-zero and single non-zero value gracefully', () => {
    const zero = niceTicks(0, 0, 5)
    expect(zero.domain).toEqual([0, 4])
    const singleCentered = niceTicks(42, 42, 5)
    expect(singleCentered.domain).toEqual([40, 44])
    const singleZeroAnchored = niceTicks(42, 42, 5, [0, 'auto'])
    expect(singleZeroAnchored.domain[0]).toBe(0)
    expect(singleZeroAnchored.domain[1]).toBeGreaterThan(42)
  })

  test('property: createLinearScale map/invert roundtrips cleanly', () => {
    fc.assert(
      fc.property(
        fc.double({ min: -1e5, max: 1e5, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 1, max: 1e5, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
        (lo, span, t) => {
          const hi = lo + span
          const scale = createLinearScale({
            dataMin: lo,
            dataMax: hi,
            rangeStartPx: 300,
            rangeEndPx: 20,
          })
          const value = lo + span * t
          const mapped = scale.map(value)
          expect(Number.isFinite(mapped)).toBe(true)
          expect(mapped).toBeGreaterThanOrEqual(20 - 1e-6)
          expect(mapped).toBeLessThanOrEqual(300 + 1e-6)
          expect(scale.invert(mapped)).toBeCloseTo(value, 4)
        },
      ),
      { numRuns: 150 },
    )
  })

  test('createCategoryScale maps and hit-tests banded and point modes', () => {
    const banded = createCategoryScale({ count: 4, rangeStartPx: 10, rangeEndPx: 210, banded: true })
    expect(banded.bandWidthPx).toBe(50)
    expect(banded.xOf(0)).toBe(35)
    expect(banded.xOf(3)).toBe(185)
    expect(banded.indexAt(35)).toBe(0)
    expect(banded.indexAt(185)).toBe(3)
    expect(banded.indexAt(5)).toBeNull()

    const point = createCategoryScale({ count: 3, rangeStartPx: 0, rangeEndPx: 100, banded: false })
    expect(point.xOf(0)).toBe(0)
    expect(point.xOf(1)).toBe(50)
    expect(point.xOf(2)).toBe(100)
    expect(point.indexAt(48)).toBe(1)
  })
})

describe('layout & tick selection', () => {
  test('property: selectCategoryTicks preserves minGapPx clearance between adjacent ticks', () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ minLength: 1, maxLength: 12 }), { minLength: 1, maxLength: 120 }),
        fc.integer({ min: 60, max: 1200 }),
        fc.integer({ min: 4, max: 40 }),
        fc.boolean(),
        (labels, plotSpanPx, minGapPx, banded) => {
          const ticks = selectCategoryTicks({
            labels,
            plotStartPx: 40,
            plotSpanPx,
            banded,
            minGapPx,
            fontSizePx: 11,
          })
          expect(ticks.length).toBeGreaterThanOrEqual(1)
          for (let i = 1; i < ticks.length; i += 1) {
            const prev = ticks[i - 1]
            const curr = ticks[i]
            if (!prev || !curr) continue
            const prevRight = prev.centerPx + estimateTextWidthPx(prev.label, 11) / 2
            const currLeft = curr.centerPx - estimateTextWidthPx(curr.label, 11) / 2
            expect(currLeft).toBeGreaterThanOrEqual(prevRight + minGapPx - 1e-6)
          }
        },
      ),
      { numRuns: 150 },
    )
  })

  test('selectNumericTicks culls overlapping horizontal ticks and pulls the last tick inside plot', () => {
    const ticks = selectNumericTicks({
      values: [0, 750_000, 1_500_000, 2_250_000, 3_000_000],
      labels: ['$0', '$750K', '$1.5M', '$2.25M', '$3M'],
      coordOf: (v) => 40 + (v / 3_000_000) * 130,
      plotStartPx: 40,
      plotSpanPx: 130,
      minGapPx: 5,
      fontSizePx: 12,
      axis: 'horizontal',
    })
    expect(ticks.length).toBeLessThan(5)
    expect(ticks[0]?.label).toBe('$0')
    const last = ticks[ticks.length - 1]
    expect(last?.label).toBe('$3M')
    if (last) {
      expect(last.centerPx + estimateTextWidthPx(last.label, 12) / 2).toBeLessThanOrEqual(170.1)
    }
  })

  test('computePlotRect clamps negative dimensions to zero', () => {
    expect(computePlotRect(40, 20, { top: 15, right: 30, bottom: 15, left: 30 })).toEqual({
      x: 30,
      y: 15,
      width: 0,
      height: 0,
    })
  })
})

describe('geometry & hit-testing', () => {
  test('areaPath produces linear, smooth, and step curves and splits null gaps unless connectNulls is set', () => {
    const top = [{ x: 0, y: 10 }, { x: 20, y: 5 }, null, { x: 60, y: 15 }, { x: 80, y: 20 }]
    const base = [{ x: 0, y: 50 }, { x: 20, y: 50 }, null, { x: 60, y: 50 }, { x: 80, y: 50 }]

    const split = areaPath({ topPoints: top, basePoints: base, curve: 'linear', connectNulls: false })
    expect(split.strokePath.match(/M/g)?.length).toBe(2)
    expect(split.fillPath.match(/Z/g)?.length).toBe(2)
    expect(split.strokePath).toContain('L')
    expect(split.strokePath).not.toContain('C')

    const connected = areaPath({ topPoints: top, basePoints: base, curve: 'smooth', connectNulls: true })
    expect(connected.strokePath.match(/M/g)?.length).toBe(1)
    expect(connected.strokePath).toContain('C')

    const stepped = areaPath({ topPoints: top, basePoints: base, curve: 'step', connectNulls: true })
    expect(stepped.strokePath).toBe('M0,10L10,10L10,5L40,5L40,15L70,15L70,20L80,20')
    expect(stepped.fillPath).toContain('L70,50L70,50')
    const stackedTop = [
      { x: 0, y: 150 },
      { x: 100, y: 50 },
      { x: 200, y: 100 },
    ]
    const stackedBase = [
      { x: 0, y: 200 },
      { x: 100, y: 100 },
      { x: 200, y: 150 },
    ]
    const stacked = areaPath({
      topPoints: stackedTop,
      basePoints: stackedBase,
      curve: 'step',
      connectNulls: true,
    })
    expect(stacked.fillPath).toContain('L150,150L150,100L50,100L50,200L0,200Z')
  })

  test('horizontalBarPaths emits a single combined SVG path with outer caps on positive and negative bars', () => {
    const plot = { x: 100, y: 0, width: 200, height: 60 }
    const out = horizontalBarPaths({
      rows: 2,
      spans: [
        [0, 50],
        [0, -40],
      ],
      rowHeightPx: 30,
      plot,
      xOf: (v) => plot.x + ((v + 100) / 200) * plot.width,
      laneOffsetPx: 3,
      laneHeightPx: 24,
      endRadiusPx: 4,
      roundEnd: () => true,
    })
    expect(out.boxes.length).toBe(2)
    expect(out.boxes[0]?.y).toBe(3)
    expect(out.boxes[0]?.height).toBe(24)
    expect(out.boxes[1]?.y).toBe(33)
    expect(out.path).toContain('a4,4 0 0 1 4,4')
    expect(out.path).toContain('a4,4 0 0 1 -4,-4')
    expect(out.path).not.toContain('NaN')
  })

  test('scatterPath packs all points into a single arc path and hitTestScatter finds nearest point', () => {
    const pts = [
      { cx: 20, cy: 30, radiusPx: 4 },
      { cx: 100, cy: 80, radiusPx: 6 },
    ]
    const d = scatterPath(pts)
    expect(d.match(/M/g)?.length).toBe(2)
    expect(d).not.toContain('NaN')
    expect(hitTestScatter(23, 31, pts)).toBe(0)
    expect(hitTestScatter(98, 84, pts)).toBe(1)
    expect(hitTestScatter(200, 200, pts)).toBeNull()
  })

  test('pieSectors handles multi-slice donuts, single 100% slices, and pointer hit-testing', () => {
    const sectors = pieSectors({
      values: [25, 50, 25],
      cx: 100,
      cy: 100,
      innerRadiusPx: 40,
      outerRadiusPx: 80,
    })
    expect(sectors.length).toBe(3)
    expect(sectors[0]?.startAngleDeg).toBe(90)
    expect(sectors[0]?.endAngleDeg).toBe(0)
    expect(sectors[1]?.endAngleDeg).toBe(-180)
    expect(sectors[2]?.endAngleDeg).toBe(-270)

    for (const s of sectors) {
      const rad = (-s.midAngleDeg * Math.PI) / 180
      const x = 100 + 60 * Math.cos(rad)
      const y = 100 + 60 * Math.sin(rad)
      expect(hitTestPie(x, y, 100, 100, 40, 80, sectors)).toBe(s.index)
    }
    expect(hitTestPie(100, 100, 100, 100, 40, 80, sectors)).toBeNull()
    expect(hitTestPie(195, 100, 100, 100, 40, 80, sectors)).toBeNull()

    const single = pieSectors({ values: [100], cx: 100, cy: 100, innerRadiusPx: 40, outerRadiusPx: 80 })
    expect(single.length).toBe(1)
    expect(single[0]?.path).toContain('a80,80')
    expect(single[0]?.path).toContain('a40,40')
  })

  test('hitTestCategory clamps within plot bounds and returns null outside', () => {
    expect(hitTestCategory(0, 10, 100, 5, true)).toBeNull()
    expect(hitTestCategory(115, 10, 100, 5, true)).toBeNull()
    expect(hitTestCategory(15, 10, 100, 5, true)).toBe(0)
    expect(hitTestCategory(105, 10, 100, 5, true)).toBe(4)
  })

  test('handles extreme tick scales, margin tick overflow, and ranged area stroke baselines', () => {
    const large = niceTicks(1e15, 1e15 + 50, 5)
    expect(large.domain[0]).toBeLessThanOrEqual(1e15)
    expect(large.domain[1]).toBeGreaterThanOrEqual(1e15 + 50)
    const huge = niceTicks(1.1e308, 1.2e308, 5)
    expect(huge.ticks.every((t) => Number.isFinite(t))).toBe(true)

    const narrowZero = selectNumericTicks({
      values: [0, 25000, 50000, 75000, 100000],
      labels: ['$0', '$25000', '$50000', '$75000', '$100000'],
      coordOf: (v) => 10 + (v / 100000) * 57,
      plotStartPx: 10,
      plotSpanPx: 57,
      minGapPx: 6,
      fontSizePx: 11,
      axis: 'horizontal',
    })
    expect(narrowZero[0]?.label).toBe('$0')

    const verticalEnd = selectNumericTicks({
      values: [0, 30, 60, 90, 110],
      labels: ['$0', '$30', '$60', '$90', '$110'],
      coordOf: (v) => 95 - (v / 110) * 85,
      plotStartPx: 10,
      plotSpanPx: 85,
      minGapPx: 6,
      fontSizePx: 11,
      axis: 'vertical',
    })
    expect(verticalEnd[verticalEnd.length - 1]?.label).toBe('$110')

    const catNarrow = selectCategoryTicks({
      labels: ['Oct', 'September in the greater Northern region'],
      plotStartPx: 10,
      plotSpanPx: 80,
      banded: false,
      minGapPx: 6,
      fontSizePx: 11,
    })
    expect(catNarrow.map((t) => t.label)).toEqual(['Oct'])

    const dailyLabels = Array.from({ length: 65 }, (_, i) => (i === 64 ? 'Dec 9' : `Oct ${i % 30}`))
    const withRightMargin = selectCategoryTicks({
      labels: dailyLabels,
      plotStartPx: 50,
      plotSpanPx: 360,
      banded: false,
      minGapPx: 24,
      fontSizePx: 12,
      rightOverflowPx: 20,
    })
    expect(withRightMargin[withRightMargin.length - 1]?.centerPx).toBe(410)
    const steps = withRightMargin.slice(1).map((tick, i) => tick.index - (withRightMargin[i]?.index ?? 0))
    expect(Math.max(...steps) - Math.min(...steps)).toBeLessThanOrEqual(2)

    const weeklyLabels = [
      'Sep 7',
      'Sep 14',
      'Sep 21',
      'Sep 28',
      'Oct 5',
      'Oct 12',
      'Oct 19',
      'Oct 26',
      'Nov 2',
      'Nov 9',
      'Nov 16',
      'Nov 23',
      'Nov 30',
    ]
    const withLeftMargin = selectCategoryTicks({
      labels: weeklyLabels,
      plotStartPx: 56,
      plotSpanPx: 900,
      banded: false,
      minGapPx: 24,
      fontSizePx: 12,
      leftOverflowPx: 52,
      rightOverflowPx: 20,
    })
    expect(withLeftMargin.map((t) => t.label)).toEqual(weeklyLabels)
    expect(withLeftMargin[0]?.centerPx).toBe(56)

    const ranged = areaPath({
      topPoints: [
        { x: 0, y: 10 },
        { x: 100, y: 20 },
      ],
      basePoints: [
        { x: 0, y: 40 },
        { x: 100, y: 50 },
      ],
      curve: 'linear',
      connectNulls: true,
      strokeBase: true,
    })
    expect(ranged.strokePath.match(/M/g)?.length).toBe(2)
  })
})
