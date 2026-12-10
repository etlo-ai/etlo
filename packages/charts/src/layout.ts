export interface PlotRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface PlotMarginsPx {
  readonly top: number
  readonly right: number
  readonly bottom: number
  readonly left: number
}

export interface CategoryTick {
  readonly index: number
  readonly label: string
  readonly centerPx: number
}

export interface SelectCategoryTicksOptions {
  readonly labels: readonly string[]
  readonly plotStartPx: number
  readonly plotSpanPx: number
  readonly banded: boolean
  readonly minGapPx: number
  readonly fontSizePx: number
  readonly leftOverflowPx?: number | undefined
  readonly rightOverflowPx?: number | undefined
  readonly measureWidthPx?: (text: string, fontSizePx: number) => number
}

export interface NumericTick {
  readonly value: number
  readonly label: string
  readonly centerPx: number
}

export interface SelectNumericTicksOptions {
  readonly values: readonly number[]
  readonly labels: readonly string[]
  readonly coordOf: (value: number) => number
  readonly plotStartPx: number
  readonly plotSpanPx: number
  readonly minGapPx: number
  readonly fontSizePx: number
  readonly axis: 'horizontal' | 'vertical'
  readonly leftOverflowPx?: number | undefined
  readonly rightOverflowPx?: number | undefined
  readonly measureWidthPx?: (text: string, fontSizePx: number) => number
}

const CHAR_WIDTH_EM = 0.62
const LEFT_GUTTER_OVERFLOW_PX = 6

export function estimateTextWidthPx(text: string, fontSizePx: number): number {
  return text.length * fontSizePx * CHAR_WIDTH_EM
}

export function computePlotRect(widthPx: number, heightPx: number, margins: PlotMarginsPx): PlotRect {
  return {
    x: margins.left,
    y: margins.top,
    width: Math.max(0, widthPx - margins.left - margins.right),
    height: Math.max(0, heightPx - margins.top - margins.bottom),
  }
}

function tickCenterPx(
  index: number,
  count: number,
  plotStartPx: number,
  plotSpanPx: number,
  banded: boolean,
): number {
  if (count <= 0) return plotStartPx
  if (banded) return plotStartPx + ((index + 0.5) * plotSpanPx) / count
  if (count === 1) return plotStartPx + plotSpanPx / 2
  return plotStartPx + (index / (count - 1)) * plotSpanPx
}

interface MeasuredSpan {
  readonly centerPx: number
  readonly leftEdgePx: number
  readonly rightEdgePx: number
}

interface MeasuredTick extends CategoryTick, MeasuredSpan {}

interface MeasuredNumericTick extends NumericTick, MeasuredSpan {}

function pullInsideLeft<T extends MeasuredSpan>(item: T, plotStartPx: number, plotEndPx: number): T {
  const overflow = plotStartPx - item.leftEdgePx
  if (overflow <= 0) return item
  const width = item.rightEdgePx - item.leftEdgePx
  const maxShift = Math.max(0, plotEndPx - item.rightEdgePx)
  const shift = Math.min(overflow, maxShift)
  const centerPx = item.centerPx + shift
  return {
    ...item,
    centerPx,
    leftEdgePx: centerPx - width / 2,
    rightEdgePx: centerPx + width / 2,
  }
}

function pullInsideRight<T extends MeasuredSpan>(item: T, plotStartPx: number, plotEndPx: number): T {
  const overflow = item.rightEdgePx - plotEndPx
  if (overflow <= 0) return item
  const width = item.rightEdgePx - item.leftEdgePx
  const maxShift = Math.max(0, item.leftEdgePx - plotStartPx)
  const shift = Math.min(overflow, maxShift)
  const centerPx = item.centerPx - shift
  return {
    ...item,
    centerPx,
    leftEdgePx: centerPx - width / 2,
    rightEdgePx: centerPx + width / 2,
  }
}

function measureAllTicks(options: SelectCategoryTicksOptions): MeasuredTick[] {
  const { labels, plotStartPx, plotSpanPx, banded, fontSizePx } = options
  const count = labels.length
  const measure = options.measureWidthPx ?? estimateTextWidthPx
  const plotEndPx = plotStartPx + plotSpanPx
  const leftBoundPx = plotStartPx - Math.max(0, options.leftOverflowPx ?? 0)
  const rightBoundPx = plotEndPx + Math.max(0, options.rightOverflowPx ?? 0)
  const measured: MeasuredTick[] = []
  for (let index = 0; index < count; index += 1) {
    const label = labels[index] ?? ''
    const centerPx = tickCenterPx(index, count, plotStartPx, plotSpanPx, banded)
    const halfWidthPx = measure(label, fontSizePx) / 2
    const raw: MeasuredTick = {
      index,
      label,
      centerPx,
      leftEdgePx: centerPx - halfWidthPx,
      rightEdgePx: centerPx + halfWidthPx,
    }
    const adjusted =
      index === 0
        ? pullInsideLeft(raw, leftBoundPx, rightBoundPx)
        : index === count - 1
          ? pullInsideRight(raw, leftBoundPx, rightBoundPx)
          : raw
    measured.push(adjusted)
  }
  return measured
}

function allTicksFit(measured: readonly MeasuredSpan[], minGapPx: number): boolean {
  for (let i = 1; i < measured.length; i += 1) {
    const prev = measured[i - 1]
    const curr = measured[i]
    if (prev && curr && curr.leftEdgePx < prev.rightEdgePx + minGapPx) return false
  }
  return true
}

function cullRightToLeft<T extends MeasuredSpan>(
  measured: readonly T[],
  plotStartPx: number,
  plotEndPx: number,
  minGapPx: number,
): T[] {
  const minLeftPx = plotStartPx - LEFT_GUTTER_OVERFLOW_PX
  const maxRightPx = plotEndPx + LEFT_GUTTER_OVERFLOW_PX
  const picked: T[] = []
  let prevLeftEdgePx = Number.POSITIVE_INFINITY
  for (let i = measured.length - 1; i >= 0; i -= 1) {
    const item = measured[i]
    if (!item) continue
    if (item.leftEdgePx < minLeftPx || item.rightEdgePx > maxRightPx) continue
    if (picked.length > 0 && item.rightEdgePx + minGapPx > prevLeftEdgePx) continue
    picked.push(item)
    prevLeftEdgePx = item.leftEdgePx
  }
  if (picked.length === 0 && measured.length > 0) {
    const last = measured[measured.length - 1]
    if (last) picked.push(last)
  }
  picked.reverse()
  return picked
}

function cullLeftToRight<T extends MeasuredSpan>(
  measured: readonly T[],
  plotStartPx: number,
  plotEndPx: number,
  minGapPx: number,
): T[] {
  const minLeftPx = plotStartPx - LEFT_GUTTER_OVERFLOW_PX
  const maxRightPx = plotEndPx + LEFT_GUTTER_OVERFLOW_PX
  const picked: T[] = []
  let prevRightEdgePx = Number.NEGATIVE_INFINITY
  for (let i = 0; i < measured.length; i += 1) {
    const item = measured[i]
    if (!item) continue
    if (picked.length > 0 && (item.leftEdgePx < minLeftPx || item.rightEdgePx > maxRightPx)) continue
    if (picked.length > 0 && item.leftEdgePx < prevRightEdgePx + minGapPx) continue
    picked.push(item)
    prevRightEdgePx = item.rightEdgePx
  }
  return picked
}

export function selectCategoryTicks(options: SelectCategoryTicksOptions): readonly CategoryTick[] {
  const { labels, plotStartPx, plotSpanPx, minGapPx } = options
  if (labels.length === 0 || plotSpanPx <= 0) return []
  const measured = measureAllTicks(options)
  const leftBoundPx = plotStartPx - Math.max(0, options.leftOverflowPx ?? 0)
  const rightBoundPx = plotStartPx + plotSpanPx + Math.max(0, options.rightOverflowPx ?? 0)
  const chosen = allTicksFit(measured, minGapPx)
    ? measured
    : cullRightToLeft(measured, leftBoundPx, rightBoundPx, minGapPx)
  return chosen.map(({ index, label, centerPx }) => ({ index, label, centerPx }))
}

function measureHorizontalNumericTicks(options: SelectNumericTicksOptions): MeasuredNumericTick[] {
  const { values, labels, coordOf, plotStartPx, plotSpanPx, fontSizePx } = options
  const measure = options.measureWidthPx ?? estimateTextWidthPx
  const leftBoundPx = plotStartPx - Math.max(0, options.leftOverflowPx ?? 0)
  const rightBoundPx = plotStartPx + plotSpanPx + Math.max(0, options.rightOverflowPx ?? 0)
  const out: MeasuredNumericTick[] = []
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i]
    if (value === undefined) continue
    const centerPx = coordOf(value)
    if (!Number.isFinite(centerPx)) continue
    const label = labels[i] ?? ''
    const halfWidthPx = measure(label, fontSizePx) / 2
    const raw: MeasuredNumericTick = {
      value,
      label,
      centerPx,
      leftEdgePx: centerPx - halfWidthPx,
      rightEdgePx: centerPx + halfWidthPx,
    }
    const pulled =
      i === 0
        ? pullInsideLeft(raw, leftBoundPx, rightBoundPx)
        : i === values.length - 1
          ? pullInsideRight(raw, leftBoundPx, rightBoundPx)
          : raw
    out.push(pulled)
  }
  return out
}

function collectVerticalTicks(options: SelectNumericTicksOptions): NumericTick[] {
  const { values, labels, coordOf } = options
  const all: NumericTick[] = []
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i]
    if (value === undefined) continue
    const centerPx = coordOf(value)
    if (Number.isFinite(centerPx)) all.push({ value, label: labels[i] ?? '', centerPx })
  }
  return all
}

function fitsBetween(
  coord: number,
  prevCoord: number | undefined,
  endCoord: number,
  minSpacing: number,
): boolean {
  if (prevCoord !== undefined && Math.abs(coord - prevCoord) < minSpacing) return false
  return prevCoord === undefined || Math.abs(endCoord - coord) >= minSpacing
}

function selectVerticalNumericTicks(options: SelectNumericTicksOptions): NumericTick[] {
  const minSpacing = options.fontSizePx + options.minGapPx
  const all = collectVerticalTicks(options)
  if (all.length <= 2) return all
  const last = all[all.length - 1]
  if (!last) return all
  const picked: NumericTick[] = []
  let lastCoord: number | undefined
  for (let i = 0; i < all.length - 1; i += 1) {
    const item = all[i]
    if (!item || !fitsBetween(item.centerPx, lastCoord, last.centerPx, minSpacing)) continue
    picked.push(item)
    lastCoord = item.centerPx
  }
  if (lastCoord === undefined || Math.abs(last.centerPx - lastCoord) >= minSpacing) picked.push(last)
  return picked
}

export function selectNumericTicks(options: SelectNumericTicksOptions): readonly NumericTick[] {
  if (options.values.length === 0 || options.plotSpanPx <= 0) return []
  if (options.axis === 'vertical') return selectVerticalNumericTicks(options)
  const measured = measureHorizontalNumericTicks(options)
  const leftBoundPx = options.plotStartPx - Math.max(0, options.leftOverflowPx ?? 0)
  const rightBoundPx = options.plotStartPx + options.plotSpanPx + Math.max(0, options.rightOverflowPx ?? 0)
  const chosen = allTicksFit(measured, options.minGapPx)
    ? measured
    : cullLeftToRight(measured, leftBoundPx, rightBoundPx, options.minGapPx)
  return chosen.map(({ value, label, centerPx }) => ({ value, label, centerPx }))
}
