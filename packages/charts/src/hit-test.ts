import type { PieSector } from './geometry'

export interface ScatterHitPoint {
  readonly cx: number
  readonly cy: number
  readonly radiusPx: number
}

export function hitTestCategory(
  pointerPx: number,
  plotStartPx: number,
  plotSpanPx: number,
  count: number,
  banded: boolean,
): number | null {
  if (count <= 0 || plotSpanPx <= 0) return null
  const rel = (pointerPx - plotStartPx) / plotSpanPx
  if (rel < 0 || rel > 1) return null
  if (banded) return Math.min(count - 1, Math.max(0, Math.floor(rel * count)))
  if (count === 1) return 0
  return Math.min(count - 1, Math.max(0, Math.round(rel * (count - 1))))
}

export function hitTestScatter(
  pointerX: number,
  pointerY: number,
  points: readonly ScatterHitPoint[],
  maxDistancePx = 8,
): number | null {
  for (let i = points.length - 1; i >= 0; i -= 1) {
    const pt = points[i]
    if (!pt) continue
    const dx = pt.cx - pointerX
    const dy = pt.cy - pointerY
    const hitR = pt.radiusPx + 3
    if (dx * dx + dy * dy <= hitR * hitR) return i
  }
  const slack = Math.max(0, maxDistancePx)
  let bestIndex: number | null = null
  let bestDistSq = slack * slack
  for (let i = 0; i < points.length; i += 1) {
    const pt = points[i]
    if (!pt || pt.radiusPx > 5) continue
    const dx = pt.cx - pointerX
    const dy = pt.cy - pointerY
    const distSq = dx * dx + dy * dy
    if (distSq <= bestDistSq) {
      bestDistSq = distSq
      bestIndex = i
    }
  }
  return bestIndex
}

function normalizeBelow(angleDeg: number, upperBoundDeg: number): number {
  let normalized = angleDeg
  while (normalized > upperBoundDeg) normalized -= 360
  while (normalized <= upperBoundDeg - 360) normalized += 360
  return normalized
}

export function hitTestPie(
  pointerX: number,
  pointerY: number,
  cx: number,
  cy: number,
  innerRadiusPx: number,
  outerRadiusPx: number,
  sectors: readonly PieSector[],
): number | null {
  const dx = pointerX - cx
  const dy = pointerY - cy
  const dist = Math.hypot(dx, dy)
  if (dist < innerRadiusPx || dist > outerRadiusPx) return null
  const rawDeg = (Math.atan2(-dy, dx) * 180) / Math.PI
  for (const sector of sectors) {
    const angle = normalizeBelow(rawDeg, sector.startAngleDeg)
    if (angle <= sector.startAngleDeg && angle >= sector.endAngleDeg) return sector.index
  }
  return null
}
