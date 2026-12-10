import type { BuildTime, Named, QueryTime, Timings, WidgetTime } from '../shared/timings.ts'
import type { DashboardDef } from '../shared/types.ts'
import { queryBlocks } from './layout.ts'
import type { WidgetResult } from './widgets.ts'
import { pairKey } from './widget-pair.ts'

type EarlierMs = number | 'none'

interface ModelCost {
  name: string
  buildMs: number
  earlierBuildMs: EarlierMs
}

interface WidgetCost {
  dashboard: Named
  widget: Named
  queryMs: number
  earlierQueryMs: EarlierMs
}

export interface SaveCost {
  models: ModelCost[]
  widgets: {
    slowest: WidgetCost[]
    others: { count: number; totalQueryMs: number }
  }
}

const MAX_LISTED_SLOWEST = 5

function queryTimeOf(computed: WidgetResult): QueryTime {
  if (computed.durationMs === null) return { kind: 'failed' }
  if (computed.cached) return { kind: 'cached', earlierMs: computed.durationMs }
  return { kind: 'ran', durationMs: computed.durationMs }
}

export function widgetTimes(dashboard: DashboardDef, results: WidgetResult[]): WidgetTime[] {
  const titles = new Map(queryBlocks(dashboard).map((block) => [block.id, block.title]))
  return results.map((computed) => ({
    dashboard: { id: dashboard.id, title: dashboard.title },
    widget: { id: computed.id, title: titles.get(computed.id) ?? computed.id },
    query: queryTimeOf(computed),
  }))
}

function lastMs(time: BuildTime | QueryTime): EarlierMs {
  if (time.kind === 'ran') return time.durationMs
  if (time.kind === 'cached' || time.kind === 'reused') return time.earlierMs
  return 'none'
}

function ranWidgets(widgets: WidgetTime[]) {
  const ran = new Map<string, WidgetTime & { query: { kind: 'ran' } }>()
  for (const time of widgets) {
    if (time.query.kind === 'ran') ran.set(pairKey(time), { ...time, query: time.query })
  }
  return [...ran.values()]
}

export function saveCost(before: Timings, save: Timings): SaveCost {
  const earlierModels = new Map(before.models.map((time) => [time.name, lastMs(time.build)]))
  const earlierWidgets = new Map(before.widgets.map((time) => [pairKey(time), lastMs(time.query)]))
  const models = save.models.flatMap((time) =>
    time.build.kind === 'ran'
      ? [
          {
            name: time.name,
            buildMs: time.build.durationMs,
            earlierBuildMs: earlierModels.get(time.name) ?? 'none',
          },
        ]
      : [],
  )
  const widgets = ranWidgets(save.widgets)
    .map((time) => ({
      dashboard: time.dashboard,
      widget: time.widget,
      queryMs: time.query.durationMs,
      earlierQueryMs: earlierWidgets.get(pairKey(time)) ?? 'none',
    }))
    .toSorted((a, b) => b.queryMs - a.queryMs)
  const others = widgets.slice(MAX_LISTED_SLOWEST)
  return {
    models,
    widgets: {
      slowest: widgets.slice(0, MAX_LISTED_SLOWEST),
      others: { count: others.length, totalQueryMs: others.reduce((total, cost) => total + cost.queryMs, 0) },
    },
  }
}
