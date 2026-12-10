import type { Named } from '../shared/timings.ts'

export const pairKey = (pair: { dashboard: Named; widget: Named }) =>
  `${pair.dashboard.id}\u0000${pair.widget.id}`
