import type { FilterClause } from '../db/sql-ast-scope.ts'
export type {
  ColumnProjection,
  ColumnRef,
  FilterClause,
  QueryColumnLineage,
  QueryFilterRef,
} from '../db/sql-ast-scope.ts'

export type LineageTableKind = 'source' | 'model'

export type LineageEdgeKind = 'projection' | 'filter' | 'table'

export interface UpstreamTable {
  table: string
  tableKind: LineageTableKind
  direct: boolean
  partial: boolean
}

export interface UpstreamColumn {
  table: string
  tableKind: LineageTableKind
  column: string
  direct: boolean
}

export interface UpstreamFilterColumn {
  table: string
  tableKind: LineageTableKind
  column: string
  clauses: FilterClause[]
  direct: boolean
}

export interface DownstreamModel {
  table: string
  model: string
  column: string | null
  via: LineageEdgeKind
  clauses: FilterClause[]
  direct: boolean
  partial: boolean
}

export interface DownstreamMetric {
  id: string
  label: string
  model: string | null
  via: LineageEdgeKind
  clauses: FilterClause[]
  partial: boolean
}

export interface DownstreamWidget {
  dashboardId: string
  dashboardTitle: string
  widgetId: string
  widgetTitle: string
  column: string | null
  via: LineageEdgeKind
  clauses: FilterClause[]
  partial: boolean
}

export interface DownstreamLiveValue {
  dashboardId: string
  dashboardTitle: string
  blockId: string
  widgetId: string
  widgetTitle: string
  column: string | null
  liveValue: string
  via: LineageEdgeKind
}

export interface PartialLineageNode {
  kind: 'model' | 'metric' | 'widget'
  id: string
  label: string
  dashboardId: string | null
  reason: string
}

export interface ColumnLineageEntry {
  column: string
  upstream: UpstreamColumn[]
}

export interface LineageResult {
  target: {
    table: string
    tableKind: LineageTableKind
    column: string | null
  }
  expression?: string
  partial: boolean
  partialNodes: PartialLineageNode[]
  upstream: {
    tables: UpstreamTable[]
    projection: UpstreamColumn[]
    filters: UpstreamFilterColumn[]
  }
  downstream: {
    models: DownstreamModel[]
    metrics: DownstreamMetric[]
    widgets: DownstreamWidget[]
    liveValues: DownstreamLiveValue[]
  }
  columns: ColumnLineageEntry[]
}

export interface ProjectLineageResult {
  tables: LineageResult[]
}

export interface FeedingColumn {
  table: string
  column: string
  traced: boolean
}

interface UpstreamModel {
  name: string
  tableChangedAt: string | null
}

export interface UpstreamReads {
  sourceTables: string[]
  models: UpstreamModel[]
  columns: FeedingColumn[]
  untracedReasons: string[]
}
