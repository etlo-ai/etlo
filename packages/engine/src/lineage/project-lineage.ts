import type { MaskSecrets } from '../shared/masking.ts'
import type { Revisions } from '../db/revisions.ts'
import type { SqlAstStatement } from '../db/sql-ast.ts'
import type { Warehouse, WarehouseTable } from '../db/warehouse.ts'
import type { Workspace } from '../workspace/workspace.ts'
import { extractColumnLineage } from '../db/sql-column-lineage.ts'
import {
  allTableLineages,
  buildWorkspaceGraph,
  lineageIn,
  type WorkspaceDefinitions,
} from './lineage-graph.ts'
import type { WorkspaceGraph } from './lineage-upstream.ts'
import type { LineageResult, ProjectLineageResult, QueryColumnLineage, UpstreamReads } from './types.ts'
import { upstreamReadsOf } from './upstream-reads.ts'

interface ProjectLineageOptions {
  db: Warehouse
  workspace: Workspace
  revisions: Revisions
  mask: MaskSecrets
}

type KeptWhile = { kind: 'shape-holds'; shape: string } | { kind: 'never' }

interface AnalyzedProject {
  kept: KeptWhile
  graph: WorkspaceGraph
}

interface CachedGraph {
  key: string
  revisionVersion: number
  failed: boolean
  analyzed: Promise<AnalyzedProject>
}

const MAX_QUERY_READS_CACHE = 500

export class ProjectLineage {
  private cached: CachedGraph | null = null
  private readonly queryReadsCache = new Map<string, QueryColumnLineage>()

  constructor(private readonly options: ProjectLineageOptions) {}

  async lineage(table: string, column: string | undefined): Promise<LineageResult> {
    return lineageIn(await this.graph(), table, column, this.options.mask)
  }

  async ofEveryTable(): Promise<ProjectLineageResult> {
    return { tables: await allTableLineages(await this.graph(), this.options.mask) }
  }

  static queryReads(
    statements: readonly SqlAstStatement[],
    warehouseTables: readonly WarehouseTable[],
    tablesRead: readonly string[],
  ): QueryColumnLineage {
    const tableColumns = new Map(
      warehouseTables.map((entry) => [
        `${entry.schema}.${entry.table}`.toLowerCase(),
        entry.columns.map((column) => column.name),
      ]),
    )
    const lineage = extractColumnLineage(statements, tableColumns)
    return { ...lineage, tables: [...new Set([...lineage.tables, ...tablesRead])].sort() }
  }

  async metricQueryReads(sql: string, tablesRead: readonly string[]): Promise<QueryColumnLineage> {
    const tableSchemas = this.options.revisions.schemaSignatureFor(tablesRead)
    const key = `${tableSchemas}\0${sql}`
    const hit = this.queryReadsCache.get(key)
    if (hit !== undefined) return hit
    const [parsed, warehouseTables] = await Promise.all([
      this.options.db.parseSqlAst(sql),
      this.options.db.tables({ bookkeeping: true }),
    ])
    const reads: QueryColumnLineage =
      parsed.kind === 'parsed'
        ? ProjectLineage.queryReads(parsed.statements, warehouseTables, tablesRead)
        : {
            outputs: [],
            filters: [],
            tables: [...tablesRead].sort(),
            partial: true,
            partialReasons: ['Metric query SQL could not be parsed for column lineage'],
          }
    if (this.queryReadsCache.size >= MAX_QUERY_READS_CACHE) {
      const oldest = this.queryReadsCache.keys().next().value
      if (oldest !== undefined) this.queryReadsCache.delete(oldest)
    }
    this.queryReadsCache.set(key, reads)
    return reads
  }

  async upstreamOfQuery(reads: QueryColumnLineage): Promise<UpstreamReads> {
    const [graph, changedAt] = await Promise.all([this.graph(), this.options.revisions.changedAt()])
    return this.masked(upstreamReadsOf(graph, reads, changedAt))
  }

  async upstreamOfWidget(dashboardId: string, widgetId: string, tablesRead: readonly string[]) {
    const [graph, changedAt] = await Promise.all([this.graph(), this.options.revisions.changedAt()])
    const node = graph.widgets.find(
      (widget) => widget.dashboardId === dashboardId && widget.widgetId === widgetId,
    )
    const lineage: QueryColumnLineage = node?.lineage ?? {
      outputs: [],
      filters: [],
      tables: [],
      partial: true,
      partialReasons: ["The widget's SQL could not be analyzed"],
    }
    const tables = [...new Set([...lineage.tables, ...tablesRead])].sort()
    return this.masked(upstreamReadsOf(graph, { ...lineage, tables }, changedAt))
  }

  private async masked(reads: UpstreamReads): Promise<UpstreamReads> {
    if (reads.untracedReasons.length === 0) return reads
    return { ...reads, untracedReasons: await this.options.mask(reads.untracedReasons) }
  }

  async graph(): Promise<WorkspaceGraph> {
    const { workspace, revisions } = this.options
    const stamp = await workspace.lineageStamp()
    const key = `${revisions.schemaSignature()}##${stamp}`
    const revisionVersion = revisions.version
    const retryFailed = this.cached?.failed === true && this.cached.revisionVersion !== revisionVersion
    if (this.cached?.key !== key || retryFailed) {
      this.cached = this.remember(key, revisionVersion, this.cached)
    }
    return (await this.cached.analyzed).graph
  }

  private remember(key: string, revisionVersion: number, previous: CachedGraph | null): CachedGraph {
    const cached: CachedGraph = {
      key,
      revisionVersion,
      failed: false,
      analyzed: this.loadAndAnalyze(previous),
    }
    cached.analyzed.then(
      (result) => {
        if (result.kept.kind === 'never') cached.failed = true
      },
      () => {
        if (this.cached === cached) this.cached = null
      },
    )
    return cached
  }

  private async loadAndAnalyze(previous: CachedGraph | null): Promise<AnalyzedProject> {
    const { workspace } = this.options
    const [models, { metrics }, { dashboards }] = await Promise.all([
      workspace.models(),
      workspace.metricFiles(),
      workspace.dashboardFiles(),
    ])
    return this.analyze({ models, metrics, dashboards }, previous)
  }

  private async analyze(
    definitions: WorkspaceDefinitions,
    previous: CachedGraph | null,
  ): Promise<AnalyzedProject> {
    const { db } = this.options
    const tables = await db.tables({ bookkeeping: true })
    const shape = JSON.stringify([
      tables,
      definitions.models,
      definitions.metrics ?? [],
      definitions.dashboards,
    ])
    const before = await previous?.analyzed.catch(() => null)
    if (before?.kept.kind === 'shape-holds' && before.kept.shape === shape) return before
    const graph = await buildWorkspaceGraph(db, tables, definitions)
    return { kept: graph.analysisThrew ? { kind: 'never' } : { kind: 'shape-holds', shape }, graph }
  }
}
