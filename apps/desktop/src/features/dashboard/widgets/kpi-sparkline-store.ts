import { createStore } from '~/lib/store'

export function createKpiSparklineStore() {
  return createStore(null as number | null, (read, publish) => ({
    hover: (index: number) => {
      if (read() === index) return
      publish(index)
    },
    clear: () => {
      if (read() === null) return
      publish(null)
    },
  }))
}

export interface SparklinePoint {
  x: number
  y: number
}

const SPARKLINE_HEIGHT_PX = 32
const SPARKLINE_MIN_HEIGHT_PX = 12
const SPARKLINE_PADDING_PX = 4
const SPARKLINE_DOT_ROOM_PX = 3

export interface SparklineBox {
  heightPx: number
  paddingPx: number
}

export function sparklineBox(roomPx: number): SparklineBox | null {
  if (roomPx < SPARKLINE_MIN_HEIGHT_PX) return null
  const heightPx = Math.min(roomPx, SPARKLINE_HEIGHT_PX)
  const paddingPx = Math.max(SPARKLINE_DOT_ROOM_PX, Math.min(SPARKLINE_PADDING_PX, Math.floor(heightPx / 6)))
  return { heightPx, paddingPx }
}

export function sparklinePoints(
  values: readonly number[],
  width: number,
  height: number,
  padding: number,
): SparklinePoint[] {
  if (values.length === 0) return []
  const plotWidth = Math.max(0, width - padding * 2)
  const plotHeight = Math.max(0, height - padding * 2)
  const min = Math.min(...values)
  const max = Math.max(...values)
  const span = max - min
  return values.map((value, i) => {
    const ratio = values.length === 1 ? 0.5 : i / (values.length - 1)
    const x = padding + ratio * plotWidth
    const y = span === 0 ? padding + plotHeight / 2 : padding + ((max - value) / span) * plotHeight
    return { x, y }
  })
}

export function sparklinePath(points: readonly SparklinePoint[]): string {
  if (points.length === 0) return ''
  return points
    .map((point, i) => `${i === 0 ? 'M' : 'L'}${point.x.toFixed(2)},${point.y.toFixed(2)}`)
    .join(' ')
}

export function nearestSparklineIndex(
  offsetX: number,
  width: number,
  padding: number,
  count: number,
): number {
  if (count <= 1) return 0
  const plotWidth = Math.max(1, width - padding * 2)
  const clamped = Math.min(Math.max(offsetX - padding, 0), plotWidth)
  return Math.round((clamped / plotWidth) * (count - 1))
}
