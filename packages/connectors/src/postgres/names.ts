import { formatClashNote, pinWarehouseNames, type LandedName, type WarehouseNames } from '@etlo/connector-sdk'
import { tableEntry } from '@etlo/connector-sdk/table-entries'

export type { WarehouseNames }

export interface TableName {
  schema: string
  table: string
}

export const DEFAULT_SCHEMA = 'public'

export const shownName = ({ schema, table }: TableName) => tableEntry({ schema, name: table })

export function tableNames(tables: TableName[], given: LandedName[]): WarehouseNames {
  const unique = new Map(tables.map((table) => [shownName(table), table]))
  const items = [...unique].map(([source, { schema, table }]) => ({
    source,
    written: schema === DEFAULT_SCHEMA ? table : `${schema}_${table}`,
  }))
  const { names, clashes } = pinWarehouseNames(items, given)
  return {
    names,
    notes: clashes.map((clash) => formatClashNote((sources) => `Postgres tables ${sources}`, clash)),
  }
}

export function columnNames(table: string, columns: string[], given: LandedName[]): WarehouseNames {
  const { names, clashes } = pinWarehouseNames(
    columns.map((source) => ({ source })),
    given,
  )
  const what = (sources: string) => `Columns ${sources} of Postgres table ${table}`
  return { names, notes: clashes.map((clash) => formatClashNote(what, clash)) }
}
