import { expect, test } from 'bun:test'
import {
  BAR_CHART_MIN_PX,
  BAR_ROW_MIN_PX,
  BAR_ROW_PX,
  barFit,
  fitText,
  labelAxisWidth,
  LABEL_AXIS_MAX,
  LABEL_SHARE,
  LEGEND_LINE_PX,
  LEGEND_PADDING_PX,
  legendHeight,
  textWidth,
} from './text-fit'

const AMOUNT = '$31,412,630'
const GEIST_SEMIBOLD_30PX_AMOUNT_PX = 175
const LABEL = 'closed_lost'
const GEIST_12PX_LABEL_PX = 63

test('a long amount is estimated wider than its compact form, and both scale with the font size', () => {
  expect(textWidth('$31,412,630', 30)).toBeGreaterThan(textWidth('$31.4M', 30))
  expect(textWidth('$31,412,630', 30)).toBeCloseTo(textWidth('$31,412,630', 15) * 2)
})

test('the estimate errs wide of what the app font draws, so a fitted number never clips', () => {
  expect(textWidth(AMOUNT, 30)).toBeGreaterThanOrEqual(GEIST_SEMIBOLD_30PX_AMOUNT_PX)
  expect(textWidth(AMOUNT, 30)).toBeLessThan(190)
  expect(textWidth(LABEL, 12)).toBeGreaterThanOrEqual(GEIST_12PX_LABEL_PX)
  expect(textWidth(LABEL, 12)).toBeLessThan(72)
})

test('text that fits is left alone', () => {
  expect(fitText('proposal', 100, 12)).toBe('proposal')
})

test('text that does not fit loses its end to an ellipsis and then fits', () => {
  const fitted = fitText('news.ycombinator.com', 60, 12)
  expect(fitted.endsWith('…')).toBe(true)
  expect('news.ycombinator.com'.startsWith(fitted.slice(0, -1))).toBe(true)
  expect(textWidth(fitted, 12)).toBeLessThanOrEqual(60)
})

test('no room at all leaves the ellipsis alone', () => {
  expect(fitText('appointment', 4, 12)).toBe('…')
})

test('short labels get an axis as wide as the longest of them', () => {
  const width = labelAxisWidth(600, ['appointment', 'qualified', 'closed_lost'])
  expect(width).toBeGreaterThan(textWidth('appointment', 12))
  expect(width).toBeLessThan(120)
})

test('on a narrow chart the labels take at most their share and the bars keep the rest', () => {
  expect(labelAxisWidth(160, ['Katherine Johnson', 'Tim Berners-Lee'])).toBe(Math.floor(160 * LABEL_SHARE))
})

test('on a wide chart long labels stop at the cap', () => {
  expect(labelAxisWidth(1200, ['a category label far longer than any axis should be'])).toBe(LABEL_AXIS_MAX)
})

test('a legend that fits one line takes one line', () => {
  expect(legendHeight(600, ['Air temperature', 'Feels like'])).toBe(LEGEND_PADDING_PX + LEGEND_LINE_PX)
})

test('a legend too wide for the chart wraps, a line more each time the items run out of room', () => {
  const cities = ['Reykjavík', 'London', 'New York', 'Sydney', 'Tokyo']
  expect(legendHeight(110, cities)).toBe(LEGEND_PADDING_PX + 5 * LEGEND_LINE_PX)
  expect(legendHeight(200, cities)).toBe(LEGEND_PADDING_PX + 3 * LEGEND_LINE_PX)
})

test('no legend takes no room', () => {
  expect(legendHeight(400, [])).toBe(0)
})

const CARD_TYPES_ROWS = 9
const THIRD_WIDTH_WIDGET_BOX_PX = 247

test('bars that fit at a little under their comfortable height fill the box instead of scrolling a few pixels', () => {
  expect(CARD_TYPES_ROWS * BAR_ROW_PX).toBeGreaterThan(THIRD_WIDTH_WIDGET_BOX_PX)
  expect(barFit({ rows: CARD_TYPES_ROWS, legendPx: 0, boxPx: THIRD_WIDTH_WIDGET_BOX_PX })).toEqual({
    type: 'fill',
  })
})

test('bars that would get shorter than a readable row scroll, by more than a few pixels', () => {
  const rows = 11
  const scroll = barFit({ rows, legendPx: 0, boxPx: THIRD_WIDTH_WIDGET_BOX_PX })
  expect(scroll).toEqual({ type: 'scroll', heightPx: rows * BAR_ROW_PX })
  expect(rows * BAR_ROW_MIN_PX).toBeGreaterThan(THIRD_WIDTH_WIDGET_BOX_PX)
})

test("a legend's lines count towards the bars' height", () => {
  const legendPx = LEGEND_PADDING_PX + 2 * LEGEND_LINE_PX
  expect(barFit({ rows: 9, legendPx, boxPx: THIRD_WIDTH_WIDGET_BOX_PX })).toEqual({
    type: 'scroll',
    heightPx: 9 * BAR_ROW_PX + legendPx,
  })
})

test('a box shorter than the smallest chart scrolls at that smallest height', () => {
  expect(barFit({ rows: 2, legendPx: 0, boxPx: 100 })).toEqual({
    type: 'scroll',
    heightPx: BAR_CHART_MIN_PX,
  })
})

test('a few bars fill the box, and so do bars in a box not yet measured', () => {
  expect(barFit({ rows: 2, legendPx: 0, boxPx: THIRD_WIDTH_WIDGET_BOX_PX })).toEqual({ type: 'fill' })
  expect(barFit({ rows: 40, legendPx: 0, boxPx: 0 })).toEqual({ type: 'fill' })
})

test('before the chart is measured the labels get their old fixed width at most', () => {
  expect(labelAxisWidth(0, ['news.ycombinator.com'])).toBe(120)
  expect(labelAxisWidth(0, ['Won'])).toBeLessThan(120)
})
