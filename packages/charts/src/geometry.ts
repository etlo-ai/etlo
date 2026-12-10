import type { PlotRect } from './layout'

export type ChartCurve = 'linear' | 'smooth' | 'step'

export interface PlotPoint {
  readonly x: number
  readonly y: number
}

export type ValueSpan = readonly [from: number, to: number]

export interface AreaPathOptions {
  readonly topPoints: readonly (PlotPoint | null)[]
  readonly basePoints: readonly (PlotPoint | null)[]
  readonly curve: ChartCurve
  readonly connectNulls: boolean
  readonly strokeBase?: boolean | undefined
}

export interface AreaPaths {
  readonly strokePath: string
  readonly fillPath: string
}

export interface HorizontalBarBox {
  readonly row: number
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface HorizontalBarPathsOptions {
  readonly rows: number
  readonly spans: readonly ValueSpan[]
  readonly rowHeightPx: number
  readonly plot: PlotRect
  readonly xOf: (value: number) => number | undefined
  readonly barHeightShare?: number
  readonly laneOffsetPx?: number
  readonly laneHeightPx?: number
  readonly endRadiusPx: number
  readonly roundEnd: (row: number) => boolean
}

export interface ScatterDotPoint {
  readonly cx: number
  readonly cy: number
  readonly radiusPx: number
}

export interface PieSector {
  readonly index: number
  readonly value: number
  readonly share: number
  readonly startAngleDeg: number
  readonly endAngleDeg: number
  readonly midAngleDeg: number
  readonly path: string
}

export interface PieSectorsOptions {
  readonly values: readonly number[]
  readonly cx: number
  readonly cy: number
  readonly innerRadiusPx: number
  readonly outerRadiusPx: number
  readonly startAngleDeg?: number
}

const DEG_TO_RAD = Math.PI / 180

export function px(value: number): number {
  return Math.round(value * 10) / 10
}

function sign(value: number): number {
  return value < 0 ? -1 : 1
}

function slope3(p0: PlotPoint, p1: PlotPoint, p2: PlotPoint): number {
  const h0 = p1.x - p0.x
  const h1 = p2.x - p1.x
  if (h0 === 0 || h1 === 0) return 0
  const s0 = (p1.y - p0.y) / h0
  const s1 = (p2.y - p1.y) / h1
  if (!Number.isFinite(s0) || !Number.isFinite(s1)) return 0
  const denom = h0 + h1
  if (denom === 0) return 0
  const p = (s0 * h1 + s1 * h0) / denom
  if (!Number.isFinite(p)) return 0
  const slope = (sign(s0) + sign(s1)) * Math.min(Math.abs(s0), Math.abs(s1), 0.5 * Math.abs(p))
  return Number.isFinite(slope) ? slope : 0
}

function slope2(p0: PlotPoint, p1: PlotPoint, tangent: number): number {
  const h = p1.x - p0.x
  if (h === 0) return tangent
  const res = ((3 * (p1.y - p0.y)) / h - tangent) / 2
  return Number.isFinite(res) ? res : tangent
}

function endTangent(
  p0: PlotPoint | undefined,
  p1: PlotPoint | undefined,
  neighbor: number | undefined,
): number {
  if (!p0 || !p1) return 0
  return slope2(p0, p1, neighbor ?? 0)
}

function monotoneTangents(points: readonly PlotPoint[]): number[] {
  const n = points.length
  const tangents = Array.from<number>({ length: n }).fill(0)
  for (let i = 1; i < n - 1; i += 1) {
    const p0 = points[i - 1]
    const p1 = points[i]
    const p2 = points[i + 1]
    if (p0 && p1 && p2) tangents[i] = slope3(p0, p1, p2)
  }
  tangents[0] = endTangent(points[0], points[1], tangents[1])
  tangents[n - 1] = endTangent(points[n - 2], points[n - 1], tangents[n - 2])
  return tangents
}

function linearTail(run: readonly PlotPoint[]): string {
  let out = ''
  for (let i = 1; i < run.length; i += 1) {
    const pt = run[i]
    if (pt) out += `L${px(pt.x)},${px(pt.y)}`
  }
  return out
}

function stepTail(run: readonly PlotPoint[]): string {
  let out = ''
  for (let i = 1; i < run.length; i += 1) {
    const prev = run[i - 1]
    const curr = run[i]
    if (!prev || !curr) continue
    const mid = (prev.x + curr.x) / 2
    out += `L${px(mid)},${px(prev.y)}L${px(mid)},${px(curr.y)}`
  }
  const last = run[run.length - 1]
  if (last) out += `L${px(last.x)},${px(last.y)}`
  return out
}

function smoothTail(run: readonly PlotPoint[]): string {
  if (run.length < 3) return linearTail(run)
  const tangents = monotoneTangents(run)
  let out = ''
  for (let i = 0; i < run.length - 1; i += 1) {
    const a = run[i]
    const b = run[i + 1]
    if (!a || !b) continue
    const dx = (b.x - a.x) / 3
    const c1x = a.x + dx
    const c1y = a.y + (tangents[i] ?? 0) * dx
    const c2x = b.x - dx
    const c2y = b.y - (tangents[i + 1] ?? 0) * dx
    out += `C${px(c1x)},${px(c1y)},${px(c2x)},${px(c2y)},${px(b.x)},${px(b.y)}`
  }
  return out
}

export function curveRunPath(run: readonly PlotPoint[], curve: ChartCurve, moveFirst: boolean): string {
  const first = run[0]
  if (!first) return ''
  const head = `${moveFirst ? 'M' : 'L'}${px(first.x)},${px(first.y)}`
  if (run.length === 1) return head
  if (curve === 'linear') return head + linearTail(run)
  if (curve === 'step') return head + stepTail(run)
  return head + smoothTail(run)
}

interface AreaRun {
  readonly top: PlotPoint[]
  readonly base: PlotPoint[]
}

function connectedAreaRuns(
  topPoints: readonly (PlotPoint | null)[],
  basePoints: readonly (PlotPoint | null)[],
): AreaRun[] {
  const count = Math.min(topPoints.length, basePoints.length)
  const top: PlotPoint[] = []
  const base: PlotPoint[] = []
  for (let i = 0; i < count; i += 1) {
    const t = topPoints[i]
    const b = basePoints[i]
    if (!t || !b) continue
    top.push(t)
    base.push(b)
  }
  return top.length >= 2 ? [{ top, base }] : []
}

function splitAreaRuns(
  topPoints: readonly (PlotPoint | null)[],
  basePoints: readonly (PlotPoint | null)[],
): AreaRun[] {
  const count = Math.min(topPoints.length, basePoints.length)
  const runs: AreaRun[] = []
  let top: PlotPoint[] = []
  let base: PlotPoint[] = []
  for (let i = 0; i < count; i += 1) {
    const t = topPoints[i]
    const b = basePoints[i]
    if (!t || !b) {
      if (top.length >= 2) runs.push({ top, base })
      top = []
      base = []
      continue
    }
    top.push(t)
    base.push(b)
  }
  if (top.length >= 2) runs.push({ top, base })
  return runs
}

export function areaPath(options: AreaPathOptions): AreaPaths {
  const runs = options.connectNulls
    ? connectedAreaRuns(options.topPoints, options.basePoints)
    : splitAreaRuns(options.topPoints, options.basePoints)
  const strokes: string[] = []
  const fills: string[] = []
  for (const run of runs) {
    const topStr = curveRunPath(run.top, options.curve, true)
    const reversedBase = run.base.slice().reverse()
    const baseStr = curveRunPath(reversedBase, options.curve, false)
    strokes.push(options.strokeBase ? `${topStr}${curveRunPath(run.base, options.curve, true)}` : topStr)
    fills.push(`${topStr}${baseStr}Z`)
  }
  return { strokePath: strokes.join(''), fillPath: fills.join('') }
}

export function horizontalBarRectPath(box: HorizontalBarBox, radiusPx: number, extendsLeft: boolean): string {
  const x = px(box.x)
  const y = px(box.y)
  const w = px(box.width)
  const h = px(box.height)
  if (w <= 0 || h <= 0) return ''
  const r = px(Math.min(radiusPx, w / 2, h / 2))
  if (r <= 0) return `M${x},${y}h${w}v${h}h${-w}Z`
  const straight = px(w - r)
  const midH = px(h - 2 * r)
  if (extendsLeft) {
    return `M${px(x + r)},${y}h${straight}v${h}h${-straight}a${r},${r} 0 0 1 ${-r},${-r}v${-midH}a${r},${r} 0 0 1 ${r},${-r}Z`
  }
  return `M${x},${y}h${straight}a${r},${r} 0 0 1 ${r},${r}v${midH}a${r},${r} 0 0 1 ${-r},${r}h${-straight}Z`
}

function horizontalBarRow(
  row: number,
  options: HorizontalBarPathsOptions,
  barHeight: number,
  padY: number,
): { box: HorizontalBarBox; segment: string } | null {
  const span = options.spans[row]
  if (!span) return null
  const x0 = options.xOf(span[0])
  const x1 = options.xOf(span[1])
  if (x0 === undefined || x1 === undefined || !Number.isFinite(x0) || !Number.isFinite(x1)) return null
  const width = Math.abs(x1 - x0)
  if (width <= 0) return null
  const box: HorizontalBarBox = {
    row,
    x: Math.min(x0, x1),
    y: options.plot.y + row * options.rowHeightPx + padY,
    width,
    height: barHeight,
  }
  const radius = options.roundEnd(row) ? options.endRadiusPx : 0
  return { box, segment: horizontalBarRectPath(box, radius, x1 < x0) }
}

export function horizontalBarPaths(options: HorizontalBarPathsOptions): {
  readonly path: string
  readonly boxes: readonly HorizontalBarBox[]
} {
  const share = options.barHeightShare ?? 0.68
  const barHeight = Math.max(2, options.laneHeightPx ?? options.rowHeightPx * share)
  const padY = options.laneOffsetPx ?? (options.rowHeightPx - barHeight) / 2
  const boxes: HorizontalBarBox[] = []
  const segments: string[] = []

  for (let row = 0; row < options.rows; row += 1) {
    const built = horizontalBarRow(row, options, barHeight, padY)
    if (!built) continue
    boxes.push(built.box)
    segments.push(built.segment)
  }

  return { path: segments.join(''), boxes }
}

export function scatterPath(points: readonly ScatterDotPoint[]): string {
  const parts: string[] = []
  for (const pt of points) {
    if (!Number.isFinite(pt.cx) || !Number.isFinite(pt.cy) || pt.radiusPx <= 0) continue
    const r = px(pt.radiusPx)
    const d = px(r * 2)
    parts.push(`M${px(pt.cx - r)},${px(pt.cy)}a${r},${r} 0 1,0 ${d},0a${r},${r} 0 1,0 ${-d},0`)
  }
  return parts.join('')
}

function polarPoint(cx: number, cy: number, radiusPx: number, angleDeg: number): PlotPoint {
  const rad = -angleDeg * DEG_TO_RAD
  return {
    x: cx + radiusPx * Math.cos(rad),
    y: cy + radiusPx * Math.sin(rad),
  }
}

function fullCirclePath(cx: number, cy: number, innerR: number, outerR: number): string {
  const o = px(outerR)
  const o2 = px(outerR * 2)
  const outer = `M${px(cx - o)},${px(cy)}a${o},${o} 0 1,0 ${o2},0a${o},${o} 0 1,0 ${-o2},0Z`
  if (innerR <= 0) return outer
  const i = px(innerR)
  const i2 = px(innerR * 2)
  return `${outer}M${px(cx - i)},${px(cy)}a${i},${i} 0 1,1 ${i2},0a${i},${i} 0 1,1 ${-i2},0Z`
}

function sectorPath(
  cx: number,
  cy: number,
  innerR: number,
  outerR: number,
  startDeg: number,
  endDeg: number,
): string {
  const sweepDeg = Math.abs(endDeg - startDeg)
  if (sweepDeg >= 359.999) return fullCirclePath(cx, cy, innerR, outerR)
  const largeArc = sweepDeg > 180 ? 1 : 0
  const oStart = polarPoint(cx, cy, outerR, startDeg)
  const oEnd = polarPoint(cx, cy, outerR, endDeg)
  const o = px(outerR)

  if (innerR <= 0) {
    return `M${px(cx)},${px(cy)}L${px(oStart.x)},${px(oStart.y)}A${o},${o} 0 ${largeArc},1 ${px(oEnd.x)},${px(oEnd.y)}Z`
  }
  const iEnd = polarPoint(cx, cy, innerR, endDeg)
  const iStart = polarPoint(cx, cy, innerR, startDeg)
  const i = px(innerR)
  return [
    `M${px(oStart.x)},${px(oStart.y)}`,
    `A${o},${o} 0 ${largeArc},1 ${px(oEnd.x)},${px(oEnd.y)}`,
    `L${px(iEnd.x)},${px(iEnd.y)}`,
    `A${i},${i} 0 ${largeArc},0 ${px(iStart.x)},${px(iStart.y)}`,
    'Z',
  ].join('')
}

export function pieSectors(options: PieSectorsOptions): readonly PieSector[] {
  const { values, cx, cy, innerRadiusPx, outerRadiusPx } = options
  const startBase = options.startAngleDeg ?? 90
  const positiveValues = values.map((v) => (Number.isFinite(v) && v > 0 ? v : 0))
  const total = positiveValues.reduce((sum, v) => sum + v, 0)
  if (total <= 0 || outerRadiusPx <= 0) return []

  const sectors: PieSector[] = []
  let cursorDeg = startBase
  for (let index = 0; index < positiveValues.length; index += 1) {
    const value = positiveValues[index] ?? 0
    if (value <= 0) continue
    const share = value / total
    const sweepDeg = share * 360
    const startAngleDeg = cursorDeg
    const endAngleDeg = cursorDeg - sweepDeg
    cursorDeg = endAngleDeg
    sectors.push({
      index,
      value,
      share,
      startAngleDeg,
      endAngleDeg,
      midAngleDeg: (startAngleDeg + endAngleDeg) / 2,
      path: sectorPath(cx, cy, innerRadiusPx, outerRadiusPx, startAngleDeg, endAngleDeg),
    })
  }
  return sectors
}
