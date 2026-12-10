import type { ColumnLineageEntry, FilterClause, PartialLineageNode } from '~/lib/engine'

export type LineageTarget = { kind: 'table'; table: string } | { kind: 'dashboard'; id: string }

export function selectableLineageColumns(
  gridColumns: readonly { name: string }[] | undefined,
  lineageColumns: readonly ColumnLineageEntry[] | undefined,
  selected: string | null,
): string[] {
  const seen = new Set<string>()
  const names: string[] = []
  const add = (name: string) => {
    const key = name.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    names.push(name)
  }
  for (const column of gridColumns ?? []) add(column.name)
  for (const column of lineageColumns ?? []) add(column.column)
  if (selected !== null) add(selected)
  return names
}

export function clauseLabel(clause: FilterClause): string {
  switch (clause) {
    case 'where':
      return 'WHERE'
    case 'join':
      return 'JOIN'
    case 'group_by':
      return 'GROUP BY'
    case 'having':
      return 'HAVING'
    case 'qualify':
      return 'QUALIFY'
    case 'order_by':
      return 'ORDER BY'
  }
}

export function partialNodeTarget(node: PartialLineageNode): LineageTarget | null {
  switch (node.kind) {
    case 'model':
      return { kind: 'table', table: node.id }
    case 'metric':
      return null
    case 'widget':
      return node.dashboardId ? { kind: 'dashboard', id: node.dashboardId } : null
  }
}

export function lineageHasTable(
  project: { tables: readonly { target: { table: string } }[] } | undefined,
  table: string,
): boolean {
  return project?.tables.some((each) => each.target.table === table) ?? false
}
