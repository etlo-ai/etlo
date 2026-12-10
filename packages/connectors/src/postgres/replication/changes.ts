import { DELETED_FIELD } from '@etlo/connector-sdk'
import type { CopyRow } from '../copy-text.ts'
import { shownName } from '../names.ts'
import { recordOf, type Table } from '../tables.ts'
import type { ColumnValue, PgoutputMessage, RelationMessage } from './messages.ts'

type RowChange = Extract<PgoutputMessage, { type: 'insert' | 'update' | 'delete' }>

export interface KeyFetch {
  table: Table
  key: string[]
}

export interface TupleParse {
  table: Table
  row: CopyRow
  deleted: boolean
}

export type ChangedRecord =
  | { stream: string; record: Record<string, unknown> }
  | { stream: string; fetch: KeyFetch }
  | { stream: string; parse: TupleParse }

interface FollowedRelation {
  table: Table
  positions: (number | null)[]
  keyPositions: (number | null)[]
  keySet: ReadonlySet<string>
  hasUncarried: boolean
  needsRowCast: boolean
  needsKeyCast: boolean
}

const textOf = (value: ColumnValue | undefined) => (value?.kind === 'text' ? value.text : null)

export function tombstoneOf(record: Record<string, unknown>, { stream }: Table) {
  const key = Object.fromEntries(stream.primaryKey.map((name) => [name, record[name]]))
  return { ...key, [DELETED_FIELD]: true }
}

export type RelationShape = 'as planned' | 'reshaped' | 'not followed'

function reshaped(message: RelationMessage, table: Table) {
  const planned = new Map(table.columns.map(({ source, typeId }) => [source, typeId]))
  const sourceOf = new Map(table.columns.map(({ name, source }) => [name, source]))
  const key = new Set(table.stream.primaryKey.map((name) => sourceOf.get(name)))
  const keyed = message.replicaIdentity === 'default'
  return (
    message.columns.length !== planned.size ||
    message.columns.some(
      ({ name, typeId, isKey }) => planned.get(name) !== typeId || (keyed && isKey !== key.has(name)),
    )
  )
}

const readThroughCast = (columns: Table['columns']) => columns.some(({ read }) => read !== 'as-text')

export class ChangedRows {
  private readonly byName: Map<string, Table>
  private readonly relations = new Map<number, FollowedRelation | 'not-followed'>()

  constructor(tables: Table[]) {
    this.byName = new Map(tables.map((table) => [shownName(table), table]))
  }

  relation(message: RelationMessage): RelationShape {
    const table = this.byName.get(shownName({ schema: message.schema, table: message.name }))
    if (!table) {
      this.relations.set(message.relationId, 'not-followed')
      return 'not followed'
    }
    const position = new Map(message.columns.map(({ name }, i) => [name, i]))
    const positions = table.columns.map(({ source }) => position.get(source) ?? null)
    const sourceOf = new Map(table.columns.map(({ name, source }) => [name, source]))
    const keyPositions = table.stream.primaryKey.map((name) => {
      const source = sourceOf.get(name)
      return source === undefined ? null : (position.get(source) ?? null)
    })
    const keySet = new Set(table.stream.primaryKey)
    const hasUncarried = positions.includes(null)
    const needsRowCast = readThroughCast(table.columns)
    const needsKeyCast = readThroughCast(table.columns.filter(({ name }) => keySet.has(name)))
    this.relations.set(message.relationId, {
      table,
      positions,
      keyPositions,
      keySet,
      hasUncarried,
      needsRowCast,
      needsKeyCast,
    })
    return reshaped(message, table) ? 'reshaped' : 'as planned'
  }

  tableOf(relationId: number) {
    const relation = this.relations.get(relationId)
    return relation === undefined || relation === 'not-followed' ? null : relation.table
  }

  changesOf(change: RowChange): ChangedRecord[] {
    const relation = this.relations.get(change.relationId)
    if (relation === undefined) {
      throw new Error(
        `Postgres sent a change to relation ${change.relationId} before describing it, so the change can't be named: ` +
          'sync again, which reads the changes from the last committed position',
      )
    }
    if (relation === 'not-followed') return []
    if (change.type === 'delete') return [this.tombstone(relation, change.old.values)]
    const now = this.current(relation, change.values)
    if (change.type === 'insert' || change.old.kind === 'not-sent') return [now]
    const oldKey = this.keyOf(relation, change.old.values)
    const newKey = this.keyOf(relation, change.values)
    if (oldKey.every((value, i) => value === newKey[i])) return [now]
    return [this.tombstone(relation, change.old.values), now]
  }

  private current(relation: FollowedRelation, values: ColumnValue[]): ChangedRecord {
    const { table, hasUncarried, needsRowCast } = relation
    const unchanged = values.some((value) => value.kind === 'unchanged')
    if (unchanged || hasUncarried) {
      return { stream: table.stream.name, fetch: { table, key: this.keyOf(relation, values) } }
    }
    const row = this.rowOf(relation, values)
    if (needsRowCast) {
      return { stream: table.stream.name, parse: { table, row, deleted: false } }
    }
    return { stream: table.stream.name, record: recordOf(row, table) }
  }

  private tombstone(relation: FollowedRelation, values: ColumnValue[]): ChangedRecord {
    const { table, keySet, needsKeyCast } = relation
    const stream = table.stream.name
    const row = this.rowOf(relation, values).map((value, i) => {
      const column = table.columns[i]
      return column && keySet.has(column.name) ? value : null
    })
    if (needsKeyCast) return { stream, parse: { table, row, deleted: true } }
    return { stream, record: tombstoneOf(recordOf(row, table), table) }
  }

  private keyOf({ table, keyPositions }: FollowedRelation, values: ColumnValue[]) {
    return keyPositions.map((position, i) => {
      const value = position === null ? null : textOf(values[position])
      if (value === null) {
        throw new Error(
          `Postgres sent a change to ${shownName(table)} without its primary key column ` +
            `${table.stream.primaryKey[i]}, so the row can't be found: check the table's replica identity is ` +
            'its primary key (alter table … replica identity default)',
        )
      }
      return value
    })
  }

  private rowOf({ positions }: FollowedRelation, values: ColumnValue[]): CopyRow {
    return positions.map((position) => (position === null ? null : textOf(values[position])))
  }
}
