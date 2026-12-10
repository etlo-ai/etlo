import type { LineageResult, ProjectLineageResult } from '~/lib/engine'

function tableOnly(table: string, tableKind: LineageResult['target']['tableKind']): LineageResult {
  return {
    target: { table, tableKind, column: null },
    partial: false,
    partialNodes: [],
    upstream: { tables: [], projection: [], filters: [] },
    downstream: { models: [], metrics: [], widgets: [], liveValues: [] },
    columns: [],
  }
}

export function projectAround(lineage: LineageResult): ProjectLineageResult {
  const { expression: _expression, ...ofTable } = lineage
  const focus = lineage.target.table
  const tables = new Map<string, LineageResult>([
    [focus, { ...ofTable, target: { ...lineage.target, column: null } }],
  ])
  const { upstream, downstream } = lineage
  for (const up of [...upstream.tables, ...upstream.projection, ...upstream.filters]) {
    if (!tables.has(up.table)) tables.set(up.table, tableOnly(up.table, up.tableKind))
  }
  for (const down of downstream.models) {
    if (tables.has(down.table)) continue
    const reader = tableOnly(down.table, 'model')
    reader.upstream.tables.push({
      table: focus,
      tableKind: lineage.target.tableKind,
      direct: true,
      partial: down.partial,
    })
    tables.set(down.table, reader)
  }
  return { tables: [...tables.values()] }
}
