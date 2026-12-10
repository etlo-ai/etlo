import { ident } from '../db/sql.ts'
import { SYNCED_AT_COLUMN } from './destination.ts'
import { SEQ_COLUMN, type LandedTable, type LandedTables } from './landed-table.ts'

export function repeatDeletions(tables: LandedTables, cursorColumn: string): string[] {
  const seq = ident(SEQ_COLUMN)
  return [
    stagedRepeats(tables),
    storedRepeats(tables, cursorColumn),
    ...tables.children.map(
      (child) =>
        `delete from ${child.stageSql} where ${seq} not in (select ${seq} from ${tables.own.stageSql})`,
    ),
  ]
}

function stagedRepeats({ own, children }: LandedTables) {
  const seq = ident(SEQ_COLUMN)
  const terms = [
    `p.${seq} < s.${seq}`,
    own.sameContent('p', 'stage', 's'),
    ...children.map((child) => {
      const itemsOfP = `select 1 from ${child.stageSql} d where d.${seq} = p.${seq}`
      const itemsOfS = `select 1 from ${child.stageSql} c where c.${seq} = s.${seq}`
      return sameSets(itemsOfS, itemsOfP, child.sameContent('d', 'stage', 'c'))
    }),
  ]
  return `delete from ${own.stageSql} s where exists (select 1 from ${own.stageSql} p where ${terms.join(' and ')})`
}

function storedRepeats(tables: LandedTables, cursorColumn: string) {
  const { own, children } = tables
  const terms = [
    own.sameContent('t', 'live', 's'),
    fromLowestCursor(own, 't', cursorColumn),
    ...children.map((child) => sameItems(child)),
  ]
  if (children.length > 0) terms.push(`(not (${hasItems(children, 's')}) or ${committedAlone(own, 't')})`)
  return `delete from ${own.stageSql} s where exists (select 1 from ${own.liveSql} t where ${terms.join(' and ')})`
}

function fromLowestCursor(own: LandedTable, alias: string, cursorColumn: string) {
  const cursor = ident(cursorColumn)
  return `(${alias}.${cursor} >= (select min(${cursor}) from ${own.stageSql}) or ${alias}.${cursor} is null)`
}

function sameItems(child: LandedTable) {
  const seq = ident(SEQ_COLUMN)
  const itemsOfT = `select 1 from ${child.liveSql} l where ${committedWith(child, 'l', 't')}`
  const itemsOfS = `select 1 from ${child.stageSql} c where c.${seq} = s.${seq}`
  return sameSets(itemsOfS, itemsOfT, child.sameContent('l', 'live', 'c'))
}

type SelectOpenToOneMoreAnd = string

function sameSets(itemsOfS: SelectOpenToOneMoreAnd, itemsOfT: SelectOpenToOneMoreAnd, match: string) {
  return `not exists (${itemsOfS} and not exists (${itemsOfT} and ${match}))
      and not exists (${itemsOfT} and not exists (${itemsOfS} and ${match}))`
}

function hasItems(children: readonly LandedTable[], alias: string) {
  const seq = ident(SEQ_COLUMN)
  return children
    .map((child) => `exists (select 1 from ${child.stageSql} c where c.${seq} = ${alias}.${seq})`)
    .join(' or ')
}

function committedAlone(own: LandedTable, alias: string) {
  return `(select count(*) from ${own.liveSql} o where ${committedWith(own, 'o', alias)}) = 1`
}

function committedWith(table: LandedTable, a: string, t: string) {
  const syncedAt = ident(SYNCED_AT_COLUMN)
  return `${table.keyMatch(a, t)} and ${a}.${syncedAt} = ${t}.${syncedAt}`
}
