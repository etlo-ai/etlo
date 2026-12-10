import { BOOKKEEPING_COLUMNS } from '../db/warehouse.ts'
import { landedTableOf } from '../shared/warehouse-names.ts'
import { canonicalColumnOf, colKey, type ModelNode, type WorkspaceGraph } from './lineage-upstream.ts'
import type { ColumnRef, FeedingColumn, QueryColumnLineage, UpstreamReads } from './types.ts'

class UpstreamWalk {
  private readonly sourceTables = new Set<string>()
  private readonly models = new Set<string>()
  private readonly columns = new Map<string, FeedingColumn>()
  private readonly fed = new Set<string>()
  private readonly filtersFollowed = new Set<string>()
  private readonly untracedTables = new Set<string>()
  private readonly untracedReasons = new Set<string>()

  constructor(
    private readonly graph: WorkspaceGraph,
    private readonly changedAt: ReadonlyMap<string, string>,
  ) {}

  reads(lineage: QueryColumnLineage): UpstreamReads {
    for (const table of lineage.tables) this.visitTable(table)
    for (const output of lineage.outputs) output.sources.forEach((source) => this.feed(source))
    lineage.filters.forEach((filter) => this.feed(filter))
    if (lineage.partial) {
      lineage.partialReasons.forEach((reason) => this.untracedReasons.add(reason))
      lineage.tables.forEach((table) => this.untraceTable(table))
    }
    return {
      sourceTables: [...this.sourceTables].sort(),
      models: [...this.models].sort().map((name) => ({
        name,
        tableChangedAt: this.changedAt.get(`models.${name}`) ?? null,
      })),
      columns: [...this.columns.values()],
      untracedReasons: [...this.untracedReasons].sort(),
    }
  }

  private canonical(table: string) {
    return this.graph.canonicalTables.get(table.toLowerCase()) ?? null
  }

  private modelOf(table: string) {
    return this.graph.models.get(table.toLowerCase()) ?? null
  }

  private visitTable(raw: string) {
    const table = this.canonical(raw)
    if (table === null) return
    const model = this.modelOf(table)
    if (model === null) {
      this.sourceTables.add(landedTableOf(table))
      return
    }
    if (this.models.has(model.name)) return
    this.models.add(model.name)
    model.lineage.tables.forEach((upstream) => this.visitTable(upstream))
  }

  private feed(ref: ColumnRef) {
    const table = this.canonical(ref.table)
    if (table === null) return
    const column = canonicalColumnOf(this.graph, table, ref.column)
    const key = colKey(table, column)
    if (this.fed.has(key)) return
    this.fed.add(key)
    const model = this.modelOf(table)
    if (model !== null) {
      this.feedModel(model, column)
      return
    }
    const known = this.graph.tableColumns.get(table.toLowerCase())
    if (known && !known.some((name) => name.toLowerCase() === column.toLowerCase())) {
      this.untracedReasons.add(`${table} has no column ${column}`)
      this.untraceTable(table)
      return
    }
    this.addColumn(table, column, true)
  }

  private feedModel(model: ModelNode, column: string) {
    if (model.lineage.partial) {
      this.untraceModel(model, `${model.table}: ${model.lineage.partialReasons.join('; ')}`)
      return
    }
    if (!this.filtersFollowed.has(model.table)) {
      this.filtersFollowed.add(model.table)
      model.lineage.filters.forEach((filter) => this.feed(filter))
    }
    const output = model.lineage.outputs.find((item) => item.column.toLowerCase() === column.toLowerCase())
    if (!output) {
      this.untraceModel(model, `${model.table}.${column} could not be traced to its source columns`)
      return
    }
    output.sources.forEach((source) => this.feed(source))
  }

  private untraceModel(model: ModelNode, reason: string) {
    this.untracedReasons.add(reason)
    this.untraceTable(model.table)
  }

  private untraceTable(raw: string) {
    const table = this.canonical(raw)
    if (table === null || this.untracedTables.has(table)) return
    this.untracedTables.add(table)
    const model = this.modelOf(table)
    if (model !== null) {
      model.lineage.tables.forEach((upstream) => this.untraceTable(upstream))
      return
    }
    const columns = this.graph.tableColumns.get(table.toLowerCase()) ?? []
    for (const column of columns) {
      if (!BOOKKEEPING_COLUMNS.includes(column)) this.addColumn(table, column, false)
    }
  }

  private addColumn(table: string, column: string, traced: boolean) {
    const landed = landedTableOf(table)
    const key = colKey(landed, column)
    const untraced = !traced || this.untracedTables.has(table)
    this.columns.set(key, { table: landed, column, traced: !untraced })
  }
}

export function upstreamReadsOf(
  graph: WorkspaceGraph,
  lineage: QueryColumnLineage,
  changedAt: ReadonlyMap<string, string>,
): UpstreamReads {
  return new UpstreamWalk(graph, changedAt).reads(lineage)
}
