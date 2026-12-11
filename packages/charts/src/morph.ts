import { areaPath, curveRunPath, type AreaPaths, type ChartCurve, type PlotPoint } from './geometry'

export const MAX_MORPH_POINTS = 250
const MAX_INTERP_POINTS = MAX_MORPH_POINTS
export const MAX_MORPH_BARS = 120

export interface AreaMorphGeometry {
  readonly top: readonly PlotPoint[]
  readonly base: readonly PlotPoint[]
}

export interface MorphBarBox {
  readonly row: number
  readonly crossStart: number
  readonly crossSize: number
  readonly mainBase: number
  readonly mainEnd: number
}

export function easeOutCubic(t: number): number {
  if (t <= 0) return 0
  if (t >= 1) return 1
  const inv = 1 - t
  return 1 - inv * inv * inv
}

function samplePointAt(points: readonly PlotPoint[], pos: number): PlotPoint {
  const n = points.length
  const lo = Math.min(n - 1, Math.floor(pos))
  const hi = Math.min(n - 1, lo + 1)
  const frac = pos - lo
  const a = points[lo]
  const b = points[hi]
  if (!a || !b) return { x: 0, y: 0 }
  return {
    x: a.x + (b.x - a.x) * frac,
    y: a.y + (b.y - a.y) * frac,
  }
}

export function resamplePoints(points: readonly PlotPoint[], count: number): PlotPoint[] {
  const n = points.length
  const first = points[0]
  const last = points[n - 1]
  if (!first || !last || count <= 0) return []
  if (n === 1 || count === 1) {
    return Array.from({ length: count }, () => ({ x: first.x, y: first.y }))
  }
  if (n === count) return points.map((p) => ({ x: p.x, y: p.y }))
  const out: PlotPoint[] = [{ x: first.x, y: first.y }]
  const scale = (n - 1) / (count - 1)
  for (let i = 1; i < count - 1; i += 1) {
    out.push(samplePointAt(points, i * scale))
  }
  out.push({ x: last.x, y: last.y })
  return out
}

function isMonotonicX(points: readonly PlotPoint[]): boolean {
  for (let i = 1; i < points.length; i += 1) {
    const prev = points[i - 1]
    const curr = points[i]
    if (!prev || !curr || curr.x < prev.x) return false
  }
  return true
}

function findSegmentIndex(points: readonly PlotPoint[], targetX: number): number {
  let lo = 0
  let hi = points.length - 1
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1
    const pm = points[mid]
    if (pm && pm.x <= targetX) lo = mid
    else hi = mid
  }
  return lo
}

function sampleYAtX(points: readonly PlotPoint[], targetX: number): number {
  const first = points[0]
  const last = points[points.length - 1]
  if (!first || !last) return 0
  if (targetX <= first.x) return first.y
  if (targetX >= last.x) return last.y
  const lo = findSegmentIndex(points, targetX)
  const a = points[lo]
  const b = points[lo + 1]
  if (!a || !b) return first.y
  const dx = b.x - a.x
  return dx > 0 ? a.y + ((b.y - a.y) * (targetX - a.x)) / dx : a.y
}

function alignPointsToTargetX(from: readonly PlotPoint[], to: readonly PlotPoint[]): PlotPoint[] {
  return to.map((pt) => ({ x: pt.x, y: sampleYAtX(from, pt.x) }))
}

function lerpPairs(a: readonly PlotPoint[], b: readonly PlotPoint[], t: number): PlotPoint[] {
  const out: PlotPoint[] = []
  for (let i = 0; i < a.length; i += 1) {
    const pa = a[i]
    const pb = b[i]
    if (!pa || !pb) continue
    out.push({
      x: pa.x + (pb.x - pa.x) * t,
      y: pa.y + (pb.y - pa.y) * t,
    })
  }
  return out
}

export function interpolatePoints(
  from: readonly PlotPoint[],
  to: readonly PlotPoint[],
  t: number,
): PlotPoint[] {
  if (to.length === 0) return []
  if (from.length === 0 || t >= 1) return to.map((p) => ({ x: p.x, y: p.y }))
  if (from.length !== to.length && isMonotonicX(from) && isMonotonicX(to)) {
    const aligned = alignPointsToTargetX(from, to)
    if (t <= 0) return aligned
    return lerpPairs(aligned, to, t)
  }
  if (t <= 0) return from.map((p) => ({ x: p.x, y: p.y }))
  const count = Math.min(MAX_INTERP_POINTS, Math.max(from.length, to.length))
  return lerpPairs(resamplePoints(from, count), resamplePoints(to, count), t)
}

export function pointsNearlyEqual(a: readonly PlotPoint[], b: readonly PlotPoint[], epsilon = 0.05): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const pa = a[i]
    const pb = b[i]
    if (!pa || !pb) return false
    if (Math.abs(pa.x - pb.x) > epsilon || Math.abs(pa.y - pb.y) > epsilon) return false
  }
  return true
}

export function areaGeometryNearlyEqual(a: AreaMorphGeometry, b: AreaMorphGeometry): boolean {
  return pointsNearlyEqual(a.top, b.top) && pointsNearlyEqual(a.base, b.base)
}

function hasInternalNulls(points: readonly (PlotPoint | null)[]): boolean {
  let seenPoint = false
  let seenGapAfterPoint = false
  for (const pt of points) {
    if (pt !== null) {
      if (seenGapAfterPoint) return true
      seenPoint = true
    } else if (seenPoint) {
      seenGapAfterPoint = true
    }
  }
  return false
}

export function compactLinePoints(
  points: readonly (PlotPoint | null)[],
  connectNulls: boolean,
): PlotPoint[] | null {
  if (!connectNulls && hasInternalNulls(points)) return null
  const out: PlotPoint[] = []
  for (const pt of points) {
    if (pt !== null) out.push(pt)
  }
  if (out.length < 2 || out.length > MAX_MORPH_POINTS) return null
  return out
}

function pushCompletedRun(runs: PlotPoint[][], current: PlotPoint[]): number {
  if (current.length < 2) return 0
  runs.push(current)
  return current.length
}

export function compactLineRuns(
  points: readonly (PlotPoint | null)[],
  connectNulls: boolean,
): PlotPoint[][] | null {
  if (connectNulls) {
    const connected = compactLinePoints(points, true)
    return connected ? [connected] : null
  }
  const runs: PlotPoint[][] = []
  let current: PlotPoint[] = []
  let total = 0
  for (const pt of points) {
    if (pt === null) {
      total += pushCompletedRun(runs, current)
      current = []
      continue
    }
    current.push(pt)
  }
  total += pushCompletedRun(runs, current)
  if (runs.length === 0 || total > MAX_MORPH_POINTS) return null
  return runs
}

export function lineRunsNearlyEqual(
  a: readonly (readonly PlotPoint[])[],
  b: readonly (readonly PlotPoint[])[],
  epsilon = 0.05,
): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const ra = a[i]
    const rb = b[i]
    if (!ra || !rb || !pointsNearlyEqual(ra, rb, epsilon)) return false
  }
  return true
}

function hasAreaNullGap(
  topPoints: readonly (PlotPoint | null)[],
  basePoints: readonly (PlotPoint | null)[],
  len: number,
): boolean {
  const paired: (PlotPoint | null)[] = []
  for (let i = 0; i < len; i += 1) {
    const t = topPoints[i] ?? null
    const b = basePoints[i] ?? null
    paired.push(t && b ? t : null)
  }
  return hasInternalNulls(paired)
}

export function compactAreaPoints(
  topPoints: readonly (PlotPoint | null)[],
  basePoints: readonly (PlotPoint | null)[],
  connectNulls: boolean,
): AreaMorphGeometry | null {
  const len = Math.min(topPoints.length, basePoints.length)
  if (!connectNulls && hasAreaNullGap(topPoints, basePoints, len)) return null
  const top: PlotPoint[] = []
  const base: PlotPoint[] = []
  for (let i = 0; i < len; i += 1) {
    const t = topPoints[i]
    const b = basePoints[i]
    if (!t || !b) continue
    top.push(t)
    base.push(b)
  }
  if (top.length < 2 || top.length > MAX_MORPH_POINTS) return null
  return { top, base }
}

export function collapseLineToBaseline(points: readonly PlotPoint[], baselineY: number): PlotPoint[] {
  return points.map((pt) => ({ x: pt.x, y: baselineY }))
}

export function collapseLineRunsToBaseline(
  runs: readonly (readonly PlotPoint[])[],
  baselineY: number,
): PlotPoint[][] {
  return runs.map((run) => collapseLineToBaseline(run, baselineY))
}

export function collapseAreaToBase(geometry: AreaMorphGeometry, baselineY?: number): AreaMorphGeometry {
  if (baselineY !== undefined) {
    return {
      top: geometry.base.map((pt) => ({ x: pt.x, y: baselineY })),
      base: geometry.base.map((pt) => ({ x: pt.x, y: baselineY })),
    }
  }
  return {
    top: geometry.base.map((pt) => ({ x: pt.x, y: pt.y })),
    base: geometry.base.map((pt) => ({ x: pt.x, y: pt.y })),
  }
}

export function interpolateLinePath(
  from: readonly PlotPoint[],
  to: readonly PlotPoint[],
  t: number,
  curve: ChartCurve,
): string {
  return curveRunPath(interpolatePoints(from, to, t), curve, true)
}

function interpolateToRunFromFlat(
  flatFrom: readonly PlotPoint[],
  toRun: readonly PlotPoint[],
  t: number,
): PlotPoint[] {
  if (isMonotonicX(flatFrom) && isMonotonicX(toRun)) {
    const aligned = alignPointsToTargetX(flatFrom, toRun)
    if (t <= 0) return aligned
    if (t >= 1) return toRun.map((p) => ({ x: p.x, y: p.y }))
    return lerpPairs(aligned, toRun, t)
  }
  return interpolatePoints(flatFrom, toRun, t)
}

export function interpolateLineRuns(
  from: readonly (readonly PlotPoint[])[],
  to: readonly (readonly PlotPoint[])[],
  t: number,
  curve: ChartCurve,
): { runs: PlotPoint[][]; path: string } {
  const flatFrom = from.length === to.length ? null : from.flat()
  const runs = to.map((toRun, i) =>
    flatFrom !== null
      ? interpolateToRunFromFlat(flatFrom, toRun, t)
      : interpolatePoints(from[i] ?? [], toRun, t),
  )
  const path = runs.map((run) => curveRunPath(run, curve, true)).join('')
  return { runs, path }
}

export function interpolateAreaGeometry(
  from: AreaMorphGeometry,
  to: AreaMorphGeometry,
  t: number,
  curve: ChartCurve,
): { geometry: AreaMorphGeometry; paths: AreaPaths } {
  const top = interpolatePoints(from.top, to.top, t)
  const base = interpolatePoints(from.base, to.base, t)
  return {
    geometry: { top, base },
    paths: areaPath({ topPoints: top, basePoints: base, curve, connectNulls: true }),
  }
}

export function collapseBarBoxes(boxes: readonly MorphBarBox[], zeroMain?: number): MorphBarBox[] {
  return boxes.map((box) => {
    const base = zeroMain ?? box.mainBase
    return { ...box, mainBase: base, mainEnd: base }
  })
}

function sameBox(ba: MorphBarBox, bb: MorphBarBox, epsilon: number): boolean {
  return (
    ba.row === bb.row &&
    Math.abs(ba.crossStart - bb.crossStart) <= epsilon &&
    Math.abs(ba.crossSize - bb.crossSize) <= epsilon &&
    Math.abs(ba.mainBase - bb.mainBase) <= epsilon &&
    Math.abs(ba.mainEnd - bb.mainEnd) <= epsilon
  )
}

export function barBoxesNearlyEqual(
  a: readonly MorphBarBox[],
  b: readonly MorphBarBox[],
  epsilon = 0.05,
): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const ba = a[i]
    const bb = b[i]
    if (!ba || !bb || !sameBox(ba, bb, epsilon)) return false
  }
  return true
}

function barSlotsCompatible(from: readonly MorphBarBox[], to: readonly MorphBarBox[]): boolean {
  if (from.length === 0 || to.length === 0) return false
  const byRow = new Map<number, MorphBarBox>()
  for (const box of from) byRow.set(box.row, box)
  let matched = 0
  for (const target of to) {
    const prev = byRow.get(target.row)
    if (!prev) continue
    if (
      Math.abs(prev.crossStart - target.crossStart) > 1 ||
      Math.abs(prev.crossSize - target.crossSize) > 1
    ) {
      return false
    }
    matched += 1
  }
  return matched > 0
}

export function interpolateBarBoxes(
  from: readonly MorphBarBox[],
  to: readonly MorphBarBox[],
  t: number,
  zeroMain?: number,
): MorphBarBox[] {
  if (to.length === 0) return []
  if (t >= 1) return to.map((b) => ({ ...b }))
  const clamped = Math.max(0, t)
  if (!barSlotsCompatible(from, to)) {
    return to.map((target) => {
      const zero = zeroMain ?? target.mainBase
      return {
        ...target,
        mainBase: zero + (target.mainBase - zero) * clamped,
        mainEnd: zero + (target.mainEnd - zero) * clamped,
      }
    })
  }
  const byRow = new Map<number, MorphBarBox>()
  for (const box of from) byRow.set(box.row, box)
  const targetRows = new Set<number>()
  const out = to.map((target) => {
    targetRows.add(target.row)
    const prev = byRow.get(target.row)
    const startBase = prev ? prev.mainBase : (zeroMain ?? target.mainBase)
    const startEnd = prev ? prev.mainEnd : (zeroMain ?? target.mainBase)
    return {
      row: target.row,
      crossStart: target.crossStart,
      crossSize: target.crossSize,
      mainBase: startBase + (target.mainBase - startBase) * clamped,
      mainEnd: startEnd + (target.mainEnd - startEnd) * clamped,
    }
  })
  for (const prev of from) {
    if (targetRows.has(prev.row)) continue
    const endZero = zeroMain ?? prev.mainBase
    out.push({
      ...prev,
      mainBase: prev.mainBase + (endZero - prev.mainBase) * clamped,
      mainEnd: prev.mainEnd + (endZero - prev.mainEnd) * clamped,
    })
  }
  return out
}
