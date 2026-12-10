import type { ColumnType } from '@etlo/connector-sdk'
import { clusteredModelSql } from '../db/model-staging.ts'
import { isRecord } from '../db/sql-ast-scope.ts'
import type { SqlAstStatement } from '../db/sql-ast.ts'
import { BOOKKEEPING_COLUMNS, type Warehouse } from '../db/warehouse.ts'
import { chooseClusterColumn, type ColumnSpec } from '../db/warehouse-recluster.ts'
import type { ModelFile } from '../shared/model-checks.ts'
import type { ColumnKind } from '../shared/types.ts'

const BOOKKEEPING_SET = new Set(BOOKKEEPING_COLUMNS)

function toClusterType(kind: ColumnKind): ColumnType {
  if (kind === 'date') return 'DATE'
  if (kind === 'timestamp') return 'TIMESTAMP'
  return 'VARCHAR'
}

function hasTopLevelOrderBy(statement: SqlAstStatement): boolean {
  return (statement.node.modifiers ?? []).some(
    (modifier) => isRecord(modifier) && modifier.type === 'ORDER_MODIFIER',
  )
}

function preferredPartitionColumn(model: ModelFile, specs: readonly ColumnSpec[]): string | undefined {
  if (model.sidecar.kind !== 'valid' || model.sidecar.partitionBy === undefined) return undefined
  const target = model.sidecar.partitionBy.toLowerCase()
  return specs.find(([name]) => name.toLowerCase() === target)?.[0]
}

export async function clusteredSqlForModel(db: Warehouse, model: ModelFile, sql: string): Promise<string> {
  const parsed = await db.parseSqlAst(sql)
  if (parsed.kind !== 'parsed') return sql
  const [statement] = parsed.statements
  if (parsed.statements.length !== 1 || !statement) return sql
  if (hasTopLevelOrderBy(statement)) return sql

  let columns: readonly { name: string; kind: ColumnKind }[]
  try {
    const described = await db.select(`select * from (${sql}\n) as _etlo_describe limit 0`, 0)
    columns = described.columns
  } catch {
    return sql
  }

  const specs: ColumnSpec[] = columns
    .filter((col) => !BOOKKEEPING_SET.has(col.name))
    .map((col) => [col.name, toClusterType(col.kind)])
  const clusterColumn = chooseClusterColumn(specs, preferredPartitionColumn(model, specs))
  return clusterColumn === undefined ? sql : clusteredModelSql(sql, clusterColumn)
}
