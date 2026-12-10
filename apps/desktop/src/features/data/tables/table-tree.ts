export interface TreeStream {
  name: string
  parent?: string | null
}

export type TreeRowKind = 'table' | 'child-table' | 'child-stream'

export interface TableTreeRow<T extends { name: string }> {
  table: T
  depth: number
  kind: TreeRowKind
  quiet: string
}

export interface TableTreeGroup<T extends { name: string }> {
  root: TableTreeRow<T>
  children: TableTreeRow<T>[]
}

export function groupTableTree<T extends { name: string }>(
  rows: readonly TableTreeRow<T>[],
): TableTreeGroup<T>[] {
  const groups: TableTreeGroup<T>[] = []
  for (const row of rows) {
    const current = groups.at(-1)
    if (row.depth === 0 || !current) {
      groups.push({ root: row, children: [] })
    } else {
      current.children.push(row)
    }
  }
  return groups
}

export function childDisplayParts(
  sourceId: string,
  row: Pick<TableTreeRow<{ name: string }>, 'table' | 'quiet'>,
): { muted: string; main: string } {
  const sourcePrefix = `${sourceId}.`
  const withoutSource = row.table.name.startsWith(sourcePrefix)
    ? row.table.name.slice(sourcePrefix.length)
    : row.table.name
  const mutedOffset = row.table.name.startsWith(row.quiet)
    ? row.quiet.length
    : row.table.name.indexOf('.') + 1
  const relativeMuted = Math.max(0, mutedOffset - (row.table.name.length - withoutSource.length))
  return {
    muted: withoutSource.slice(0, relativeMuted),
    main: withoutSource.slice(relativeMuted),
  }
}

export function tableTree<T extends { name: string; stream: string | null }>(
  sourceId: string,
  tables: T[],
  streams: TreeStream[] | null | undefined,
): TableTreeRow<T>[] {
  const sourcePrefix = `${sourceId}.`
  const names = (streams ?? []).map((stream) => stream.name)
  const parents = parentsByStream(streams ?? [])
  const childStreams = childStreamsByParent(names, parents)
  const owned = new Map<string, T[]>()
  for (const table of tables) {
    if (table.stream !== null) owned.set(table.stream, [...(owned.get(table.stream) ?? []), table])
  }
  const rows: TableTreeRow<T>[] = []
  const visited = new Set<string>()

  const visit = (stream: string, depth: number, kind: TreeRowKind) => {
    if (visited.has(stream)) return
    visited.add(stream)
    const own = owned.get(stream) ?? []
    const mainNames = new Set([`${sourcePrefix}${stream}`, `${sourcePrefix}${stream}__current`])
    const isMain = (table: T) => mainNames.has(table.name)
    const mains = own.filter(isMain)
    for (const table of mains) rows.push({ table, depth, kind, quiet: sourcePrefix })
    const below = mains.length > 0 ? depth + 1 : depth
    for (const table of own.filter((table) => !isMain(table))) {
      rows.push({ table, depth: below, kind: 'child-table', quiet: `${sourcePrefix}${stream}_` })
    }
    for (const child of childStreams.get(stream) ?? []) visit(child, below, 'child-stream')
  }

  for (const table of tables) {
    if (table.stream === null) rows.push({ table, depth: 0, kind: 'table', quiet: sourcePrefix })
    else visit(rootOf(table.stream, parents), 0, 'table')
  }
  return rows
}

function parentsByStream(streams: TreeStream[]) {
  const known = new Set(streams.map((stream) => stream.name))
  const parents = new Map<string, string>()
  for (const { name, parent } of streams) {
    if (parent && parent !== name && known.has(parent)) parents.set(name, parent)
  }
  return parents
}

function childStreamsByParent(names: string[], parents: Map<string, string>) {
  const children = new Map<string, string[]>()
  for (const name of names) {
    const parent = parents.get(name)
    if (parent !== undefined) children.set(parent, [...(children.get(parent) ?? []), name])
  }
  return children
}

function rootOf(stream: string, parents: Map<string, string>) {
  const seen = new Set<string>()
  let current = stream
  let parent = parents.get(current)
  while (parent !== undefined && !seen.has(current)) {
    seen.add(current)
    current = parent
    parent = parents.get(current)
  }
  return current
}
