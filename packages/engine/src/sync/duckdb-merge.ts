import type { DuckDBConnection } from '@duckdb/node-api'
import { ident } from '../db/sql.ts'
import type { WriteMode } from '../shared/types.ts'
import { DELETED_COLUMN, ERRORS_COLUMN, SYNCED_AT_COLUMN } from './destination.ts'
import { SEQ_COLUMN, type LandedTable, type LandedTables } from './landed-table.ts'

const LIVE_SEQ_COLUMN = '_sync_live_seq'
export const HAD_LIVE_COLUMN = '_sync_had_live'
const HYDRATE_WINDOW = '_sync_hydrate'

export function hydratedMarkStageSql(
  table: LandedTable,
  options: { includeSyncedAt: boolean; hasTombstones?: boolean },
): string {
  const keySet = new Set(table.keyColumns)
  const keys = [...keySet].map(ident)
  const nonKey = [...table.columns.map(([name]) => name), ERRORS_COLUMN].filter((name) => !keySet.has(name))
  const partition = keys.join(', ')
  const seq = ident(SEQ_COLUMN)
  const deleted = ident(DELETED_COLUMN)
  const syncedAt = ident(SYNCED_AT_COLUMN)
  const hadLive = ident(HAD_LIVE_COLUMN)
  if (options.hasTombstones === false) {
    const projected = [
      ...keys,
      ...nonKey.map(ident),
      ...(options.includeSyncedAt ? [syncedAt] : []),
      `false as ${deleted}`,
      `true as ${hadLive}`,
    ]
    return `select ${projected.join(', ')}
      from ${table.stageSql}
      qualify lead(${seq}) over (partition by ${partition} order by ${seq}) is null`
  }
  const liveSeq = ident(LIVE_SEQ_COLUMN)
  const win = ident(HYDRATE_WINDOW)
  const hydrated = nonKey.map(
    (name) => `last_value(${ident(name)} ignore nulls) over ${win} as ${ident(name)}`,
  )
  const projected = [
    ...keys,
    ...hydrated,
    ...(options.includeSyncedAt ? [syncedAt] : []),
    `coalesce(${deleted}, false) as ${deleted}`,
    `${liveSeq} is not null as ${hadLive}`,
  ]
  return `select ${projected.join(', ')}
    from (select *, max(case when ${deleted} is distinct from true then ${seq} end) over (partition by ${partition}) as ${liveSeq} from ${table.stageSql})
    where ${liveSeq} is null or ${seq} >= ${liveSeq}
    window ${win} as (partition by ${partition} order by ${seq} rows between unbounded preceding and current row)
    qualify lead(${seq}) over (partition by ${partition} order by ${seq}) is null`
}

export async function dropDeletedColumn(conn: DuckDBConnection, landed: LandedTables, mode: WriteMode) {
  const live = landed.own.liveSql
  const deletedCol = ident(DELETED_COLUMN)
  const deleted = `${deletedCol} = true`
  const syncedAt = ident(SYNCED_AT_COLUMN)
  const sameCommit = mode === 'append' ? ` and c.${syncedAt} = t.${syncedAt}` : ''
  for (const child of landed.children) {
    const noLiveSibling =
      mode === 'append'
        ? ` and not exists (select 1 from ${live} l where ${child.keyMatch('c', 'l')} and c.${syncedAt} = l.${syncedAt} and l.${deletedCol} is distinct from true)`
        : ''
    await conn.run(
      `delete from ${child.liveSql} c where exists (select 1 from ${live} t where ${child.keyMatch('c', 't')}${sameCommit} and t.${deleted})${noLiveSibling}`,
    )
  }
  await conn.run(`delete from ${live} where ${deleted}`)
  await conn.run(`alter table ${live} drop column ${deletedCol}`)
}

export function mergeIntoLive(table: LandedTable, hasTombstones = true) {
  return table.tracksDeleted ? mergeIntoLiveMark(table, hasTombstones) : mergeIntoLiveRemove(table)
}

function mergeIntoLiveMark(table: LandedTable, hasTombstones: boolean) {
  const keySet = new Set(table.keyColumns)
  const nonKey = [...table.columns.map(([name]) => name), ERRORS_COLUMN].filter((name) => !keySet.has(name))
  const deleted = ident(DELETED_COLUMN)
  const syncedAt = ident(SYNCED_AT_COLUMN)
  const hadLive = ident(HAD_LIVE_COLUMN)
  const stamped = `coalesce(s.${syncedAt}, now()::timestamp)`
  const staged = hydratedMarkStageSql(table, { includeSyncedAt: true, hasTombstones })

  const liveSets = [
    ...nonKey.map((name) => `${ident(name)} = s.${ident(name)}`),
    ...table.undeclared.map((name) => `${ident(name)} = null`),
    `${syncedAt} = ${stamped}`,
    `${deleted} = s.${deleted}`,
  ]
  const keyOnly = nonKey.map((name) => `s.${ident(name)} is null`).join(' and ')
  const tombstoneSets = [
    ...nonKey.map((name) => {
      const col = ident(name)
      const held = table.heldAs.get(name)
      const stagedValue = held ? `try_cast(s.${col} as ${held})` : `s.${col}`
      return `${col} = coalesce(${stagedValue}, t.${col})`
    }),
    `${syncedAt} = ${stamped}`,
    `${deleted} = true`,
  ]
  const insertColumns = [
    ...table.columns.map(([name]) => name),
    ERRORS_COLUMN,
    SYNCED_AT_COLUMN,
    DELETED_COLUMN,
  ]
  const insertValues = [
    ...table.columns.map(([name]) => `s.${ident(name)}`),
    `s.${ident(ERRORS_COLUMN)}`,
    stamped,
    `s.${deleted}`,
  ]

  return `merge into ${table.liveSql} t
    using (${staged}) s
    on ${table.keyMatch('t', 's')}
    when matched and s.${hadLive} then update set ${liveSets.join(', ')}
    when matched and ${keyOnly} then update set ${syncedAt} = ${stamped}, ${deleted} = true
    when matched then update set ${tombstoneSets.join(', ')}
    when not matched then insert (${insertColumns.map(ident).join(', ')}) values (${insertValues.join(', ')})`
}

function mergeIntoLiveRemove(table: LandedTable) {
  const keySet = new Set(table.keyColumns)
  const keys = [...keySet].map(ident)
  const columns = table.columns.map(([name]) => name)
  const nonKey = [...columns, ERRORS_COLUMN].filter((name) => !keySet.has(name))
  const partition = keys.join(', ')
  const seq = ident(SEQ_COLUMN)
  const deleted = ident(DELETED_COLUMN)
  const syncedAt = ident(SYNCED_AT_COLUMN)
  const stamped = `coalesce(s.${syncedAt}, now()::timestamp)`

  const stagedColumns = [...columns, ERRORS_COLUMN, SYNCED_AT_COLUMN].map(ident)
  const staged = `select ${stagedColumns.join(', ')}, coalesce(${deleted}, false) as ${deleted}
    from ${table.stageSql}
    qualify lead(${seq}) over (partition by ${partition} order by ${seq}) is null`

  const liveSets = [
    ...nonKey.map((name) => `${ident(name)} = s.${ident(name)}`),
    ...table.undeclared.map((name) => `${ident(name)} = null`),
    `${syncedAt} = ${stamped}`,
  ]
  const insertColumns = [...columns, ERRORS_COLUMN, SYNCED_AT_COLUMN]
  const insertValues = [...columns.map((name) => `s.${ident(name)}`), `s.${ident(ERRORS_COLUMN)}`, stamped]

  return `merge into ${table.liveSql} t
    using (${staged}) s
    on ${table.keyMatch('t', 's')}
    when matched and s.${deleted} then delete
    when matched then update set ${liveSets.join(', ')}
    when not matched and not s.${deleted} then insert (${insertColumns.map(ident).join(', ')}) values (${insertValues.join(', ')})`
}
