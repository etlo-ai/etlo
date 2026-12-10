import type { AxisSide, Series } from './chart-series'
import type { Stacking } from './dense-bars'

function cellBounds(value: unknown): readonly [number, number] | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return [value, value]
  if (Array.isArray(value) && value.length === 2) {
    const lo = Number(value[0])
    const hi = Number(value[1])
    if (Number.isFinite(lo) && Number.isFinite(hi)) return [Math.min(lo, hi), Math.max(lo, hi)]
  }
  return undefined
}

function stackedRowBounds(
  row: Record<string, unknown>,
  keys: readonly string[],
): { min: number; max: number } {
  let acc = 0
  let min = 0
  let max = 0
  for (const key of keys) {
    const raw = row[key]
    const bounds = cellBounds(raw)
    if (!bounds) continue
    if (Array.isArray(raw)) {
      if (bounds[0] < min) min = bounds[0]
      if (bounds[1] > max) max = bounds[1]
    } else {
      acc += bounds[0]
      if (acc < min) min = acc
      if (acc > max) max = acc
    }
  }
  return { min, max }
}

function scanRowExtent(
  rows: readonly Record<string, unknown>[],
  stackedKeys: readonly string[],
  plainKeys: readonly string[],
): { min: number; max: number } {
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  for (const row of rows) {
    if (stackedKeys.length > 0) {
      const bounds = stackedRowBounds(row, stackedKeys)
      if (bounds.min < min) min = bounds.min
      if (bounds.max > max) max = bounds.max
    }
    for (const key of plainKeys) {
      const bounds = cellBounds(row[key])
      if (!bounds) continue
      if (bounds[0] < min) min = bounds[0]
      if (bounds[1] > max) max = bounds[1]
    }
  }
  return { min, max }
}

function clampExtent(min: number, max: number, anchorZero: boolean): { min: number; max: number } {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: 0, max: 1 }
  return {
    min: anchorZero && min > 0 ? 0 : min,
    max: anchorZero && max < 0 ? 0 : max,
  }
}

export function computeAxisExtent(
  rows: readonly Record<string, unknown>[],
  series: readonly Series[],
  side: AxisSide,
  stacking: Stacking,
  extraKeys: readonly string[],
  anchorZero: boolean,
): { min: number; max: number } {
  const onAxis = series.filter((s) => s.axis === side)
  const stackedMarks = stacking !== 'none' ? onAxis.filter((s) => s.mark === 'bar' || s.mark === 'area') : []
  if (stacking === 'percent' && stackedMarks.length > 0 && extraKeys.length === 0) {
    return { min: 0, max: 1 }
  }
  const stackedKeys = stackedMarks.map((s) => s.key)
  const plainKeys = [...onAxis.filter((s) => !stackedMarks.includes(s)).map((s) => s.key), ...extraKeys]
  const scanned = scanRowExtent(rows, stackedKeys, plainKeys)
  return clampExtent(scanned.min, scanned.max, anchorZero)
}

export function findCategoryX(
  value: string | number,
  rawXKeys: readonly string[],
  xLabels: readonly string[],
  xOf: (index: number) => number,
): number | undefined {
  const key = String(value)
  const idx = rawXKeys.indexOf(key)
  if (idx >= 0) return xOf(idx)
  const labelIdx = xLabels.indexOf(key)
  return labelIdx >= 0 ? xOf(labelIdx) : undefined
}
