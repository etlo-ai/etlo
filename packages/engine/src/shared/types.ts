import type { ComparisonKind, Grain } from '@etlo/calendar'
import type { Account, ChangeNote, PartitionKind } from '@etlo/connector-sdk'
import type {
  FilterOperator,
  NumberFilterValue,
  SelectExcludeValue,
  SelectItemValue,
  TextFilterValue,
} from './filter-predicates.ts'

export type {
  FilterOperator,
  NumberFilterOp,
  NumberFilterValue,
  SelectExcludeValue,
  SelectItemValue,
  TextFilterOp,
  TextFilterValue,
  UnaryFilterOp,
} from './filter-predicates.ts'

export type SignInId = 'claude' | 'chatgpt'

export type WriteMode = 'overwrite' | 'merge' | 'append' | 'append_history'

export type DeleteHandling = 'remove' | 'mark'

export interface StreamConfig {
  mode?: WriteMode
  enabled?: boolean
  deletes?: DeleteHandling
}

export interface SourceDef {
  id: string
  name: string
  connector: string
  config: Record<string, unknown>
  deletes?: DeleteHandling
  streams?: Record<string, StreamConfig>
  schedule?: { everyMinutes: number }
  account?: Account
}

export type ConnectorOrigin = 'builtin' | 'project' | 'community'

export interface ModelDef {
  name: string
  sql: string
}

export type WidgetType =
  | 'kpi'
  | 'bar'
  | 'line'
  | 'area'
  | 'pie'
  | 'table'
  | 'pivot'
  | 'funnel'
  | 'waterfall'
  | 'scatter'
  | 'cohort'
export type ValueFormat = 'number' | 'currency' | 'percent'

export type BlockWidth = 'full' | 'two_thirds' | 'half' | 'third' | 'quarter'
export type BlockHeight = 'short' | 'medium' | 'tall'

type ChartMark = 'bar' | 'line'

export type LegendPosition = 'bottom' | 'top' | 'right' | 'none'

export type MissingHandling = 'gap' | 'connect' | 'zero'

export type ReferenceLine =
  | { value: number; to?: number; x?: never; label?: string }
  | { x: string | number; value?: never; to?: never; label?: string }

export type TableStyle = 'heat' | 'bar' | 'sparkline'

export type TableTotal = 'sum' | 'avg' | 'min' | 'max' | 'count' | 'none'

export interface NumberStyle {
  decimals?: number
  compact?: boolean
  unit?: string
}

export const MAX_DECIMALS = 4
export const MAX_UNIT = 16
export const MAX_DESCRIPTION = 280

export const WIDGET_PALETTES = ['default', 'ocean', 'sunset', 'forest', 'mono', 'neon'] as const
export type WidgetPalette = (typeof WIDGET_PALETTES)[number]

export type CellTone = 'good' | 'bad' | 'warning'

export interface CellRule {
  below?: number
  above?: number
  tone: CellTone
}

export interface ColumnConfig extends NumberStyle {
  label?: string
  format?: ValueFormat
  color?: string
  mark?: ChartMark
  axis?: 'right'
  dashed?: boolean
  style?: TableStyle
  total?: TableTotal
  rules?: CellRule[]
}

export interface BreakdownDef {
  column: string
  label?: string
}

export const METRIC_WIDGET_TYPES = ['kpi', 'bar', 'line', 'area', 'pie', 'table', 'pivot'] as const

export const MULTI_METRIC_WIDGET_TYPES = ['bar', 'line', 'area', 'table'] as const

export const MAX_WIDGET_METRICS = 5

export type IgnoresFilters = boolean | string[]

export interface WidgetDef extends NumberStyle {
  id: string
  title: string
  description?: string
  type: WidgetType
  sql?: string
  metric?: string
  metrics?: string[]
  period?: string
  grain?: Grain | 'auto' | null
  filterMap?: Record<string, string>
  rows?: string
  x?: string
  y?: string | string[]
  series?: string
  breakdowns?: BreakdownDef[]
  breakdown?: string
  size?: string
  label?: string
  format?: ValueFormat
  width?: BlockWidth
  height?: BlockHeight
  clock?: 'hour' | 'day'
  stacked?: boolean | 'percent'
  orientation?: 'vertical' | 'horizontal'
  curve?: 'linear' | 'smooth' | 'step'
  labels?: boolean
  legend?: LegendPosition
  missing?: MissingHandling
  donut?: boolean
  referenceLines?: ReferenceLine[]
  xAxis?: { label?: string }
  yAxis?: { min?: number; max?: number; label?: string; rightLabel?: string }
  columns?: Record<string, ColumnConfig>
  palette?: WidgetPalette
  lowerIsBetter?: boolean
  goal?: number
  totals?: boolean
  visible?: string[]
  sort?: { column: string; direction: 'asc' | 'desc' }
  pageSize?: number
  heat?: boolean
  total?: boolean
  limit?: number
  ignoresFilters?: IgnoresFilters
  completePeriodsOnly?: boolean
}

export function isMetricWidget(widget: Pick<WidgetDef, 'metric' | 'metrics'>): boolean {
  return widget.metric !== undefined || (widget.metrics !== undefined && widget.metrics.length > 0)
}

export function widgetMetricIds(widget: Pick<WidgetDef, 'metric' | 'metrics'>): string[] {
  if (widget.metric !== undefined) return [widget.metric]
  if (widget.metrics !== undefined) return [...widget.metrics]
  return []
}

export interface TextBlockDef {
  id: string
  type: 'text'
  markdown: string
  width?: BlockWidth
}

export type BlockDef = WidgetDef | TextBlockDef

export interface DashboardDef {
  id: string
  title: string
  description?: string
  currency?: string
  syncColors?: boolean
  seriesColors?: Record<string, string>
  filters?: DashboardFilter[]
  blocks: BlockDef[]
}

export interface DashboardFolder {
  id: string
  name: string
  color?: string
  dashboards: string[]
}

export interface BlockLayout {
  id: string
  width: BlockWidth
  height?: BlockHeight
}

type FilterType = 'date_range' | 'select' | 'text' | 'number' | 'grain'

export type { DatePreset, Grain } from '@etlo/calendar'

export interface Comparison {
  kind: ComparisonKind
  from: string | null
  to: string | null
}

export type FilterValue =
  | string
  | number
  | SelectItemValue[]
  | SelectExcludeValue
  | TextFilterValue
  | NumberFilterValue
  | null

interface FilterCapability {
  supportsConditions: boolean
}

export type FilterCapabilities = Record<string, FilterCapability>

export interface DashboardFilter {
  id: string
  label: string
  type: FilterType
  default?: FilterValue
  defaultOperator?: FilterOperator
  follows?: string
  multiple?: boolean
  options?: string | (string | { value: string; label?: string })[]
}

export type ColumnKind = 'number' | 'string' | 'boolean' | 'date' | 'timestamp' | 'other'

export interface QueryResult {
  columns: { name: string; type: string; kind: ColumnKind }[]
  rows: Record<string, unknown>[]
}

export type SyncStatus = 'succeeded' | 'partial' | 'failed' | 'stopped' | 'stalled' | 'interrupted'

export type StreamOutcome = 'succeeded' | 'failed' | 'skipped' | 'stopped' | 'unread'

export type FailureKind = 'sign_in' | 'repair'

export interface StreamStats {
  stream: string
  status: StreamOutcome
  error?: string
  failure?: FailureKind
  parent?: string
  records: number
  pages: number
  seconds: number
}

export interface PartitionProgress {
  number: number
  total: number
  kind: PartitionKind
}

export type ProjectChangeScope =
  | 'context'
  | 'metrics'
  | 'models'
  | 'dashboards'
  | 'folders'
  | 'connectors'
  | 'project'

export type EngineEvent =
  | {
      type: 'sync'
      sourceId: string
      status: 'running' | SyncStatus
      message?: string
      stream?: string
      partition?: PartitionProgress
      queued?: true
      warnings?: string[]
      changeNotes?: ChangeNote[]
    }
  | { type: 'schedule'; sourceId: string; paused: boolean; message: string }
  | { type: 'data-changed'; tables: string[] }
  | { type: 'project-changed'; scopes?: ProjectChangeScope[] }
  | { type: 'agent-turn'; status: 'started' | 'ended'; by: { id: string; name: string } }
  | {
      type: 'draft-changed'
      dashboardId: string
      by: string
      blocks: string[]
      filters: string[]
      turnId?: string
    }
  | { type: 'members-changed' }

export interface WorkspaceSettings {
  agentProvider?: string
  agentModel?: string
  agentSignIn?: SignInId
}
