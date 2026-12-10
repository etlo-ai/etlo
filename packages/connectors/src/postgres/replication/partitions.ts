import type { Database } from '../database.ts'
import type { Table } from '../tables.ts'

export type PartitionLeaves = Record<string, string>

const LEAF_NODES = `
  select n.nspname as schema, parent.relname as "table", leaf.oid::text as oid, leaf.relfilenode::text as filenode
  from unnest($1::text[], $2::text[]) as wanted(schema, relname)
  join pg_namespace n on n.nspname = wanted.schema
  join pg_class parent on parent.relnamespace = n.oid and parent.relname = wanted.relname
  join pg_partition_tree(parent.oid) tree on tree.isleaf
  join pg_class leaf on leaf.oid = tree.relid
  order by n.nspname, parent.relname, leaf.oid
`

export async function partitionLeavesByStream(
  db: Database,
  tables: Table[],
): Promise<Map<string, PartitionLeaves>> {
  const result = new Map<string, PartitionLeaves>()
  const partitioned = tables.filter((table) => table.partitioned)
  if (partitioned.length === 0) return result
  const leavesByKey = new Map<string, PartitionLeaves>()
  for (const table of partitioned) {
    const leaves: PartitionLeaves = {}
    leavesByKey.set(`${table.schema}\0${table.table}`, leaves)
    result.set(table.stream.name, leaves)
  }
  const rows = await db.rows<{ schema: string; table: string; oid: string; filenode: string }>(LEAF_NODES, [
    partitioned.map(({ schema }) => schema),
    partitioned.map(({ table }) => table),
  ])
  for (const { schema, table, oid, filenode } of rows) {
    const leaves = leavesByKey.get(`${schema}\0${table}`)
    if (leaves) leaves[oid] = filenode
  }
  return result
}

export function partitionLostOrTruncated(before: PartitionLeaves, now: PartitionLeaves) {
  return Object.entries(before).some(([oid, filenode]) => now[oid] !== filenode)
}

export function samePartitionLeaves(a: PartitionLeaves | undefined, b: PartitionLeaves) {
  if (a === undefined) return false
  const keys = Object.keys(b)
  return Object.keys(a).length === keys.length && keys.every((key) => a[key] === b[key])
}

export function partitionedToResnapshot(
  current: ReadonlyMap<string, PartitionLeaves>,
  tables: Table[],
  saved: Record<string, PartitionLeaves>,
): Set<Table> {
  const changed = new Set<Table>()
  for (const table of tables) {
    const now = current.get(table.stream.name)
    const before = saved[table.stream.name]
    if (now && before && partitionLostOrTruncated(before, now)) changed.add(table)
  }
  return changed
}

export function updatedPartitionLeaves(
  current: ReadonlyMap<string, PartitionLeaves>,
  tables: Record<string, { status: string }>,
  saved: Record<string, PartitionLeaves>,
): Record<string, PartitionLeaves> | null {
  if (current.size === 0) return null
  let next: Record<string, PartitionLeaves> | null = null
  for (const [stream, now] of current) {
    if (tables[stream]?.status !== 'following') continue
    const before = saved[stream]
    if (before && partitionLostOrTruncated(before, now)) continue
    if (!samePartitionLeaves(before, now)) {
      next ??= { ...saved }
      next[stream] = now
    }
  }
  return next
}
