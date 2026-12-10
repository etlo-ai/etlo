import type { ColumnFilter } from '~/lib/engine'

export interface SqlClauseChip {
  clause: string
  summary: string
}

function whereChip(sql: string, filters: readonly ColumnFilter[]): SqlClauseChip | null {
  if (filters.length > 0) {
    return { clause: 'WHERE', summary: `${filters.length} filter${filters.length === 1 ? '' : 's'}` }
  }
  return /\bwhere\b/i.test(sql) ? { clause: 'WHERE', summary: 'predicate' } : null
}

function orderByChip(sql: string, sortCount: number): SqlClauseChip | null {
  if (sortCount > 0) {
    return { clause: 'ORDER BY', summary: `${sortCount} col${sortCount === 1 ? '' : 's'}` }
  }
  return /\border\s+by\b/i.test(sql) ? { clause: 'ORDER BY', summary: 'sorted' } : null
}

export function extractSqlAnatomy(
  sql: string,
  filters: readonly ColumnFilter[],
  sortCount: number,
): SqlClauseChip[] {
  const fromMatch = /\bfrom\s+([a-zA-Z0-9_."`]+)/i.exec(sql)
  const limitMatch = /\blimit\s+(\d+)/i.exec(sql)
  const candidates: (SqlClauseChip | null)[] = [
    fromMatch?.[1] ? { clause: 'FROM', summary: fromMatch[1] } : null,
    whereChip(sql, filters),
    /\bgroup\s+by\b/i.test(sql) ? { clause: 'GROUP BY', summary: 'aggregated' } : null,
    orderByChip(sql, sortCount),
    limitMatch?.[1] ? { clause: 'LIMIT', summary: limitMatch[1] } : null,
  ]
  return candidates.filter((chip): chip is SqlClauseChip => chip !== null)
}

export function singleLineSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim()
}
