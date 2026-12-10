type LintFilterClause = 'where' | 'join' | 'group_by' | 'having' | 'qualify' | 'order_by'

export interface LintColumnLineage {
  outputs: readonly {
    column: string
    sources: readonly { table: string; column: string }[]
  }[]
  filters: readonly {
    table: string
    column: string
    clauses: readonly LintFilterClause[]
  }[]
  tables: readonly string[]
  partial: boolean
}

export interface LintModelNode {
  name: string
  table: string
  lineage: LintColumnLineage
}

interface LintMetricNode {
  id: string
  lineage: LintColumnLineage
}

interface LintWidgetNode {
  dashboardId: string
  widgetId: string
  lineage: LintColumnLineage
}

export interface LintProjectGraph {
  models: ReadonlyMap<string, LintModelNode>
  metrics: readonly LintMetricNode[]
  widgets: readonly LintWidgetNode[]
}
