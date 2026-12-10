export interface Named {
  id: string
  title: string
}

export type BuildTime =
  | { kind: 'ran'; durationMs: number }
  | { kind: 'reused'; earlierMs: number }
  | { kind: 'not-run' }

export type QueryTime =
  | { kind: 'ran'; durationMs: number }
  | { kind: 'cached'; earlierMs: number }
  | { kind: 'failed' }

interface ModelTime {
  name: string
  build: BuildTime
}

export interface WidgetTime {
  dashboard: Named
  widget: Named
  query: QueryTime
}

export interface Timings {
  models: ModelTime[]
  widgets: WidgetTime[]
}
