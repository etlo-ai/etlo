import { barLanes, type Plot } from '~/features/dashboard/widgets/dense-bars'
import type { WaterfallStep } from '~/features/dashboard/widgets/waterfall'

export interface WaterfallBridge {
  x1: number
  x2: number
  y: number
}

export function waterfallBridges(
  steps: readonly WaterfallStep[],
  plot: Plot,
  yOf: (value: number) => number | undefined,
): WaterfallBridge[] {
  if (steps.length < 2) return []
  const band = plot.width / steps.length
  const lane = barLanes(band, 1)[0]
  if (!lane) return []
  const top = plot.y
  const bottom = plot.y + plot.height
  const bridges: WaterfallBridge[] = []
  for (let i = 0; i < steps.length - 1; i += 1) {
    const step = steps[i]
    if (!step) continue
    const y = yOf(step.to)
    if (y === undefined || y < top || y > bottom) continue
    const x1 = plot.x + i * band + lane.offset + lane.width
    const x2 = plot.x + (i + 1) * band + lane.offset
    bridges.push({ x1, x2, y })
  }
  return bridges
}
